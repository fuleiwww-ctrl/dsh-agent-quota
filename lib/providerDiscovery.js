// 宿主凭据与供应商自动发现：只读检查 DSH llm/settings/credentials、deepseekAccount 与 readCredential。
// 不硬编码本机路径或密钥；明文凭据仅留在服务端探针进程内，绝不回传给浏览器端或日志。
import { readCredential } from './util.js'
import { resolveProviderCharacter } from './providerIdentity.js'

const XAI_TEAM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function isKimiCodingHint(providerId, baseURL, envRef) {
  const pid = String(providerId || '').toLowerCase()
  const url = String(baseURL || '').toLowerCase()
  const ref = String(envRef || '').toUpperCase()
  return pid.includes('code') || pid.includes('coding')
    || url.includes('api.kimi.com') || url.includes('/coding')
    || ref.includes('CODING') || ref.includes('KIMI_CODE')
}

async function resolveHostCredential(credentials, name) {
  if (!credentials || typeof credentials.resolve !== 'function' || !name) return null
  try {
    const a = await credentials.resolve({ type: 'env', name }).catch(() => null)
    if (a && typeof a.value === 'string' && a.value.trim()) return a.value.trim()
    const b = await credentials.resolve(name).catch(() => null)
    if (b && typeof b.value === 'string' && b.value.trim()) return b.value.trim()
  } catch { /* ignore */ }
  return null
}

/** 扫描宿主 llm/settings/credentials 中真实配置的扩展供应商路由。 */
async function scanHostConfigurableProviders(ctx) {
  const found = { kimi: [], grok: [], qwen: [], deepseek: [], glm: [], opencode: [], openai: [] }
  try {
    const llm = typeof ctx?.get === 'function' ? ctx.get('llm') : ctx?.llm
    const settings = typeof ctx?.get === 'function' ? ctx.get('settings') : ctx?.settings
    const credentials = typeof ctx?.get === 'function' ? ctx.get('credentials') : ctx?.credentials
    if (!llm || typeof llm.listConfigurableProviders !== 'function') return found
    const descriptors = llm.listConfigurableProviders()
    if (!Array.isArray(descriptors) || !descriptors.length) return found
    const allSettings = settings && typeof settings.describe === 'function' ? settings.describe() : []

    for (const desc of descriptors) {
      if (!desc || desc.error || typeof desc.provider !== 'string') continue
      const character = resolveProviderCharacter(desc.provider)
      // 新增的「龙娘 API」路由 id 就是 openai：它不是 GPT 订阅角色（codex），而是独立的按量 API 额度来源。
      const bucket = desc.provider.trim().toLowerCase() === 'openai' ? 'openai' : character
      if (!bucket || !found[bucket]) continue
      let profile = Array.isArray(allSettings)
        ? allSettings.find((item) => item && item.ns === desc.settingsNs)?.value
        : null
      for (const key of Array.isArray(desc.settingsPath) ? desc.settingsPath : []) {
        if (!profile || typeof profile !== 'object') { profile = null; break }
        profile = profile[key]
      }
      const apiKeyEnv = typeof profile?.apiKeyEnv === 'string' && profile.apiKeyEnv.trim() ? profile.apiKeyEnv.trim() : null
      const baseURL = typeof profile?.baseURL === 'string' && profile.baseURL.trim() ? profile.baseURL.trim() : null
      let apiKey = null
      if (apiKeyEnv) {
        apiKey = await resolveHostCredential(credentials, apiKeyEnv)
        // 宿主 credentials 服务可能只覆盖进程环境/已发布 refs；本机 refs 里已有的键仍应只读回退，
        // 否则像 bigmodel-coding 这种 apiKeyEnv 路由会被误判成“没有可用宿主凭据”。
        if (!apiKey || !String(apiKey).trim()) {
          try {
            const localKey = readCredential(apiKeyEnv)
            if (typeof localKey === 'string' && localKey.trim()) apiKey = localKey.trim()
          } catch { /* 本地凭据不可读时仍按未配置处理 */ }
        }
      }
      found[bucket].push({
        providerId: desc.provider,
        apiKeyEnv,
        baseURL,
        apiKey,
        via: `host:${desc.provider}`,
      })
    }
  } catch { /* 宿主服务缺失或未就绪时自动回退到通用凭据解析 */ }
  return found
}

