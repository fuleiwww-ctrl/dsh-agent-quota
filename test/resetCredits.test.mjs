// 运行：node test/resetCredits.test.mjs
// 重置卡只做只读的七天内到期提醒：数据白名单、新鲜度边界与纯展示文案。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { normalizeResetCredits, probe } from '../lib/adapters/codex.js'
import { createEngine } from '../lib/engine.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const clientSource = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
const sandbox = { window: { __ModuleLoader__: { load() {} } } }
vm.runInNewContext(clientSource, sandbox, { filename: 'client.js' })
const client = sandbox.window.__AgentQuotaInternals
const now = Date.parse('2026-12-20T17:00:00+08:00')
const hour = 3600000
const day = 24 * hour
const makeChannel = (credits, overrides = {}) => ({
  id: 'codex', enabled: true, state: 'ok', quality: 'live', source: 'live', sampledAt: now,
  resetCredits: { availableCount: 1, credits, observedAt: now },
  ...overrides,
})

test('Codex 重置卡：只保留数量、状态、到期毫秒与观测时间', () => {
  const out = normalizeResetCredits({
    available_count: 2,
    credits: [
      { id: 'opaque-credit-id', status: 'available', reset_type: 'codexRateLimits', granted_at: 100, expires_at: 200, title: 'private title', description: 'private description' },
      { id: 'another-id', status: 'redeeming', expires_at: null },
      { id: 'third', status: 'available', expires_at: 300 },
    ],
  }, 123456)
  assert.deepEqual(out, {
    availableCount: 2,
    credits: [
      { status: 'available', expiresAt: 200000 },
      { status: 'redeeming', expiresAt: null },
      { status: 'available', expiresAt: 300000 },
    ],
    observedAt: 123456,
  })
  assert.ok(!JSON.stringify(out).includes('opaque-credit-id'))
  assert.ok(!JSON.stringify(out).includes('private title'))
  assert.deepEqual(normalizeResetCredits({ availableCount: 1, credits: null }, 9), { availableCount: 1, credits: null, observedAt: 9 })
  assert.equal(normalizeResetCredits(null, 9), null)
  assert.equal(normalizeResetCredits({ availableCount: -1, credits: [] }, 9), null)
  assert.equal(normalizeResetCredits({ availableCount: 1.5, credits: [] }, 9), null)
  assert.deepEqual(normalizeResetCredits({ availableCount: 0 }, 9), { availableCount: 0, credits: null, observedAt: 9 })
  const isoExpiry = '2026-12-26T06:38:19.794005Z'
  assert.deepEqual(normalizeResetCredits({
    available_count: 1,
    credits: [{ id: 'must-not-leak', status: 'available', expires_at: isoExpiry, title: 'must-not-leak' }],
  }, 9), {
    availableCount: 1,
    credits: [{ status: 'available', expiresAt: Date.parse(isoExpiry) }],
    observedAt: 9,
  }, '官方 HTTP 明细的 ISO 到期时间转成毫秒，仍不保留卡 ID 与标题')
})

