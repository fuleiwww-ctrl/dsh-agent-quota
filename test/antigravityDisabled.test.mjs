// 运行：node --test test/antigravityDisabled.test.mjs
// 上游在周额度耗尽时会停用同组 5 小时窗口，但响应里仍留有旧的 remaining_fraction。
// 这里锁住：停用只按停用解释，不画余量弧、不算健康、不冒充 0%，也不参与预警与恢复提醒。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { extractUsage } from '../lib/adapters/antigravity.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sandbox = { window: { __ModuleLoader__: { load() {} } } }
vm.runInNewContext(fs.readFileSync(path.join(root, 'client.js'), 'utf8'), sandbox, { filename: 'client.js' })
const client = sandbox.window.__AgentQuotaInternals

// 与 2026-12-21 09:10 本机 agy usage --json 的形状一致：裁掉与解析无关的计费字段。
const raw = {
  status: 'SUCCESS',
  command: { name: 'usage', data: { groups: [
    { name: 'Gemini Models', description: 'Models within this group: Gemini Neon, Gemini Carbon', buckets: [
      { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.3336889445781708, reset_time: '2026-12-24T10:42:48Z' },
      { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: '2026-12-21T06:10:07Z' },
    ] },
    { name: 'Claude and GPT models', description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5', buckets: [
      { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0, reset_time: '2026-12-24T11:21:54Z' },
      { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', disabled: true, remaining_fraction: 0.41753217577934265 },
    ] },
  ] } },
}

test('Antigravity：显式停用的 5 小时桶不携带旧余量或恢复时间', () => {
  const parsed = extractUsage(raw)
  assert.ok(parsed)
  assert.deepEqual(parsed.pools.map((p) => p.id), ['self', 'external'])
  const weekly = parsed.rings.find((r) => r.id === 'external-weekly')
  const short = parsed.rings.find((r) => r.id === 'external-5h')
  const selfWeekly = parsed.rings.find((r) => r.id === 'self-weekly')
  assert.equal(weekly.disabled, false)
  assert.equal(weekly.remainingPercent, 0)
  assert.equal(weekly.usedPercent, 100)
  assert.equal(weekly.resetsAt, Date.parse('2026-12-24T11:21:54Z'))
  assert.equal(short.disabled, true)
  assert.equal(short.remainingPercent, null)
  assert.equal(short.usedPercent, null)
  assert.equal(short.resetsAt, null)
  assert.equal(selfWeekly.remainingPercent, 33.37)
  assert.equal(parsed.rings.length, 4, '停用窗口仍保留名称与位置，只不再冒充可用余量')
})

test('Antigravity：停用桶无 remaining_fraction 也可解析；字段类型不合法仍整包拒绝', () => {
  const base = { status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Claude and GPT models', buckets: [{ window: '5h', disabled: true }] }] } } }
  const parsed = extractUsage(base)
  assert.equal(parsed.rings[0].disabled, true)
  assert.equal(parsed.rings[0].remainingPercent, null)
  for (const bad of ['true', 1, null]) {
    const mutated = structuredClone(base)
    mutated.command.data.groups[0].buckets[0].disabled = bad
    assert.equal(extractUsage(mutated), null)
  }
  const enabledMissing = structuredClone(base)
  delete enabledMissing.command.data.groups[0].buckets[0].disabled
  assert.equal(extractUsage(enabledMissing), null)
  const enabledBad = structuredClone(base)
  enabledBad.command.data.groups[0].buckets[0] = { window: 'weekly', remaining_fraction: 1.01 }
  assert.equal(extractUsage(enabledBad), null)
})

test('额度判定：停用窗口不算健康余量、不算预警，也不拖累同组状态', () => {
  const thresholds = { light: 50, warn: 30, critical: 15 }
  const rings = extractUsage(raw).rings.filter((r) => r.pool === 'external').map((r) => ({ ...r, thresholds }))
  const evaluated = client.evaluateRings(rings, 'antigravity', {}, '#63d8ff')
  const weekly = evaluated.rings.find((x) => x.ring.id === 'external-weekly')
  const short = evaluated.rings.find((x) => x.ring.id === 'external-5h')
  assert.equal(weekly.level, 'empty')
  assert.equal(short.level, 'disabled')
  assert.equal(short.color, client.ringColorForLevel('disabled'))
  assert.equal(evaluated.worst, 'empty')
  assert.equal(evaluated.mood, 'depleted')

  // 即使同组还有正常周额度，停用窗口也不应因遗留的 41.75% 被当成健康或正常参与取最差。
  const healthyWeekly = rings.map((r) => r.id === 'external-weekly' ? { ...r, remainingPercent: 80 } : r)
  const mixed = client.evaluateRings(healthyWeekly, 'antigravity', {}, '#63d8ff')
  assert.equal(mixed.worst, 'normal')
  assert.equal(mixed.mood, 'healthy')
  assert.equal(mixed.rings.find((x) => x.ring.id === 'external-5h').level, 'disabled')

  const disabledOnly = rings.find((r) => r.id === 'external-5h')
  const onlyDisabled = client.evaluateRings([{ ...disabledOnly, remainingPercent: 100, thresholds }], 'antigravity', {}, '#63d8ff')
  assert.equal(onlyDisabled.worst, 'unknown')
  assert.equal(onlyDisabled.mood, 'unknown', '没有有效窗口时不能冒充健康或耗尽')
})

test('停用窗口不触发周额度恢复提醒；正常周窗口边界保持不变', () => {
  const now = Date.parse('2026-12-21T01:10:00Z')
  const weekly = { kind: 'long', resetsAt: now + 36 * 3600000 }
  const short = { kind: 'short', resetsAt: now + 5 * 3600000 }
  assert.equal(client.weeklyResetReminder(short, now), null)
  assert.equal(client.weeklyResetReminder(weekly, now).hours, 36)
  assert.equal(client.weeklyResetReminder({ ...weekly, disabled: true }, now), null)
  assert.equal(client.weeklyResetReminders({ id: 'antigravity', state: 'ok', quality: 'live', rings: [{ ...weekly, disabled: true }] }, now).length, 0)
})
