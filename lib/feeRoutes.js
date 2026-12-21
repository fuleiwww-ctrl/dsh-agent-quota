// 费用路由此处的纯规则：记录每个会话正在执行的供应商/模型。
// 只被宿主使用，不碰 DOM、不读密钥、不发网络请求。

/** Host 端：记录每个会话正在执行（或最后执行过）的供应商/模型。执行中优先，
 *  空闲后由前端的目录选择器接棒；选择器不可用时仍可用这里保留的最后实际渠道兜底。
 *  除 idle 事件外再加一层 TTL 兜底：异常中断没收到 idle 时，条目不会永久滞留。 */
export function createDisplayScopeTracker({ ttlMs = 30 * 60 * 1000, now = () => Date.now() } = {}) {
  const routes = new Map()
  function prune(t) {
    for (const [sid, rec] of routes) {
      if (!rec || !Number.isFinite(rec.at) || t - rec.at > ttlMs) routes.delete(sid)
    }
  }
  return {
    onAssistantStream({ agent, frame } = {}) {
      if (!frame || frame.type !== 'start' || !agent?.session) return
      let config
      try { config = agent.session.requestHeader?.()?.config } catch { return }
      if (!config?.provider || !config?.model) return
      const sid = agent.session.id
      if (!sid) return
      routes.set(String(sid), { provider: config.provider, model: config.model, at: now(), active: true })
    },
    onAgentStatus({ agent, status } = {}) {
      if (status !== 'idle' || !agent?.session?.id) return
      const rec = routes.get(String(agent.session.id))
      if (!rec) return
      // 空闲不代表没走过这个渠道。保留最后实际执行的渠道供前端兜底，
      // 但把时间戳刷新到空闲时刻，给 30 分钟 TTL 作为“最后一次使用”的宽限。
      routes.set(String(agent.session.id), { ...rec, at: now(), active: false })
    },
    get(sessionId) {
      if (!sessionId) return null
      const t = now()
      prune(t)
      return routes.get(String(sessionId)) ?? null
    },
    forget(sessionId) {
      if (sessionId) routes.delete(String(sessionId))
      return routes.size
    },
    clear() { routes.clear() },
    get size() { return routes.size },
  }
}