test('Codex 重置卡：实时探针显式请求详情，任务事件只沿用仍新鲜的旧卡信息', async () => {
  assert.match(fs.readFileSync(path.join(root, 'lib/adapters/codex.js'), 'utf8'), /params:\s*\{\s*excludeResetCreditDetails:\s*false\s*\}/)
  const old = now - 10000
  const prev = { sampledAt: now - 1000, source: 'live', resetCredits: { availableCount: 1, credits: [{ status: 'available', expiresAt: now + 2 * day }], observedAt: old } }
  const local = { channel: 'codex', sampledAt: now - 100, source: 'task-event', rings: [{ id: 'primary', kind: 'short', remainingPercent: 90 }] }
  let liveCalls = 0
  const fresh = await probe({ prev, now, staleAfterMs: 15 * 60000 }, { readLocal: () => local, liveLimits: async () => { liveCalls++; throw new Error('不应实时查询') } })
  assert.equal(liveCalls, 0)
  assert.deepEqual(fresh.data.resetCredits, prev.resetCredits)
  assert.equal(fresh.data.resetCredits.observedAt, old)
  assert.equal(fresh.data.fetchedAt, now)
  const expiredMetadata = { ...prev, resetCredits: { ...prev.resetCredits, observedAt: now - 15 * 60000 - 1 } }
  const oldCarry = await probe({ prev: expiredMetadata, now, staleAfterMs: 15 * 60000 }, { readLocal: () => local, liveLimits: async () => { throw new Error('不应实时查询') } })
  assert.equal(Object.hasOwn(oldCarry.data, 'resetCredits'), false)

  let liveCalls2 = 0
  const liveWithoutDetails = await probe({ prev, now, staleAfterMs: 15 * 60000, forceLive: true }, {
    readLocal: () => local,
    liveLimits: async () => { liveCalls2++; return { ok: true, data: { sampledAt: now, source: 'live', rings: [], resetCredits: { availableCount: 1, credits: null, observedAt: now } } } },
  })
  assert.equal(liveCalls2, 1)
  assert.deepEqual(liveWithoutDetails.data.resetCredits, prev.resetCredits, '实时返回临时缺少明细时沿用仍新鲜的旧明细与旧观测时间')
  const liveZero = await probe({ prev, now, staleAfterMs: 15 * 60000, forceLive: true }, {
    readLocal: () => local,
    liveLimits: async () => ({ ok: true, data: { sampledAt: now, source: 'live', rings: [], resetCredits: { availableCount: 0, credits: null, observedAt: now } } }),
  })
  assert.equal(liveZero.data.resetCredits.availableCount, 0, '新读数明确为 0 张时不沿用旧卡')
  const liveChanged = await probe({ prev, now, staleAfterMs: 15 * 60000, forceLive: true }, {
    readLocal: () => local,
    liveLimits: async () => ({ ok: true, data: { sampledAt: now, source: 'live', rings: [], resetCredits: { availableCount: 2, credits: null, observedAt: now } } }),
  })
  assert.equal(liveChanged.data.resetCredits.availableCount, 2, '新读数数量变化时不沿用旧明细')
  assert.equal(liveChanged.data.resetCredits.credits, null)
})

