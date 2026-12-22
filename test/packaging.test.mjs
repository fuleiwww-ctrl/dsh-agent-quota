// 独立性与市场发布规范测试：验证无外部插件依赖、默认不隐藏其他插件 DOM、清单/元数据/图标/预览图全部合规。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.dirname(here)

function loadClientInternals(storageInit = {}) {
  const store = new Map(Object.entries(storageInit))
  const sandbox = {
    window: {},
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)) },
      removeItem: (k) => { store.delete(k) },
    },
    console,
    Date,
    Math,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  }
  sandbox.window = sandbox
  sandbox.window.__ModuleLoader__ = { load() {} }
  const code = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
  vm.runInNewContext(code, sandbox, { filename: 'client.js' })
  return sandbox.__AgentQuotaInternals
}

test('代码完全独立：不调用任何 /api/token-monitor/* 接口且不硬依赖 dsh-damage-pulse/dsh-pet', () => {
  const runtimeFiles = [
    'index.js',
    'client.js',
    'preview/harness.html',
    ...fs.readdirSync(path.join(root, 'lib')).filter((f) => f.endsWith('.js')).map((f) => path.join('lib', f)),
    ...fs.readdirSync(path.join(root, 'lib', 'adapters')).filter((f) => f.endsWith('.js')).map((f) => path.join('lib', 'adapters', f)),
  ]
  for (const rel of runtimeFiles) {
    const content = fs.readFileSync(path.join(root, rel), 'utf8')
    assert.ok(!/\/api\/token-monitor/i.test(content), `${rel} 不得调用 /api/token-monitor/*`)
    assert.ok(!/import\s+[^;]*['"]dsh-(?:damage-pulse|pet|token-monitor)['"]/i.test(content), `${rel} 不得静态依赖第三方插件包`)
  }
})

test('默认不隐藏其他插件 DOM：readTakeoverLegacyFee 缺省返回 false，仅显式开启后才返回 true', () => {
  const fresh = loadClientInternals({})
  assert.equal(fresh.readTakeoverLegacyFee(), false, '初次安装默认关闭隐藏其他插件 DOM')

  const disabled = loadClientInternals({ 'dsh-agent-quota.takeover-legacy-fee.v1': '0' })
  assert.equal(disabled.readTakeoverLegacyFee(), false)

  const enabled = loadClientInternals({ 'dsh-agent-quota.takeover-legacy-fee.v1': '1' })
  assert.equal(enabled.readTakeoverLegacyFee(), true)

  const clientSrc = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
  assert.match(clientSrc, /隐藏 dsh-damage-pulse 悬浮余额条（默认关闭，共存时按需开启）/, '设置抽屉应有显式开关')
})

test('package.json 与 DSH 市场发布规范完全合规', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.private, undefined, '可发布包不得设置 private: true')
  assert.equal(pkg.name, 'dsh-agent-quota')
  assert.match(pkg.version, /^\d+\.\d+\.\d+/)
  assert.equal(pkg.license, 'MIT')
  assert.ok(typeof pkg.description === 'string' && pkg.description.length >= 20)
  assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.includes('dsh-plugin'))
  assert.ok(typeof pkg.engines?.dsh === 'string' && pkg.engines.dsh.includes('0.3.0-rc.1'))
  assert.ok(typeof pkg.engines?.node === 'string' && pkg.engines.node.includes('22'))
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.equal(pkg.exports?.['.'], './index.js')
  assert.equal(pkg.exports?.['./client'], './client.js')
  assert.equal(pkg.exports?.['./locale/*.json'], './locale/*.json')
  assert.equal(pkg.exports?.['./icon'], './icon.svg')
  assert.equal(pkg.dependencies, undefined, '保持零运行时第三方 npm 依赖')

  assert.ok(Array.isArray(pkg.files) && pkg.files.length > 0)
  for (const entry of pkg.files) {
    assert.ok(fs.existsSync(path.join(root, entry)), `files 白名单条目必须存在：${entry}`)
    assert.ok(!/^test\b|^preview\b|^assets\/art-v[3456]/i.test(entry), `发布包不应打包测试/临时废料：${entry}`)
  }

  const patch = fs.readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /name:\s*dsh-agent-quota/)
})

