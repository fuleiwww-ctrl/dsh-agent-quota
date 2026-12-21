// 调度准入的按需刷新：只刷新目标渠道，近期已取过的样本复用，不把失败伪装成新样本。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEngine } from '../lib/engine.js'

test('调度刷新：只刷目标渠道、在时限内复用，超过时限重新探针', async () => {
  let clock = Date.parse('2026-12-19T02:00:00+08:00')
  const calls = { codex: 0, antigravity: 0, glm: 0 }
  let fail = false
  const ring = (kind, used) => ({ id: kind, kind, usedPercent: used, resetsAt: clock + 3600e3 })
  const adapters = {
    codex: { probe: async () => { calls.codex++; return { ok: true, data: { sampledAt: clock, rings: [ring('short', 10), ring('long', 20)] } } } },
    antigravity: { probe: async () => {
      calls.antigravity++
      if (fail) return { ok: false, state: 'error', reason: '模拟探针失败' }
      return { ok: true, data: { sampledAt: clock, rings: [{ ...ring('short', 11), pool: 'self' }, { ...ring('long', 22), pool: 'self' }], pools: [{ id: 'self', rings: ['short', 'long'] }] } }
    } },
    glm: { probe: async () => { calls.glm++; return { ok: true, data: { sampledAt: clock, rings: [ring('package', 30)] } } } },
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-quota-dispatch-'))
  const engine = createEngine({ dataDir: dir, adapters, now: () => clock })

  let snap = await engine.refreshForDispatch({ channels: ['antigravity'], maxAgeMs: 15000 })
  assert.deepEqual(calls, { codex: 0, antigravity: 1, glm: 0 })
  const first = snap.channels.find((c) => c.id === 'antigravity')
  assert.equal(first.state, 'ok')
  assert.equal(first.sampledAt, clock)

  clock += 14999
  snap = await engine.refreshForDispatch({ channels: ['antigravity'], maxAgeMs: 15000 })
  assert.equal(calls.antigravity, 1, '未超过时限应复用最近快照')
  assert.equal(snap.channels.find((c) => c.id === 'antigravity').sampledAt, first.sampledAt)

  clock += 1
  await engine.refreshForDispatch({ channels: ['antigravity'], maxAgeMs: 15000 })
  assert.equal(calls.antigravity, 2, '达到时限应重新采样')
  assert.equal(calls.codex, 0)
  assert.equal(calls.glm, 0)

  const beforeFail = clock
  fail = true
  clock += 15000
  snap = await engine.refreshForDispatch({ channels: ['antigravity'], maxAgeMs: 15000 })
  assert.equal(calls.antigravity, 3)
  const failed = snap.channels.find((c) => c.id === 'antigravity')
  assert.ok(failed.sampledAt <= beforeFail, '探针失败后保留的是旧样本时间，不能冒充新采样')
  assert.notEqual(failed.quality, 'live')
})

test('调度刷新：禁用渠道不探针，未知或空名单无副作用', async () => {
  let clock = Date.parse('2026-12-19T02:00:00+08:00')
  const calls = []
  const adapters = Object.fromEntries(['codex', 'antigravity', 'glm'].map((id) => [id, { probe: async () => {
    calls.push(id)
    return { ok: true, data: { sampledAt: clock, rings: [] } }
  } }]))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-quota-dispatch-off-'))
  const engine = createEngine({ dataDir: dir, adapters, now: () => clock, settings: { enabled: { antigravity: false } } })
  await engine.refreshForDispatch({ channels: ['antigravity', 'bogus'], maxAgeMs: 15000 })
  await engine.refreshForDispatch({ channels: [], maxAgeMs: 15000 })
  await engine.refreshForDispatch()
  assert.deepEqual(calls, [])
})

test('P2-3 调度刷新：重读缓存时看的 sampling 时间，旧的 Codex 任务事件不因 fetchedAt 变新而冒充新鲜', async () => {
  const base = Date.parse('2026-12-19T02:00:00+08:00')
  let clock = base, calls = 0
  const ring = (kind, used) => ({ id: kind, kind, usedPercent: used, resetsAt: base + 3600e3 })
  const adapters = {
    codex: { probe: async () => {
      calls++
      // 第一次模拟只拿到 30 秒前写入的 task-event；它虽在界面可接受期限内，却已超过派单的 15 秒鲜度。
      const sampledAt = calls === 1 ? base - 30000 : clock
      return { ok: true, data: { sampledAt, source: calls === 1 ? 'task-event' : 'live', rings: [ring('short', 10), ring('long', 20)] } }
    } },
    antigravity: { probe: async () => { throw new Error('不应触及') } },
    glm: { probe: async () => { throw new Error('不应触及') } },
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-quota-sampled-age-'))
  const engine = createEngine({ dataDir: dir, adapters, now: () => clock })
  let snap = await engine.refreshForDispatch({ channels: ['codex'], maxAgeMs: 15000 })
  assert.equal(calls, 1)
  assert.equal(snap.channels.find((c) => c.id === 'codex').sampledAt, base - 30000)
  // 同一时刻再次请求：本机 fetchedAt 是刚才，但样本已 30 秒旧，必须再取，不能复用旧事件。
  snap = await engine.refreshForDispatch({ channels: ['codex'], maxAgeMs: 15000 })
  assert.equal(calls, 2)
  assert.equal(snap.channels.find((c) => c.id === 'codex').sampledAt, clock)
  assert.equal(snap.channels.find((c) => c.id === 'codex').source, 'live')
  clock += 10000
  await engine.refreshForDispatch({ channels: ['codex'], maxAgeMs: 15000 })
  assert.equal(calls, 2, '真正的新样本在 15 秒内仍可复用')
})

test('手动结账强制刷新：刚采到的新鲜样本也重新探测，且仍只触及指定渠道', async () => {
  let clock = Date.parse('2026-12-19T06:00:00+08:00')
  const calls = { codex: 0, antigravity: 0, glm: 0 }
  const adapters = Object.fromEntries(Object.keys(calls).map((id) => [id, { probe: async () => {
    calls[id]++
    const sampleAt = clock
    const ring = (kind, used) => ({ id: kind, kind, usedPercent: used, resetsAt: sampleAt + 3600e3 })
    const data = id === 'antigravity'
      ? { sampledAt: sampleAt, rings: [{ ...ring('short', 12), pool: 'self' }, { ...ring('long', 34), pool: 'self' }], pools: [{ id: 'self', rings: ['short', 'long'] }] }
      : id === 'codex'
        ? { sampledAt: sampleAt, rings: [ring('short', 10), ring('long', 20)] }
        : { sampledAt: sampleAt, rings: [ring('package', 30)] }
    return { ok: true, data }
  } }]))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-quota-force-refresh-'))
  const engine = createEngine({ dataDir: dir, adapters, now: () => clock })
  await engine.refreshForDispatch({ channels: ['antigravity'], maxAgeMs: 15000 })
  const first = await engine.refreshForDispatch({ channels: ['antigravity'], maxAgeMs: 15000 })
  assert.equal(calls.antigravity, 1, '普通调度读取命中 15 秒缓存')
  assert.equal(first.channels.find((c) => c.id === 'antigravity').sampledAt, clock)
  clock += 1000
  const forced = await engine.refreshForDispatch({ channels: ['antigravity'], maxAgeMs: 15000, force: true })
  assert.equal(calls.antigravity, 2, '手动结账要求结束后重新采样，不拿任务结束前缓存')
  assert.equal(calls.codex, 0)
  assert.equal(calls.glm, 0)
  assert.equal(forced.channels.find((c) => c.id === 'antigravity').sampledAt, clock)
})
