// 运行：node --test test/codexProAndOpenAI.test.mjs
// 2026-12-25：龙娘 Pro 周额度修复（CODEX_HOME 跟随 + 周窗口 kind）+ 龙娘 API（OpenAI Platform credits）适配器。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { parseConfiguredCodexHome, resolveCodexHome, parseWhamUsage, windowKind } from '../lib/adapters/codex.js'
import { parseCreditGrants, parseOnboardTokenFromText, probe as openaiProbe, resetSessionCache } from '../lib/adapters/openai.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
function loadClientInternals() {
  const sandbox = { window: { __ModuleLoader__: { load() {} } }, console, Date, Math, URL, URLSearchParams }
  vm.runInNewContext(fs.readFileSync(path.join(root, 'client.js'), 'utf8'), sandbox, { filename: 'client.js' })
  return sandbox.window.__AgentQuotaInternals
}

test('parseConfiguredCodexHome 只取未注释的 CODEX_HOME（支持单/双引号/裸值）', () => {
  assert.equal(parseConfiguredCodexHome("# CODEX_HOME: 'C:\\old'\n        env:\n          CODEX_HOME: 'D:\\Deepseek\\AgentMemory\\longniang\\codex-home'\n"), 'D:\\Deepseek\\AgentMemory\\longniang\\codex-home')
  assert.equal(parseConfiguredCodexHome('  CODEX_HOME: "D:\\x y\\codex"\n'), 'D:\\x y\\codex')
  assert.equal(parseConfiguredCodexHome('  CODEX_HOME: /tmp/codex-home # trailing\n'), '/tmp/codex-home')
  assert.equal(parseConfiguredCodexHome('# CODEX_HOME: nope\n'), null)
  assert.equal(parseConfiguredCodexHome(''), null)
})

test('resolveCodexHome 优先 CODEX_HOME 环境变量，其次 profile 配置，再缺省 ~/.codex', () => {
  const envWin = resolveCodexHome({ env: { CODEX_HOME: 'X:\\env-codex-home' }, configText: "CODEX_HOME: 'X:\\profile-codex-home'\n" })
  assert.match(envWin, /env-codex-home$/i)
  const cfgWin = resolveCodexHome({ env: {}, configText: "CODEX_HOME: 'X:\\profile-codex-home'\n" })
  assert.match(cfgWin, /profile-codex-home$/i)
  const dflt = resolveCodexHome({ env: {}, configText: '' })
  assert.match(dflt, /\.codex$/i)
})

test('Pro（prolite）用量响应：周窗口在 primary 位，也识别为 long 周额度而非短周期', () => {
  const raw = {
    plan_type: 'prolite',
    rate_limit: {
      allowed: true,
      primary_window: { used_percent: 0, limit_window_seconds: 604800, reset_after_seconds: 604072, reset_at: 1798767319 },
      secondary_window: null,
    },
    credits: { has_credits: false, unlimited: false, balance: '0' },
    rate_limit_reset_credits: { available_count: 0 },
  }
  const snap = parseWhamUsage(raw, Date.now())
  assert.ok(snap)
  assert.equal(snap.planType, 'prolite')
  assert.equal(snap.rings.length, 1)
  assert.equal(snap.rings[0].label, '周额度')
  assert.equal(snap.rings[0].kind, 'long')
  assert.equal(snap.rings[0].windowDurationMins, 10080)
  assert.equal(snap.rings[0].remainingPercent, 100)
  assert.equal(snap.rings[0].resetsAt, 1798767319000)
})

test('Plus 双窗口回归：primary 短周期 short，secondary 周窗口 long', () => {
  const snap = parseWhamUsage({
    plan_type: 'plus',
    rate_limit: {
      primary_window: { used_percent: 5, limit_window_seconds: 18000, reset_at: 1798178103 },
      secondary_window: { used_percent: 3, limit_window_seconds: 604800, reset_at: 1798738093 },
    },
  }, Date.now())
  assert.deepEqual(snap.rings.map((r) => [r.id, r.kind, r.label, r.remainingPercent]), [
    ['primary', 'short', '5 小时额度', 95],
    ['secondary', 'long', '周额度', 97],
  ])
  assert.equal(windowKind(604800 / 60, 'short'), 'long')
  assert.equal(windowKind(300, 'long'), 'short')
  assert.equal(windowKind(null, 'long'), 'long')
  assert.equal(windowKind(null, 'short'), 'short')
})

