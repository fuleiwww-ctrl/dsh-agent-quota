// 宿主入口测试：不启动真实采集、不改运行中 DSH；用假 web 服务验证路由与准入。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { apply } from '../index.js'
import { windowLabel } from '../lib/adapters/codex.js'
import { extractUsage, poolInfo } from '../lib/adapters/antigravity.js'

const tmpBase = os.tmpdir()
const dir = fs.mkdtempSync(path.join(tmpBase, 'dsh-agent-quota-host-'))
let passed = 0
const check = (cond, label) => { assert.ok(cond, label); passed++; console.log('PASS ' + label) }

function call(route, { method = 'GET', headers = {}, raw, peer } = {}) {
  return callPath(route, '/api/agent-quota/snapshot', { method, headers, raw, peer })
}

function callPath(route, url, { method = 'GET', headers = {}, raw, peer } = {}) {
  return new Promise((resolve) => {
    const req = new PassThrough()
    req.method = method; req.headers = headers; req.url = url; req.socket = {}
    let status = 0, out = ''
    const res = {
      headersSent: false,
      writeHead(s) { status = s },
      end(chunk) { if (chunk) out += String(chunk); this.headersSent = true; resolve({ status, body: out ? JSON.parse(out) : null }) },
    }
    route.handler(req, res, peer)
    req.end(raw === undefined ? '' : raw)
  })
}

