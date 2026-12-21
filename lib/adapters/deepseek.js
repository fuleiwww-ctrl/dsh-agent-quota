// DeepSeek 余额状态渠道适配器：直接复用本插件既有 deepseekBilling 余额服务（15s 缓存与单飞），
// 同时支持 deepseek-official（API Key）与 deepseek-account（宿主原生账号）。
// 余额是金额不是百分比：未配置用户参考预算且余额 > 0 时仅展示真实金额，不猜百分比；
// 余额 <= 0 确认为耗尽（depleted）；配置参考预算后按个人预算水位驱动六档大肥鱼。
import { evaluateBalanceStatus } from '../providerIdentity.js'

export async function probe(ctx = {}) {
  const now = ctx.now ?? Date.now()
  const identity = ctx.identity || {}
  const balanceService = ctx.balanceService || null
  const budgetRef = ctx.settings?.balanceBudgets?.deepseek ?? null

  if (!identity.detected && !balanceService) {
    return {
      ok: false,
      state: 'unconfigured',
      reason: '未配置 DeepSeek API 凭据（DEEPSEEK_API_KEY）或 DeepSeek 账号登录态',
    }
  }
  if (!balanceService || typeof balanceService.getOfficialBalance !== 'function') {
    return { ok: false, state: 'unsupported', reason: 'DeepSeek 余额服务未初始化' }
  }

  const preferredProvider = ctx.preferredAccess === 'account'
    ? 'deepseek-account'
    : (ctx.preferredAccess === 'official' ? 'deepseek-official' : null)
  const res = preferredProvider
    ? await balanceService.getOfficialBalance({ preferredProvider, onlyPreferred: true })
    : await balanceService.getOfficialBalance()
  if (!res || res.available !== true || typeof res.totalBalance !== 'number' || !Number.isFinite(res.totalBalance)) {
    const code = res?.reasonCode || ''
    if (code === 'no_credentials') {
      return { ok: false, state: 'unconfigured', reason: res?.reason || '未配置 DeepSeek 凭据' }
    }
    if (code === 'http_401' || code === 'http_403' || code === 'not_logged_in') {
      return { ok: false, state: 'unauthenticated', reason: res?.reason || 'DeepSeek 凭据认证未通过' }
    }
    return { ok: false, state: 'error', reason: res?.reason || 'DeepSeek 余额暂不可用' }
  }

  const currency = res.currency || 'CNY'
  const evalBal = evaluateBalanceStatus({
    balanceAmount: res.totalBalance,
    budgetReference: budgetRef,
    isAvailable: res.isAvailable !== false && res.totalBalance > 0,
  })
  const sourceLabel = res.source === 'host-account'
    ? 'DeepSeek 宿主账号实时余额'
    : 'DeepSeek 官方 API 实时余额'

  return {
    ok: true,
    data: {
      channel: 'deepseek',
      character: 'deepseek',
      sampledAt: Number.isFinite(res.updatedAt) ? res.updatedAt : now,
      fetchedAt: now,
      source: 'live',
      sourceLabel,
      planType: res.source === 'host-account' ? 'deepseek-account' : 'deepseek-official',
      dataMode: 'balance',
      routeAccess: res.source === 'host-account' ? 'account' : 'official',
      ...(res.stale ? { degradedReason: '实时刷新失败，显示上次有效余额：' + (res.reason || '') } : {}),
      balance: {
        currency,
        amount: res.totalBalance,
        grantedBalance: res.grantedBalance ?? null,
        toppedUpBalance: res.toppedUpBalance ?? null,
        budgetReference: evalBal.budgetReference,
        percentBasis: evalBal.percentBasis,
        providerSource: res.source || 'official-api',
      },
      rings: [{
        id: 'balance',
        label: res.source === 'host-account' ? 'DeepSeek 账号余额' : 'DeepSeek API 余额',
        kind: 'balance',
        currency,
        balanceAmount: res.totalBalance,
        grantedBalance: res.grantedBalance ?? null,
        toppedUpBalance: res.toppedUpBalance ?? null,
        budgetReference: evalBal.budgetReference,
        percentBasis: evalBal.percentBasis,
        remainingPercent: evalBal.remainingPercent,
        usedPercent: evalBal.usedPercent,
        resetsAt: null,
        expiresAt: null,
      }],
    },
  }
}
