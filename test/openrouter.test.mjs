// OpenRouter 只读服务单元测试：假 fetch 模拟 credits / generation / endpoints，不访问外网，不读真实凭据。
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createGenerationTracker, createOpenRouterService } from '../lib/openrouter.js'

let passed = 0
const check = (cond, label) => { assert.ok(cond, label); passed++; console.log('PASS ' + label) }

const KEY = 'sk-or-TEST-SECRET-DO-NOT-LEAK'
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function makeClock() { let t = 1_000_000; return { now: () => t, advance: (ms) => { t += ms } } }

function assistantEvent(responseId, provider = 'openrouter', model = 'deepseek/deepseek-v4.1-flash-20261214') {
  return {
    type: 'assistant/message', time: 1_000_000,
    data: { message: { source: { provider, model, replayState: { response: { responseId } } } } },
  }
}

function makeTracker() { return createGenerationTracker({ sessionsDir: 'D:\\deepseek-temp-nonexistent-sessions' }) }

// ---------- 1. 账户余额：remaining = total_credits - total_usage ----------
{
  const clock = makeClock()
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), auth: init.headers.Authorization })
    if (String(url).endsWith('/credits')) return json(200, { data: { total_credits: 30, total_usage: 1.234 } })
    return json(404, { error: { message: 'not found' } })
  }
  const svc = createOpenRouterService({ tracker: makeTracker(), readKey: () => KEY, fetchImpl, now: clock.now })
  const s = await svc.getState('s1', 'deepseek/deepseek-v4.1-flash-1214')
  check(s.ok === true && s.balance && s.balance.currency === 'USD' && Math.abs(s.balance.remaining - 28.766) < 1e-9, '余额等于总额度减已用额度，美元口径')
  check(s.providerStatus === 'pending' && s.provider === null && s.discount === null, '没有生成记录时提供方为等待态，不猜名字不猜折扣')
  check(calls.length === 1 && calls[0].auth === 'Bearer ' + KEY, '只带密钥请求官方 credits，生成的响应不含密钥')
  check(!JSON.stringify(s).includes(KEY) && !JSON.stringify(s).includes('sk-or-'), '展示状态绝不回传密钥')
}

// ---------- 2. 实际提供方与当前折扣（同提供方多端点：取最高并标 mixed） ----------
{
  const clock = makeClock()
  const tracker = makeTracker()
  const fetchImpl = async (url) => {
    const u = String(url)
    if (u.endsWith('/credits')) return json(200, { data: { total_credits: 30, total_usage: 2 } })
    if (u.includes('/generation?id=')) {
      return json(200, { data: { provider_name: 'StepFun', model: 'deepseek/deepseek-v4.1-flash-20261214', total_cost: 0.002 } })
    }
    if (u.endsWith('/models/deepseek/deepseek-v4.1-flash-20261214/endpoints')) {
      return json(200, { data: { endpoints: [
        { name: 'StepFun | deepseek/deepseek-v4.1-flash-20261214', provider_name: 'StepFun', pricing: { prompt: '0.075', discount: 0.75 } },
        { name: 'StepFun backup', provider_name: 'StepFun', pricing: { prompt: '0.3', discount: 0 } },
        { name: 'Morph | deepseek/deepseek-v4.1-flash-20261214', provider_name: 'Morph', pricing: { prompt: '0.27', discount: 0 } },
      ] } })
    }
    return json(404, { error: { message: 'not found' } })
  }
  tracker.onSessionEvent({ id: 's2' }, assistantEvent('gen-abc-123'))
  const svc = createOpenRouterService({ tracker, readKey: () => KEY, fetchImpl, now: clock.now })
  const s = await svc.getState('s2', 'deepseek/deepseek-v4.1-flash-1214')
  check(s.providerStatus === 'ok' && s.provider.name === 'StepFun' && s.provider.responseId === 'gen-abc-123', '用最近一条回复的生成编号查到实际提供方与日期后缀模型名')
  check(s.discountStatus === 'ok' && s.discount.ratio === 0.75 && s.discount.mixed === true && s.discount.distinct.length === 2, '按提供方匹配端点折扣：多端点不一致时取最高并标 mixed')
  check(Math.abs(s.balance.remaining - 28) < 1e-9, '余额与提供方查询并行完成')
}

