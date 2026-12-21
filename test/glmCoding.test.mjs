// GLM Coding Plan（BigModel）订阅配额适配器测试。全部使用离线夹具，不访问真实账户。
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseGlmCodingQuota, probe } from '../lib/adapters/glm.js'

const NOW = 1797870000000
const RESET_5H = 1797871919055
const RESET_WEEK = 1798458599983
const liveLike = {
  code: 200,
  msg: '操作成功',
  data: {
    limits: [
      { type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 2000, currentValue: 6, remaining: 1993, percentage: 1, nextResetTime: RESET_5H },
      { type: 'CREDIT_LIMIT', unit: 6, number: 1, usage: 10000, currentValue: 6, remaining: 9993, percentage: 1, nextResetTime: RESET_WEEK },
    ],
    level: 'lite',
  },
  success: true,
}
const okJson = (body) => ({ status: 200, ok: true, json: async () => body })

test('解析 Coding Plan Lite：CREDIT_LIMIT 的 5h 与周窗口、Credits 与重置时间', () => {
  const out = parseGlmCodingQuota(liveLike)
  assert.equal(out.planLevel, 'lite')
  assert.equal(out.planLabel, 'Coding Plan Lite')
  assert.equal(out.rings.length, 2)
  const [short, week] = out.rings
  assert.equal(short.id, 'coding-5h')
  assert.equal(short.kind, 'short')
  assert.equal(short.label, 'Coding Plan Lite · 5 小时额度')
  assert.equal(short.unit, 'credits')
  assert.equal(short.remainingAmount, 1993)
  assert.equal(short.totalAmount, 2000)
  assert.equal(short.usedAmount, 7)
  assert.equal(short.remainingPercent, 99.65)
  assert.equal(short.usedPercent, 0.35)
  assert.equal(short.percentBasis, 'official')
  assert.equal(short.resetsAt, RESET_5H)
  assert.equal(week.id, 'coding-weekly')
  assert.equal(week.kind, 'long')
  assert.equal(week.label, 'Coding Plan Lite · 周额度')
  assert.equal(week.remainingAmount, 9993)
  assert.equal(week.totalAmount, 10000)
  assert.equal(week.remainingPercent, 99.93)
  assert.equal(week.resetsAt, RESET_WEEK)
})

test('解析容错：缺 remaining 时用 currentValue/percentage；0 额不当未知；TOKENS_LIMIT 用 token 字段', () => {
  const out = parseGlmCodingQuota({ code: 200, data: { level: 'PRO', limits: [
    { type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 100, currentValue: 40, nextResetTime: RESET_5H },
    { type: 'TOKENS_LIMIT', unit: 6, number: 1, usage: 1000, percentage: 25, nextResetTime: RESET_WEEK },
    { type: 'CREDIT_LIMIT', unit: 6, number: 1, usage: 10000, remaining: 0, nextResetTime: RESET_WEEK },
    { type: 'TIME_LIMIT', usage: 100, remaining: 90 },
    { type: 'CREDIT_LIMIT', unit: 3, usage: 0, remaining: 0 },
  ] } })
  assert.equal(out.planLabel, 'Coding Plan Pro')
  assert.equal(out.rings.length, 3)
  const fiveH = out.rings.find((r) => r.id === 'coding-5h')
  assert.equal(fiveH.remainingAmount, 60)
  assert.equal(fiveH.remainingPercent, 60)
  assert.equal(fiveH.usedPercent, 40)
  const weeklyTokens = out.rings.find((r) => r.id === 'coding-tokens-weekly')
  assert.equal(weeklyTokens.unit, 'tokens')
  assert.equal(weeklyTokens.remainingTokens, 750)
  assert.equal(weeklyTokens.totalTokens, 1000)
  assert.equal(weeklyTokens.remainingAmount, undefined)
  assert.equal(weeklyTokens.remainingPercent, 75)
  const zero = out.rings.find((r) => r.id === 'coding-weekly')
  assert.equal(zero.remainingPercent, 0)
  assert.equal(zero.usedPercent, 100)
  assert.equal(parseGlmCodingQuota({ code: 200, data: { limits: [] } }).rings.length, 0)
  assert.equal(parseGlmCodingQuota(null).rings.length, 0)
})