test('parseCreditGrants 解析官方 credit_summary：额度金额、百分比与到期时间', () => {
  const raw = {
    object: 'credit_summary', total_granted: 100.0, total_used: 0.002336, total_available: 99.997664, total_paid_available: 0.0,
    grants: { object: 'list', data: [{ grant_amount: 100.0, used_amount: 0.002336, effective_at: 1798161720.77, expires_at: 1800840030.0 }] },
  }
  const s = parseCreditGrants(raw, 123456)
  assert.ok(s)
  assert.equal(s.granted, 100)
  assert.equal(s.used, 0.002336)
  assert.equal(s.available, 99.997664)
  assert.equal(s.remainingPercent, 100)
  assert.equal(s.expiresAt, 1800840030000)
  assert.equal(s.observedAt, 123456)
  assert.equal(parseCreditGrants(null), null)
  assert.equal(parseCreditGrants({ object: 'credit_summary' }), null)
})

test('parseOnboardTokenFromText：从被压缩截断的 leveldb 原文里也能抠出完整 accessToken', () => {
  const token = 'eyJ' + 'a'.repeat(1400) + '.sig'
  const text = '\u0000\u0001_https://platform.openai.com\u0000\u0001oai-auth:onboard\u0000\u0001{"accessToken":"' + token + '","refreshToken":"r","idToken":"x"}\u0000\u0001'
  assert.equal(parseOnboardTokenFromText(text)?.accessToken, token)
  // 模拟 LevelDB Snappy 压缩后 JSON 尾部变成二进制：令牌字段本身仍可读。
  const truncated = '\u0000\u0001_https://platform.openai.com\u0000oai-auth:onboard\u0000\u0001{"accessToken":"' + token + '","refreshToken":"\u009f\u0010garbage'
  assert.equal(parseOnboardTokenFromText(truncated)?.accessToken, token)
  assert.equal(parseOnboardTokenFromText('nothing here'), null)
})

test('OpenAI 适配器：onboard accessToken 换 sess key 再读 credit_grants，输出余额环', async () => {
  resetSessionCache()
  const calls = []
  const creditJson = {
    object: 'credit_summary', total_granted: 100.0, total_used: 0.002336, total_available: 99.997664,
    grants: { object: 'list', data: [{ grant_amount: 100.0, expires_at: 1800840030.0 }] },
  }
  const httpJson = async (url, opts) => {
    calls.push({ url, method: opts.method, auth: opts.headers?.Authorization })
    if (url.endsWith('/dashboard/onboarding/login')) return { status: 200, ok: true, json: { user: { session: { sensitive_id: 'sess-testkey', expires_at: Math.floor(Date.now() / 1000) + 3600 } } } }
    if (url.endsWith('/dashboard/billing/credit_grants')) return { status: 200, ok: true, json: creditJson }
    throw new Error('unexpected url ' + url)
  }
  const r = await openaiProbe({ identity: { detected: true } }, { httpJson, onboardToken: async () => 'onboard-access-token' })
  assert.equal(r.ok, true)
  assert.equal(r.data.channel, 'openai')
  assert.equal(r.data.planType, 'openai-api-credits')
  assert.equal(r.data.dataMode, 'quota')
  assert.equal(r.data.balance.currency, 'USD')
  assert.equal(r.data.balance.amount, 99.997664)
  assert.equal(r.data.balance.grantedBalance, 100)
  const ring = r.data.rings[0]
  assert.equal(ring.id, 'openai-credit')
  assert.equal(ring.kind, 'quota')
  assert.equal(ring.label, 'API 额度')
  assert.equal(ring.remainingPercent, 100)
  assert.equal(ring.balanceAmount, 99.997664)
  assert.equal(ring.expiresAt, 1800840030000)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].auth, 'Bearer onboard-access-token')
  assert.equal(calls[1].auth, 'Bearer sess-testkey')
})

test('OpenAI 适配器：显式 OPENAI_SESSION_KEY 直接读额度；401 且无浏览器登录时诚实报未登录', async () => {
  resetSessionCache()
  const okHttp = async (url, opts) => {
    assert.equal(opts.headers.Authorization, 'Bearer sess-explicit')
    return { status: 200, ok: true, json: { total_granted: 100, total_used: 50, total_available: 50, grants: { data: [] } } }
  }
  const ok = await openaiProbe({ identity: { detected: true, sessionKey: 'sess-explicit' } }, { httpJson: okHttp })
  assert.equal(ok.ok, true)
  assert.equal(ok.data.rings[0].remainingPercent, 50)
  assert.equal(ok.data.balance.amount, 50)

  resetSessionCache()
  const badHttp = async () => ({ status: 401, ok: false })
  const bad = await openaiProbe({ identity: { detected: true, sessionKey: 'sess-expired' } }, { httpJson: badHttp, onboardToken: async () => null })
  assert.equal(bad.ok, false)
  assert.equal(bad.state, 'unauthenticated')
  assert.match(bad.reason, /过期|失效/)
  // 未配置 API Key 时直接报未配置，不发请求。
  const none = await openaiProbe({ identity: { detected: false } }, { httpJson: async () => { throw new Error('should not call') } })
  assert.equal(none.ok, false)
  assert.equal(none.state, 'unconfigured')
})