// ---------- 3. 无折扣 / 无该提供方端点 / 接口失败 ----------
{
  const clock = makeClock()
  const tracker = makeTracker()
  let epMode = 'nodiscount'
  const fetchImpl = async (url) => {
    const u = String(url)
    if (u.endsWith('/credits')) return json(200, { data: { total_credits: 30, total_usage: 2 } })
    if (u.includes('/generation?id=')) return json(200, { data: { provider_name: 'Morph', model: 'deepseek/deepseek-v4.1-flash-20261214' } })
    if (u.includes('/endpoints')) {
      if (epMode === 'fail') return json(503, { error: { message: 'unavailable' } })
      if (epMode === 'nodiscount') return json(200, { data: { endpoints: [{ name: 'Morph', provider_name: 'morph', pricing: { prompt: '0.27', discount: 0 } }] } })
      if (epMode === 'zero') return json(200, { data: { endpoints: [{ name: 'Morph', provider_name: 'Morph', pricing: { prompt: '0.27' } }] } })
      return json(200, { data: { endpoints: [{ name: 'Other', provider_name: 'Anyscale', pricing: { discount: 0.7 } }] } })
    }
    return json(404, { error: { message: 'not found' } })
  }
  tracker.onSessionEvent({ id: 's3' }, assistantEvent('gen-def-456'))
  const svc = createOpenRouterService({ tracker, readKey: () => KEY, fetchImpl, now: clock.now })
  const a = await svc.getState('s3')
  check(a.discountStatus === 'ok' && a.discount.ratio === 0, '提供方名大小写不敏感匹配，折扣 0 就是无折扣')
  epMode = 'fail'; clock.advance(40000)
  const d = await svc.getState('s3')
  check(d.discountStatus === 'ok' && d.discount && d.discount.ratio === 0 && d.discount.stale === true && d.discountError === 'http_503', '端点接口失败时保留上次折扣并标旧值与错误，不冒充实时')
  epMode = 'zero'; clock.advance(40000)
  const b = await svc.getState('s3')
  check(b.discountStatus === 'unknown' && b.discount === null, '端点未给 discount 字段时折扣标未知，不冒充无折扣')
  epMode = 'missing'; clock.advance(40000)
  const c = await svc.getState('s3')
  check(c.discountStatus === 'unknown' && c.discount === null, '端点列表没有该提供方时折扣标未知')
}

// ---------- 4. generation 404 是「还没落库」，短暂等待后可重试成功 ----------
{
  const clock = makeClock()
  const tracker = makeTracker()
  let genCalls = 0
  const fetchImpl = async (url) => {
    const u = String(url)
    if (u.endsWith('/credits')) return json(200, { data: { total_credits: 30, total_usage: 2 } })
    if (u.includes('/generation?id=')) {
      genCalls++
      if (genCalls === 1) return json(404, { error: { message: 'Generation not found' } })
      return json(200, { data: { provider_name: 'Anyscale', model: 'deepseek/deepseek-v4.1-flash-20261214' } })
    }
    if (u.includes('/endpoints')) return json(200, { data: { endpoints: [{ name: 'Anyscale', provider_name: 'Anyscale', pricing: { discount: 0.7 } }] } })
    return json(404, { error: { message: 'not found' } })
  }
  tracker.onSessionEvent({ id: 's4' }, assistantEvent('gen-ghi-789'))
  const svc = createOpenRouterService({ tracker, readKey: () => KEY, fetchImpl, now: clock.now })
  const first = await svc.getState('s4')
  check(first.providerStatus === 'pending' && genCalls === 1, '首次查询 generation 404 时标等待态')
  const cached = await svc.getState('s4')
  check(cached.providerStatus === 'pending' && genCalls === 1, '短暂等待期内复用结果，不刷接口')
  clock.advance(5000)
  const third = await svc.getState('s4')
  check(third.providerStatus === 'ok' && third.provider.name === 'Anyscale' && third.discount.ratio === 0.7, '等待期过后重试成功，拿到实际提供方和折扣')
}