test('locale 元数据、icon.svg 与 docs/DETAIL + 640x300 preview.svg 符合 dsh-doc 规范', () => {
  const en = JSON.parse(fs.readFileSync(path.join(root, 'locale', 'en.json'), 'utf8'))
  const zh = JSON.parse(fs.readFileSync(path.join(root, 'locale', 'zh.json'), 'utf8'))
  assert.equal(en.meta.title, 'Agent resource monitor')
  assert.equal(en.meta.detail, 'docs/DETAIL.md')
  assert.equal(zh.meta.title, '多智能体资源监控')
  assert.equal(zh.meta.detail, 'docs/DETAIL.zh.md')
  assert.ok(en.meta.description.length > 80 && zh.meta.description.length > 80)

  // icon.svg 规范检查（artwork.md）
  const iconPath = path.join(root, 'icon.svg')
  const iconSvg = fs.readFileSync(iconPath, 'utf8')
  assert.ok(fs.statSync(iconPath).size <= 256 * 1024)
  assert.match(iconSvg, /width="36"/)
  assert.match(iconSvg, /height="36"/)
  assert.match(iconSvg, /viewBox="0 0 36 36"/)
  assert.ok(!/<(?:script|style|text|image|foreignObject|rect\s+x="0"|rect\s+x="2")\b/i.test(iconSvg), 'icon.svg 不得包含脚本/样式/text/image/背景块')

  // docs/DETAIL*.md 单行图片规范检查（plugin-details.md）
  for (const rel of ['docs/DETAIL.md', 'docs/DETAIL.zh.md']) {
    const lines = fs.readFileSync(path.join(root, rel), 'utf8').trim().split(/\r?\n/)
    assert.equal(lines.length, 1, `${rel} 应仅包含一行图片引用`)
    assert.match(lines[0], /^!\[.+\]\(preview\.svg\)$/)
  }

  // docs/preview.svg 规范检查（640x300、无文本/脚本/样式/动画/远程资源、<=1MiB）
  const previewPath = path.join(root, 'docs', 'preview.svg')
  const previewSvg = fs.readFileSync(previewPath, 'utf8')
  const previewBytes = fs.statSync(previewPath).size
  assert.ok(previewBytes > 1000 && previewBytes <= 1024 * 1024, `preview.svg 应 <= 1MiB，当前 ${previewBytes}`)
  assert.match(previewSvg, /width="640"/)
  assert.match(previewSvg, /height="300"/)
  assert.match(previewSvg, /viewBox="0 0 640 300"/)
  assert.ok(!/<(?:script|style|text|foreignObject|animate|animateTransform|set)\b/i.test(previewSvg), 'preview.svg 不得包含 script/style/text/foreignObject/animation')
  assert.ok(!/\bon[a-z]+\s*=/i.test(previewSvg), 'preview.svg 不得包含事件处理器属性')
  // 允许 xmlns="http://www.w3.org/2000/svg"，禁止其他远程链接
  const stripped = previewSvg.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '')
  assert.ok(!/https?:\/\//i.test(stripped), 'preview.svg 不得引用任何远程 URL')

  // LICENSE 含 MIT 与 dsh-damage-pulse 署名
  const license = fs.readFileSync(path.join(root, 'LICENSE'), 'utf8')
  assert.match(license, /MIT License/)
  assert.match(license, /dsh-damage-pulse/)
})

test('产品诚实性说明：界面浮层/设置、README、locale 与 CHANGELOG 均明确自有账本起始口径与估算边界', () => {
  const clientSrc = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8')
  const changelog = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8')
  const en = JSON.parse(fs.readFileSync(path.join(root, 'locale', 'en.json'), 'utf8'))
  const zh = JSON.parse(fs.readFileSync(path.join(root, 'locale', 'zh.json'), 'utf8'))

  // 界面 tooltip + 设置抽屉必须可见：实时账本不静默回填；历史只经显式只读迁移合并；费用为估算、以官方账单为准
  assert.match(clientSrc, /自首次运行起实时统计，不会静默回填历史或其他插件账本/)
  assert.match(clientSrc, /仅在手动运行只读迁移工具后按事件去重合并/)
  assert.match(clientSrc, /实际扣费以官方账单为准/)
  assert.match(clientSrc, /今日费用（估算）/)
  assert.match(clientSrc, /自本插件 0\.14\.0 首次运行起实时记录，不会静默回填历史或其他插件账本/)
  assert.match(clientSrc, /仅在手动运行只读迁移工具后按事件去重并入统计/)

  // 文档与双语元数据同步说明
  assert.match(readme, /不会静默回填/)
  assert.match(readme, /只读增量迁移/)
  assert.match(readme, /实际扣费以官方账单为准/)
  assert.match(changelog, /不会静默回填/)
  assert.match(changelog, /实际扣费以官方账单为准/)
  assert.match(zh.meta.description, /不会静默回填历史或其他插件账本/)
  assert.match(zh.meta.description, /实际扣费以官方账单为准/)
  assert.match(en.meta.description, /never silently backfills historical/i)
  assert.match(en.meta.description, /official billing statements/i)
})