try {
  const routes = new Map()
  const web = {
    webServer: { protocol: 'http:', register(route) { routes.set(route.path, route); return () => {} } },
    effect(fn) { fn() },
    connection: {
      admit(facts) {
        if (facts.headers.host !== 'localhost:61107') return { rejection: 403 }
        return facts.headers.cookie === 'session=valid' ? { peer: { id: 'test' } } : { rejection: 401 }
      },
    },
  }
  const listeners = new Map()
  const injectedServices = []
  const ctx = {
    effect(fn) { fn() },
    on(name, fn) { listeners.set(name, fn) },
    inject(names, fn) {
      injectedServices.push(names)
      if (Array.isArray(names) && names.length === 1 && names[0] === 'webServer') fn(web)
    },
  }
  apply(ctx, { dataDir: dir })
  check(injectedServices.some((n) => Array.isArray(n) && n.length === 1 && n[0] === 'webServer'), '注入 webServer 服务')
  check(injectedServices.some((n) => Array.isArray(n) && n.length === 1 && n[0] === 'agentDefaultModel'), '注入 agentDefaultModel 服务')
  check(routes.size === 12, '注册十二个精确路由（含会话费用标记与统计查询等七条独立计费只读接口）')
  check([...routes.values()].every((r) => r.kind === 'exact' && r.auth === 'required' && typeof r.handler === 'function'), '十二条路由都要求宿主认证')
  check(routes.has('/api/agent-quota/openrouter'), '注册 OpenRouter 只读状态路由')
  check(routes.has('/api/agent-quota/fee/balance') && routes.has('/api/agent-quota/fee/usage-summary') && routes.has('/api/agent-quota/fee/usage'), '注册独立计费余额/汇总/会话三条只读路由')
  check(routes.has('/api/agent-quota/fee/session-costs'), '注册所有会话费用汇总只读路由供徽标兜底')
  check(routes.has('/api/agent-quota/fee/statistics') && routes.has('/api/agent-quota/fee/breakdown') && routes.has('/api/agent-quota/fee/records'), '注册统计汇总、维度分组、分页明细三条只读查询路由')
  const ok = { host: 'localhost:61107', cookie: 'session=valid' }
  const get = (p, opts = {}) => call(routes.get(p), opts)

  check((await get('/api/agent-quota/snapshot', { headers: { host: 'localhost:61107' } })).status === 401, '新版 admit：无会话被 401 拦截')
  check((await get('/api/agent-quota/snapshot', { headers: { host: 'evil.example', cookie: 'session=valid' } })).status === 403, '新版 admit：非信任主机被 403 拦截')
  const snap = await get('/api/agent-quota/snapshot', { headers: ok })
  check(snap.status === 200 && snap.body.schemaVersion === 1 && snap.body.channels.length === 3, '认证后快照有三个渠道')
  check(!JSON.stringify(snap.body).includes('session=valid') && !JSON.stringify(snap.body).includes('Bearer '), '快照不回传请求凭据')
  check((await get('/api/agent-quota/snapshot', { method: 'POST', headers: ok })).status === 405, '快照只读：POST 返回 405')
  check((await get('/api/agent-quota/display-scope', { headers: { host: 'localhost:61107' } })).status === 401, '当前会话路由查询同样要求认证')
  const scopeEmpty = await callPath(routes.get('/api/agent-quota/display-scope'), '/api/agent-quota/display-scope?sessionId=s1', { headers: ok })
  check(scopeEmpty.status === 200 && scopeEmpty.body.sessionId === 's1' && scopeEmpty.body.route === null, '没有执行记录时当前会话路由返回空')
  // 模拟宿主事件：某会话开始用 OpenRouter，就应返回该渠道；空闲后保留为 last-executed 兜底。
  const fakeAgent = { session: { id: 's-scope', requestHeader: () => ({ config: { provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash-1214' } }) } }
  listeners.get('agent/assistant-stream')({ agent: fakeAgent, frame: { type: 'start' } })
  const scopeHit = await callPath(routes.get('/api/agent-quota/display-scope'), '/api/agent-quota/display-scope?sessionId=s-scope', { headers: ok })
  check(scopeHit.status === 200 && scopeHit.body.route?.provider === 'openrouter' && scopeHit.body.route?.model === 'deepseek/deepseek-v4.1-flash-1214' && scopeHit.body.route?.active === true, '执行中的会话返回实际渠道与模型并标记 active')
  const scopePost = await callPath(routes.get('/api/agent-quota/display-scope'), '/api/agent-quota/display-scope', { method: 'POST', headers: ok })
  check(scopePost.status === 405, '会话路由查询只读：POST 返回 405')
  listeners.get('agent/status')({ agent: { session: { id: 's-scope' } }, status: 'idle' })
  const scopeIdle = await callPath(routes.get('/api/agent-quota/display-scope'), '/api/agent-quota/display-scope?sessionId=s-scope', { headers: ok })
  check(scopeIdle.status === 200 && scopeIdle.body.route?.provider === 'openrouter' && scopeIdle.body.route?.model === 'deepseek/deepseek-v4.1-flash-1214' && scopeIdle.body.route?.active === false, '会话空闲后保留最后实际渠道并标记非活动，供前端兜底')
  // 同一会话下一轮改用别的渠道时，活动记录必须覆盖旧值。
  const fakeOfficial = { session: { id: 's-scope', requestHeader: () => ({ config: { provider: 'deepseek-account', model: 'deepseek-flash' } }) } }
  listeners.get('agent/assistant-stream')({ agent: fakeOfficial, frame: { type: 'start' } })
  const scopeSwitch = await callPath(routes.get('/api/agent-quota/display-scope'), '/api/agent-quota/display-scope?sessionId=s-scope', { headers: ok })
  check(scopeSwitch.status === 200 && scopeSwitch.body.route?.provider === 'deepseek-account' && scopeSwitch.body.route?.active === true, '同一会话下一轮换渠道时覆盖旧的最后记录')
  listeners.get('agent/status')({ agent: { session: { id: 's-scope' } }, status: 'idle' })

  check((await get('/api/agent-quota/refresh', { method: 'POST', headers: { host: 'localhost:61107' }, raw: '{}' })).status === 401, '刷新接口同样要求认证')
  check((await get('/api/agent-quota/refresh', { method: 'POST', headers: ok, raw: '{"channel":"nope"}' })).status === 400, '刷新拒绝未知渠道且不触发采集')
  check((await get('/api/agent-quota/refresh', { method: 'POST', headers: ok, raw: '{bad' })).status === 400, '刷新拒绝损坏 JSON')

  const saved = await get('/api/agent-quota/settings', { method: 'POST', headers: ok, raw: JSON.stringify({ settings: { refreshSec: 600, enabled: { codex: false }, codexReservePercent: 40 } }) })
  check(saved.status === 200 && saved.body.ok && saved.body.settings.refreshSec === 600 && saved.body.settings.enabled.codex === false && saved.body.settings.enabled.glm === true, '设置更新收敛并保留其他渠道开关')
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'))
  check(onDisk.refreshSec === 600 && onDisk.codexReservePercent === 40, '设置原子落盘到隔离测试目录')
  const reread = await get('/api/agent-quota/settings', { headers: ok })
  check(reread.status === 200 && reread.body.settings.refreshSec === 600 && reread.body.stateLabel.stale === '已过期', '设置接口回读一致')

  const legacyRoutes = new Map()
  const legacy = { webServer: { register(r) { legacyRoutes.set(r.path, r); return () => {} } }, effect(fn) { fn() }, connection: { requestRejection(req) { return req.headers.cookie ? undefined : 401 } } }
  apply({ effect() {}, on() {}, inject(n, fn) { if (Array.isArray(n) && n[0] === 'webServer') fn(legacy) } }, { dataDir: path.join(dir, 'legacy') })
  check((await call(legacyRoutes.get('/api/agent-quota/snapshot'))).status === 401, '兼容旧版 requestRejection：无会话被拦截')
  check((await call(legacyRoutes.get('/api/agent-quota/snapshot'), { headers: { cookie: 'yes' } })).status === 200, '兼容旧版 requestRejection：有会话放行')

  // DSH 0.3.0-rc.3+：无 connection 服务，仅由 webServer 传 peer
  const peerRoutes = new Map()
  const peerWeb = { webServer: { register(r) { peerRoutes.set(r.path, r); return () => {} } }, effect(fn) { fn() } }
  apply({ effect() {}, on() {}, inject(n, fn) { if (Array.isArray(n) && n[0] === 'webServer') fn(peerWeb) } }, { dataDir: path.join(dir, 'peer') })
  check((await call(peerRoutes.get('/api/agent-quota/snapshot'))).status === 401, 'DSH 0.3.0+ peer 模式：缺 peer 返回 401')
  check((await call(peerRoutes.get('/api/agent-quota/snapshot'), { peer: { signal: { aborted: true } } })).status === 403, 'DSH 0.3.0+ peer 模式：已中止 peer 返回 403')
  check((await call(peerRoutes.get('/api/agent-quota/snapshot'), { peer: { signal: { aborted: false } } })).status === 200, 'DSH 0.3.0+ peer 模式：有效 peer 放行')

  check(windowLabel(300, 'short') === '5 小时额度' && windowLabel(10080, 'long') === '周额度' && windowLabel(180, 'short') === '3 小时额度' && windowLabel(null, 'long') === '长周期额度', 'Codex 标签按实际窗口时长生成')
  // 结构按 2026-12-17 本机 agy usage --json 的实际响应裁剪，只留解析所需字段。
  const realShape = {
    status: 'SUCCESS', command: { name: 'usage', data: { groups: [
      { name: 'Claude and GPT models', description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
        buckets: [{ window: '5h', remaining_fraction: 0.74 }, { window: 'weekly', remaining_fraction: 0.58 }] },
      { name: 'Gemini Models', description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
        buckets: [{ window: 'weekly', remaining_fraction: 0.96, reset_time: '2026-12-24T10:42:48Z' },
          { window: '5h', remaining_fraction: 0.92, reset_time: '2026-12-17T15:42:48Z' }] },
    ] } },
  }
  const parsed = extractUsage(realShape)
  check(parsed?.pools.length === 2 && parsed.rings.length === 4, 'Antigravity 真实形状：两组各 5 小时与周额度，共四桶')
  check(parsed.pools.map((p) => p.id).join(',') === 'self,external' && parsed.pools[0].rings.join(',') === 'self-5h,self-weekly', 'Antigravity 固定先自家后外包，并把桶按短周期、长周期排好')
  check(parsed.pools[0].subtitle === 'Gemini' && parsed.pools[0].models.join('|') === 'Gemini 4 Neon|Gemini 4 Carbon' && parsed.pools[1].models.length === 2 && parsed.pools[1].models[0] === 'Claude Opus 5.5', 'Antigravity 两池各自保留模型清单，不混成一个池')
  check(parsed.rings[0].remainingPercent === 92 && parsed.rings[1].remainingPercent === 96 && parsed.rings[2].remainingPercent === 74 && parsed.rings[3].remainingPercent === 58, 'Antigravity 分别用每桶 remaining_fraction 计算余量')
  check(parsed.rings[0].resetsAt === Date.parse('2026-12-17T15:42:48Z') && parsed.rings[2].resetsAt === null && parsed.rings[3].resetsAt === null, 'Antigravity 有重置时间才展示，外包桶未提供时保持未知')
  check(extractUsage({ windows: [{ name: '短周期', remainingPercent: 68, resetTime: 1797509822000 }] }) === null, 'Antigravity 旧形状与未知结构不猜额度')
  const brokenBucket = structuredClone(realShape); delete brokenBucket.command.data.groups[0].buckets[1].remaining_fraction
  check(extractUsage(brokenBucket) === null, 'Antigravity 任一额度字段缺失时不返回半真半假的数据')
  const outOfRange = structuredClone(realShape); outOfRange.command.data.groups[0].buckets[0].remaining_fraction = 1.2
  check(extractUsage(outOfRange) === null && extractUsage({ ...realShape, status: 'ERROR' }) === null && extractUsage({ ...realShape, command: { name: 'chat' } }) === null, 'Antigravity 拒绝越界比例、失败状态和非 usage 命令')
  check(poolInfo('Gemini Models', 0).id === 'self' && poolInfo('Claude and GPT models', 1).id === 'external' && poolInfo('Partner Lab', 2).label === 'Partner Lab', 'Antigravity 已知模型分组与未来未知分组各自命名')
  console.log('ALL PASS ' + passed + ' checks')
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}
