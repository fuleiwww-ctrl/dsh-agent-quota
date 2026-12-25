// OpenRouter 只读数据服务：账户余额（credits）、每次回复的实际模型提供方（generation），
// 以及该提供方在模型端点列表里的当前折扣（pricing.discount）。
// 只在本机宿主进程内使用凭据；对外只返回展示所需的数值与名称，绝不返回密钥。
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import zlib from 'node:zlib'
import { homeDir, readCredential, sanitizeReason } from './util.js'

const API_BASE = 'https://openrouter.ai/api/v1'
const DEFAULT_TIMEOUT_MS = 8000
const DEFAULT_LOG_MAX_BYTES = 64 * 1024 * 1024
const DEFAULT_LOG_MAX_OUTPUT_BYTES = 256 * 1024 * 1024

// 会话号只允许字母数字开头，后续为字母数字、点、下划线、连字符；绝不允许 `..`、斜杠或反斜杠。
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
// 模型名必须是恰好两段的 `vendor/model`，每段以字母数字开头，不含空白与路径分隔符。
const MODEL_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/
// OpenRouter 生成编号，例如 gen-1797596682-NTYOGDQdINxCXjMUTgnl。
const GENERATION_ID_RE = /^[A-Za-z0-9._:-]{1,200}$/

export function isValidSessionId(value) {
  return typeof value === 'string' && SESSION_ID_RE.test(value) && !value.includes('..')
}

export function isValidModelSlug(value) {
  if (typeof value !== 'string' || !MODEL_SLUG_RE.test(value)) return false
  const parts = value.split('/')
  if (parts.length !== 2) return false
  return parts.every((p) => p !== '.' && p !== '..' && !p.includes('..'))
}

function num(v) {
  const n = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() ? Number(v) : NaN)
  return Number.isFinite(n) ? n : null
}

function lruSet(map, key, value, max) {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > max) map.delete(map.keys().next().value)
}

function lruTouch(map, key) {
  if (!map.has(key)) return
  const v = map.get(key)
  map.delete(key)
  map.set(key, v)
}

/** 从 DSH 会话文件（zstd 或明文 jsonl）回填最近一条 OpenRouter assistant/message 的 responseId。
 *  异步读盘、限文件大小、按修改时间从新到旧；解析后的目录必须仍落在 sessionsDir 之内。 */
async function backfillResponseId(sessionId, sessionsDir, { maxBytes, maxOutputBytes } = {}) {
  try {
    if (!isValidSessionId(sessionId) || !sessionsDir) return null
    const root = path.resolve(sessionsDir)
    let dirs = []
    try {
      dirs = (await fsp.readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name)
    } catch { return null }
    const candidates = []
    for (const sub of dirs) {
      if (typeof sub !== 'string' || !sub || sub.includes('/') || sub.includes('\\') || sub === '..') continue
      const dir = path.resolve(root, sub, sessionId)
      if (dir !== root && !dir.startsWith(root + path.sep)) continue
      if (path.basename(dir) !== sessionId) continue
      for (const name of ['session.v4.jsonl.zstd', 'session.v4.jsonl', 'session.jsonl']) {
        const file = path.resolve(dir, name)
        try {
          const st = await fsp.stat(file)
          if (!st.isFile() || st.size <= 0 || st.size > maxBytes) continue
          candidates.push({ file, zstd: name.endsWith('.zstd'), mtime: st.mtimeMs })
        } catch { /* 该文件不存在 */ }
      }
    }
    // 同一会话若出现在多个工作目录下，优先最新的那份日志。
    candidates.sort((a, b) => b.mtime - a.mtime)
    for (const c of candidates) {
      let text
      try {
        const buf = await fsp.readFile(c.file)
        if (c.zstd) {
          if (typeof zlib.zstdDecompressSync !== 'function') continue
          let out
          try { out = zlib.zstdDecompressSync(buf, { maxOutputLength: maxOutputBytes }) } catch { continue }
          text = out.toString('utf8')
        } else text = buf.toString('utf8')
      } catch { continue }
      const lines = text.split(/\r?\n/)
      // 从最新一条往前收集：1 条最新 responseId + 最多 5 条更早的不同 responseId（最新在前、去重）。
      const found = []
      const seen = new Set()
      for (let i = lines.length - 1; i >= 0 && found.length < 6; i--) {
        const line = lines[i]
        // 只解析可能带 responseId / replayState 的 assistant/message 行；不再要求字面量必须叫 responseId（兼容 response.id）。
        if (!line || line.indexOf('"assistant/message"') < 0 || line.indexOf('"replayState"') < 0) continue
        let ev
        try { ev = JSON.parse(line) } catch { continue }
        if (!ev || ev.type !== 'assistant/message') continue
        const src = ev?.data?.message?.source
        if (!src || src.provider !== 'openrouter') continue
        const responseId = src?.replayState?.response?.responseId || src?.replayState?.response?.id
        if (typeof responseId !== 'string' || !GENERATION_ID_RE.test(responseId) || seen.has(responseId)) continue
        seen.add(responseId)
        found.push({
          responseId,
          provider: src.provider,
          model: typeof src.model === 'string' ? src.model : null,
          at: Number(ev.time) || Date.now(),
          source: 'session-log',
        })
      }
      if (found.length) {
        return { ...found[0], previousResponseIds: found.slice(1, 6).map((x) => x.responseId) }
      }
    }
  } catch { /* 回填失败不影响实时事件记录 */ }
  return null
}