async function resolveFirstCredential(names, { credentials, readCred }) {
  for (const name of names) {
    const fromHost = await resolveHostCredential(credentials, name)
    if (fromHost) return { name, value: fromHost, source: 'host-credentials' }
    const fromLocal = readCred(name)
    if (typeof fromLocal === 'string' && fromLocal.trim()) {
      return { name, value: fromLocal.trim(), source: 'credential' }
    }
  }
  return null
}

/**
 * 发现扩展供应商（kimi / grok / qwen / deepseek / opencode）在当前 DSH 环境中的真实接入情况。
 * 返回的对象仅供服务端适配器使用，不得直接序列化响应给前端。
 */
export async function discoverProviderIdentities(ctx, {
  readCredentialFn = readCredential,
  getDeepSeekAccountService = null,
  env = process.env,
} = {}) {
  const credentials = typeof ctx?.get === 'function' ? ctx.get('credentials') : ctx?.credentials
  const hostMap = await scanHostConfigurableProviders(ctx)

  // ---------- 1. Kimi (Kimi Code + Moonshot API) ----------
  let kimiCoding = null
  let kimiMoonshot = null
  const kimiVia = []
  for (const entry of hostMap.kimi) {
    if (!entry.apiKey) continue
    if (isKimiCodingHint(entry.providerId, entry.baseURL, entry.apiKeyEnv)) {
      if (!kimiCoding) {
        kimiCoding = { apiKey: entry.apiKey, baseURL: entry.baseURL || env.KIMI_CODING_BASE_URL || null, sourceRef: entry.apiKeyEnv || entry.providerId }
        kimiVia.push(entry.via)
      }
    } else if (!kimiMoonshot) {
      kimiMoonshot = { apiKey: entry.apiKey, baseURL: entry.baseURL || env.MOONSHOT_BASE_URL || null, sourceRef: entry.apiKeyEnv || entry.providerId }
      kimiVia.push(entry.via)
    }
  }
  if (!kimiCoding) {
    const hit = await resolveFirstCredential(['KIMI_CODING_API_KEY', 'KIMI_CODE_API_KEY', 'KIMI_API_KEY'], { credentials, readCred: readCredentialFn })
    if (hit) {
      kimiCoding = { apiKey: hit.value, baseURL: env.KIMI_CODING_BASE_URL || null, sourceRef: hit.name }
      kimiVia.push(hit.name)
    }
  }
  if (!kimiMoonshot) {
    const hit = await resolveFirstCredential(['MOONSHOT_API_KEY'], { credentials, readCred: readCredentialFn })
    if (hit) {
      kimiMoonshot = { apiKey: hit.value, baseURL: env.MOONSHOT_BASE_URL || null, sourceRef: hit.name }
      kimiVia.push(hit.name)
    }
  }

  // ---------- 2. Grok / xAI (Management API + Standard API Key) ----------
  let grokManagement = null
  let grokApi = null
  const grokVia = []
  const mgmtKeyHit = await resolveFirstCredential(['XAI_MANAGEMENT_API_KEY'], { credentials, readCred: readCredentialFn })
  const teamIdHit = await resolveFirstCredential(['XAI_TEAM_ID'], { credentials, readCred: readCredentialFn })
  if (mgmtKeyHit && teamIdHit && XAI_TEAM_ID_RE.test(teamIdHit.value)) {
    grokManagement = {
      apiKey: mgmtKeyHit.value,
      teamId: teamIdHit.value,
      baseURL: env.XAI_MANAGEMENT_BASE_URL || null,
      sourceRef: `${mgmtKeyHit.name}+${teamIdHit.name}`,
    }
    grokVia.push(mgmtKeyHit.name)
  }
  for (const entry of hostMap.grok) {
    if (!entry.apiKey || grokApi) continue
    grokApi = { apiKey: entry.apiKey, baseURL: entry.baseURL || env.XAI_BASE_URL || null, sourceRef: entry.apiKeyEnv || entry.providerId }
    grokVia.push(entry.via)
  }
  if (!grokApi) {
    const hit = await resolveFirstCredential(['XAI_API_KEY', 'GROK_API_KEY'], { credentials, readCred: readCredentialFn })
    if (hit) {
      grokApi = { apiKey: hit.value, baseURL: env.XAI_BASE_URL || null, sourceRef: hit.name }
      grokVia.push(hit.name)
    }
  }

  // ---------- 3. Qwen / DashScope ----------
  let qwenDashscope = null
  const qwenVia = []
  for (const entry of hostMap.qwen) {
    if (!entry.apiKey || qwenDashscope) continue
    qwenDashscope = { apiKey: entry.apiKey, baseURL: entry.baseURL || env.DASHSCOPE_BASE_URL || null, sourceRef: entry.apiKeyEnv || entry.providerId }
    qwenVia.push(entry.via)
  }
  if (!qwenDashscope) {
    const hit = await resolveFirstCredential(['DASHSCOPE_API_KEY', 'QWEN_API_KEY', 'ALIYUN_DASHSCOPE_API_KEY'], { credentials, readCred: readCredentialFn })
    if (hit) {
      qwenDashscope = { apiKey: hit.value, baseURL: env.DASHSCOPE_BASE_URL || null, sourceRef: hit.name }
      qwenVia.push(hit.name)
    }
  }

  // ---------- 4. DeepSeek (API Key + Host deepseekAccount) ----------
  const dsVia = []
  let hasOfficialKey = false
  for (const entry of hostMap.deepseek) {
    if (entry.apiKey) {
      hasOfficialKey = true
      dsVia.push(entry.via)
    }
  }
  if (!hasOfficialKey) {
    const hit = await resolveFirstCredential(['DEEPSEEK_API_KEY'], { credentials, readCred: readCredentialFn })
    if (hit) {
      hasOfficialKey = true
      dsVia.push(hit.name)
    }
  }
  const accountSvc = typeof getDeepSeekAccountService === 'function'
    ? getDeepSeekAccountService()
    : (typeof ctx?.get === 'function' ? ctx.get('deepseekAccount') : null)
  const hasHostAccount = !!(accountSvc && typeof accountSvc.getBalance === 'function')
  if (hasHostAccount) dsVia.push('deepseek-account')

  // ---------- 5. OpenCode（Go 订阅制 / Zen API 按量计费）----------
  // Go 与 Zen 使用不同计费方式：宿主里 opencode-go* 路由或 OPENCODE_GO_API_KEY 认定为订阅制；
  // 独立 OPENCODE_ZEN_API_KEY（或宿主 Zen 路由）认定为 API 按量。OPENCODE_API_KEY 含义模糊，
  // 只有不存在任何 Go 证据时才归为 API，避免把订阅制密钥误显示成按量计费。
  const isOpenCodeGoId = (id) => /^opencode[-_]go(?:[-_/].*)?$/i.test(String(id || ''))
  let opencodeGo = null
  let opencodeApi = null
  let opencodeConsole = null
  const opencodeVia = []
  for (const entry of hostMap.opencode) {
    if (!entry.apiKey) continue
    if (isOpenCodeGoId(entry.providerId)) {
      if (!opencodeGo) {
        opencodeGo = { apiKey: entry.apiKey, baseURL: entry.baseURL || env.OPENCODE_GO_BASE_URL || null, sourceRef: entry.apiKeyEnv || entry.providerId }
        opencodeVia.push(entry.via)
      }
    } else if (!opencodeApi) {
      opencodeApi = { apiKey: entry.apiKey, baseURL: entry.baseURL || env.OPENCODE_ZEN_BASE_URL || null, sourceRef: entry.apiKeyEnv || entry.providerId }
      opencodeVia.push(entry.via)
    }
  }
  if (!opencodeGo) {
    const hit = await resolveFirstCredential(['OPENCODE_GO_API_KEY'], { credentials, readCred: readCredentialFn })
    if (hit) {
      opencodeGo = { apiKey: hit.value, baseURL: env.OPENCODE_GO_BASE_URL || null, sourceRef: hit.name }
      opencodeVia.push(hit.name)
    }
  }
  if (!opencodeApi) {
    const hit = await resolveFirstCredential(['OPENCODE_ZEN_API_KEY'], { credentials, readCred: readCredentialFn })
    if (hit) {
      opencodeApi = { apiKey: hit.value, baseURL: env.OPENCODE_ZEN_BASE_URL || null, sourceRef: hit.name }
      opencodeVia.push(hit.name)
    } else if (!opencodeGo) {
      const loose = await resolveFirstCredential(['OPENCODE_API_KEY'], { credentials, readCred: readCredentialFn })
      if (loose) {
        opencodeApi = { apiKey: loose.value, baseURL: env.OPENCODE_ZEN_BASE_URL || null, sourceRef: loose.name }
        opencodeVia.push(loose.name)
      }
    }
  }
  // OpenCode Zen 的钱包余额不在推理 API 中：只有显式提供 Console 会话与工作区 ID 才尝试读 Console。
  // 会话仅交给适配器发往固定的 opencode.ai host，不写入任何快照或错误正文。
  const consoleCookieHit = await resolveFirstCredential(['OPENCODE_CONSOLE_COOKIE'], { credentials, readCred: readCredentialFn })
  const consoleCookie = consoleCookieHit?.value || (typeof env.OPENCODE_CONSOLE_COOKIE === 'string' ? env.OPENCODE_CONSOLE_COOKIE.trim() : '')
  if (consoleCookie) {
    const orgHit = await resolveFirstCredential(['OPENCODE_CONSOLE_ORG_ID'], { credentials, readCred: readCredentialFn })
    const orgId = orgHit?.value || (typeof env.OPENCODE_CONSOLE_ORG_ID === 'string' ? env.OPENCODE_CONSOLE_ORG_ID.trim() : '')
    if (orgId) {
      opencodeConsole = { session: consoleCookie, orgId, sourceRef: consoleCookieHit?.name || 'OPENCODE_CONSOLE_COOKIE' }
      opencodeVia.push(consoleCookieHit?.name || 'OPENCODE_CONSOLE_COOKIE')
    }
  }

  // ---------- 6. OpenAI Platform（龙娘 API：Pro 订阅赠送的 API credits）----------
  let openaiApi = null
  const openaiVia = []
  for (const entry of hostMap.openai) {
    if (!entry.apiKey || openaiApi) continue
    openaiApi = { apiKey: entry.apiKey, baseURL: entry.baseURL || env.OPENAI_BASE_URL || null, sourceRef: entry.apiKeyEnv || entry.providerId }
    openaiVia.push(entry.via)
  }
  if (!openaiApi) {
    const hit = await resolveFirstCredential(['OPENAI_API_KEY'], { credentials, readCred: readCredentialFn })
    if (hit) {
      openaiApi = { apiKey: hit.value, baseURL: env.OPENAI_BASE_URL || null, sourceRef: hit.name }
      openaiVia.push(hit.name)
    }
  }
  // API 额度（credit_grants）只认平台会话 sess-；可选显式提供，否则适配器尝试从本机 Chromium 登录态换取。
  const openaiSessionHit = await resolveFirstCredential(['OPENAI_SESSION_KEY'], { credentials, readCred: readCredentialFn })
  const openaiSessionKey = openaiSessionHit && typeof openaiSessionHit.value === 'string' && /^sess-/.test(openaiSessionHit.value.trim())
    ? openaiSessionHit.value.trim()
    : null

  return {
    // GLM 是主频道；这里只提供宿主里真实配置的接入清单，用于按当前 provider 选对凭据与接口。
    glm: {
      detected: hostMap.glm.some((entry) => !!entry.apiKey),
      detectedVia: [...new Set(hostMap.glm.filter((entry) => entry.apiKey).map((entry) => entry.via))],
      routes: hostMap.glm.map(({ providerId, apiKeyEnv, baseURL, apiKey, via }) => ({ providerId, apiKeyEnv, baseURL, apiKey, via })),
    },
    kimi: {
      detected: !!(kimiCoding || kimiMoonshot),
      detectedVia: [...new Set(kimiVia)],
      coding: kimiCoding,
      moonshot: kimiMoonshot,
    },
    grok: {
      detected: !!(grokManagement || grokApi),
      detectedVia: [...new Set(grokVia)],
      management: grokManagement,
      api: grokApi,
    },
    qwen: {
      detected: !!qwenDashscope,
      detectedVia: [...new Set(qwenVia)],
      dashscope: qwenDashscope,
    },
    deepseek: {
      detected: hasOfficialKey || hasHostAccount,
      detectedVia: [...new Set(dsVia)],
      hasOfficialKey,
      hasHostAccount,
    },
    opencode: {
      detected: !!(opencodeGo || opencodeApi || opencodeConsole),
      detectedVia: [...new Set(opencodeVia)],
      go: opencodeGo,
      api: opencodeApi,
      console: opencodeConsole,
    },
    openai: {
      detected: !!openaiApi,
      detectedVia: [...new Set(openaiVia)],
      api: openaiApi,
      sessionKey: openaiSessionKey,
      sessionSourceRef: openaiSessionKey ? (openaiSessionHit?.name || 'OPENAI_SESSION_KEY') : null,
    },
  }
}
