// 运行：node --test test/quotaTiers.test.mjs
// 锁住 DSH-Quota-v7 六档头像规则：区间边界、先判档后展示、双窗口取低、未知不等于零、四家素材映射。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sandbox = { window: { __ModuleLoader__: { load() {} } } }
vm.runInNewContext(fs.readFileSync(path.join(root, 'client.js'), 'utf8'), sandbox, { filename: 'client.js' })
const api = sandbox.window.__AgentQuotaInternals
const states = ['healthy', 'calm', 'strained', 'exhausted', 'critical', 'depleted']
const providers = ['codex', 'antigravity', 'claude', 'glm']
const icons = { dragon: 'codex', cat: 'antigravity', claude: 'claude', fox: 'glm' }

test('六档标签与界面映射齐全，不再使用旧四档名', () => {
  assert.deepEqual([...api.QUOTA_TIERS], states)
  assert.deepEqual([...api.QUOTA_TIERS], Object.keys(api.ART_STATE))
  for (const s of states) {
    assert.equal(api.ART_STATE[s], s)
    assert.ok(api.MOOD_LABEL[s] && api.MOOD_GLYPH[s], '六档都应有可读状态文字与辅助符号：' + s)
  }
  assert.equal(api.MOOD_LABEL.healthy, '元气满满')
  assert.equal(api.MOOD_LABEL.calm, '从容')
  assert.equal(api.MOOD_LABEL.strained, '吃力')
  assert.equal(api.MOOD_LABEL.exhausted, '硬撑')
  assert.equal(api.MOOD_LABEL.critical, '即将耗尽')
  assert.equal(api.MOOD_LABEL.depleted, '用完')
  for (const old of ['medium', 'low', 'dead']) assert.equal(api.ART_STATE[old], undefined)
})

test('六档区间所有边界与临界两侧精确（百分数，先判断再取整）', () => {
  const cases = [
    [100, 'healthy'], [70.01, 'healthy'], [70, 'healthy'], [69.999999, 'calm'],
    [69, 'calm'], [45.01, 'calm'], [45, 'calm'], [44.999999, 'strained'],
    [44, 'strained'], [25.01, 'strained'], [25, 'strained'], [24.999999, 'exhausted'],
    [24, 'exhausted'], [10.01, 'exhausted'], [10, 'exhausted'], [9.999999, 'critical'],
    [9, 'critical'], [1, 'critical'], [0.1, 'critical'], [Number.MIN_VALUE, 'critical'],
    [0, 'depleted'], [-0, 'depleted'],
  ]
  for (const [p, expected] of cases) assert.equal(api.quotaTierFromPercent(p), expected, `p=${p}`)
})

test('先按原始小数判档：不能被四舍五入或截断提前送进下一档', () => {
  for (const [p, expected] of [
    [69.6, 'calm'], [44.6, 'strained'], [24.6, 'exhausted'], [9.6, 'critical'],
    [0.6, 'critical'], [99.6, 'healthy'], [70.000001, 'healthy'], [45.000001, 'calm'],
    [25.000001, 'strained'], [10.000001, 'exhausted'],
  ]) {
    assert.equal(api.quotaTierFromPercent(p), expected, `原始 p=${p} 不应先被取整`)
  }
})

test('数字字符串可读；布尔、空值、非有限、越界、空串和对象都是未知而不是零或满额', () => {
  assert.equal(api.quotaTierFromPercent('0'), 'depleted')
  assert.equal(api.quotaTierFromPercent('69.5'), 'calm')
  for (const bad of [null, undefined, NaN, Infinity, -Infinity, -0.0001, -1, 100.0001, 101, '', '   ', 'abc', '10%', true, false, {}, [], [50], { valueOf: () => 0 }]) {
    assert.equal(api.quotaTierFromPercent(bad), 'unknown', `非法输入 ${String(bad)} 应为 unknown`)
    assert.equal(api.effectiveRemainingPercent([{ remainingPercent: bad }]), null)
  }
})