/** 记录每个会话最近一条 OpenRouter 回复的真实生成编号（用于查实际提供方）。 */
export function createGenerationTracker({
  sessionsDir,
  maxSessions = 200,
  logMaxBytes = DEFAULT_LOG_MAX_BYTES,
  logMaxOutputBytes = DEFAULT_LOG_MAX_OUTPUT_BYTES,
  now = () => Date.now(),
} = {}) {
  // bySession 插入顺序即最近使用顺序，超出上限淘汰最久未用的会话；不保存任何提示词正文或密钥。
  const bySession = new Map()
  const inflight = new Map()
  const root = sessionsDir || path.join(process.env.DSH_HOME || path.join(homeDir(), '.dsh'), 'sessions')
  function set(sessionId, info) {
    if (!sessionId) return
    const id = String(sessionId)
    bySession.delete(id)
    bySession.set(id, { ...info, sessionId: id })
    while (bySession.size > maxSessions) bySession.delete(bySession.keys().next().value)
  }
  return {
    onSessionEvent(session, event) {
      try {
        if (!event || event.type !== 'assistant/message') return
        const src = event?.data?.message?.source
        if (!src || src.provider !== 'openrouter') return
        const responseId = src?.replayState?.response?.responseId || src?.replayState?.response?.id
        if (typeof responseId !== 'string' || !GENERATION_ID_RE.test(responseId)) return
        const sid = session?.id || session?.header?.id || session?.header?.sessionId || event?.sessionId
        if (!sid) return
        const prev = bySession.get(String(sid))
        if (prev && prev.responseId === responseId) return
        // 新回复到来时把旧最新 id 推到 previousResponseIds 最前面；去重并只保留最近 5 个旧 id。
        const candidates = []
        if (prev && typeof prev.responseId === 'string') candidates.push(prev.responseId)
        if (prev && Array.isArray(prev.previousResponseIds)) candidates.push(...prev.previousResponseIds)
        const seen = new Set([responseId])
        const previousResponseIds = []
        for (const pid of candidates) {
          if (typeof pid !== 'string' || seen.has(pid) || !GENERATION_ID_RE.test(pid)) continue
          seen.add(pid)
          previousResponseIds.push(pid)
          if (previousResponseIds.length >= 5) break
        }
        set(sid, {
          responseId, provider: src.provider, model: src.model || null,
          at: Number(event.time) || now(), source: 'live-event', previousResponseIds,
        })
      } catch { /* 忽略畸形事件 */ }
    },
    get(sessionId) {
      if (!sessionId) return null
      const id = String(sessionId)
      const hit = bySession.get(id) || null
      if (hit) lruTouch(bySession, id)
      return hit
    },
    /** 首次没有实时事件（插件刚加载/刚重载）时，从本地会话日志找最近一条；结果缓存到内存。
     *  异步执行，同一会话并发调用只读一次盘；没找到时在 maxAgeMs 内不重复读。 */
    async backfill(sessionId, maxAgeMs = 15000) {
      if (!sessionId) return null
      const id = String(sessionId)
      if (!isValidSessionId(id)) return null
      const cur = bySession.get(id)
      if (cur && cur.responseId) return cur
      const t = now()
      if (cur && cur.backfillTriedAt && t - cur.backfillTriedAt < maxAgeMs) return cur.responseId ? cur : null
      if (inflight.has(id)) return inflight.get(id)
      const p = (async () => {
        const found = await backfillResponseId(id, root, { maxBytes: logMaxBytes, maxOutputBytes: logMaxOutputBytes })
        if (found) { set(id, found); return bySession.get(id) || null }
        const prev = bySession.get(id)
        // 没找到最新记录时，保留已有旧记录（若有），只记录尝试时间。
        if (!prev || !prev.responseId) set(id, { ...(prev || {}), responseId: null, at: prev?.at || 0, backfillTriedAt: now(), source: 'none' })
        return null
      })().finally(() => { if (inflight.get(id) === p) inflight.delete(id) })
      inflight.set(id, p)
      return p
    },
    /** 会话关闭/销毁时忘掉它的记录，避免 Map 随会话数无限增长。 */
    forget(sessionId) {
      if (sessionId) bySession.delete(String(sessionId))
    },
    clear() { bySession.clear(); inflight.clear() },
    get size() { return bySession.size },
  }
}