test('客户端来源菜单：「龙娘 API」可作为独立来源出现在选择列表，每个槽位都能单独切到它或与之互换', () => {
  const api = loadClientInternals()
  assert.ok(api.EXTRA_CHANNELS.includes('openai'))
  const channels = [
    { id: 'codex', rings: [], pools: [] },
    { id: 'antigravity', pools: [{ id: 'self', rings: [] }, { id: 'external', rings: [] }], rings: [] },
    { id: 'glm', rings: [] },
    { id: 'kimi', detected: false, rings: [] },
    { id: 'grok', detected: false, rings: [] },
    { id: 'qwen', detected: false, rings: [] },
    { id: 'deepseek', detected: true, dataMode: 'balance', rings: [{ id: 'balance', kind: 'balance', balanceAmount: 10, currency: 'CNY', percentBasis: 'amount-only' }] },
    { id: 'opencode', detected: false, rings: [] },
    { id: 'openai', detected: true, state: 'ok', quality: 'live', source: 'live', dataMode: 'quota', reason: '', rings: [{ id: 'openai-credit', kind: 'quota', remainingPercent: 100, balanceAmount: 99.997664, currency: 'USD' }] },
  ]
  const settings = { enabled: { codex: true, antigravity: true, glm: true }, extraEnabled: { openai: 'auto', deepseek: 'auto', kimi: 'auto', grok: 'auto', qwen: 'auto', opencode: 'auto' } }
  const targets = api.buildSwitchTargets(channels, settings)
  const keys = targets.map((t) => t.key)
  assert.ok(keys.includes('openai'), '来源菜单应含 openai')
  const t = targets.find((x) => x.key === 'openai')
  assert.equal(t.label, '龙娘 API')
  assert.match(t.sub, /API 额度 · 剩 100% · \$100\.00/)
  assert.equal(t.icon, 'openai')
  // 四槽默认 [codex, antigravity:self, antigravity:external, glm]；每个槽位都能独立切到 openai。
  const valid = targets.map((x) => x.key)
  const base = api.normalizeSlotBindings(['codex', 'antigravity:self', 'antigravity:external', 'glm'], valid)
  assert.equal(base.length, 4)
  for (let slot = 0; slot < 4; slot++) {
    const next = api.assignSlotTarget(base, slot, 'openai')
    assert.equal(next[slot], 'openai', `槽位 ${slot} 可独立切到龙娘 API`)
    for (let i = 0; i < 4; i++) if (i !== slot) assert.equal(next[i], base[i], `其它槽位 ${i} 不变`)
    // 已显示时点另一个来源：只在该槽位与占用者之间互换，其余不动。
    const swapped = api.assignSlotTarget(next, slot, 'glm')
    assert.equal(swapped[slot], 'glm')
    const glmSlot = next.indexOf('glm')
    if (glmSlot >= 0) assert.equal(swapped[glmSlot], 'openai')
  }
})

test('龙娘 API 使用专属头像（OPENAI_API_ART），不再借用龙娘订阅头像', () => {
  const api = loadClientInternals()
  assert.equal(api.CHANNEL_STYLE.openai.icon, 'openai')
  const art = api.chibiAvatar('openai', 'healthy')
  assert.match(art, /^data:image\/webp;base64,/)
  for (const mood of ['healthy', 'calm', 'strained', 'exhausted', 'critical', 'depleted', 'unknown']) {
    assert.equal(api.chibiAvatar('openai', mood), art, `openai 任意档位都用金钥匙头像（${mood}）`)
  }
  assert.notEqual(api.chibiAvatar('openai', 'healthy'), api.chibiAvatar('dragon', 'healthy'), '不再等于龙娘订阅头像')
  assert.equal(api.providerAvatar('openai', 'calm'), art)
  assert.equal(api.providerAvatarByNativeState('openai', 'full'), art)
  assert.equal(api.avatarForProviderCharacter('openai', 'healthy'), art)
})

test('只有周额度时它是外圈；短+周双环时保持短板外圈、周板内圈', () => {
  const api = loadClientInternals()
  const thresholds = { light: 45, warn: 30, critical: 10 }
  const single = api.evaluateRings([{ id: 'primary', kind: 'long', remainingPercent: 100, thresholds }], 'codex', {}, '#c4adff')
  assert.equal(single.rings.length, 1)
  assert.equal(single.rings[0].isInner, false, 'Pro 只有周额度 → 画外圈')
  const dual = api.evaluateRings([
    { id: 'primary', kind: 'short', remainingPercent: 95, thresholds },
    { id: 'secondary', kind: 'long', remainingPercent: 97, thresholds },
  ], 'codex', {}, '#c4adff')
  assert.deepEqual(dual.rings.map((r) => [r.ring.id, r.isInner]), [['primary', false], ['secondary', true]])
})