// ---------- 5. 失败降级与缓存 ----------
{
  const clock = makeClock()
  let creditsOk = true
  const tracker = makeTracker()
  tracker.onSessionEvent({ id: 's5' }, assistantEvent('gen-jkl-000'))
  const fetchImpl = async (url) => {
    const u = String(url)
    if (u.endsWith('/credits')) {
      if (!creditsOk) throw new Error('timeout')
      return json(200, { data: { total_credits: 30, total_usage: 1.5 } })
    }
    if (u.includes('/generation?id=')) return json(200, { data: { provider_name: 'Crusoe', model: 'deepseek/deepseek-v4.1-flash-20261214' } })
    if (u.includes('/endpoints')) return json(200, { data: { endpoints: [] } })
    return json(404, { error: { message: 'not found' } })
  }
  const svc = createOpenRouterService({ tracker, readKey: () => KEY, fetchImpl, now: clock.now })
  const ok1 = await svc.getState('s5')
  check(ok1.balance.remaining === 28.5 && ok1.balance.stale === false, '首次成功余额不标旧值')
  creditsOk = false; clock.advance(20000)
  const down = await svc.getState('s5')
  check(down.balance && down.balance.remaining === 28.5 && down.balance.stale === true && down.balanceError === 'network_error', '余额接口失败时保留上次数值并明确标旧值，不冒充实时')
}

// ---------- 6. 无密钥 ----------
{
  const svc = createOpenRouterService({ tracker: makeTracker(), readKey: () => null, fetchImpl: async () => { throw new Error('should not fetch') } })
  const s = await svc.getState('s1')
  check(s.ok === false && s.error === 'no_key', '没有密钥时直接报缺密钥，不发请求也不编数字')
}

// ---------- 7. 新回复 pending 时沿用上次确认提供方（stale/fromPrevious），恢复后立即切新值 ----------
{
  const clock = makeClock()
  const tracker = makeTracker()
  const OLD = 'gen-old-a-001'
  const NEW = 'gen-new-a-002'
  const MODEL = 'deepseek/deepseek-v4.1-flash-20261214'
  let newReady = false
  const fetchImpl = async (url) => {
    const u = String(url)
    if (u.endsWith('/credits')) return json(200, { data: { total_credits: 30, total_usage: 2 } })
    if (u.includes('/generation?id=')) {
      if (u.includes(OLD)) return json(200, { data: { provider_name: 'Anyscale', model: MODEL } })
      if (u.includes(NEW)) {
        if (!newReady) return json(404, { error: { message: 'Generation not found' } })
        return json(200, { data: { provider_name: 'Morph', model: MODEL, created_at: '2026-12-24T00:00:01Z' } })
      }
      return json(404, { error: { message: 'not found' } })
    }
    if (u.includes('/endpoints')) return json(200, { data: { endpoints: [
      { name: 'Anyscale', provider_name: 'Anyscale', pricing: { discount: 0.7 } },
      { name: 'Morph', provider_name: 'Morph', pricing: { discount: 0.4 } },
    ] } })
    return json(404, { error: { message: 'not found' } })
  }
  tracker.onSessionEvent({ id: 'sa' }, assistantEvent(OLD, 'openrouter', MODEL))
  const svc = createOpenRouterService({ tracker, readKey: () => KEY, fetchImpl, now: clock.now })
  const prevOk = await svc.getState('sa', MODEL)
  check(prevOk.providerStatus === 'ok' && prevOk.provider.name === 'Anyscale' && prevOk.discount.ratio === 0.7 && !prevOk.provider.stale && !prevOk.provider.fromPrevious, '上一条回复确认 Anyscale 提供方与折扣')
  clock.advance(1000)
  tracker.onSessionEvent({ id: 'sa' }, assistantEvent(NEW, 'openrouter', MODEL))
  const pending = await svc.getState('sa', MODEL)
  check(pending.providerStatus === 'pending' && pending.responseId === NEW && pending.provider.name === 'Anyscale' && pending.provider.responseId === OLD && pending.provider.stale === true && pending.provider.fromPrevious === true && pending.providerStale === true, '新回复 404 待确认时保留上次确认提供方并标 stale/fromPrevious')
  check(pending.discount.ratio === 0.7 && pending.discount.stale === true && pending.discountStatus === 'ok', '新回复待确认时保留上次确认折扣并标旧值')
  newReady = true
  clock.advance(5000)
  const fresh = await svc.getState('sa', MODEL)
  check(fresh.providerStatus === 'ok' && fresh.provider.name === 'Morph' && fresh.provider.responseId === NEW && !fresh.provider.stale && !fresh.provider.fromPrevious && !fresh.providerStale, '新 generation 可查后立即切到最新提供方，不带旧值标记')
  check(fresh.discount.ratio === 0.4 && !fresh.discount.stale && fresh.discountStatus === 'ok', '新 generation 成功后折扣也切为最新提供方折扣')
}