test('单窗口只读归一后的 remainingPercent；不猜用量或 Token，停用旧值不算', () => {
  assert.equal(api.effectiveRingRemainingPercent({ remainingPercent: 69.99 }), 69.99)
  assert.equal(api.effectiveRingRemainingPercent({ remainingPercent: ' 25 ' }), 25)
  assert.equal(api.effectiveRingRemainingPercent({ remainingPercent: 0 }), 0)
  assert.equal(api.effectiveRingRemainingPercent({ remainingPercent: 0, disabled: true }), null)
  assert.equal(api.effectiveRingRemainingPercent({ remainingPercent: 100, disabled: true }), null)
  assert.equal(api.effectiveRingRemainingPercent({ usedPercent: 0, remainingTokens: 100, totalTokens: 100 }), null)
  assert.equal(api.effectiveRingRemainingPercent(null), null)
  assert.equal(api.effectiveRingRemainingPercent(undefined), null)
})

test('五小时与周额度同时生效取较低有效剩余；缺失一项不拖成零，全缺为未知', () => {
  const pair = (a, b) => [{ id: 'primary', kind: 'short', remainingPercent: a }, { id: 'secondary', kind: 'long', remainingPercent: b }]
  assert.equal(api.quotaTierOfRings(pair(90, 55)), 'calm')
  assert.equal(api.quotaTierOfRings(pair(55, 90)), 'calm')
  assert.equal(api.quotaTierOfRings(pair(69.9, 70)), 'calm', '.9 的窗口比 70 更低，决定从容档')
  assert.equal(api.quotaTierOfRings(pair(100, 45)), 'calm')
  assert.equal(api.quotaTierOfRings(pair(24.9, 100)), 'exhausted')
  assert.equal(api.quotaTierOfRings(pair(100, 9.9)), 'critical')
  assert.equal(api.quotaTierOfRings(pair(30, 0)), 'depleted')
  assert.equal(api.quotaTierOfRings(pair(null, 80)), 'healthy', '缺失窗口不当零，另一窗口有效则按它判')
  assert.equal(api.quotaTierOfRings(pair(18, undefined)), 'exhausted')
  assert.equal(api.quotaTierOfRings(pair(null, undefined)), 'unknown')
  assert.equal(api.quotaTierOfRings(pair(null, 0)), 'depleted', '另一窗口明确为 0 时才是耗尽')
  assert.equal(api.quotaTierOfRings([]), 'unknown')
  assert.equal(api.effectiveRemainingPercent(null), null)
  assert.equal(api.quotaTierOfRings([{ remainingPercent: 0, disabled: true }]), 'unknown', '停用的 0 不能算耗尽')
  assert.equal(api.quotaTierOfRings([...pair(72, 88), { remainingPercent: 0, disabled: true }]), 'healthy')
})

test('evaluateRings 的告警等级仍按原阈值；头像六档只看真实剩余额度', () => {
  const settings = api.clientDefaultSettings()
  assert.equal(settings.alerts.default.light, 45)
  assert.equal(settings.alerts.default.warn, 30)
  assert.equal(settings.alerts.default.critical, 10)
  const cases = [
    [100, 'normal', 'healthy'], [70, 'normal', 'healthy'], [69.999, 'normal', 'calm'],
    [45.001, 'normal', 'calm'], [45, 'light', 'calm'], [44.999, 'light', 'strained'],
    [30, 'warn', 'strained'], [30.001, 'light', 'strained'], [25, 'warn', 'strained'],
    [24.999, 'warn', 'exhausted'], [10.001, 'warn', 'exhausted'], [10, 'critical', 'exhausted'],
    [9.999, 'critical', 'critical'], [0.001, 'critical', 'critical'], [0, 'empty', 'depleted'],
    [null, 'unknown', 'unknown'],
  ]
  for (const [p, level, tier] of cases) {
    const ring = { id: 'primary', kind: 'short', remainingPercent: p }
    assert.equal(api.alertLevel(ring, settings.alerts.default), level, `告警等级 p=${p}`)
    const ev = api.evaluateRings([ring], 'codex', settings, '#c4adff')
    assert.equal(ev.worst, level, `evaluateRings.worst p=${p}`)
    assert.equal(ev.mood, tier, `头像档 p=${p}`)
    assert.equal(ev.rings[0].level, level)
    if (p === null) assert.equal(ev.effectivePercent, null)
    else assert.equal(ev.effectivePercent, p)
    if (tier === 'depleted' || tier === 'unknown') assert.equal(ev.haloColor, 'transparent')
  }
})