test('探测优先级：存在 BIGMODEL_CODING_API_KEY 时只打 Coding Plan 配额接口，不用老 Key 查资源包', async () => {
  const calls = []
  const keys = { BIGMODEL_CODING_API_KEY: 'fixture-coding-only', BIGMODEL_API_KEY: 'fixture-legacy-only' }
  const res = await probe({
    now: NOW, readCredential: (name) => keys[name] || null,
    fetchImpl: async (url, init) => { calls.push({ url: String(url), auth: init.headers.Authorization }); return okJson(liveLike) },
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://open.bigmodel.cn/api/monitor/usage/quota/limit')
  assert.equal(calls[0].auth, 'Bearer fixture-coding-only')
  assert.equal(res.ok, true)
  assert.equal(res.data.planType, 'glm-coding')
  assert.equal(res.data.planLevel, 'lite')
  assert.equal(res.data.planLabel, 'Coding Plan Lite')
  assert.equal(res.data.sourceLabel, '智谱 GLM Coding Plan 官方配额接口实时读取')
  assert.equal(res.data.rings.length, 2)
  assert.equal(res.data.sampledAt, NOW)
  assert.equal(JSON.stringify(res.data).includes('fixture-coding-only'), false, '响应快照不得泄露凭据')
})

test('探测错误：仅有 Coding Key 时，401/HTTP 200 内业务码 1000 都诚实报未授权', async () => {
  const keys = { BIGMODEL_CODING_API_KEY: 'fixture-coding-only' }
  let calls = 0
  const unauth = await probe({ now: NOW, readCredential: (n) => keys[n] || null, fetchImpl: async () => { calls++; return { status: 401, ok: false, json: async () => ({}) } } })
  assert.equal(unauth.ok, false)
  assert.equal(unauth.state, 'unauthenticated')
  assert.match(unauth.reason, /BIGMODEL_CODING_API_KEY/)
  assert.equal(calls, 1)
  const biz = await probe({ now: NOW, readCredential: (n) => keys[n] || null, fetchImpl: async () => { calls++; return okJson({ code: 1000, msg: '身份验证失败', success: false }) } })
  assert.equal(biz.ok, false)
  assert.equal(biz.state, 'unauthenticated')
  assert.match(biz.reason, /code 1000/)
  assert.equal(calls, 2)
  const empty = await probe({ now: NOW, readCredential: (n) => keys[n] || null, fetchImpl: async () => okJson({ code: 200, data: { limits: [] } }) })
  assert.equal(empty.ok, false)
  assert.equal(empty.state, 'unsupported')
})

test('同厂自动路由：订阅已耗尽、资源包仍有可用额度时，自动切到资源包 API 并在 note 说明', async () => {
  const keys = { BIGMODEL_CODING_API_KEY: 'fixture-coding', BIGMODEL_API_KEY: 'fixture-legacy' }
  const zeroCoding = { code: 200, data: { level: 'lite', limits: [
    { type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 2000, currentValue: 2000, remaining: 0, nextResetTime: RESET_5H },
    { type: 'CREDIT_LIMIT', unit: 6, number: 1, usage: 10000, currentValue: 10000, remaining: 0, nextResetTime: RESET_WEEK },
  ] } }
  const legacyActive = { rows: [{ status: 'EFFECTIVE', suitableModel: 'glm-5.3', consumeType: 'TOKENS', tokensMagnitude: 1000000, availableBalance: 824400 }] }
  const calls = []
  const res = await probe({ now: NOW, readCredential: (n) => keys[n] || null, fetchImpl: async (url, init) => {
    calls.push({ url: String(url), auth: init.headers.Authorization })
    return okJson(String(url).includes('/quota/limit') ? zeroCoding : legacyActive)
  } })
  assert.deepEqual(calls.map((c) => new URL(c.url).pathname), ['/api/monitor/usage/quota/limit', '/api/biz/tokenAccounts/list/my'])
  assert.equal(calls[0].auth, 'Bearer fixture-coding')
  assert.equal(calls[1].auth, 'Bearer fixture-legacy')
  assert.equal(res.ok, true)
  assert.equal(res.data.productKind, 'resource-package')
  assert.equal(res.data.apiKind, 'token-accounts')
  assert.equal(res.data.planType, 'token-package')
  assert.equal(res.data.rings[0].remainingPercent, 82.44)
  assert.match(res.data.note, /已自动切换至可用的 Token 资源包/)
})

test('同厂自动路由：订阅接口报错但资源包仍可用时切到资源包；两边都没可用额度时保留订阅的 0% 或具体错误', async () => {
  const keys = { BIGMODEL_CODING_API_KEY: 'fixture-coding', BIGMODEL_API_KEY: 'fixture-legacy' }
  const legacyActive = { rows: [{ status: 'EFFECTIVE', suitableModel: 'glm-5.3', consumeType: 'TOKENS', tokensMagnitude: 1000000, availableBalance: 500000 }] }
  const calls = []
  const switched = await probe({ now: NOW, readCredential: (n) => keys[n] || null, fetchImpl: async (url) => {
    calls.push(String(url))
    return String(url).includes('/quota/limit') ? { status: 500, ok: false, json: async () => ({}) } : okJson(legacyActive)
  } })
  assert.equal(calls.length, 2)
  assert.equal(switched.ok, true)
  assert.equal(switched.data.planType, 'token-package')
  assert.match(switched.data.note, /Coding Plan 未提供可用额度/)
  assert.match(switched.data.note, /HTTP 500/)

  let n = 0
  const zeroCoding = { code: 200, data: { level: 'lite', limits: [{ type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 100, remaining: 0 }] } }
  const legacyUsedUp = { rows: [{ status: 'USED_UP', suitableModel: 'glm-5.3', consumeType: 'TOKENS', tokensMagnitude: 1000000, availableBalance: 0 }] }
  const keepCodingZero = await probe({ now: NOW, readCredential: (k) => keys[k] || null, fetchImpl: async (url) => { n++; return okJson(String(url).includes('/quota/limit') ? zeroCoding : legacyUsedUp) } })
  assert.equal(n, 2)
  assert.equal(keepCodingZero.ok, true)
  assert.equal(keepCodingZero.data.planType, 'glm-coding')
  assert.equal(keepCodingZero.data.rings[0].remainingPercent, 0)
  assert.equal(keepCodingZero.data.note, undefined)

  const bothFail = await probe({ now: NOW, readCredential: (k) => keys[k] || null, fetchImpl: async (url) => String(url).includes('/quota/limit') ? { status: 401, ok: false, json: async () => ({}) } : okJson(legacyUsedUp) })
  assert.equal(bothFail.ok, false)
  assert.equal(bothFail.state, 'unauthenticated')
  assert.match(bothFail.reason, /Coding Plan/)
})

test('传统资源包回退：没有 Coding 专用 Key 时才用 BIGMODEL_API_KEY 查旧接口', async () => {
  const keys = { BIGMODEL_API_KEY: 'fixture-legacy-only' }
  const calls = []
  const packageBody = { rows: [{ status: 'EFFECTIVE', suitableModel: 'glm-5.3', consumeType: 'TOKENS', tokensMagnitude: 1000000, availableBalance: 824400, expirationTime: '2027-02-12 08:45:00' }] }
  const res = await probe({ now: NOW, readCredential: (n) => keys[n] || null, fetchImpl: async (url, init) => { calls.push({ url: String(url), auth: init.headers.Authorization }); return okJson(packageBody) } })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://open.bigmodel.cn/api/biz/tokenAccounts/list/my')
  assert.equal(calls[0].auth, 'Bearer fixture-legacy-only')
  assert.equal(res.ok, true)
  assert.equal(res.data.planType, 'token-package')
  assert.equal(res.data.productKind, 'resource-package')
  assert.equal(res.data.apiKind, 'token-accounts')
  assert.equal(res.data.rings[0].id, 'package')
  assert.equal(res.data.rings[0].remainingPercent, 82.44)
  assert.equal(res.data.rings[0].remainingTokens, 824400)
  const none = await probe({ now: NOW, readCredential: () => null, fetchImpl: async () => { throw new Error('should not fetch') } })
  assert.equal(none.ok, false)
  assert.equal(none.state, 'unauthenticated')
})