// ---------- 8. 成功缓存过期后重查失败：报 error 但保留上次确认提供方/折扣 ----------
{
  const clock = makeClock()
  const tracker = makeTracker()
  const GID = 'gen-cached-b-001'
  const MODEL = 'deepseek/deepseek-v4.1-flash-20261214'
  let genMode = 'ok'
  const fetchImpl = async (url) => {
    const u = String(url)
    if (u.endsWith('/credits')) return json(200, { data: { total_credits: 30, total_usage: 2 } })
    if (u.includes('/generation?id=')) {
      if (genMode === 'ok') return json(200, { data: { provider_name: 'Crusoe', model: MODEL } })
      if (genMode === '503') return json(503, { error: { message: 'unavailable' } })
      throw new Error('timeout')
    }
    if (u.includes('/endpoints')) return json(200, { data: { endpoints: [{ name: 'Crusoe', provider_name: 'Crusoe', pricing: { discount: 0.3 } }] } })
    return json(404, { error: { message: 'not found' } })
  }
  tracker.onSessionEvent({ id: 'sb' }, assistantEvent(GID, 'openrouter', MODEL))
  const svc = createOpenRouterService({ tracker, readKey: () => KEY, fetchImpl, now: clock.now })
  const first = await svc.getState('sb', MODEL)
  check(first.providerStatus === 'ok' && first.provider.name === 'Crusoe' && first.discount.ratio === 0.3, '首次成功确认 Crusoe 提供方与折扣')
  genMode = '503'
  clock.advance(600001)
  const expired503 = await svc.getState('sb', MODEL)
  check(expired503.providerStatus === 'error' && !!expired503.providerError && expired503.responseId === GID && expired503.provider.name === 'Crusoe' && expired503.provider.stale === true && expired503.provider.fromPrevious === true && expired503.providerStale === true, '成功缓存过期后 503 报 error 且不回退成未知，保留上次提供方并标旧值')
  check(expired503.discount.ratio === 0.3 && expired503.discount.stale === true && expired503.discountStatus === 'ok', '503 时保留上次折扣并标旧值')
  genMode = 'timeout'
  clock.advance(16000)
  const expiredTimeout = await svc.getState('sb', MODEL)
  check(expiredTimeout.providerStatus === 'error' && expiredTimeout.providerError === 'network_error' && expiredTimeout.provider.name === 'Crusoe' && expiredTimeout.provider.stale === true && expiredTimeout.discount.ratio === 0.3 && expiredTimeout.discount.stale === true, '成功缓存过期后超时同样报 error 并保留上次提供方/折扣')
}