test('调节告警阈值只改预警环色，不会把 60% 的头像因为阈值变成别的档', () => {
  const base = [
    { id: 'primary', kind: 'short', remainingPercent: 60 },
    { id: 'secondary', kind: 'long', remainingPercent: 80 },
  ]
  const s = api.clientDefaultSettings()
  const normal = api.evaluateRings(base, 'codex', s, '#c4adff')
  assert.equal(normal.worst, 'normal')
  assert.equal(normal.mood, 'calm')
  assert.equal(normal.rings[0].color, '#c4adff')

  s.alerts.codex.primary = { light: 70, warn: 50, critical: 40 }
  const raised = api.evaluateRings(base, 'codex', s, '#c4adff')
  assert.equal(raised.worst, 'light')
  assert.equal(raised.rings[0].color, '#ffc06f')
  assert.equal(raised.mood, 'calm', '头像六档与可配置告警阈值独立')

  s.alerts.default = { light: 0, warn: 0, critical: 0 }
  s.alerts.codex = {}
  const lowered = api.evaluateRings(base, 'codex', s, '#c4adff')
  assert.equal(lowered.worst, 'normal')
  assert.equal(lowered.mood, 'calm')
})

test('Codex / Antigravity / Claude / GLM 四家各六档映射到各自的真实新素材', () => {
  assert.deepEqual(Object.keys(api.CHIBI_ART), providers)
  const seen = new Set()
  for (const provider of providers) {
    assert.deepEqual(Object.keys(api.CHIBI_ART[provider]), states)
    for (const s of states) {
      const src = api.CHIBI_ART[provider][s]
      assert.match(src, /^data:image\/webp;base64,UklGR/, `${provider}/${s} 应为真实 WebP data URI`)
      assert.ok(src.length > 10000)
      assert.ok(!seen.has(src), `${provider}/${s} 应是独立图片`)
      seen.add(src)
      assert.equal(api.artState(s), s)
    }
  }
  assert.equal(seen.size, 24)
  for (const [icon, provider] of Object.entries(icons)) {
    for (const s of states) assert.equal(api.chibiAvatar(icon, s), api.CHIBI_ART[provider][s], `${icon}/${s} → ${provider}`)
  }
})

test('未知数据只降为灰显中性回退，不画成耗尽；DeepSeek 三态保持独立', () => {
  for (const [icon, provider] of Object.entries(icons)) {
    const unknownSrc = api.chibiAvatar(icon, 'unknown')
    assert.equal(unknownSrc, api.CHIBI_ART[provider].calm, '未知数据回退到中性从容图，由 data-mood=unknown 灰显')
    assert.notEqual(unknownSrc, api.CHIBI_ART[provider].depleted)
  }
  assert.equal(api.artState('unknown'), 'calm')
  const price = api.DEEPSEEK_PRICE_ART
  assert.deepEqual(Object.keys(price), ['peak', 'valley', 'neutral'])
  assert.equal(api.chibiAvatar('deepseek', 'healthy'), price.neutral)
  assert.equal(api.deepseekPriceAvatar(true, false), price.peak)
  assert.equal(api.deepseekPriceAvatar(false, false), price.valley)
  assert.equal(api.deepseekPriceAvatar(null, false), price.neutral)
  assert.equal(api.deepseekPriceAvatar(true, true), price.neutral)
  assert.equal(api.deepseekPriceAvatar(false, true), price.neutral)
  assert.equal(api.deepseekPriceAvatar(undefined, false), price.neutral)
  assert.equal(new Set([price.peak, price.valley, price.neutral]).size, 3)
})
