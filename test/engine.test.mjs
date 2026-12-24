// 运行：node test/engine.test.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createEngine, normalizeSettings, resolveThresholds, defaultSettings } from '../lib/engine.js'

const base = os.tmpdir()
const dir = fs.mkdtempSync(path.join(base, 'dsh-agent-quota-test-'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// 离线发现：不读取本机真实凭据、不发网络探测，确保冷却窗口测试不受本机扩展渠道拖慢影响
const noProviders = async () => ({})
const calls = { codex: 0, antigravity: 0, glm: 0 }
let glmShouldFail = false
const data = {
  codex: { ring: { id: 'primary', label: '5 小时额度', kind: 'short', remainingPercent: 96, resetsAt: Date.now() + 3600000 } },
  antigravity: {
    pools: [
      { id: 'self', label: '自家模型', subtitle: 'Gemini', name: 'Gemini Models', models: ['Gemini 4 Neon'], rings: ['self-5h', 'self-weekly'] },
      { id: 'external', label: '外包模型', subtitle: 'Claude · GPT', name: 'Claude and GPT models', models: ['Claude Opus 5.5', 'Claude Sonnet 5.5'], rings: ['external-5h', 'external-weekly'] },
    ],
    rings: [
      { id: 'self-5h', pool: 'self', label: '5 小时额度', kind: 'short', remainingPercent: 92 },
      { id: 'self-weekly', pool: 'self', label: '周额度', kind: 'long', remainingPercent: 96 },
      { id: 'external-5h', pool: 'external', label: '5 小时额度', kind: 'short', remainingPercent: 74 },
      { id: 'external-weekly', pool: 'external', label: '周额度', kind: 'long', remainingPercent: 58 },
    ],
  },
  glm: { ring: { id: 'package', label: 'GLM-5.3 Token 资源包', kind: 'package', remainingPercent: 82.44, remainingTokens: 82437222, totalTokens: 100000000 } },
}
const adapters = {
  codex: { probe: async () => { calls.codex++; await sleep(40); return { ok: true, data: { sampledAt: Date.now(), source: 'live', rings: [data.codex.ring] } } } },
  antigravity: { probe: async () => { calls.antigravity++; await sleep(10); return { ok: true, data: { sampledAt: Date.now(), source: 'live', rings: data.antigravity.rings, pools: data.antigravity.pools } } } },
  glm: { probe: async () => {
    calls.glm++
    await sleep(10)
    if (glmShouldFail === 'throw') throw new Error('boom sk-secret-token')
    if (glmShouldFail) return { ok: false, state: 'error', reason: '模拟网络异常 sk-abcdef123456' }
    return { ok: true, data: { sampledAt: Date.now(), source: 'live', rings: [data.glm.ring] } }
  } },
}
const engine = createEngine({ dataDir: dir, adapters, discoverProviders: noProviders })

// 1. 首次刷新：三渠道正常、顺序正确
const snap = await engine.refreshNow()
assert.deepEqual(snap.channels.map((c) => c.id), ['codex', 'antigravity', 'glm'])
assert.ok(snap.channels.every((c) => c.state === 'ok' && c.quality === 'live'))
assert.equal(snap.channels[0].rings[0].remainingPercent, 96)
assert.deepEqual(defaultSettings().alerts.default, { light: 45, warn: 30, critical: 10 })
assert.deepEqual(snap.channels[2].rings[0].thresholds, { light: 45, warn: 30, critical: 10 })
const antiSnap = snap.channels[1]
assert.equal(antiSnap.rings.length, 4)
assert.deepEqual(antiSnap.pools.map((p) => [p.id, p.rings.length, p.models.length]), [['self', 2, 1], ['external', 2, 2]])
assert.deepEqual(antiSnap.rings.map((r) => [r.pool, r.remainingPercent]), [['self', 92], ['self', 96], ['external', 74], ['external', 58]])
console.log('PASS 首次刷新与顺序')

// 2. 同一渠道并发强制刷新只触发一次探针
const before = calls.codex
const p1 = engine.ensureRefresh('codex', { force: true, manual: false })
const p2 = engine.ensureRefresh('codex', { force: true, manual: false })
assert.equal(p1, p2)
await Promise.all([p1, p2])
assert.equal(calls.codex, before + 1)
console.log('PASS 单飞去重')

// 3. 手动刷新冷却：刚刷新过的渠道不会重复打接口
const beforeCooldown = calls.glm
await engine.refreshNow({ channels: ['glm'] })
assert.equal(calls.glm, beforeCooldown)
console.log('PASS 手动刷新冷却')

// 4. 单渠道异常不影响其他渠道；已有数据保留并标为过期
glmShouldFail = true
const afterFail = await engine.refreshNow({ channels: ['glm', 'codex'], manual: false })
await engine.ensureRefresh('antigravity', { force: true, manual: false })
const glm1 = afterFail.channels.find((c) => c.id === 'glm')
assert.equal(glm1.state, 'stale')
assert.equal(glm1.quality, 'stale')
assert.equal(glm1.rings[0].remainingPercent, 82.44)
assert.ok(glm1.reason.includes('显示最近一次有效值'))
assert.ok(!glm1.reason.includes('sk-abcdef'), '原因必须脱敏')
assert.ok(afterFail.channels.find((c) => c.id === 'codex').state === 'ok')
const good = engine.getSnapshot()
assert.equal(good.channels.find((c) => c.id === 'antigravity').state, 'ok')
console.log('PASS 异常隔离、旧值保留、脱敏')

// 5. 从未成功过的渠道异常 → 明确状态且不伪造数据
const dir2 = fs.mkdtempSync(path.join(base, 'dsh-agent-quota-test2-'))
glmShouldFail = 'throw'
const engine2 = createEngine({ dataDir: dir2, adapters, discoverProviders: noProviders })
const snap2 = await engine2.refreshNow({ channels: ['glm'] })
const glm2 = snap2.channels.find((c) => c.id === 'glm')
assert.equal(glm2.state, 'error'); assert.equal(glm2.rings.length, 0)
assert.ok(glm2.reason.includes('适配器异常')); assert.ok(!glm2.reason.includes('secret'))
console.log('PASS 无历史数据的异常渠道')

// 6. 不同渠道/周期阈值独立 + 数值收敛
const s = normalizeSettings({
  enabled: { codex: true, glm: false },
  order: ['glm', 'codex', 'bogus'],
  refreshSec: 1, codexReservePercent: 150,
  alerts: { default: { light: 25, warn: 12, critical: 4 }, codex: { primary: { light: 40, warn: 20, critical: 8 }, secondary: { light: 15, warn: 9, critical: 3 } }, antigravity: { 'self-weekly': { light: 20, warn: 10, critical: 2 }, 'external-5h': { light: 50, warn: 35, critical: 10 } } },
})
assert.deepEqual(s.order, ['glm', 'codex', 'antigravity'])
assert.equal(s.enabled.glm, false); assert.equal(s.enabled.antigravity, true)
assert.equal(s.refreshSec, 60); assert.equal(s.codexReservePercent, 100)
assert.deepEqual(resolveThresholds(s, 'codex', 'primary'), { light: 40, warn: 20, critical: 8 })
assert.deepEqual(resolveThresholds(s, 'codex', 'secondary'), { light: 15, warn: 9, critical: 3 })
assert.deepEqual(resolveThresholds(s, 'glm', 'package'), { light: 25, warn: 12, critical: 4 })
assert.deepEqual(resolveThresholds(s, 'antigravity', 'self-weekly'), { light: 20, warn: 10, critical: 2 })
assert.deepEqual(resolveThresholds(s, 'antigravity', 'external-5h'), { light: 50, warn: 35, critical: 10 })
assert.deepEqual(resolveThresholds(s, 'antigravity', 'external-weekly'), { light: 25, warn: 12, critical: 4 })
engine.updateSettings({ settings: s })
assert.equal(engine.settings.enabled.glm, false)
assert.equal(engine.settings.alerts.codex.primary.light, 40)
assert.equal(engine.getSnapshot().channels.find((c) => c.id === 'antigravity').rings.find((r) => r.id === 'self-weekly').thresholds.light, 20)
// 阈值顺序错乱时自动降序重排：轻度 ≥ 明显 ≥ 严重
const reordered = normalizeSettings({ alerts: { default: { light: 5, warn: 30, critical: 15 } } }, defaultSettings())
assert.deepEqual(reordered.alerts.default, { light: 30, warn: 15, critical: 5 })
console.log('PASS 阈值独立配置与收敛')

// 7. 缓存跨重启可恢复
const engine3 = createEngine({ dataDir: dir, discoverProviders: noProviders })
const restored = engine3.getSnapshot()
assert.equal(restored.channels.find((c) => c.id === 'codex').rings[0].remainingPercent, 96)
engine3.stop()
console.log('PASS 缓存重新加载')

engine.stop(); engine2.stop()
fs.rmSync(dir, { recursive: true, force: true })
fs.rmSync(dir2, { recursive: true, force: true })
console.log('ALL PASS')