// ---------- 9. 回填已有会话日志：带 previousResponseIds，最新 404 时按旧 id 降级 ----------
{
  const clock = makeClock()
  const MODEL = 'deepseek/deepseek-v4.1-flash-20261214'
  const OLD = 'gen-old-c-001'
  const NEW = 'gen-new-c-002'
  const SESSION = 's-backfill-c'
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-openrouter-test-'))
  try {
    const sessionsRoot = path.join(tmp, 'sessions')
    const dir = path.join(sessionsRoot, 'workspace-a', SESSION)
    await fs.mkdir(dir, { recursive: true })
    const logLines = [
      { type: 'assistant/message', time: 1000, data: { message: { source: { provider: 'openrouter', model: MODEL, replayState: { response: { responseId: OLD } } } } } },
      { type: 'assistant/message', time: 1500, data: { message: { source: { provider: 'openrouter', model: MODEL, replayState: { response: { responseId: OLD } } } } } },
      { type: 'assistant/message', time: 2000, data: { message: { source: { provider: 'openrouter', model: MODEL, replayState: { response: { responseId: NEW } } } } } },
    ]
    await fs.writeFile(path.join(dir, 'session.v4.jsonl'), logLines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8')
    let newReady = false
    const fetchImpl = async (url) => {
      const u = String(url)
      if (u.endsWith('/credits')) return json(200, { data: { total_credits: 30, total_usage: 2 } })
      if (u.includes('/generation?id=')) {
        if (u.includes(NEW)) {
          if (!newReady) return json(404, { error: { message: 'Generation not found' } })
          return json(200, { data: { provider_name: 'Morph', model: MODEL } })
        }
        if (u.includes(OLD)) return json(200, { data: { provider_name: 'Anyscale', model: MODEL } })
        return json(404, { error: { message: 'not found' } })
      }
      if (u.includes('/endpoints')) return json(200, { data: { endpoints: [
        { name: 'Anyscale', provider_name: 'Anyscale', pricing: { discount: 0.7 } },
        { name: 'Morph', provider_name: 'Morph', pricing: { discount: 0.4 } },
      ] } })
      return json(404, { error: { message: 'not found' } })
    }
    const tracker = createGenerationTracker({ sessionsDir: sessionsRoot })
    const svc = createOpenRouterService({ tracker, readKey: () => KEY, fetchImpl, now: clock.now })
    const first = await svc.getState(SESSION, MODEL)
    const rec = tracker.get(SESSION)
    check(!!rec && rec.responseId === NEW && Array.isArray(rec.previousResponseIds) && rec.previousResponseIds.length === 1 && rec.previousResponseIds[0] === OLD && rec.source === 'session-log' && rec.model === MODEL && typeof rec.at === 'number', '回填日志得到最新与更早的 responseId，previousResponseIds 最新在前且去重')
    check(first.providerStatus === 'pending' && first.responseId === NEW && first.provider.name === 'Anyscale' && first.provider.responseId === OLD && first.provider.stale === true && first.provider.fromPrevious === true && first.providerStale === true, '回填后最新 id 仍 404 时用 previousResponseIds 查旧 id 并标 stale/fromPrevious')
    check(first.discount.ratio === 0.7 && first.discount.stale === true && first.discountStatus === 'ok', '从 previousResponseIds 降级时复用提供方与折扣计算')
    newReady = true
    clock.advance(5000)
    const fresh = await svc.getState(SESSION, MODEL)
    check(fresh.providerStatus === 'ok' && fresh.provider.name === 'Morph' && fresh.provider.responseId === NEW && !fresh.provider.stale && !fresh.provider.fromPrevious && !fresh.providerStale && fresh.discount.ratio === 0.4 && !fresh.discount.stale, '回填会话的最新 generation 可用后切到新提供方与新折扣')
    const memTracker = createGenerationTracker({ sessionsDir: sessionsRoot })
    for (let i = 0; i < 8; i++) memTracker.onSessionEvent({ id: 's-mem' }, assistantEvent('gen-mem-' + i))
    const memRec = memTracker.get('s-mem')
    check(memRec.responseId === 'gen-mem-7' && memRec.previousResponseIds.length === 5 && memRec.previousResponseIds.join(',') === 'gen-mem-6,gen-mem-5,gen-mem-4,gen-mem-3,gen-mem-2', '实时事件只保留最近 5 条旧 responseId，最新在前')
    memTracker.onSessionEvent({ id: 's-mem' }, assistantEvent('gen-mem-7'))
    check(memTracker.get('s-mem').previousResponseIds.length === 5 && memTracker.get('s-mem').previousResponseIds[0] === 'gen-mem-6', '同一 responseId 重复事件不改变历史')
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
}

// ---------- 10. 无任何确认历史的首个 pending/error 仍不猜提供方与折扣 ----------
{
  const clock = makeClock()
  const tracker = makeTracker()
  const GID = 'gen-first-d-001'
  let mode = 'pending'
  const fetchImpl = async (url) => {
    const u = String(url)
    if (u.endsWith('/credits')) return json(200, { data: { total_credits: 30, total_usage: 2 } })
    if (u.includes('/generation?id=')) {
      if (mode === 'pending') return json(404, { error: { message: 'Generation not found' } })
      return json(503, { error: { message: 'unavailable' } })
    }
    return json(404, { error: { message: 'not found' } })
  }
  tracker.onSessionEvent({ id: 'sd' }, assistantEvent(GID))
  const svc = createOpenRouterService({ tracker, readKey: () => KEY, fetchImpl, now: clock.now })
  const firstPending = await svc.getState('sd')
  check(firstPending.providerStatus === 'pending' && firstPending.responseId === GID && firstPending.provider === null && firstPending.discount === null && !firstPending.providerStale && firstPending.discountStatus === 'pending', '无确认历史的首次 pending 仍为 provider/discount null')
  mode = '503'
  clock.advance(5000)
  const firstError = await svc.getState('sd')
  check(firstError.providerStatus === 'error' && firstError.providerError === 'http_503' && firstError.provider === null && firstError.discount === null && !firstError.providerStale && firstError.discountStatus === 'unknown', '无确认历史的首次 503 仍不猜提供方与折扣')
}

console.log('ALL PASS ' + passed + ' checks')
