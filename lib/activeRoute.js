// 当前接入路由：只记录供应商 id 对应的计费接入类型，不保存密钥、不读取凭据。
// DSH 的 provider id 才是同一厂商不同计费产品的区分依据；模型名不能决定扣哪份额度。
import { resolveProviderCharacter } from './providerIdentity.js'

function matches(value, pattern) {
  return pattern.test(String(value || ''))
}

/** 把 DSH 的供应商路由映射到适配器支持的接入类型；无法确认时返回 null，不猜测。 */
export function resolveProviderAccess(providerId, descriptor = null) {
  const channel = resolveProviderCharacter(providerId)
  if (!channel) return null
  const id = String(providerId || '').trim().toLowerCase()
  const baseURL = String(descriptor?.baseURL || '').toLowerCase()
  const keyRef = String(descriptor?.apiKeyEnv || '').toUpperCase()
  if (channel === 'glm') {
    return matches(id, /coding/) || matches(baseURL, /\/coding(?:\/|$)/) || matches(keyRef, /CODING/)
      ? 'coding'
      : 'package'
  }
  if (channel === 'kimi') {
    return matches(id, /cod(?:e|ing)/) || matches(baseURL, /api\.kimi\.com\/coding|\/coding(?:\/|$)/) || matches(keyRef, /CODING|KIMI_CODE/)
      ? 'coding'
      : 'moonshot'
  }
  if (channel === 'deepseek') return matches(id, /account/) ? 'account' : 'official'
  return null
}

/**
 * 两条等价的宿主信号：
 * 1. 真正开始执行模型调用时，以本次 requestHeader.config.provider 为准（立即生效）；
 * 2. 用户在界面预选模型的默认路由变化时先跟随，等真正调用后再确认。
 * 每个频道分别保存最近一次信号；与厂商无关的调用不会覆盖该厂商的上一次接入。
 */
export function createActiveRouteTracker({
  now = () => Date.now(),
  classify = resolveProviderAccess,
  characterOf = resolveProviderCharacter,
} = {}) {
  const latest = new Map()
  let sequence = 0
  let lastDefaultKey = null
  let baselineReady = false

  function observe(providerId, model, source) {
    if (typeof providerId !== 'string' || !providerId.trim()) return null
    const id = providerId.trim()
    const channel = characterOf(id)
    if (!channel) return null
    const access = classify(id, { model })
    if (!access) return null
    const rec = Object.freeze({ channel, providerId: id, access, source, at: now(), seq: ++sequence })
    latest.set(channel, rec)
    return rec
  }

  return {
    noteDefault(selection) {
      const id = typeof selection?.provider === 'string' ? selection.provider.trim() : ''
      const model = selection?.model ?? null
      const key = id ? id + '\u0000' + String(model ?? '') : ''
      if (!id || key === lastDefaultKey) return null
      // 启动时第一次读默认模型只建立基线，不能盖掉此前已经发生的真实会话调用。
      // 原始 provider 即使是聚合商也要记作基线并持续跟踪，否则之后切回同一家会被误判为没变化。
      if (!baselineReady) {
        baselineReady = true
        lastDefaultKey = key
        const channel = characterOf(id)
        if (!channel || !classify(id, { model })) return null
        if (latest.has(channel)) return null
      }
      const rec = observe(id, model, 'default-selection')
      if (rec) lastDefaultKey = key
      return rec
    },
    onAssistantStream(event) {
      if (event?.frame?.type !== 'start') return null
      let config = null
      try { config = event.agent?.session?.requestHeader?.()?.config ?? null } catch { config = null }
      if (!config?.provider) return null
      return observe(config.provider, config.model ?? null, 'actual-call')
    },
    resolve(channel) {
      return latest.get(channel) ?? null
    },
    snapshot() {
      return Object.fromEntries([...latest].map(([channel, rec]) => [channel, { ...rec }]))
    },
    clear() {
      latest.clear()
      lastDefaultKey = null
      baselineReady = false
    },
  }
}