test('引擎快照与缓存：只透传白名单字段，重启后可恢复，旧缓存不受影响', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-quota-reset-credit-'))
  const observedAt = now - 1000
  const expiresAt = now + 5 * day
  const adapters = { codex: { probe: async () => ({ ok: true, data: {
    sampledAt: observedAt, source: 'live', rings: [{ id: 'primary', label: '5 小时额度', kind: 'short', remainingPercent: 90 }],
    resetCredits: normalizeResetCredits({ availableCount: 1, credits: [{ status: 'available', expiresAt: expiresAt / 1000, id: 'must-not-leak', title: 'must-not-leak', description: 'must-not-leak' }] }, observedAt),
  } }) } }
  try {
    const engine = createEngine({ dataDir: dir, adapters, now: () => now })
    const snap = await engine.refreshNow({ channels: ['codex'] })
    const ch = snap.channels.find((c) => c.id === 'codex')
    assert.deepEqual(ch.resetCredits, { availableCount: 1, credits: [{ status: 'available', expiresAt }], observedAt })
    assert.ok(!JSON.stringify(snap).includes('must-not-leak'))
    const disk = JSON.parse(fs.readFileSync(path.join(dir, 'cache.json'), 'utf8'))
    assert.deepEqual(disk.channels.codex.data.resetCredits, ch.resetCredits)
    const restored = createEngine({ dataDir: dir, adapters }).getSnapshot().channels.find((c) => c.id === 'codex')
    assert.deepEqual(restored.resetCredits, ch.resetCredits)
    engine.stop()
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-quota-reset-legacy-'))
    try {
      fs.copyFileSync(path.join(dir, 'cache.json'), path.join(legacyDir, 'cache.json'))
      const raw = JSON.parse(fs.readFileSync(path.join(legacyDir, 'cache.json'), 'utf8'))
      delete raw.channels.codex.data.resetCredits
      fs.writeFileSync(path.join(legacyDir, 'cache.json'), JSON.stringify(raw))
      assert.equal(Object.hasOwn(createEngine({ dataDir: legacyDir }).getSnapshot().channels.find((c) => c.id === 'codex'), 'resetCredits'), false)
    } finally { fs.rmSync(legacyDir, { recursive: true, force: true }) }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('客户端提醒：只认七天内、可用、未到期且有明细的卡，取最早到期项', () => {
  assert.equal(client.RESET_CREDIT_WINDOW_MS, 7 * day)
  const soon = now + 5 * day + 21 * hour + 30 * 60000
  const hit = client.resetCreditExpiryNotice(makeChannel([{ status: 'available', expiresAt: soon }]), now)
  assert.deepEqual({ ...hit }, { expiresAt: soon, remainingMs: soon - now, expiringCount: 1 })
  assert.equal(client.resetCreditNoticeText(hit), '重置卡 1 张 · 5天21小时后到期')

  const boundary = client.resetCreditExpiryNotice(makeChannel([{ status: 'available', expiresAt: now + 7 * day }]), now)
  assert.equal(boundary.expiresAt, now + 7 * day)
  assert.equal(client.resetCreditExpiryNotice(makeChannel([{ status: 'available', expiresAt: now + 7 * day + 1 }]), now), null)
  assert.equal(client.resetCreditExpiryNotice(makeChannel([{ status: 'available', expiresAt: now }]), now), null)
  assert.equal(client.resetCreditExpiryNotice(makeChannel([{ status: 'available', expiresAt: now - 1 }]), now), null)
  assert.equal(client.resetCreditExpiryNotice(makeChannel([{ status: 'available', expiresAt: null }]), now), null)
  for (const status of ['redeeming', 'redeemed', 'unknown']) {
    assert.equal(client.resetCreditExpiryNotice(makeChannel([{ status, expiresAt: now + day }]), now), null)
  }
  assert.equal(client.resetCreditExpiryNotice(makeChannel(null), now), null)
  assert.equal(client.resetCreditExpiryNotice(makeChannel([]), now), null)
  assert.equal(client.resetCreditExpiryNotice(makeChannel([{ status: 'available', expiresAt: now + day }], { resetCredits: { availableCount: 0, credits: [{ status: 'available', expiresAt: now + day }], observedAt: now } }), now), null)

  const many = client.resetCreditExpiryNotice(makeChannel([
    { status: 'available', expiresAt: now + 6 * day },
    { status: 'available', expiresAt: now + 2 * day + 3 * hour + 15 * 60000 },
    { status: 'redeeming', expiresAt: now + hour },
    { status: 'available', expiresAt: now + 8 * day },
    { status: 'available', expiresAt: null },
  ], { resetCredits: { availableCount: 4, credits: [
    { status: 'available', expiresAt: now + 6 * day },
    { status: 'available', expiresAt: now + 2 * day + 3 * hour + 15 * 60000 },
    { status: 'redeeming', expiresAt: now + hour },
    { status: 'available', expiresAt: now + 8 * day },
    { status: 'available', expiresAt: null },
  ], observedAt: now } }), now)
  assert.deepEqual({ ...many }, { expiresAt: now + 2 * day + 3 * hour + 15 * 60000, remainingMs: 2 * day + 3 * hour + 15 * 60000, expiringCount: 2 })
  assert.equal(client.resetCreditNoticeText(many), '最早到期的重置卡 · 2天3小时后到期')
})

test('客户端提醒：过期快照、未知来源、隐藏渠道与未来异常时间都不显示', () => {
  const valid = [{ status: 'available', expiresAt: now + day }]
  const check = (overrides) => client.resetCreditExpiryNotice(makeChannel(valid, overrides), now)
  assert.ok(check({}))
  assert.ok(check({ source: 'task-event', sampledAt: now, resetCredits: { availableCount: 1, credits: valid, observedAt: now - 60000 } }), '新任务快照可沿用仍新鲜的实时卡信息')
  for (const overrides of [
    { state: 'stale' }, { state: 'error' }, { quality: 'stale' }, { quality: 'pending' }, { enabled: false }, { id: 'glm' },
    { resetCredits: { availableCount: 1, credits: valid, observedAt: now - 15 * 60000 - 1 } },
    { resetCredits: { availableCount: 1, credits: valid, observedAt: now + 5 * 60000 + 1 } },
    { resetCredits: { availableCount: 1, credits: valid, observedAt: null, sampledAt: now - 15 * 60000 - 1 }, sampledAt: now - 15 * 60000 - 1 },
  ]) assert.equal(check(overrides), null)
  assert.ok(check({ resetCredits: { availableCount: 1, credits: valid, observedAt: now - 15 * 60000 } }))
  assert.ok(check({ resetCredits: { availableCount: 1, credits: valid, observedAt: now + 5 * 60000 } }))
  assert.equal(client.resetCreditNoticeText(null), '')
})
