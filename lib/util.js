// 公共小工具：只做数值收敛、凭据读取、脱敏和原子写文件。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function clampPercent(n) {
  const v = Number(n)
  if (!Number.isFinite(v)) return null
  return Math.min(100, Math.max(0, Math.round(v * 100) / 100))
}

export function homeDir() {
  return process.env.USERPROFILE || os.homedir()
}

// 凭据文件按 (路径, 修改时间, 大小) 做内存缓存：每 5 秒轮询时不必反复读盘，文件一改立刻失效。
const credentialCache = new Map()
function escapeRegExp(text) { return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }

/** 读凭据但不外泄：优先环境变量，其次 $DSH_HOME（缺省 ~/.dsh）下 .credentials.yaml 的同名键。
 *  支持 "带空格的值"、'单引号值'，以及值后面跟的 ` # 注释`（引号内的 # 保留）。 */
export function readCredential(name) {
  const fromEnv = process.env[name]
  if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim()
  try {
    const dshHome = process.env.DSH_HOME || path.join(homeDir(), '.dsh')
    const p = path.join(dshHome, '.credentials.yaml')
    const st = fs.statSync(p)
    const sig = p + '|' + st.mtimeMs + '|' + st.size
    const hit = credentialCache.get(name)
    if (hit && hit.sig === sig) return hit.value
    const text = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')
    const m = text.match(new RegExp('^[ \\t]*' + escapeRegExp(name) + '[ \\t]*:[ \\t]*(.*)$', 'm'))
    let value = null
    if (m) {
      let raw = m[1].trim()
      const quote = raw[0]
      if (quote === '"' || quote === "'") {
        const end = raw.indexOf(quote, 1)
        value = (end > 0 ? raw.slice(1, end) : raw.slice(1)).trim()
      } else {
        const comment = raw.search(/[ \t]#/)
        if (comment >= 0) raw = raw.slice(0, comment)
        value = raw.trim()
      }
    }
    credentialCache.set(name, { sig, value })
    return value || null
  } catch {
    return null
  }
}

/** 任何要展示给界面的错误原因都先过这里，避免把 token/路径细节带出去。 */
export function sanitizeReason(msg, max = 220) {
  const text = String(msg ?? '')
    .replace(/(sk-|AIza|Bearer\s+)[A-Za-z0-9_\-\.]+/gi, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
  return text.slice(0, max)
}

export function readJsonFile(p, fallback) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch {
    return fallback
  }
}

export function writeJsonAtomic(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  const tmp = p + '.tmp-' + process.pid + '-' + Date.now()
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  fs.renameSync(tmp, p)
}

export function tailText(file, maxBytes) {
  let fd
  try {
    fd = fs.openSync(file, 'r')
    const size = fs.fstatSync(fd).size
    const start = Math.max(0, size - maxBytes)
    const buf = Buffer.alloc(size - start)
    fs.readSync(fd, buf, 0, buf.length, start)
    return buf.toString('utf8')
  } catch {
    return ''
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* ignore */ } }
  }
}