/**
 * @param {object} opts
 * @param {ReturnType<typeof createGenerationTracker>} [opts.tracker]
 * @param {() => string|null} [opts.readKey]
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {() => number} [opts.now]
 * @param {string} [opts.apiBase]
 * @param {number} [opts.creditsTtlMs]
 * @param {number} [opts.endpointsTtlMs]
 * @param {number} [opts.generationTtlMs]
 * @param {number} [opts.generationPendingTtlMs]
 * @param {number} [opts.generationErrorTtlMs]
 * @param {number} [opts.timeoutMs]
 * @param {number} [opts.maxGenerations]
 * @param {number} [opts.maxEndpoints]
 */
export function createOpenRouterService({
  tracker = createGenerationTracker(),
  readKey = () => readCredential('OPENROUTER_API_KEY'),
  fetchImpl = typeof fetch === 'function' ? fetch : null,
  now = () => Date.now(),
  apiBase = API_BASE,
  creditsTtlMs = 15000,
  endpointsTtlMs = 30000,
  generationTtlMs = 600000,
  generationPendingTtlMs = 3000,
  generationErrorTtlMs = 15000,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxGenerations = 500,
  maxEndpoints = 100,
} = {}) {
  const cache = {
    keySig: null, credits: null, generations: new Map(), endpoints: new Map(), inflight: new Map(),
    // 每个会话最近一次已确认的提供方与折扣（只留在内存，换密钥即清空）。
    lastKnown: new Map(),
  }

  async function fetchJson(key, pathname) {
    if (!fetchImpl) return { status: 0, ok: false, error: 'fetch_unavailable' }
    const url = apiBase + pathname
    try {
      const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined
      const res = await fetchImpl(url, { headers: { Authorization: 'Bearer ' + key, Accept: 'application/json', 'User-Agent': 'dsh-agent-quota' }, signal })
      let text = ''
      try { text = await res.text() } catch { return { status: Number(res.status) || 0, ok: false, error: 'bad_response', body: null } }
      let body = null
      try { body = text ? JSON.parse(text) : null } catch { body = null }
      return { status: Number(res.status) || 0, ok: !!res.ok, body, text }
    } catch (e) {
      // 只回稳定错误码，不把底层异常原文（可能带上游 URL 或内部信息）透给界面。
      const aborted = e && (e.name === 'TimeoutError' || e.name === 'AbortError')
      return { status: 0, ok: false, error: aborted ? 'timeout' : 'network_error' }
    }
  }

  function memoryInflight(keyStr, fn) {
    if (cache.inflight.has(keyStr)) return cache.inflight.get(keyStr)
    const p = Promise.resolve().then(fn).finally(() => { if (cache.inflight.get(keyStr) === p) cache.inflight.delete(keyStr) })
    cache.inflight.set(keyStr, p)
    return p
  }

  async function getCredits(key, sig) {
    const t = now()
    if (cache.credits && t - cache.credits.at < creditsTtlMs) return cache.credits
    return memoryInflight(sig + ':credits', async () => {
      const r = await fetchJson(key, '/credits')
      const d = r.body && r.body.data
      const totalCredits = d ? num(d.total_credits) : null
      const totalUsage = d ? num(d.total_usage) : null
      if (r.ok && d && totalCredits !== null && totalUsage !== null) {
        cache.credits = {
          at: now(),
          value: {
            currency: 'USD', remaining: Math.round((totalCredits - totalUsage) * 1e6) / 1e6,
            totalCredits, totalUsage, fetchedAt: now(),
          },
          error: null,
        }
        return cache.credits
      }
      const err = r.ok ? 'bad_response' : (r.error || (r.status ? 'http_' + r.status : 'bad_response'))
      if (cache.credits && cache.credits.value) {
        // 保留上次余额，但标出这是旧值；不要用过期数冒充实时余额。
        cache.credits = { ...cache.credits, at: now(), stale: true, error: err }
        return cache.credits
      }
      cache.credits = { at: now(), value: null, error: err }
      return cache.credits
    })
  }

  async function getGeneration(id, key, sig) {
    const hit = cache.generations.get(id)
    const t = now()
    if (hit) {
      if (hit.value && t - hit.at < generationTtlMs) { lruTouch(cache.generations, id); return hit }
      if (hit.pending && t - hit.at < generationPendingTtlMs) { lruTouch(cache.generations, id); return hit }
      // 网络错误/5xx/429/401 只做短暂退避，绝不把「查不到」锁成十分钟的未知。
      if (!hit.value && !hit.pending && hit.error && t - hit.at < generationErrorTtlMs) { lruTouch(cache.generations, id); return hit }
    }
    return memoryInflight(sig + ':gen:' + id, async () => {
      const r = await fetchJson(key, '/generation?id=' + encodeURIComponent(id))
      const d = r.ok && r.body && (r.body.data || r.body)
      if (d && typeof d === 'object' && (d.provider_name || d.model)) {
        const entry = { at: now(), value: d, pending: false, error: null }
        lruSet(cache.generations, id, entry, maxGenerations)
        return entry
      }
      const pending = r.status === 404 && !!r.body && /not found|not_found/i.test(JSON.stringify(r.body))
      const err = r.ok ? 'bad_response' : (r.error || (r.status ? 'http_' + r.status : 'bad_response'))
      const entry = { at: now(), value: null, pending, error: pending ? null : err }
      lruSet(cache.generations, id, entry, maxGenerations)
      return entry
    })
  }

  async function getEndpoints(slug, key, sig) {
    const t = now()
    const hit = cache.endpoints.get(slug)
    if (hit && t - hit.at < endpointsTtlMs) { lruTouch(cache.endpoints, slug); return hit }
    return memoryInflight(sig + ':ep:' + slug, async () => {
      const r = await fetchJson(key, '/models/' + slug.split('/').map(encodeURIComponent).join('/') + '/endpoints')
      const d = r.body && r.body.data
      if (r.ok && d && Array.isArray(d.endpoints)) {
        const entry = { at: now(), value: d.endpoints, error: null, stale: false }
        lruSet(cache.endpoints, slug, entry, maxEndpoints)
        return entry
      }
      const err = r.ok ? 'bad_response' : (r.error || (r.status ? 'http_' + r.status : 'bad_response'))
      if (hit && Array.isArray(hit.value)) {
        // 保留上次成功的端点列表并标旧值；同时回写时间戳，避免每个轮询周期都打一次失败的上游。
        const staleEntry = { at: now(), value: hit.value, error: err, stale: true }
        lruSet(cache.endpoints, slug, staleEntry, maxEndpoints)
        return staleEntry
      }
      const entry = { at: now(), value: null, error: err, stale: false }
      lruSet(cache.endpoints, slug, entry, maxEndpoints)
      return entry
    })
  }

  /** 用单条 generation 响应 + 模型端点列表算出提供方与折扣，不读写 lastKnown。 */
  async function resolveGeneration(d, rec, hint, key, sig) {
    const rawName = typeof d.provider_name === 'string' ? d.provider_name.replace(/[\u0000-\u001f\u007f]/g, '').trim() : ''
    const providerName = rawName ? rawName.slice(0, 60) : null
    const genModel = typeof d.model === 'string' && isValidModelSlug(d.model.trim()) ? d.model.trim() : null
    const recModel = typeof rec.model === 'string' && isValidModelSlug(rec.model.trim()) ? rec.model.trim() : null
    const slug = genModel || recModel || hint || null
    // 用户可能在同会话里把模型 A 换成 B 但还没发新消息：此时最新回复仍属于 A，明确标出来，不把 A 的提供方与折扣冒充成 B 的。
    const stripDate = (m) => String(m || '').replace(/-\d{8}$/, '')
    const effModel = genModel || recModel || null
    const res = {
      modelMismatch: !!(hint && effModel && stripDate(hint) !== stripDate(effModel)),
      providerStatus: providerName ? 'ok' : 'unknown',
      provider: { name: providerName, model: effModel, responseId: rec.responseId, createdAt: d.created_at || null },
      discount: null,
      discountStatus: 'unknown',
      discountError: null,
    }
    if (!providerName || !slug) return res
    const eps = await getEndpoints(slug, key, sig)
    if (!eps.value) { res.discountStatus = 'error'; res.discountError = eps.error || null; return res }
    if (eps.error) res.discountError = eps.error
    const matched = eps.value.filter((e) => String(e?.provider_name || '').toLowerCase() === providerName.toLowerCase())
    if (!matched.length) return res
    // pricing.discount 是 0..1 的减免比例；越界值当缺失处理，不拿 75 这样的异常数算出「免费」。
    const vals = []
    let missing = 0
    for (const e of matched) {
      const v = num(e?.pricing?.discount)
      if (v === null || v < 0 || v > 1) missing++
      else vals.push(v)
    }
    if (!vals.length) return res
    const distinct = [...new Set(vals.map((v) => Math.round(v * 10000) / 10000))]
    const ratio = Math.max(...vals)
    res.discountStatus = 'ok'
    res.discount = {
      ratio, percentOff: Math.round(ratio * 10000) / 100, distinct,
      // 同一提供方多个端点折扣不同、或部分端点没给折扣时都标 mixed，便于界面说明这不是唯一值。
      mixed: distinct.length > 1 || missing > 0,
      missingDiscount: missing,
      endpoint: matched.find((e) => num(e?.pricing?.discount) === ratio)?.name || matched[0]?.name || null,
      stale: !!eps.stale || undefined,
    }
    return res
  }

  function applyResolved(out, r) {
    out.modelMismatch = r.modelMismatch
    out.providerStatus = r.providerStatus
    out.provider = r.provider
    out.discount = r.discount
    out.discountStatus = r.discountStatus
    if (r.discountError) out.discountError = r.discountError
  }

  function rememberProvider(sessionId, r) {
    if (!sessionId) return
    lruSet(cache.lastKnown, sessionId, {
      provider: { ...r.provider },
      discount: r.discount ? { ...r.discount } : null,
      discountStatus: r.discountStatus,
      discountError: r.discountError || null,
    }, maxGenerations)
  }

  /** 用已确认的旧提供方信息填充当前 pending/error 状态：保留真实状态，只把展示值标旧。 */
  function applyFallback(out, saved) {
    if (!saved || !saved.provider || !saved.provider.name) return false
    out.providerStale = true
    out.provider = { ...saved.provider, stale: true, fromPrevious: true }
    if (saved.discount) {
      out.discount = { ...saved.discount, stale: true }
      out.discountStatus = 'ok'
    }
    if (saved.discountError) out.discountError = saved.discountError
    return true
  }

  return {
    tracker,
    /** @returns {Promise<object>} 展示用状态；永不包含密钥。 */
    async getState(sessionId, modelHint = null) {
      const t = now()
      if (sessionId !== null && sessionId !== undefined && sessionId !== '' && !isValidSessionId(sessionId)) {
        return { ok: false, error: 'bad_session', updatedAt: t }
      }
      const key = readKey()
      if (!key || typeof key !== 'string') return { ok: false, error: 'no_key', updatedAt: t }
      const sig = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16)
      if (cache.keySig !== sig) {
        // 凭据换了：旧凭据下的余额、生成记录、端点缓存全部作废。
        cache.keySig = sig
        cache.credits = null
        cache.generations.clear()
        cache.endpoints.clear()
        cache.lastKnown.clear()
      }
      const hint = isValidModelSlug(modelHint) ? modelHint : null
      let rec = sessionId ? tracker.get(sessionId) : null
      if (sessionId && (!rec || !rec.responseId) && typeof tracker.backfill === 'function') {
        try { rec = (await tracker.backfill(sessionId)) || rec } catch { /* 回填失败当作没有记录 */ }
      }
      const [credits, gen] = await Promise.all([
        getCredits(key, sig),
        rec && rec.responseId ? getGeneration(rec.responseId, key, sig) : Promise.resolve(null),
      ])
      const out = {
        ok: true, sessionId: sessionId || null, requestedModel: hint, updatedAt: now(),
        balance: credits.value ? {
          currency: 'USD', remaining: credits.value.remaining,
          totalCredits: credits.value.totalCredits, totalUsage: credits.value.totalUsage,
          fetchedAt: credits.value.fetchedAt, stale: !!credits.stale,
        } : null,
        balanceError: credits.value ? (credits.error || null) : (credits.error || 'unavailable'),
        provider: null, providerStatus: 'pending', discount: null, discountStatus: 'pending',
        responseId: rec?.responseId || null,
      }
      if (!rec || !rec.responseId) return out
      const sid = String(sessionId)
      if (gen && gen.value) {
        const r = await resolveGeneration(gen.value, rec, hint, key, sig)
        applyResolved(out, r)
        // 只有拿到 provider_name 才算确认；confirmed 后覆盖 last-known，缺 provider_name 时保持 unknown 不拿旧值冒充。
        if (r.providerStatus === 'ok') rememberProvider(sid, r)
        return out
      }
      // 最新回复的 generation 仍 pending 或失败：保留真实的 pending/error 状态，再尝试展示上一次已确认的提供方。
      out.providerStatus = gen && gen.pending ? 'pending' : 'error'
      out.providerError = gen?.error || null
      // 提供方还没确定时折扣是「未知」，不是「等待中」。
      out.discountStatus = out.providerStatus === 'pending' ? 'pending' : 'unknown'
      // 降级优先级：1) 本会话内存 last-known；2) 会话记录里的 previousResponseIds 依次重查 generation。
      const known = cache.lastKnown.get(sid)
      if (known && applyFallback(out, known)) return out
      const prevIds = Array.isArray(rec.previousResponseIds) ? rec.previousResponseIds : []
      for (const pid of prevIds) {
        if (typeof pid !== 'string' || !GENERATION_ID_RE.test(pid) || pid === rec.responseId) continue
        let oldGen = null
        try { oldGen = await getGeneration(pid, key, sig) } catch { oldGen = null }
        if (!oldGen || !oldGen.value) continue
        let oldResolved = null
        try { oldResolved = await resolveGeneration(oldGen.value, { ...rec, responseId: pid }, hint, key, sig) } catch { oldResolved = null }
        if (!oldResolved || oldResolved.providerStatus !== 'ok') continue
        rememberProvider(sid, oldResolved)
        if (applyFallback(out, cache.lastKnown.get(sid))) return out
      }
      return out
    },
  }
}
