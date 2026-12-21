// 运行：node preview/run-preview.mjs
// 用本机 Edge 无头模式加载 harness.html，真实渲染 client.js，生成对照实拍并执行完整断言。
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const shots = path.join(here, 'shots')
fs.mkdirSync(shots, { recursive: true })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim()
const near = (a, b, eps = 1.2) => Math.abs(a - b) <= eps
const edge = [
  process.env.MSEDGE_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
].filter(Boolean).find((p) => fs.existsSync(p))
if (!edge) throw new Error('未找到 Microsoft Edge，可设置 MSEDGE_PATH 指向 msedge.exe')
const tmpBase = os.tmpdir()
const profile = fs.mkdtempSync(path.join(tmpBase, 'dsh-agent-quota-preview-'))
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer()
  s.once('error', reject)
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
})
const port = await freePort()
const child = spawn(edge, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', '--disable-sync', '--disable-component-update', '--disable-background-networking',
  '--allow-file-access-from-files', '--force-color-profile=srgb',
  '--user-data-dir=' + profile, '--remote-debugging-port=' + port, '--window-size=1680,960', 'about:blank',
], { stdio: 'ignore' })

let cdp = null
let passed = 0
const check = (cond, label) => { if (!cond) throw new Error('检查失败：' + label); passed++; console.log('PASS ' + label) }

try {
  let target = null
  for (let i = 0; i < 100 && !target; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      target = list.find((t) => t.type === 'page')
    } catch { /* 启动中 */ }
    if (!target) await sleep(120)
  }
  if (!target) throw new Error('Edge 调试端口未就绪')
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true }) })
  let seq = 0
  const pending = new Map()
  const pageErrors = []
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') pageErrors.push(msg.params.entry.text)
    if (msg.method === 'Runtime.exceptionThrown') pageErrors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text)
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') pageErrors.push(msg.params.args.map((a) => a.value || a.description || '').join(' '))
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id); pending.delete(msg.id)
      if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result)
    }
  })
  cdp = {
    send(method, params = {}) { return new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })) }) },
    close() { try { ws.close() } catch { /* ignore */ } },
  }
  const send = cdp.send
  await send('Page.enable')
  await send('Runtime.enable')
  await send('Log.enable')

  let vw = 611, vh = 291
  async function viewport(width, height, dsf = 2) {
    vw = width; vh = height
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dsf, mobile: false })
  }
  async function evaluate(expression) {
    const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (res.exceptionDetails) throw new Error('页面脚本出错：' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text))
    return res.result.value
  }
  async function openPreview(params, waitExpr) {
    const url = pathToFileURL(path.join(here, 'harness.html')).href + '?' + new URLSearchParams(params).toString()
    await send('Page.navigate', { url })
    await sleep(200)
    for (let i = 0; i < 80; i++) {
      try { if (await evaluate(`!!(${waitExpr || 'window.__previewReady'})`)) break } catch { /* 导航中 */ }
      await sleep(80)
    }
    await sleep(450)
  }
  const rects = (selector) => evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(selector)})).map(e=>{const r=e.getBoundingClientRect();return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height}})`)
  const rectOne = async (selector) => (await rects(selector))[0] || null
  const text = (selector) => evaluate(`(document.querySelector(${JSON.stringify(selector)})||{innerText:''}).innerText`)
  const texts = (selector) => evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(selector)})).map(e=>e.innerText)`)
  const textContents = (selector) => evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(selector)})).map(e=>e.textContent)`)
  const rectByText = (selector, needle) => evaluate(`(()=>{const e=Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(x=>x.textContent.includes(${JSON.stringify(needle)}));if(!e)return null;const r=e.getBoundingClientRect();return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,x:r.left+r.width/2,y:r.top+r.height/2}})()`)
  const nestedRect = (rowSel, rowText, innerSel) => evaluate(`(()=>{const row=Array.from(document.querySelectorAll(${JSON.stringify(rowSel)})).find(x=>x.textContent.includes(${JSON.stringify(rowText)}));if(!row)return null;const e=row.querySelector(${JSON.stringify(innerSel)});if(!e)return null;const r=e.getBoundingClientRect();return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,x:r.left+r.width/2,y:r.top+r.height/2}})()`)

  async function mouseMove(x, y) { await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 }) }
  async function clickAt(x, y, button = 'left') {
    await mouseMove(x, y); await sleep(35)
    const buttons = button === 'right' ? 2 : 1
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons, clickCount: 1 })
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: 1 })
  }
  async function key(k, vk) {
    for (const type of ['keyDown', 'keyUp']) {
      await send('Input.dispatchKeyEvent', { type, key: k, code: k, windowsVirtualKeyCode: vk, text: k === 'Enter' && type === 'keyDown' ? '\r' : '' })
    }
  }
  const esc = () => key('Escape', 27)

  async function hoverChannel(index) {
    const channels = await rects('.aq-chan')
    const c = channels[index]
    if (!c) throw new Error('找不到仪表 ' + index)
    await mouseMove(c.left + c.width / 2, c.top + 48)
    await sleep(300)
    const tip = await rectOne('.aq-tip')
    if (!tip) throw new Error('悬停后没有出现详情：' + index)
    return { channels, tip }
  }
  async function capture(name, selectors = ['.aq-card'], margin = 20) {
    const boxes = (await Promise.all(selectors.map((s) => rects(s)))).flat().filter(Boolean)
    if (!boxes.length) throw new Error('截屏目标不存在：' + name)
    const minX = Math.min(...boxes.map((b) => b.left)), minY = Math.min(...boxes.map((b) => b.top))
    const maxX = Math.max(...boxes.map((b) => b.right)), maxY = Math.max(...boxes.map((b) => b.bottom))
    const x = Math.max(0, Math.floor(minX - margin)), y = Math.max(0, Math.floor(minY - margin))
    const right = Math.min(vw, Math.ceil(maxX + margin)), bottom = Math.min(vh, Math.ceil(maxY + margin))
    const res = await send('Page.captureScreenshot', { format: 'png', fromSurface: true, clip: { x, y, width: right - x, height: bottom - y, scale: 1 } })
    const buf = Buffer.from(res.data, 'base64')
    fs.writeFileSync(path.join(shots, name), buf)
    console.log(`SHOT ${name} ${buf.readUInt32BE(16)}×${buf.readUInt32BE(20)} (${Math.round(buf.length / 1024)} KB)`)
    return { x, y, width: right - x, height: bottom - y }
  }
  async function captureFullViewport(name) {
    const res = await send('Page.captureScreenshot', { format: 'png', fromSurface: true })
    const buf = Buffer.from(res.data, 'base64')
    fs.writeFileSync(path.join(shots, name), buf)
    console.log(`SHOT ${name} ${buf.readUInt32BE(16)}×${buf.readUInt32BE(20)} (${Math.round(buf.length / 1024)} KB)`)
  }
  const stageParams = (demo, extra = {}) => ({ demo, x: '44', y: '32', ...extra })
  const names = async () => (await texts('.aq-chan .aq-name')).join(',')
  const visibleArt = () => evaluate(`(()=>{const ring=Array.from(document.querySelectorAll('.aq-chan img.aq-figure-img')).map(e=>e.dataset.art);const mask=Array.from(document.querySelectorAll('.aq-pool-avatar')).map(e=>e.dataset.poolMood);const mascot=Array.from(document.querySelectorAll('.aq-fee-avatar')).map(e=>({art:e.dataset.art,priceMode:e.dataset.priceMode,vendor:e.dataset.avatarVendor||'',model:e.dataset.avatarModel||'',mood:e.dataset.mascotMood||'',src:e.getAttribute('src')||'',ok:e.complete&&e.naturalWidth===256}));return {ring,mask,mascot:mascot.map(m=>m.art),mascotDetail:mascot}})()`)
  const arcSummary = () => evaluate(`Array.from(document.querySelectorAll('.aq-arc')).map(e=>({channel:e.closest('.aq-chan').dataset.channel,ring:e.dataset.ring,side:e.dataset.side||null,level:e.dataset.level,color:e.dataset.color,stroke:e.getAttribute('stroke'),r:parseFloat(e.getAttribute('r')),dash:e.getAttribute('stroke-dasharray')}))`)
  const reminderGeometry = () => evaluate(`(()=>{
    const box=(e)=>{if(!e)return null;const r=e.getBoundingClientRect();return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,cx:r.left+r.width/2,cy:r.top+r.height/2,width:r.width,height:r.height}};
    const chip=(e)=>({text:e.innerText.trim(),hours:e.dataset.resetHours,pools:e.dataset.pools||e.dataset.pool||'',title:e.title,aria:e.getAttribute('aria-label'),pointer:getComputedStyle(e).pointerEvents,rect:box(e)});
    const card=document.querySelector('.aq-card'), group=document.querySelector('.aq-group');
    const codex=document.querySelector('.aq-chan[data-channel="codex"]'), codexRing=codex.querySelector('.aq-ringwrap');
    const self=group.querySelector('.aq-chan[data-pool="self"]'), external=group.querySelector('.aq-chan[data-pool="external"]');
    const cluster=group.querySelector(':scope > .aq-reset-cluster');
    const codexBadge=codex.querySelector('.aq-reset-badge');
    return {
      card:box(card), scrollWidth:card.scrollWidth, clientWidth:card.clientWidth,
      codex:{slot:box(codex),ring:box(codexRing),badge:codexBadge?chip(codexBadge):null,insideGauge:codex.querySelectorAll('.aq-ringwrap .aq-reset-badge').length},
      group:box(group), cluster:cluster?box(cluster):null, clusterMerged:cluster?cluster.dataset.merged:null, clusterChips:cluster?Array.from(cluster.querySelectorAll('.aq-reset-badge')).map(chip):[], clusterPointer:cluster?getComputedStyle(cluster).pointerEvents:null,
      poolBadgeCounts:Array.from(group.querySelectorAll('.aq-chan')).map(e=>e.querySelectorAll('.aq-reset-badge').length),
      self:box(self), external:box(external), selfRing:box(self.querySelector('.aq-ringwrap')), externalRing:box(external.querySelector('.aq-ringwrap')),
      selfName:box(self.querySelector('.aq-name')), externalName:box(external.querySelector('.aq-name')),
      antiTip:box(group.querySelector(':scope > .aq-tip')),
      glmBadges:document.querySelectorAll('.aq-chan[data-channel="glm"] .aq-reset-badge').length,
      all:[...document.querySelectorAll('.aq-reset-badge')].map(chip)
    };
  })()`)

  // ---------- 1. 参考视口 611×291：健康·谷价（核心对照成片） ----------
  await viewport(611, 291, 1)
  await openPreview({ demo: 'normal', x: '8', y: '16' })
  await mouseMove(2, 2); await sleep(220)
  const full = await rectOne('.aq-card')
  console.log('CARD_SIZE_611', full.width, full.height)
  check(near(full.width, 512, 0.75) && near(full.height, 224.33, 1), `方案 C：保持圆盘与字号，仅收紧间距后尺寸约 512×224（实测 ${full.width}×${full.height}）`)
  const bar = await rectOne('.aq-fee')
  check(near(bar.width, full.width - 2, 1) && near(bar.height, 67, 1), `底部费用栏同宽约 67px 高（实测 ${bar.width}×${bar.height}）`)

  // 常驻纯净性检查（无百分比、无时钟、无标题、无演示水印、悬停浮条常态隐身）
  const cardText = norm(await text('.aq-card'))
  check(!cardText.includes('%') && !cardText.includes('演示数据') && !cardText.includes('本机数据') && !/\d{2}:\d{2}:\d{2}/.test(cardText), '常驻画面干净：无百分比、无时钟、无演示/本机水标')
  check(!(await rectOne('.aq-badge')) && !(await rectOne('.aq-live')) && !(await rectOne('.aq-nums')), 'DOM 中不存在旧常驻头部与常驻百分比行')
  check((await rects('.aq-reset-badge')).length === 0, '周额度重置均超过 48h：健康场景不显示任何倒计时提醒')
  const toolsHiddenStyle = await evaluate(`(()=>{const s=getComputedStyle(document.querySelector('.aq-tools'));return {opacity:s.opacity,pe:s.pointerEvents}})()`)
  check(toolsHiddenStyle.opacity === '0' && toolsHiddenStyle.pe === 'none', '工具浮条在常态下完全透明且不拦截点击')

  // 透明外层点击穿透检查
  const outerHit = await evaluate(`document.elementFromPoint(2, 2)?.tagName`)
  check(outerHit === 'BODY' || outerHit === 'HTML', '卡片外透明区域不截获鼠标事件')

  // 底部图标按实际模型厂商取健康档；DeepSeek 固定健康小鲸鱼，不再因峰谷切换图片（价格徽章仍如实显示）
  const artNormal611 = await visibleArt()
  check(artNormal611.mascot.join(',') === 'deepseek-healthy' && artNormal611.mascotDetail[0].ok && artNormal611.mascotDetail[0].priceMode === 'healthy' && artNormal611.mascotDetail[0].mood === 'healthy' && artNormal611.mascotDetail[0].src === await evaluate(`window.__AgentQuotaInternals.PROVIDER_CHIBI_ART.deepseek.healthy`), '谷价时段：底部 DeepSeek 模型使用健康小鲸鱼（ai-quota-24-v3 deepseek.healthy）且 256px WebP 解码正常')
  check((await text('.aq-rate.valley')) === '谷价' && await evaluate(`document.querySelector('.aq-fee').dataset.priceMode==='valley'`), '健康·谷价：底部费用栏与月牙谷价徽章同源')

  // 截取 611×291 参照纯卡与核心成片 dock-normal.png
  await capture('fallback-compact-normal.png', ['.aq-card'], 0)
  await capture('fallback-v7-healthy.png', ['.aq-card'], 0)

  // ---------- 1.2 参考视口 611×291：低额度·峰价（核心对照成片 dock-low.png） ----------
  await openPreview({ demo: 'medium', x: '8', y: '16' })
  await mouseMove(2, 2); await sleep(220)
  check(await evaluate(`[...document.querySelectorAll('.aq-chan')].map(e=>e.dataset.mood).join()`) === 'calm,strained,critical,depleted', '低额度·峰价六档判定精确：Codex 从容(68%)、Gemini 吃力(38%)、Claude 即将耗尽(8.5%)、GLM 用完(0%)')
  const artStress = await visibleArt()
  check(artStress.ring.join(',') === 'dragon-calm,cat-strained,claude-critical,fox-depleted', '低额度·峰价四枚环心头像精准联动：龙娘从容图、Gemini吃力、Claude即将耗尽、GLM用完')
  check(artStress.mascot.join(',') === 'deepseek-healthy' && artStress.mascotDetail[0].ok && artStress.mascotDetail[0].priceMode === 'healthy' && artStress.mascotDetail[0].mood === 'healthy', '低额度·峰价：底部小鲸鱼仍用健康档，不随峰价/额度低额换脸')
  check(artStress.mascotDetail[0].src === artNormal611.mascotDetail[0].src, '峰价与谷价时段底部头像字节完全相同，不再区分峰谷表情')
  const arcsStress = await arcSummary()
  check(arcsStress.length === 6, 'GLM 0% 不绘制余量弧，仅剩 6 段弧（杜绝 0% 圆头假阳性）')
  check(
    arcsStress.find((a) => a.channel === 'codex' && a.ring === 'primary').color === '#c4adff' &&
    arcsStress.find((a) => a.ring === 'self-5h').color === '#ffc06f' &&
    arcsStress.find((a) => a.ring === 'self-weekly').color === '#e1e8f7' &&
    arcsStress.find((a) => a.ring === 'external-5h').color === '#fd8496' &&
    arcsStress.find((a) => a.ring === 'external-weekly').color === '#e1e8f7',
    '低额度·峰价环色精确联动：Codex紫、Gemini短环浅金#ffc06f/长环亮白、Claude短环红粉#fd8496/长环亮白'
  )
  check(await text('.aq-rate.peak') === '峰价' && !!(await rectOne('.aq-rate.peak circle')) && await evaluate(`document.querySelector('.aq-fee').dataset.priceMode==='peak'`), '峰价琥珀底金色太阳正确显示并与底部头像同源')
  await capture('fallback-compact-low.png', ['.aq-card'], 0)
  await capture('fallback-v7-strained.png', ['.aq-card'], 0)

  // ---------- 1.3 参考视口 611×291：数据不可用（dock-unavailable.png） ----------
  await openPreview({ demo: 'error', x: '8', y: '16' })
  await mouseMove(2, 2); await sleep(220)
  check((await texts('.aq-flag')).join('|').includes('过期'), '过期渠道显示「过期」标记并保留旧值')
  check((await texts('.aq-statustext')).join('|').includes('未登录') && (await texts('.aq-statustext')).join('|').includes('数据异常'), '未登录与数据异常状态分别标明')
  const artErr = await visibleArt()
  check(
    artErr.mascot.join(',') === 'deepseek-healthy' &&
    artErr.mascotDetail[0].priceMode === 'healthy' &&
    artErr.mascotDetail[0].src === artNormal611.mascotDetail[0].src &&
    artErr.mascotDetail[0].src === artStress.mascotDetail[0].src,
    '费用不可用时底部仍是健康小鲸鱼品牌图（不因数据故障换脸），价格徽章独立降级为不可用、不冒充峰价或谷价'
  )
  check(!(await rectOne('.aq-rate.peak')) && (await text('.aq-rate.unknown')) === '不可用' && (await textContents('.aq-stat b')).join(',') === '—,—,—', '费用降级时不冒充谷价/峰价或 0，三栏显示占位符')
  await capture('fallback-compact-unavailable.png', ['.aq-card'], 0)

  // ---------- 1.4 窄窗口自适应（460px 与 380px → dock-narrow.png） ----------
  await viewport(460, 320, 1)
  await openPreview({ demo: 'normal', x: '8', y: '16' })
  await mouseMove(2, 2); await sleep(220)
  const midCard = await rectOne('.aq-card')
  check(midCard.right <= 460 && midCard.width <= 446 && await evaluate(`document.querySelector('.aq-card').scrollWidth <= document.querySelector('.aq-card').clientWidth + 1`), '中窄窗口 460px 下不溢出、无横向滚动')

  await viewport(380, 360, 1)
  await openPreview({ demo: 'normal', x: '8', y: '16' })
  await mouseMove(2, 2); await sleep(220)
  const narrowCard = await rectOne('.aq-card')
  const narrowStats = await rects('.aq-stat')
  check(narrowCard.right <= 380 && narrowCard.bottom <= 360 && await evaluate(`document.querySelector('.aq-card').scrollWidth <= document.querySelector('.aq-card').clientWidth + 1`), '窄窗口 380px 下整卡在视口内且无水平溢出')
  check(narrowStats.length === 3 && narrowStats[1].top > narrowStats[0].bottom - 4, '窄窗口 <=400px 时 footer 重排为两列')
  await capture('fallback-compact-narrow.png', ['.aq-card'], 0)
  await openPreview({ demo: 'low', x: '8', y: '16' })
  await mouseMove(2, 2); await sleep(220)
  const narrowDue = await reminderGeometry()
  check(near(narrowDue.card.width, narrowCard.width, 0.75) && near(narrowDue.card.height, narrowCard.height, 0.75) && narrowDue.scrollWidth <= narrowDue.clientWidth + 1 && narrowDue.all.length === 2,
    '380px 窄窗仍有 Codex 右下与 Antigravity 中间提醒：徽章随容器收紧但不改变整卡尺寸、不造成横向溢出')
  check(narrowDue.all.every((x) => x.rect.left >= narrowDue.card.left && x.rect.right <= narrowDue.card.right && x.rect.top >= narrowDue.card.top && x.rect.bottom <= narrowDue.card.bottom && x.pointer === 'none') && narrowDue.cluster.left >= narrowDue.selfName.right && narrowDue.cluster.right <= narrowDue.externalName.left,
    '窄窗提醒仍完整落在卡内、不重叠两侧角色名、不挡点击')
  await capture('fallback-compact-narrow-reminder.png', ['.aq-card'], 0)

  // ---------- 2. 完整常规视口测试（几何、悬停、峰谷、六档、异常） ----------
  await viewport(619, 700, 2)
  await openPreview(stageParams('normal'))
  await mouseMove(4, 4); await sleep(200)
  check((await names()) === 'Codex,Gemini,Claude,GLM', '四枚仪表按 Codex、Gemini、Claude、GLM 顺序渲染')
  check((await text('.aq-agent')).includes('DeepSeek') && (await text('.aq-rate')) === '谷价' && !!(await rectOne('.aq-rate path')), 'DeepSeek 与谷价月牙')
  check((await texts('.aq-stat span')).join(',') === '余额,今日用量,今日费用', '三组费用标签一致')
  check((await textContents('.aq-stat b')).join(',').replace(/\s+/g, '') === '¥366.19,128.4万tokens,¥3.42', '三组费用数值与单位准确')
  const metrics = await rects('.aq-stat b')
  const feeBox = await rectOne('.aq-fee')
  check(metrics.every((m) => near(m.top, metrics[0].top, 2) && m.right <= feeBox.right), '三列数值基线齐平且无换行越界')
  check(await evaluate(`[...document.querySelectorAll('.aq-stat')].every(e=>getComputedStyle(e).borderLeftWidth==='1px')`), '三列间有 1px 细竖分隔线')

  // 悬停卡片显现克制工具浮条
  const cardRect = await rectOne('.aq-card')
  await mouseMove(cardRect.right - 20, cardRect.top + 16); await sleep(220)
  const toolsShownStyle = await evaluate(`(()=>{const s=getComputedStyle(document.querySelector('.aq-tools'));return {opacity:s.opacity,pe:s.pointerEvents}})()`)
  check(Number(toolsShownStyle.opacity) > 0.9 && toolsShownStyle.pe === 'auto', '鼠标移入卡片后右上克制工具浮条显现并可点击')
  await mouseMove(4, 4); await sleep(220)

  // 峰谷北京时间规则边界检查
  const peak = (d) => evaluate(`__AgentQuotaInternals.isPeak(Date.parse('${d}+08:00'))`)
  for (const [time, value] of [['08:59', false], ['09:00', true], ['12:00', false], ['14:00', true], ['18:00', false]]) {
    check((await peak('2026-12-17T' + time)) === value, '北京时间峰谷边界 ' + time)
  }
  check(!(await peak('2026-12-19T10:00')) && !(await peak('2027-10-01T10:00')), '周末与 2027 国庆全天谷价')
  check((await peak('2028-01-03T10:00')) === null, '超出 2027 节假日表返回 null，不胡猜峰谷')

  // 7 段余量弧几何与参考配色校验
  const arcsNormal = await arcSummary()
  const expectedArcs = [
    { channel: 'codex', ring: 'primary', r: 50, p: 68, color: '#c4adff' },
    { channel: 'codex', ring: 'secondary', r: 42.5, p: 73, color: '#e1e8f7' },
    { channel: 'antigravity', ring: 'self-5h', r: 50, p: 92, color: '#63d8ff' },
    { channel: 'antigravity', ring: 'self-weekly', r: 42.5, p: 96, color: '#e1e8f7' },
    { channel: 'antigravity', ring: 'external-5h', r: 50, p: 74, color: '#ffac7b' },
    { channel: 'antigravity', ring: 'external-weekly', r: 42.5, p: 58, color: '#e1e8f7' },
    { channel: 'glm', ring: 'package', r: 50, p: 82.437222, color: '#d4c6ef' },
  ]
  check(
    arcsNormal.length === 7 && expectedArcs.every((e, i) =>
      arcsNormal[i].channel === e.channel &&
      arcsNormal[i].ring === e.ring &&
      near(arcsNormal[i].r, e.r, 0.01) &&
      near(parseFloat(arcsNormal[i].dash), e.p, 0.05) &&
      arcsNormal[i].color === e.color
    ),
    '7 段余量弧几何（r50/r42.5, pathLength 100）与参考角色配色全部精确'
  )
  check((await evaluate(`document.querySelectorAll('.aq-ring line[stroke="#ffd166"]').length`)) === 1, '仅 Codex 外环绘制金色个人预留刻度线')

  const group = await rectOne('.aq-group'), legend = await rectOne('.aq-legend')
  const rings = await rects('.aq-ring'), figures = await rects('.aq-figure')
  check((await rects('.aq-channels > *')).length === 3 && rings.length === 4, '三组列、四枚独立仪表')
  check((await rects('.aq-group .aq-ring')).length === 2 && (await rects('.aq-group .aq-arc')).length === 4, 'Antigravity 框内两仪表四周期')
  check((await text('.aq-legend')) === 'Antigravity' && near(group.left + group.width / 2, legend.left + legend.width / 2, 1.5) && legend.top < group.top && legend.bottom > group.top, 'Antigravity 缺口标题居中跨上边框')
  check(rings[0].right < group.left && rings[1].left > group.left && rings[2].right < group.right && rings[3].left > group.right, 'Antigravity 分组框仅包裹 Gemini 与 Claude')
  check(rings.every((r, i) => near(r.width, 105, 2.5) && near(r.top, rings[0].top, 1.5) && (!i || r.left > rings[i - 1].right + 16)), '四仪表独立对齐无重叠')
  check(figures.every((r, i) => near(r.left + r.width / 2, rings[i].left + rings[i].width / 2, 1.5) && near(r.top + r.height / 2, rings[i].top + rings[i].height / 2, 1.5) && r.width >= 68 && r.width <= 76), '四枚头像约 70px 且在环心居中无裁切')
  check(rings.every((r) => near(r.width, 104.53, 0.15) && near(r.height, 104.53, 0.15)), '收紧间距后四枚圆盘直径仍保持原值约 104.53px')
  const keptType = await evaluate(`(()=>{const q=s=>document.querySelector(s);const f=e=>getComputedStyle(e).fontSize;const b=Array.from(document.querySelectorAll('.aq-stat b'));return {names:Array.from(document.querySelectorAll('.aq-name')).map(f),legend:f(q('.aq-legend')),agent:f(q('.aq-agent strong')),rate:f(q('.aq-rate')),labels:Array.from(document.querySelectorAll('.aq-stat span')).map(f),numbers:b.map(f),avatar:q('.aq-fee-avatar').getBoundingClientRect().width,ringAvatar:Array.from(document.querySelectorAll('.aq-figure')).map(e=>e.getBoundingClientRect().width),fit:b.every(e=>e.scrollWidth<=e.clientWidth+1&&e.textContent&&e.getBoundingClientRect().right<=q('.aq-card').getBoundingClientRect().right+0.5)}})()`)
  check(keptType.names.every((v) => v === '14.85px') && keptType.legend === '12px' && keptType.agent === '15px' && keptType.rate === '12px' && keptType.labels.every((v) => v === '12px') && keptType.numbers.every((v) => v === '19.602px'), '默认字号全部沿用原值：角色名 14.85px、分组标题 12px、DeepSeek 15px、峰谷与费用标签 12px、金额 19.602px')
  check(near(keptType.avatar, 62, 0.1) && keptType.ringAvatar.length === 4 && keptType.ringAvatar.every((w) => near(w, 71.08, 0.2)) && keptType.fit, 'DeepSeek 费用头像、四枚环心头像与底部金额保持原尺寸且文字无截断')

  const artNormal = await evaluate(`Array.from(document.querySelectorAll('.aq-chan img.aq-figure-img')).map(e=>({art:e.dataset.art,ok:e.complete&&e.naturalWidth===256&&/^data:image\\/webp;base64,/.test(e.getAttribute('src')||'')}))`)
  check(artNormal.length === 4 && artNormal.map((a) => a.art).join(',') === 'dragon-calm,cat-healthy,claude-calm,fox-healthy' && artNormal.every((a) => a.ok), '常规场景六档联动且四枚透明 WebP 解码正常：68%/58% 为从容，92%/82.4% 为元气满满')
  await capture('normal.png')

  // 悬停详情：Codex / Gemini / Claude / GLM / DeepSeek（确认不含阈值比例说明行）
  await hoverChannel(0)
  const tip1 = norm(await text('.aq-tip'))
  check(tip1.includes('Codex · 小龙娘') && tip1.includes('5 小时额度 剩余：68%') && tip1.includes('距离恢复 2小时36分钟') && tip1.includes('周额度 剩余：73%') && tip1.includes('个人预留刻度 30%') && tip1.includes('演示数据'), 'Codex 悬停含双周期余量、恢复时间、预留状态与演示声明')
  check(!tip1.includes('阈值') && !/轻度\s*\d+%|明显\s*\d+%|严重\s*\d+%|剩\s*\d+%\s*线/.test(tip1), '悬停详情不出现阈值比例说明行')
  await capture('hover-codex.png', ['.aq-card', '.aq-tip'])

  await hoverChannel(1)
  const tipGem = norm(await text('.aq-tip'))
  check(tipGem.includes('自家模型') && tipGem.includes('Gemini 4 Neon') && tipGem.includes('5 小时额度 剩余：92%') && !tipGem.includes('Claude Opus'), 'Gemini 悬停独立展示自家池')
  await capture('hover-gemini.png', ['.aq-card', '.aq-tip'])

  await hoverChannel(2)
  const tipCla = norm(await text('.aq-tip'))
  check(tipCla.includes('外包模型') && tipCla.includes('Claude Opus 5.5') && tipCla.includes('5 小时额度 剩余：74%') && !tipCla.includes('Gemini 4 Neon'), 'Claude 悬停独立展示外包池')
  await capture('hover-antigravity.png', ['.aq-card', '.aq-tip'])

  await hoverChannel(3)
  const tipGlm = norm(await text('.aq-tip'))
  check(tipGlm.includes('GLM · 嘎啦嘛') && tipGlm.includes('82,437,222 / 100,000,000') && tipGlm.includes('剩余：82.4%') && tipGlm.includes('套餐到期'), 'GLM 悬停展示 Token 余量与到期')

  // DeepSeek 按钮悬停详情
  const dsBtn = await rectOne('.aq-agent')
  await mouseMove(dsBtn.left + 30, dsBtn.top + 25); await sleep(300)
  const tipDs = norm(await text('.aq-tip'))
  check(tipDs.includes('DeepSeek · 计费摘要') && tipDs.includes('1,284,000') && tipDs.includes('¥3.42') && tipDs.includes('谷价'), 'DeepSeek 悬停展示精确 tokens、费用与时段详情')
  await capture('hover-deepseek.png', ['.aq-card', '.aq-tip'])

  // ---------- 2.5 medium（低额峰价）与 low（全面偏低含内环变色）与 empty（耗尽）与 error（不可用） ----------
  await openPreview(stageParams('medium'))
  await mouseMove(4, 4); await sleep(220)
  await capture('medium.png')
  await hoverChannel(0)
  check(norm(await text('.aq-tip')).includes('角色状态：从容'), '低额峰价场景 Codex 68% 的详情显示从容档')
  await capture('hover-medium-codex.png', ['.aq-card', '.aq-tip'])

  await openPreview(stageParams('low'))
  await mouseMove(4, 4); await sleep(220)
  const arcsLow = await arcSummary()
  check(
    arcsLow.find((a) => a.ring === 'primary').color === '#ff9457' &&
    arcsLow.find((a) => a.ring === 'secondary').color === '#fd8496' &&
    arcsLow.find((a) => a.ring === 'self-5h').color === '#ffc06f' &&
    arcsLow.find((a) => a.ring === 'self-weekly').color === '#ff9457' &&
    arcsLow.find((a) => a.ring === 'external-weekly').color === '#fd8496' &&
    arcsLow.find((a) => a.ring === 'package').color === '#fd8496',
    '全面偏低态（45/30/10）：外环与内环均按新阈值精确变色（38% 浅金、26%/22%/24% 暖橙、8.5% 红粉）'
  )
  check((await visibleArt()).ring.join(',') === 'dragon-critical,cat-exhausted,claude-critical,fox-critical' && (await visibleArt()).mascot.join(',') === 'deepseek-healthy', '全面偏低态（峰价）：龙娘/Claude/GLM 按 8.5% 显示即将耗尽，Gemini 按 22% 显示硬撑；底部小鲸鱼保持健康档')
  const lowDue = await reminderGeometry()
  const cb = lowDue.codex?.badge
  check(lowDue.all.length === 2 && lowDue.all.map((x) => x.text).join(',') === '45h,33h' && lowDue.glmBadges === 0 && lowDue.poolBadgeCounts.join(',') === '0,0' && lowDue.codex.insideGauge === 1,
    '48h 提醒 DOM：Codex 右下角显示 45h；Antigravity 两池同为 33h 时只在中间合成一枚；GLM 无提醒、两池内部不重复')
  check(cb && cb.hours === '45' && cb.pools === 'codex' && cb.title.includes('周额度刷新倒计时') && cb.title.includes('1天21小时') && cb.aria === cb.title,
    'Codex 提醒文案来自周额度真实 resetsAt：45h 倒计时、完整秒级来源对应的天/小时说明与无障碍标签齐全')
  check(cb && cb.rect.cx - lowDue.codex.ring.cx > 30 && cb.rect.cy - lowDue.codex.ring.cy > 30 && cb.rect.bottom < lowDue.codex.ring.bottom && cb.rect.right < lowDue.group.left,
    'Codex 提醒锚定圆环右下角，不遮角色名、不压 Antigravity 分组描边')
  const antiMidX = (lowDue.selfRing.cx + lowDue.externalRing.cx) / 2
  const mergedDue = lowDue.clusterChips[0]
  check(lowDue.clusterMerged === '1' && mergedDue.pools === 'self external' && mergedDue.title.includes('Gemini') && mergedDue.title.includes('Claude') && mergedDue.title.includes('1天9小时') && mergedDue.title.includes('1天8小时'),
    'Antigravity 合并展示仍保留两池各自真实重置时间：Gemini 与 Claude 相差约 30 分钟的取整余量在提示里分别列出，不冒充同一时间戳')
  check(near(lowDue.cluster.cx, antiMidX, 0.6) && lowDue.cluster.left > lowDue.selfName.right + 8 && lowDue.cluster.right < lowDue.externalName.left - 8 && Math.abs(lowDue.cluster.cy - lowDue.selfName.cy) < 3,
    'Antigravity 合并提醒位于 Gemini/Claude 正中间的名字间隙，与两名字同一行且留白清晰')
  check(lowDue.codex.badge.pointer === 'none' && lowDue.clusterPointer === 'none' && near(lowDue.card.width, full.width, 0.75) && near(lowDue.card.height, full.height, 0.75) && lowDue.scrollWidth <= lowDue.clientWidth + 1,
    '提醒只做绝对定位叠层：不拦鼠标、不撑大 512×224 面板、不产生横向溢出')
  await capture('low.png')
  await hoverChannel(0)
  const tipLowCodex = norm(await text('.aq-tip'))
  check(tipLowCodex.includes('已进入个人预留区') && tipLowCodex.includes('角色状态：即将耗尽') && tipLowCodex.includes('预警：明显警告') && tipLowCodex.includes('预警：严重警告') && !tipLowCodex.includes('阈值') && !/剩\s*\d+%\s*线/.test(tipLowCodex), '低额度 Codex 按 8.5% 显示即将耗尽，同时保留预留区与告警文案，不含阈值比例')
  await capture('hover-low.png', ['.aq-card', '.aq-tip'])
  await hoverChannel(2)
  const tipLowClaude = norm(await text('.aq-tip'))
  check(tipLowClaude.includes('预警：严重警告') && !tipLowClaude.includes('阈值') && !/剩\s*\d+%\s*线/.test(tipLowClaude), '低额度 Claude 详情提示严重警告且不含阈值比例')
  await capture('hover-antigravity-low.png', ['.aq-card', '.aq-tip'])

  await openPreview(stageParams('empty'))
  await mouseMove(4, 4); await sleep(220)
  check((await arcSummary()).length === 1 && (await arcSummary())[0].ring === 'secondary' && (await arcSummary())[0].color === '#e1e8f7', '耗尽态：6 个 0% 环不绘弧，仅留 Codex 仍有 52% 的健康内环')
  check((await visibleArt()).ring.join(',') === 'dragon-depleted,cat-depleted,claude-depleted,fox-depleted' && (await visibleArt()).mascot.join(',') === 'deepseek-healthy', '耗尽态（峰价）：四角色切耗尽差分，底部小鲸鱼仍为健康档（底图按模型厂商，不跟随上游余额档）')
  const emptyDue = await reminderGeometry()
  check(emptyDue.codex.badge?.text === '45h' && emptyDue.codex.insideGauge === 1 && emptyDue.glmBadges === 0,
    '耗尽态仍只按各自周额度时间提醒：Codex 显示 45h，GLM 资源包无周窗口不出现倒计时')
  check(emptyDue.all.length === 3 && emptyDue.clusterMerged === '0' && emptyDue.clusterChips.map((x) => x.text).join(',') === '33h,38h' && emptyDue.clusterChips.map((x) => x.pools).join(',') === 'self,external' && emptyDue.clusterChips[0].title.startsWith('Gemini') && emptyDue.clusterChips[1].title.startsWith('Claude'),
    'Antigravity 两池取整小时不同（33h/38h）时中间并排两枚泳池色提醒，各自绑定 Gemini/Claude 的来源与标签')
  check(emptyDue.cluster.left >= emptyDue.selfName.right && emptyDue.cluster.right <= emptyDue.externalName.left && emptyDue.all.every((x) => x.rect.left >= emptyDue.card.left && x.rect.right <= emptyDue.card.right && x.rect.top >= emptyDue.card.top && x.rect.bottom <= emptyDue.card.bottom) && emptyDue.all.every((x) => x.pointer === 'none'),
    '双提醒不重叠两侧角色名、全部落在卡片边界内且不拦截点击')
  await capture('empty.png')
  await hoverChannel(0)
  check(norm(await text('.aq-tip')).includes('额度已耗尽') && norm(await text('.aq-tip')).includes('预计恢复'), '耗尽悬停显示预计恢复时间')
  await capture('hover-empty.png', ['.aq-card', '.aq-tip'])

  await openPreview(stageParams('error'))
  await mouseMove(4, 4); await sleep(220)
  await capture('error.png')
  await hoverChannel(0)
  check(norm(await text('.aq-tip')).includes('已过期，非当前值') && norm(await text('.aq-tip')).includes('81%'), '过期详情展示旧值与非当前值说明')
  await capture('hover-stale.png', ['.aq-card', '.aq-tip'])
  await hoverChannel(1)
  check(norm(await text('.aq-tip')).includes('agy login'), '未登录详情展示授权指引')
  await capture('hover-error.png', ['.aq-card', '.aq-tip'])

  // ---------- 3. 状态同步核心边界单测（45/30/10 新默认阈值全覆盖） ----------
  const syncUnit = await evaluate(`(()=>{
    const api = window.__AgentQuotaInternals;
    const s = api.clientDefaultSettings();
    const defTh = s.alerts.default;
    const defaultThOk = defTh.light === 45 && defTh.warn === 30 && defTh.critical === 10;
    const cases = [
      [100, 'normal', '#c4adff', '#e1e8f7', 'healthy'],
      [45.01, 'normal', '#c4adff', '#e1e8f7', 'calm'],
      [45, 'light', '#ffc06f', '#ffc06f', 'calm'],
      [30.01, 'light', '#ffc06f', '#ffc06f', 'strained'],
      [30, 'warn', '#ff9457', '#ff9457', 'strained'],
      [10.01, 'warn', '#ff9457', '#ff9457', 'exhausted'],
      [10, 'critical', '#fd8496', '#fd8496', 'exhausted'],
      [0.01, 'critical', '#fd8496', '#fd8496', 'critical'],
      [0, 'empty', '#303e54', '#303e54', 'depleted'],
      [null, 'unknown', '#4d607c', '#4d607c', 'unknown'],
    ];
    const boundaryOk = defaultThOk && cases.every(([p, lvl, oc, ic, mood]) => {
      const r = { id: 'p', kind: 'short', remainingPercent: p, thresholds: defTh };
      const ri = { id: 'l', kind: 'long', remainingPercent: p, thresholds: defTh };
      const ev = api.evaluateRings([r], 'codex', s, '#c4adff');
      const evi = api.evaluateRings([ri], 'codex', s, '#c4adff');
      return api.alertLevel(r, defTh) === lvl && ev.rings[0].color === oc && evi.rings[0].color === ic && ev.mood === mood;
    });
    // Codex 外环健康 68%、内环偏低 25%（<=30% 明显警告）
    const codexInnerLow = api.evaluateRings([
      { id: 'primary', kind: 'short', remainingPercent: 68 },
      { id: 'secondary', kind: 'long', remainingPercent: 25 },
    ], 'codex', s, '#c4adff');
    // Gemini 短低(38% 轻度)长健康 vs 短健康长低(8.5% 严重)
    const gemShortLow = api.evaluateRings([
      { id: 'self-5h', kind: 'short', remainingPercent: 38 },
      { id: 'self-weekly', kind: 'long', remainingPercent: 96 },
    ], 'antigravity', s, '#63d8ff');
    const gemLongLow = api.evaluateRings([
      { id: 'self-5h', kind: 'short', remainingPercent: 92 },
      { id: 'self-weekly', kind: 'long', remainingPercent: 8.5 },
    ], 'antigravity', s, '#63d8ff');
    // Gemini 健康 vs Claude 耗尽独立
    const snap = api.buildDemoSnapshot('normal', s, Date.now());
    const anti = snap.channels.find((c) => c.id === 'antigravity');
    const selfPool = anti.pools.find((p) => p.id === 'self');
    const extPool = anti.pools.find((p) => p.id === 'external');
    anti.rings.find((r) => r.id === 'external-5h').remainingPercent = 0;
    const indep1 = [api.moodOfPool(anti, selfPool, s), api.moodOfPool(anti, extPool, s)];
    // GLM 0%
    const glmEmpty = api.evaluateRings([{ id: 'package', kind: 'package', remainingPercent: 0 }], 'glm', s, '#d4c6ef');
    // 自定义逐周期覆盖
    const s2 = api.clientDefaultSettings();
    s2.alerts.antigravity = { 'external-weekly': { light: 65, warn: 60, critical: 55 } };
    const extCustom = api.evaluateRings([{ id: 'external-weekly', kind: 'long', remainingPercent: 58 }], 'antigravity', s2, '#ffac7b');
    // 超过 4 槽分页
    const pages = api.paginateChannels([{ id: 'codex' }, { id: 'antigravity' }, { id: 'glm' }, { id: 'extra1' }, { id: 'extra2' }], 4);
    return {
      boundaryOk,
      codexInnerLowOk: codexInnerLow.rings[0].color === '#c4adff' && codexInnerLow.rings[1].color === '#ff9457' && codexInnerLow.mood === 'strained',
      gemShortLowOk: gemShortLow.rings[0].color === '#ffc06f' && gemShortLow.rings[1].color === '#e1e8f7' && gemShortLow.mood === 'strained',
      gemLongLowOk: gemLongLow.rings[0].color === '#63d8ff' && gemLongLow.rings[1].color === '#fd8496' && gemLongLow.mood === 'critical',
      indepOk: indep1[0] === 'healthy' && indep1[1] === 'depleted',
      glmEmptyOk: glmEmpty.mood === 'depleted' && glmEmpty.rings[0].level === 'empty',
      extCustomOk: extCustom.rings[0].level === 'warn' && extCustom.rings[0].color === '#ff9457' && extCustom.mood === 'calm',
      mascotFixed: api.moodOfMascot() === 'healthy',
      priceModeUnit: api.deepseekPriceMode(true, false) === 'peak'
        && api.deepseekPriceMode(false, false) === 'valley'
        && api.deepseekPriceMode(null, false) === 'neutral'
        && api.deepseekPriceMode(true, true) === 'neutral'
        && api.deepseekPriceMode(false, true) === 'neutral'
        && api.deepseekPriceAvatar(true, false) !== api.deepseekPriceAvatar(false, false)
        && api.deepseekPriceAvatar(true, false) !== api.deepseekPriceAvatar(null, false)
        && api.deepseekPriceAvatar(false, false) !== api.deepseekPriceAvatar(null, false),
      modelVendorUnit: api.resolveModelVendor('deepseek/deepseek-v4.1-flash-1214') === 'deepseek'
        && api.resolveModelVendor('deepseek-ai/DeepSeek-V3') === 'deepseek'
        && api.resolveModelVendor('anthropic/claude-sonnet-4.5') === 'claude'
        && api.resolveModelVendor('google/gemini-2.5-pro') === 'antigravity'
        && api.resolveModelVendor('x-ai/grok-4-fast') === 'grok'
        && api.resolveModelVendor('moonshotai/kimi-k2-thinking') === 'kimi'
        && api.resolveModelVendor('qwen/qwen3-coder') === 'qwen'
        && api.resolveModelVendor('z-ai/glm-4.6') === 'glm'
        && api.resolveModelVendor('openai/gpt-5.1') === 'codex'
        && api.resolveModelVendor('openai/o3-mini') === 'codex'
        && api.resolveModelVendor('meta-llama/llama-4-scout') === null
        && api.resolveModelVendor('kimi-k2-thinking') === 'kimi'
        && api.resolveModelVendor('qwen-max') === 'qwen'
        && api.resolveModelVendor('claude-sonnet-4.5') === 'claude'
        && api.resolveModelVendor('gpt-5') === 'codex'
        && api.footerHealthyAvatar('deepseek') === api.PROVIDER_CHIBI_ART.deepseek.healthy
        && api.footerHealthyAvatar('kimi') === api.PROVIDER_CHIBI_ART.kimi.healthy
        && api.footerHealthyAvatar('grok') === api.PROVIDER_CHIBI_ART.grok.healthy
        && api.footerHealthyAvatar('qwen') === api.PROVIDER_CHIBI_ART.qwen.healthy
        && api.footerHealthyAvatar('glm') === api.CHIBI_ART.glm.healthy
        && api.footerHealthyAvatar('claude') === api.CHIBI_ART.claude.healthy
        && api.footerHealthyAvatar('antigravity') === api.CHIBI_ART.antigravity.healthy
        && api.footerHealthyAvatar('codex') === api.CHIBI_ART.codex.healthy
        && api.resolveFooterAvatarVendor('openrouter', 'qwen/qwen3-coder', 'deepseek/deepseek-v4.1-flash-1214') === 'qwen'
        && api.resolveFooterAvatarVendor('openrouter', null, 'qwen/qwen3-coder') === 'qwen'
        && api.resolveFooterAvatarVendor('openrouter', null, 'openrouter/auto') === 'deepseek',
      pagesOk: pages.length === 2 && pages[0].slots === 4 && pages[1].slots === 2,
    };
  })()`)
  check(syncUnit.boundaryOk, '边界单测：告警环色按原 45/30/10 阈值，六档头像按 70/45/25/10/0 区间独立联动，含 null 未知')
  check(syncUnit.codexInnerLowOk, '边界单测：Codex 外环 68% 健康色、内环 25% 暖橙告警；头像取较低值 25% 切吃力档')
  check(syncUnit.gemShortLowOk && syncUnit.gemLongLowOk, '边界单测：Gemini 短低长健康取 38% 吃力档，短健康长低取 8.5% 即将耗尽档，环色仍各自按阈值')
  check(syncUnit.indepOk, '边界单测：Gemini 元气满满而 Claude 用完时互不影响')
  check(syncUnit.glmEmptyOk && syncUnit.extCustomOk && syncUnit.mascotFixed && syncUnit.priceModeUnit && syncUnit.modelVendorUnit && syncUnit.pagesOk, '边界单测：GLM 0% 用完、逐周期自定义告警不改 58% 的从容头像、模型 slug→厂商→健康档映射全覆盖且不串角色、遗留峰谷图仍完整、超 4 仪表自动分页')

  // ---------- 3.1 周额度重置倒计时：纯函数边界（48h、取整、来源、失效数据） ----------
  const weeklyUnit = await evaluate(`(()=>{
    const api=window.__AgentQuotaInternals, H=3600000, M=60000, T=1800000000000;
    const at=(deltaMs,extra={})=>({id:'weekly',kind:'long',resetsAt:deltaMs===null?null:T+deltaMs,...extra});
    const one=(deltaMs,extra={},now=T)=>api.weeklyResetReminder(at(deltaMs,extra),now);
    const exact48=one(48*H), almost48=one(48*H-1), over48=one(48*H+1), fullDayPlus=one(49*H);
    const frac=one(32.5*H), tiny=one(M), zero=one(0), past=one(-1);
    const missing=[api.weeklyResetReminder({kind:'long'},T),api.weeklyResetReminder({kind:'long',resetsAt:null},T),api.weeklyResetReminder({kind:'long',resetsAt:''},T),api.weeklyResetReminder({kind:'long',resetsAt:'not-a-time'},T),api.weeklyResetReminder({kind:'long',resetsAt:T+10*H},NaN),api.weeklyResetReminder(null,T)];
    const stringTs=api.weeklyResetReminder({id:'weekly',kind:'long',resetsAt:String(T+8*H)},T);
    const wrongKind=[api.weeklyResetReminder({id:'primary',kind:'short',resetsAt:T+5*H},T),api.weeklyResetReminder({id:'package',kind:'package',resetsAt:T+5*H},T)];
    const channel=(quality,state,rings)=>({id:'demo',quality,state,rings});
    const rings=[{id:'short',kind:'short',resetsAt:T+1*H},{id:'week',kind:'long',resetsAt:T+33*H,pool:'self'},{id:'package',kind:'package',resetsAt:T+30*H}];
    const valid=api.weeklyResetReminders(channel('live','ok',rings),T);
    const rejected=[api.weeklyResetReminders(channel('stale','stale',rings),T),api.weeklyResetReminders(channel('error','error',rings),T),api.weeklyResetReminders(channel('pending','loading',rings),T),api.weeklyResetReminders(channel('live','ok',[]),T),api.weeklyResetReminders(null,T)];
    const antiRings=ext=>({id:'antigravity',quality:'live',state:'ok',rings:[{id:'self-weekly',kind:'long',pool:'self',resetsAt:T+33*H},{id:'external-weekly',kind:'long',pool:'external',resetsAt:T+ext}]});
    const sameBucket=api.weeklyResetReminders(antiRings(32.5*H),T), different=api.weeklyResetReminders(antiRings(38*H),T);
    const codex=api.weeklyResetReminders({id:'codex',quality:'live',state:'ok',rings:[{id:'primary',kind:'short',resetsAt:T+2*H},{id:'secondary',kind:'long',resetsAt:T+45*H}]},T);
    return {
      windowMs:api.WEEKLY_RESET_WINDOW_MS,
      exact48Ok:exact48&&exact48.hours===48&&almost48&&almost48.hours===48,
      over48Hidden:!over48&&!fullDayPlus,
      rollupOk:frac&&frac.hours===33&&tiny&&tiny.hours===1&&stringTs&&stringTs.hours===8,
      invalidHidden:!zero&&!past&&missing.every(x=>x===null)&&wrongKind.every(x=>x===null),
      channelFilterOk:valid.length===1&&valid[0].owner==='self'&&valid[0].hours===33&&rejected.every(x=>x.length===0),
      antiBucketsOk:sameBucket.length===2&&sameBucket.map(x=>x.hours).join(',')==='33,33'&&sameBucket.map(x=>x.owner).join(',')==='self,external'&&sameBucket[1].remainingMs===32.5*H&&different.map(x=>x.hours).join(',')==='33,38',
      codexOk:codex.length===1&&codex[0].owner==='codex'&&codex[0].hours===45&&codex[0].remainingMs===45*H
    };
  })()`)
  check(weeklyUnit.windowMs === 172800000 && weeklyUnit.exact48Ok && weeklyUnit.over48Hidden && weeklyUnit.rollupOk && weeklyUnit.invalidHidden,
    '倒计时边界单测：精确 48h 显示 48h、超过 48h 即隐藏；不足整小时向上取整（32.5h→33h、1 分钟→1h）；0/负数/缺失/非法时间/非周窗口均不提醒')
  check(weeklyUnit.channelFilterOk && weeklyUnit.antiBucketsOk && weeklyUnit.codexOk,
    '倒计时来源单测：只取有效实时快照的 long 周窗口，过期/错误/加载中全部隐藏；Gemini 与 Claude 各自取整（32.5h 与 33h 同为 33h、38h 分开），Codex 45h、GLM 资源包不触发')

  // ---------- 4. 右键菜单、设置抽屉、面板显隐 ----------
  await viewport(960, 680, 2)
  await openPreview(stageParams('normal'))
  const card = await rectOne('.aq-card')
  await mouseMove(4, 4); await sleep(150)
  await clickAt(card.right - 8, card.top + 20, 'right')
  await sleep(220)
  const menuText = await text('.aq-menu')
  check(menuText.includes('立即刷新全部渠道') && menuText.includes('显示设置') && menuText.includes('演示场景') && (await rects('.aq-menu .aq-chip')).length === 6, '右键菜单包含刷新、设置与离线演示切换')
  await capture('menu.png', ['.aq-card', '.aq-menu'])

  const menu = () => rectOne('.aq-menu')
  const openMenu = async () => { const r = await rectOne('.aq-card'); await clickAt(r.left + 60, r.top + 8, 'right') }
  async function choose(label, selector = '.aq-mi') {
    const r = await rectByText(selector, label)
    if (!r) throw new Error('找不到 ' + label)
    await clickAt(r.x, r.y)
    await sleep(120)
  }

  await esc()
  check(!(await menu()), 'Esc 关闭右键菜单')
  await evaluate(`const btn=document.querySelector('.aq-chan');btn.focus();btn.dispatchEvent(new KeyboardEvent('keydown',{key:'F10',shiftKey:true,bubbles:true}))`)
  check(!!(await menu()), 'Shift+F10 键盘可打开右键菜单')
  await clickAt(3, 3)
  check(!(await menu()), '点击外部关闭右键菜单')
  await openMenu()
  await evaluate(`window.dispatchEvent(new Event('blur'))`)
  check(!(await menu()), '窗口失焦关闭菜单')

  await openMenu()
  await choose('Antigravity')
  check((await names()) === 'Codex,GLM', '右键隐藏 Antigravity 同步隐藏 Gemini 与 Claude 两池')
  const narrowFeeCard = await rectOne('.aq-card')
  check(near(narrowFeeCard.width, 512, 0.75) && !!(await rectOne('.aq-fee')), '保留费用栏时隐藏单渠道仍保持方案 C 的完整宽费用条（512px）')
  await esc()
  await mouseMove(4, 4); await sleep(200)
  await capture('narrow-fee.png')

  await openMenu()
  await choose('费用摘要')
  check(!(await rectOne('.aq-fee')) && near((await rectOne('.aq-card')).width, 320, 2), '关闭费用摘要后双仪表收窄至 320px')
  await mouseMove(4, 4); await sleep(200)
  await capture('custom.png', ['.aq-card', '.aq-menu'])

  await choose('额度环')
  const colCard1 = await rectOne('.aq-card')
  const expBtn1 = await rectOne('.aq-expand-btn')
  check(!!(await rectOne('.aq-collapsed')) && colCard1.width >= 140 && colCard1.width <= 186 && colCard1.height >= 42 && colCard1.height <= 50, `两面板全隐藏时收起为紧凑小胶囊（实测 ${Math.round(colCard1.width)}×${Math.round(colCard1.height)}）`)
  check(!(await rectOne('.aq-tools')) && !(await rectOne('.aq-dragstrip')) && !(await rectOne('.aq-settings')), '收起态彻底不渲染 toolsBar/dragstrip/settings，绝无按钮遮挡')
  check(!!expBtn1 && expBtn1.width >= 32 && expBtn1.height >= 32, `独立展开按钮点击区达标（实测 ${Math.round(expBtn1.width)}×${Math.round(expBtn1.height)}）`)
  // 真实悬停到展开按钮上并做 elementFromPoint hit-test，确保任何情况下都直接命中展开按钮
  await mouseMove(expBtn1.left + expBtn1.width / 2, expBtn1.top + expBtn1.height / 2); await sleep(220)
  const hitExp = await evaluate(`(()=>{const b=document.querySelector('.aq-expand-btn');const r=b.getBoundingClientRect();const el=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return {hit:!!(el&&(el===b||b.contains(el))),tools:!!document.querySelector('.aq-tools')}})()`)
  check(hitExp.hit && !hitExp.tools, '鼠标悬停展开按钮时 toolsBar 不出现且 elementFromPoint 精确命中展开按钮')
  await openPreview(stageParams('normal'))
  check(!(await rectOne('.aq-fee')) && !(await rectOne('.aq-channels')) && !!(await rectOne('.aq-collapsed')), '重载保留收起态小胶囊偏好')
  // 键盘 Tab 聚焦展开按钮并按 Enter 展开
  await evaluate(`document.querySelector('.aq-expand-btn').focus()`)
  await key('Enter', 13); await sleep(180)
  check(!!(await rectOne('.aq-fee')) && (await rects('.aq-chan')).length === 4 && !(await rectOne('.aq-collapsed')), '键盘 Enter 触发独立展开按钮恢复完整大卡')

  // 收起态专项全覆盖：常规展开→收起底边锚定、settings 曾打开时收起、多状态摘要与三张独立收起截图
  await openPreview(stageParams('normal'))
  await sleep(180)
  const beforeCollapseBox = await rectOne('.aq-card')
  await evaluate(`document.querySelector('.aq-tools .aq-iconbtn[aria-label="收起面板"]').click()`)
  await sleep(180)
  const afterCollapseBox = await rectOne('.aq-card')
  check(near(beforeCollapseBox.bottom, afterCollapseBox.bottom, 2.5), `收起态底边锚定稳定不跳走（展开底=${Math.round(beforeCollapseBox.bottom)}，收起底=${Math.round(afterCollapseBox.bottom)}）`)
  await clickAt(afterCollapseBox.right - 22, afterCollapseBox.top + afterCollapseBox.height / 2)
  await sleep(180)
  const reExpandedBox = await rectOne('.aq-card')
  check(!(await rectOne('.aq-collapsed')) && near(reExpandedBox.width, 512, 0.75) && near(reExpandedBox.bottom, afterCollapseBox.bottom, 2.5), `直接点击收起胶囊右侧展开按钮立即恢复 512px 原始横向完整大卡，且底边稳固（实测 ${reExpandedBox.width}）`)

  await openPreview(stageParams('normal', { settings: '1' }))
  await sleep(180)
  await evaluate(`document.querySelector('.aq-tools .aq-iconbtn[aria-label="收起面板"]').click()`)
  await sleep(180)
  const afterSettingsCollapse = await rectOne('.aq-card')
  check(!(await rectOne('.aq-settings')) && !(await rectOne('.aq-tools')) && !!(await rectOne('.aq-collapsed')) && afterSettingsCollapse.bottom <= 680 - 6, '设置曾打开时点击收起自动关闭设置、移除工具浮条且胶囊稳留视口内')

  // 收起态独立截图与摘要联动断言（normal / medium / low / empty / error / unknown 单测）
  await viewport(300, 120, 2)
  await openPreview({ demo: 'normal', collapsed: '1', x: '24', y: '34' })
  await mouseMove(2, 2); await sleep(200)
  const colNormRect = await rectOne('.aq-card')
  check(colNormRect.width >= 140 && colNormRect.width <= 186 && colNormRect.height >= 42 && colNormRect.height <= 50 && (await text('.aq-col-main')) === '最低 58%' && (await text('.aq-col-sub')) === '谷价' && await evaluate(`document.querySelector('.aq-collapsed').dataset.collapsedState==='normal'`), '收起态（健康谷价）：紧凑尺寸与「最低 58% / 谷价」准确')
  await capture('collapsed-healthy.png', ['.aq-card'], 16)

  await openPreview({ demo: 'low', collapsed: '1', x: '24', y: '34' })
  await mouseMove(2, 2); await sleep(200)
  check((await text('.aq-col-main')) === '最低 8.5%' && (await text('.aq-col-sub')) === '峰价' && await evaluate(`document.querySelector('.aq-collapsed').dataset.collapsedState==='critical'`), '收起态（低额峰价）：「最低 8.5% / 峰价」与红粉告警色同步')
  await capture('collapsed-low.png', ['.aq-card'], 16)

  await openPreview({ demo: 'medium', collapsed: '1', x: '24', y: '34' })
  await mouseMove(2, 2); await sleep(180)
  check((await text('.aq-col-main')) === '耗尽 0%' && (await text('.aq-col-sub')) === '峰价' && await evaluate(`document.querySelector('.aq-collapsed').dataset.collapsedState==='empty'`), '收起态（含耗尽渠道）：同步显示「耗尽 0% / 峰价」')

  await openPreview({ demo: 'error', collapsed: '1', x: '24', y: '34' })
  await mouseMove(2, 2); await sleep(200)
  check((await text('.aq-col-main')) === '旧值 73%' && (await text('.aq-col-sub')) === '数据已过期' && await evaluate(`document.querySelector('.aq-collapsed').dataset.collapsedState==='stale'`), '收起态（过期与异常降级）：标明「旧值 73% / 数据已过期」，不伪装实时健康')
  await capture('collapsed-unavailable.png', ['.aq-card'], 16)

  const colUnit = await evaluate(`(()=>{
    const api = window.__AgentQuotaInternals;
    const s = api.clientDefaultSettings();
    const uLight = api.summarizeCollapsed([{ id:'codex', quality:'live', state:'ok', rings:[{ id:'primary', kind:'short', remainingPercent:45 }] }], s, { balance:100 }, false, [], true);
    const uWarn = api.summarizeCollapsed([{ id:'codex', quality:'live', state:'ok', rings:[{ id:'primary', kind:'short', remainingPercent:28 }] }], s, { balance:100 }, true, [], true);
    const uUnknown = api.summarizeCollapsed([{ id:'glm', quality:'error', state:'error', rings:[] }], s, null, null, [], true);
    const uLoad = api.summarizeCollapsed([{ id:'glm', quality:'pending', state:'loading', rings:[] }], s, null, false, [], true);
    return {
      lightOk: uLight.state === 'light' && uLight.text === '最低 45%' && uLight.subText === '谷价' && uLight.dotColor === '#ffc06f',
      warnOk: uWarn.state === 'warn' && uWarn.text === '最低 28%' && uWarn.subText === '峰价' && uWarn.dotColor === '#ff9457',
      unknownOk: uUnknown.state === 'unknown' && uUnknown.text === '额度未知' && !uUnknown.text.includes('0%'),
      loadOk: uLoad.state === 'loading' && uLoad.text === '读取中…',
    };
  })()`)
  check(colUnit.lightOk && colUnit.warnOk && colUnit.unknownOk && colUnit.loadOk, '收起态摘要单测：45% 浅金、28% 暖橙、全异常回退「额度未知」绝不伪装 0%、加载中标明读取中')
  await evaluate(`localStorage.setItem('dsh-agent-quota.panels.v1', JSON.stringify({ rings: true, fee: true }))`)

  // 打开设置面板并测试全部设置项
  await viewport(720, 860, 2)
  await openPreview(stageParams('normal'))
  await openMenu()
  await choose('显示设置')
  await sleep(250)
  check(!!(await rectOne('.aq-settings')) && !(await menu()), '右键菜单可打开设置面板')
  await mouseMove(4, 4); await sleep(180)
  await capture('settings.png')

  await evaluate(`document.querySelector('.aq-mini[title=下移]').click()`)
  check((await names()) === 'Gemini,Claude,Codex,GLM', '渠道排序按整组移动')
  await evaluate(`const sel=document.querySelector('.aq-select');sel.value='600';sel.dispatchEvent(new Event('change',{bubbles:true}))`)
  check(await evaluate(`document.querySelector('.aq-select').value==='600'`), '刷新间隔可调')
  const slider = await rectOne('.aq-range')
  await clickAt(slider.left + slider.width * 0.65, slider.top + slider.height / 2)
  check(parseInt(await text('.aq-rv')) > 50, 'Codex 个人预留滑块联动更新')

  async function editThreshold(selector, value) {
    await evaluate(`(()=>{const e=document.querySelector('${selector}');e.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,'${value}');e.dispatchEvent(new Event('input',{bubbles:true}));e.blur()})()`)
  }
  await editThreshold('.aq-thline input', 75)
  check(await evaluate(`document.querySelector('[data-channel=codex]').dataset.mood==='calm' && document.querySelector('[data-channel=codex] .aq-arc').dataset.color==='#ffc06f'`), '告警阈值上调至 75% 只把 Codex 环色切为提醒金黄，68% 的头像仍从容')
  await evaluate(`document.querySelector('.aq-link').click()`)
  check((await text('.aq-rv')) === '30%' && await evaluate(`[...document.querySelectorAll('.aq-chan')].map(x=>x.dataset.mood).join()==='calm,healthy,calm,healthy' && document.querySelector('[data-channel=codex] .aq-arc').dataset.color==='#c4adff'`), '恢复默认设置同步还原环色与六档头像，不残留阈值改色')

  // ---------- 5. 宿主生产隔离、默认左下角定位、拖拽与重置、单飞刷新 ----------
  await viewport(960, 640, 1)
  await evaluate(`localStorage.clear()`)
  await openPreview({ host: 1, fixture: 1 })
  await sleep(300)
  const defaultBox = await rectOne('.aq-card')
  check(near(defaultBox.left, 16, 2) && near(defaultBox.bottom, 640 - 16, 4), `默认定位贴近左下角（left=${defaultBox.left}, bottom=${defaultBox.bottom}）`)
  const hostFeeParts = await evaluate(`Array.from(document.querySelectorAll('.aq-stat')).map(e=>({label:e.querySelector(':scope > span').innerText,value:e.querySelector(':scope > b').childNodes[0].textContent.trim(),suffix:(e.querySelector(':scope > b small')||{}).innerText||''}))`)
  check(hostFeeParts.map(x=>x.value.replace(/\s+/g,'')).join(',') === '$42.19,4,321,¥1.25' && hostFeeParts[1].label === '今日用量' && hostFeeParts[1].suffix === 'tokens' && hostFeeParts[1].value === '4,321', '宿主模式真实解析美元余额、原始 token 与人民币费用；横向经典底栏中 tokens 留在数值后，数值为 4,321')
  check((await text('.aq-flag')).includes('读取中'), '宿主加载中显示读取中标记')

  // 真实 DSH 壳层存在底部账户入口时也不再自动上移：不设账户栏避让死区。
  await evaluate(`(() => {
    const footer = document.createElement('div')
    footer.dataset.slot = 'sidebar.footer.action'
    footer.style.cssText = 'position:fixed;left:0;bottom:0;width:260px;height:52px;pointer-events:none'
    const main = document.createElement('div')
    main.dataset.slot = 'main.conversation'
    document.body.append(footer, main)
    window.dispatchEvent(new Event('resize'))
  })()`)
  await sleep(120)
  const shellDefault = await rectOne('.aq-card')
  check(near(shellDefault.left, 16, 2) && near(shellDefault.bottom, 640 - 16, 4), `宿主存在底部账户栏时仍按普通 16px 留白落位，不再避让（bottom=${shellDefault.bottom}）`)

  // 用户可手动拖到画布左下方，限位只防出屏（距边 7px），不能在半空形成不可进入区。
  const cornerStrip = await rectOne('.aq-dragstrip')
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, x: cornerStrip.left + 80, y: cornerStrip.top + 6, clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, x: 24, y: 632 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, x: 24, y: 632, clickCount: 1 })
  await sleep(150)
  const lowerLeft = await rectOne('.aq-card')
  check(near(lowerLeft.left, 7, 2) && near(lowerLeft.bottom, 640 - 7, 2), `手动拖拽可抵达左下角屏幕边界，无额外底部死区（left=${lowerLeft.left}, bottom=${lowerLeft.bottom}）`)

  // 宿主菜单与设置零演示入口
  await openMenu()
  check(!(await rectOne('.aq-menu-chips')) && !/演示|模拟/.test(await text('.aq-menu')), '宿主右键菜单无演示入口')
  await choose('显示设置')
  check(!(await rectOne('.aq-settings .aq-chips .aq-chip')) && !/界面预览|演示数据|关闭演示/.test(await text('.aq-settings')), '宿主设置抽屉无演示入口（常规排程按钮不算演示入口）')
  await evaluate(`document.querySelector('.aq-tools .aq-iconbtn[aria-label="显示设置"]').click()`)

  // 点四仪表打开来源选择菜单；菜单里的「刷新此格」继续提供单渠道单飞刷新，分组标题仍可直接刷新。
  for (const [index, key, id] of [[0, 'codex', 'codex'], [1, 'antigravity:self', 'antigravity'], [2, 'antigravity:external', 'antigravity'], [3, 'glm', 'glm']]) {
    const gauge = (await rects('.aq-chan'))[index]
    await clickAt(gauge.left + gauge.width / 2, gauge.top + 50)
    await sleep(120)
    check(await evaluate(`document.querySelector('.aq-switcher-item.on')?.dataset.target==='${key}' && __calls.length===${index} && document.querySelector('.aq-chan[data-slot="${index}"]')?.getAttribute('aria-expanded')==='true'`), '点击仪表打开来源菜单并标出当前来源 ' + key)
    const refreshBtn = await rectOne('.aq-switcher-refresh')
    await clickAt(refreshBtn.left + refreshBtn.width / 2, refreshBtn.top + refreshBtn.height / 2)
    await sleep(60)
    check(await evaluate(`__calls.length===${index + 1} && __calls[${index}].channel==='${id}' && !document.querySelector('.aq-switcher')`), '菜单单渠道刷新并收起 ' + id)
    await sleep(380)
  }
  const leg = await rectOne('.aq-legend')
  const legHit = await evaluate(`(()=>{const b=document.querySelector('.aq-legend');const r=b.getBoundingClientRect();return Array.from({length:5},(_,i)=>document.elementFromPoint(r.left+r.width/2,r.top+2+(r.height-4)*i/4)).every(e=>e&&(e===b||b.contains(e)))})()`)
  check(legHit, 'Antigravity 标题整条可点击，不被透明拖拽条或工具条拦截')
  await clickAt(leg.left + 14, leg.top + 8)
  check(await evaluate(`__calls[4].channel==='antigravity'`), '点击 Antigravity 分组标题刷新同一渠道')
  await sleep(380)
  await evaluate(`document.querySelector('.aq-tools .aq-iconbtn').click()`)
  check(await evaluate(`JSON.stringify(__calls[5])==='{}'`), '悬浮工具条刷新全部请求体正确')
  await sleep(380)

  // 拖拽卡片顶部到右上附近并持久化，随后通过菜单重置回左下角
  const strip = await rectOne('.aq-dragstrip')
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, x: strip.left + 80, y: strip.top + 6, clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, x: 400, y: 120 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, x: 400, y: 120, clickCount: 1 })
  await sleep(150)
  const dragged = await rectOne('.aq-card')
  check(dragged.left > 200 && dragged.top < 180, '真实拖拽移动位置成功')
  await openPreview({ host: 1, fixture: 1 })
  const restored = await rectOne('.aq-card')
  check(near(restored.left, dragged.left, 2) && near(restored.top, dragged.top, 2), '页面重载恢复拖拽记忆位置')
  await openMenu()
  await choose('重置悬浮窗位置')
  const resetBox = await rectOne('.aq-card')
  check(near(resetBox.left, 16, 2) && near(resetBox.bottom, 640 - 16, 4), '重置位置回到左下角并落盘')

  // 宿主生产路径真实时钟注入测试（无 demoTools）：峰价 10:00 → 左图，谷价 22:00 → 右图，2028 超界 → 中性图不冒充
  await openPreview({ host: 1, fixture: 1, clock: '2026-12-17T10:00:00+08:00' })
  await sleep(250)
  const hostPeakArt = await visibleArt()
  check(hostPeakArt.mascot.join(',') === 'deepseek-healthy' && (await text('.aq-rate.peak')) === '峰价' && hostPeakArt.mascotDetail[0].mood === 'healthy', '宿主生产路径（工作日 10:00 北京时间）：峰价徽章如实显示峰价，底部小鲸鱼仍为健康档')
  await capture('host-clock-peak.png', ['.aq-card'], 0)

  await openPreview({ host: 1, fixture: 1, clock: '2026-12-17T22:00:00+08:00' })
  await sleep(250)
  const hostValleyArt = await visibleArt()
  check(hostValleyArt.mascot.join(',') === 'deepseek-healthy' && (await text('.aq-rate.valley')) === '谷价' && hostValleyArt.mascotDetail[0].src === hostPeakArt.mascotDetail[0].src, '宿主生产路径（工作日 22:00 北京时间）：谷价徽章如实显示谷价，底部小鲸鱼与峰价时完全相同（健康档）')

  await openPreview({ host: 1, fixture: 1, clock: '2028-01-03T10:00:00+08:00' })
  await sleep(250)
  const hostUnknownArt = await visibleArt()
  check(hostUnknownArt.mascot.join(',') === 'deepseek-healthy' && hostUnknownArt.mascotDetail[0].src === hostPeakArt.mascotDetail[0].src && !(await rectOne('.aq-rate')), '宿主生产路径（2028 超出节假日表）：仍显示健康小鲸鱼品牌图，同时隐藏峰谷徽章，不冒充峰价/谷价')

  // 无费用接口的宿主静默隐藏费用栏
  await openPreview({ host: 1 })
  check(!(await rectOne('.aq-fee')), '宿主无费用接口时静默隐藏费用栏，不报错')

  // ---------- 5.5 横竖双排布：原横版不缩放；竖排只换 2×2 摆放，环、头像、字和徽章沿用横排原始规格 ----------
  const layoutInfo = () => evaluate(`(()=>{
    const box=e=>{if(!e)return null;const r=e.getBoundingClientRect();return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height,cx:r.left+r.width/2,cy:r.top+r.height/2}};
    const ty=e=>{if(!e)return null;const s=getComputedStyle(e);return {fs:s.fontSize,fw:s.fontWeight,lh:s.lineHeight,ff:s.fontFamily,pad:s.padding,gap:s.gap,color:s.color,bg:s.backgroundColor,radius:s.borderRadius,ls:s.letterSpacing}};
    const card=document.querySelector('.aq-card'), tools=document.querySelector('.aq-tools'), btn=document.querySelector('.aq-layout-toggle');
    const chan=(id,pool)=>Array.from(document.querySelectorAll('.aq-chan')).find(e=>e.dataset.channel===id&&(!pool||e.dataset.pool===pool));
    const cs=getComputedStyle(card),ts=getComputedStyle(tools);
    return {
      type:{legend:ty(card.querySelector('.aq-legend')),name:ty(chan('codex')?.querySelector('.aq-name')),brand:ty(card.querySelector('.aq-agent strong')),rate:ty(card.querySelector('.aq-rate')),statLabel:ty(card.querySelector('.aq-stat > span')),statValue:ty(card.querySelector('.aq-stat b')),unit:ty(card.querySelector('.aq-stat small')),status:ty(card.querySelector('.aq-statustext')),flag:ty(card.querySelector('.aq-flag')),group:ty(card.querySelector('.aq-group')),fee:ty(card.querySelector('.aq-fee')),panelRadius:getComputedStyle(card).borderRadius},
      avatar:box(card.querySelector('.aq-fee-avatar')),rateBox:box(card.querySelector('.aq-rate')),rateSvg:box(card.querySelector('.aq-rate svg')),brandBox:box(card.querySelector('.aq-agent strong')),arcStroke:getComputedStyle(card.querySelector('.aq-arc')).strokeWidth,
      version:card.dataset.version,layout:card.dataset.layout,dual:card.dataset.dual||null,fitScale:card.dataset.fitScale||null,transform:cs.transform,settings:!!card.dataset.settingsOpen,scrollWidth:card.scrollWidth,clientWidth:card.clientWidth,
      card:box(card),channels:box(card.querySelector('.aq-channels')),fee:box(card.querySelector('.aq-fee')),
      legend:box(card.querySelector('.aq-legend')),group:box(card.querySelector('.aq-group')),agent:box(card.querySelector('.aq-agent')),
      rings:{codex:box(chan('codex').querySelector('.aq-ringwrap')),gemini:box(chan('antigravity','self').querySelector('.aq-ringwrap')),claude:box(chan('antigravity','external').querySelector('.aq-ringwrap')),glm:box(chan('glm').querySelector('.aq-ringwrap'))},
      names:{codex:box(chan('codex').querySelector('.aq-name')),gemini:box(chan('antigravity','self').querySelector('.aq-name')),claude:box(chan('antigravity','external').querySelector('.aq-name')),glm:box(chan('glm').querySelector('.aq-name'))},
      chanInfo:Array.from(card.querySelectorAll('.aq-chan')).map(e=>({id:e.dataset.channel,pool:e.dataset.pool||null,name:box(e.querySelector('.aq-name')),status:box(e.querySelector('.aq-statustext')),statusText:(e.querySelector('.aq-statustext')?.innerText||'').trim(),flag:box(e.querySelector('.aq-flag')),flagText:(e.querySelector('.aq-flag')?.innerText||'').trim()})),
      tools:{box:box(tools),opacity:Number(ts.opacity),pointer:ts.pointerEvents,btns:Array.from(tools.querySelectorAll('.aq-iconbtn')).map(box)},
      btn:btn?{box:box(btn),title:btn.title,aria:btn.getAttribute('aria-label'),action:btn.dataset.action}:null,
      stats:Array.from(card.querySelectorAll('.aq-stat')).map(box),
      values:Array.from(card.querySelectorAll('.aq-stat b')).map(e=>({text:e.innerText,client:e.clientWidth,scroll:e.scrollWidth})),
      units:Array.from(card.querySelectorAll('.aq-stat')).map(e=>{const label=e.querySelector(':scope > span'),value=e.querySelector(':scope > b'),ls=label.querySelector('small'),vs=value.querySelector('small');return {key:e.className,placement:e.dataset.unitPlacement||null,label:label.innerText,labelSuffix:ls?ls.innerText:'',value:value.innerText,valueSuffix:vs?vs.innerText:'',labelBox:box(label),valueBox:box(value),labelSuffixBox:box(ls),valueSuffixBox:box(vs),labelClient:label.clientWidth,labelScroll:label.scrollWidth,valueClient:value.clientWidth,valueScroll:value.scrollWidth}}),
      badges:Array.from(card.querySelectorAll('.aq-reset-badge')).map(e=>({pool:e.dataset.pool||'',pools:e.dataset.pools||'',hours:e.dataset.resetHours,box:box(e),type:ty(e)})),
      stored:{layout:localStorage.getItem('dsh-agent-quota.layout.v1'),pos:localStorage.getItem('dsh-agent-quota.pos.v1')}
    };
  })()`)
  const overlaps = (a,b) => !!a && !!b && Math.min(a.right,b.right)-Math.max(a.left,b.left)>0 && Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>0
  const containsBox = (outer,inner) => !!outer && !!inner && inner.left>=outer.left-0.5 && inner.right<=outer.right+0.5 && inner.top>=outer.top-0.5 && inner.bottom<=outer.bottom+0.5
  async function pressLayoutButton() {
    const hit = await evaluate(`(()=>{const b=document.querySelector('.aq-layout-toggle');if(!b)return null;const r=b.getBoundingClientRect();const e=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return !!e&&(e===b||b.contains(e))})()`)
    const r = await rectOne('.aq-layout-toggle')
    await clickAt(r.left + r.width / 2, r.top + r.height / 2)
    await sleep(360)
    return hit
  }
  async function dragDockTo(wantLeft,wantTop) {
    const c = await rectOne('.aq-card'), strip = await rectOne('.aq-dragstrip')
    const sx = strip.left + Math.min(80, strip.width / 2), sy = strip.top + Math.min(6, strip.height / 2)
    const dx = sx - c.left, dy = sy - c.top
    await mouseMove(sx, sy); await sleep(50)
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, x: sx, y: sy, clickCount: 1 })
    for (const f of [0.45, 1]) await send('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, x: wantLeft + dx + (sx - (wantLeft + dx)) * (1 - f), y: wantTop + dy + (sy - (wantTop + dy)) * (1 - f) })
    const ex = wantLeft + dx, ey = wantTop + dy
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, x: ex, y: ey, clickCount: 1 })
    await sleep(220)
    return rectOne('.aq-card')
  }

  await evaluate(`localStorage.clear()`)
  await viewport(960, 640, 1)
  await openPreview({ demo: 'normal' }); await mouseMove(4,4); await sleep(260)
  let hz = await layoutInfo()
  check(hz.version === '0.15.0' && hz.layout === 'horizontal' && hz.dual === null && hz.fitScale === null && hz.transform === 'none' && hz.scrollWidth <= hz.clientWidth + 1, 'v0.15.0 保留原稳定排版：默认原横版、无整卡缩放、无额外紧凑排布，四环与完整底栏都在原卡内')
  const hBase = JSON.parse(JSON.stringify(hz))
  const sameFont = (a,b) => !!a && !!b && ['fs','fw','lh','ff','color'].every(k=>a[k]===b[k])
  const nearBox = (a,b,tol=0.75) => !!a && !!b && near(a.width,b.width,tol) && near(a.height,b.height,tol)
  check(near(hz.card.width, 512, 0.75) && near(hz.card.height, 224.33, 1.2) && near(hz.card.left, 16, 2) && near(hz.card.bottom, 624, 1.2), `960×640 原横版保持约 512×224 的原尺寸并贴住左下（实测 ${hz.card.width}×${hz.card.height}）`)
  check(Object.values(hz.rings).every(r=>near(r.width,104.53,0.75)&&near(r.height,104.53,0.75)) && hz.badges.length===0, '原横版四枚大圆环保持原始尺寸，健康演示无提醒徽章，无字体或头像的被动缩小')
  check(near(hz.rings.codex.cy,hz.rings.gemini.cy,1) && near(hz.rings.gemini.cy,hz.rings.claude.cy,1) && near(hz.rings.claude.cy,hz.rings.glm.cy,1) && hz.rings.codex.right<hz.rings.gemini.left && hz.rings.gemini.right<hz.rings.claude.left && hz.rings.claude.right<hz.rings.glm.left, '原横排四仪表同排，从左到右为 Codex、Gemini、Claude、GLM，互不重叠')
  check(containsBox(hz.group,hz.rings.gemini) && containsBox(hz.group,hz.rings.claude) && hz.group.left>hz.rings.codex.right && !containsBox(hz.group,hz.rings.codex) && hz.fee.top>=hz.channels.bottom-0.6 && near(hz.fee.height,67,0.8) && near(hz.fee.width,510,0.8), '原横版保留 Antigravity 共用分组与底部横向摘要栏，不是重排成另一套固定布局')
  check(hz.stats.length === 3 && hz.stats.every(s=>s.top>=hz.card.top&&s.bottom<=hz.card.bottom&&containsBox(hz.card,s)) && near(hz.stats[1].top,hz.stats[2].top,1.2) && near(hz.stats[0].top,hz.stats[2].top,1.2) && hz.agent.right<=hz.stats[0].left+1.2 && hz.agent.top>=hz.fee.top, '原横版底栏：DeepSeek 品牌与余额、今日用量、今日费用同排，不改为右侧信息栏')
  check(hz.values.length === 3 && hz.values.every(v=>v.scroll<=v.client+1), `原横版三项摘要实值完整不溢出（${hz.values.map(v=>v.text+' '+v.client+'/'+v.scroll).join('；')}）`)
  const hzUsage = hz.units.find(u=>u.key.includes('usage'))
  check(hzUsage && hzUsage.labelSuffix==='' && hzUsage.valueSuffix==='tokens' && hzUsage.placement!=='label' && hzUsage.value.includes('128.4 万') && !!hzUsage.valueSuffixBox, '横版保留经典用量格式：小号 tokens 跟在「128.4 万」数值后，标签只写「今日用量」')
  await capture('dock-horizontal-normal.png')
  check(hz.tools.opacity === 0 && hz.tools.pointer === 'none', '原横版未悬停时工具条透明且不接管鼠标')
  check(!!hz.btn && hz.btn.action==='layout' && hz.btn.title.includes('竖向') && hz.btn.title.includes('2×2') && !hz.btn.title.includes('缩放') && hz.btn.aria.includes('竖向'), '右上工具组保留排布按钮，提示将切换为竖向仪表 2×2')
  await mouseMove(hz.btn.box.cx, hz.btn.box.cy); await sleep(300)
  hz = await layoutInfo()
  const firstHit = await evaluate(`(()=>{const b=document.querySelector('.aq-layout-toggle');const r=b.getBoundingClientRect();const e=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return !!e&&(e===b||b.contains(e))})()`)
  const tipsWhileToolbar = await evaluate(`Array.from(document.querySelectorAll('.aq-card .aq-tip')).filter(e=>getComputedStyle(e).display!=='none'&&e.getBoundingClientRect().width>0).map(e=>e.innerText.slice(0,24))`)
  check(hz.tools.opacity === 1 && hz.tools.pointer === 'auto' && firstHit, '悬停后实际鼠标直接命中排布按钮，不被拖拽条、额度详情或其他工具拦截')
  check(tipsWhileToolbar.length === 0, '悬停排布按钮仅显示工具条，不误触底层仪表的额度详情')
  check(containsBox(hz.card,hz.btn.box) && near(hz.btn.box.width,22,0.8) && near(hz.btn.box.height,22,0.8), `原横版排布按钮保持原始 22px 点击区（实测 ${hz.btn.box.width}×${hz.btn.box.height}），不随窗口被动缩小`)
  await capture('dock-horizontal-tools.png')
  check(await pressLayoutButton(), '可用真实鼠标点击排布按钮切到竖向')
  await mouseMove(4, 4); await sleep(240)
  let vt = await layoutInfo()
  check(vt.layout === 'vertical' && vt.dual === '1' && vt.stored.layout === 'vertical' && vt.btn.title.includes('经典横排') && !vt.btn.title.includes('缩放') && vt.btn.aria.includes('经典横排'), '点击后立即变成竖向 2×2，并记住选择、按钮提示反向切回经典横排')
  check(near(vt.card.width, 272, 0.75) && near(vt.card.height, 445.2, 1.2) && near(vt.card.left, 16, 2) && near(vt.card.bottom, 624, 1.2), `竖向沿用 272 宽、随大环与大字自然长到约 445 高（实测 ${vt.card.width}×${vt.card.height}），保持左边与底边不跳位`)
  check(vt.tools.opacity===1 && !overlaps(vt.tools.box,vt.legend) && Object.values(vt.rings).every(r=>!overlaps(vt.tools.box,r)) && vt.stats.every(s=>!overlaps(vt.tools.box,s)) && !overlaps(vt.tools.box,vt.agent) && vt.tools.box.top>=vt.card.top && vt.tools.box.right<=vt.card.right, '竖向切换后工具条因焦点仍显现，落在卡内，且不遮住 Antigravity 标题、Gemini 圆环、DeepSeek 品牌或摘要')
  check(vt.tools.btns.length===4 && vt.tools.btns.every((b,i)=>near(b.width,hBase.tools.btns[i].width,0.5)&&near(b.height,hBase.tools.btns[i].height,0.5)&&near(b.width,22,0.6)) && near(vt.tools.box.width,hBase.tools.box.width,0.8)&&near(vt.tools.box.height,hBase.tools.box.height,0.8), '竖向工具浮条与四个按钮保持横排的 22px 点击区和原浮条尺寸')
  await capture('dock-vertical-tools.png')
  await evaluate(`document.activeElement && document.activeElement.blur()`); await mouseMove(4, 4); await sleep(300)
  vt = await layoutInfo()
  check(vt.tools.opacity===0 && vt.tools.pointer==='none', '竖向移走鼠标并移开焦点后工具条完全隐身，静态画面不压标题或仪表')
  await capture('dock-vertical-normal.png')
  check(Object.values(vt.rings).every(r=>near(r.width,104.53,0.75)&&near(r.height,104.53,0.75)) && near(vt.rings.codex.cx,vt.rings.glm.cx,0.8) && near(vt.rings.gemini.cx,vt.rings.claude.cx,0.8) && near(vt.rings.codex.cy,vt.rings.gemini.cy,1.3) && near(vt.rings.glm.cy,vt.rings.claude.cy,1.3) && vt.rings.gemini.cx>vt.rings.codex.cx+100 && vt.rings.glm.cy>vt.rings.codex.cy+70, `竖向四个独立仪表真正排成两行两列（左 Codex/GLM，右 Gemini/Claude），四枚环均为原尺寸 ${vt.rings.codex.width}×${vt.rings.codex.height}`)
  check(vt.arcStroke===hBase.arcStroke && Object.keys(vt.rings).every(k=>nearBox(vt.rings[k],hBase.rings[k])) && vt.type.panelRadius===hBase.type.panelRadius && vt.type.group.radius===hBase.type.group.radius && vt.type.group.bg===hBase.type.group.bg && vt.type.fee.radius===hBase.type.fee.radius, '竖向的圆环尺寸、描边粗细、面板圆角、分组描边与底栏圆角均与横排一致，没有为竖排缩环或改装饰')
  check(sameFont(vt.type.legend,hBase.type.legend) && sameFont(vt.type.name,hBase.type.name) && sameFont(vt.type.brand,hBase.type.brand) && sameFont(vt.type.rate,hBase.type.rate) && sameFont(vt.type.statLabel,hBase.type.statLabel) && sameFont(vt.type.statValue,hBase.type.statValue) && sameFont(vt.type.unit,hBase.type.unit), `竖向字号、字重、行高、字体族全部继承横排：环名 ${vt.type.name.fs}/${vt.type.name.fw}、分组标题 ${vt.type.legend.fs}/${vt.type.legend.fw}、品牌 ${vt.type.brand.fs}/${vt.type.brand.fw}、摘要标签 ${vt.type.statLabel.fs}/${vt.type.statLabel.fw}、摘要数值 ${vt.type.statValue.fs}/${vt.type.statValue.fw}、单位 ${vt.type.unit.fs}/${vt.type.unit.fw}`)
  check(nearBox(vt.avatar,hBase.avatar) && near(vt.avatar.width,62,0.6) && nearBox(vt.brandBox,hBase.brandBox) && nearBox(vt.rateBox,hBase.rateBox) && nearBox(vt.rateSvg,hBase.rateSvg) && near(vt.rateSvg.width,14,0.6), `竖向底部 DeepSeek 头像 ${vt.avatar.width}px、品牌名、峰谷徽章 ${vt.rateBox.width}×${vt.rateBox.height} 与 ${vt.rateSvg.width}px 月牙/太阳图标保持横排规格`)
  check(containsBox(vt.group,vt.rings.gemini) && containsBox(vt.group,vt.rings.claude) && containsBox(vt.group,vt.names.gemini) && containsBox(vt.group,vt.names.claude) && vt.group.left>vt.rings.codex.right && !containsBox(vt.group,vt.rings.codex) && vt.rings.codex.left>=vt.card.left && vt.rings.glm.left>=vt.card.left && vt.rings.claude.right<=vt.card.right, 'Antigravity 两池上下共用一组描边，Codex 与 GLM 独立在左列；四个大环均留在卡内')
  check(vt.stats.length === 3 && vt.stats.every((s,i)=>s.top>=vt.fee.top&&s.bottom<=vt.card.bottom&&containsBox(vt.card,s)&&s.width>=40&&(i===0||s.left>=vt.stats[i-1].right-0.6)) && near(vt.stats[0].top,vt.stats[1].top,0.6) && near(vt.stats[1].top,vt.stats[2].top,0.6) && vt.agent.bottom<=vt.stats[0].top+0.6 && containsBox(vt.card,vt.agent) && vt.avatar.left<vt.brandBox.left-2 && near(vt.brandBox.left,vt.rateBox.left,0.8) && vt.brandBox.bottom<=vt.rateBox.top+0.6 && vt.brandBox.top>=vt.avatar.top-0.6 && vt.rateBox.bottom<=vt.avatar.bottom+0.6 && vt.rateBox.right<=vt.group.right, '竖向底栏两行清晰：上面 DeepSeek 头像旁按原版上下排品牌名与峰谷徽章，下面余额／今日用量／今日费用三列对齐且互不相叠')
  check(vt.values.length === 3 && vt.values.every(v=>v.scroll<=v.client+1) && vt.units.every(u=>u.labelScroll<=u.labelClient+1&&u.valueScroll<=u.valueClient+1) && near(vt.fee.bottom,vt.card.bottom-1,1.2), `竖向底部摘要完整留在窄卡内，三项标签、金额与用量不截断不溢出（列宽 ${vt.stats.map(s=>s.width.toFixed(1)).join(' / ')}px）`)
  const vtUsage = vt.units.find(u=>u.key.includes('usage'))
  check(vtUsage && vtUsage.placement==='label' && vtUsage.labelSuffix==='tokens' && vtUsage.label.includes('今日用量') && vtUsage.label.includes('tokens') && vtUsage.valueSuffix==='' && vtUsage.valueSuffixBox===null && vtUsage.value==='128.4 万' && vtUsage.labelScroll<=vtUsage.labelClient+1 && vtUsage.valueScroll<=vtUsage.valueClient+1 && !!vtUsage.labelSuffixBox && vtUsage.labelSuffixBox.left>vtUsage.labelBox.left && vtUsage.labelSuffixBox.right<=vtUsage.labelBox.right+0.5 && vtUsage.labelSuffixBox.top>=vtUsage.labelBox.top-2.1 && vtUsage.labelSuffixBox.bottom<=vtUsage.valueBox.top-1 && vtUsage.labelBox.bottom<=vtUsage.valueBox.top+0.5 && vtUsage.labelBox.left>=vt.fee.left && vtUsage.valueBox.bottom<=vt.fee.bottom && sameFont(vt.type.unit,hBase.type.unit), `竖版保留用户确认的用量排版：小号 tokens 跟在「今日用量」标签行，数值只写「128.4 万」；单位字体 ${vt.type.unit.fs}/${vt.type.unit.fw}/行高 ${vt.type.unit.lh}、字体族与横排跟在数值后的 tokens 完全一致，标签和值都不截断也不相互重叠`)
  await openPreview({ demo: 'normal' }); await mouseMove(4, 4); await sleep(240)
  const vtReload = await layoutInfo()
  check(vtReload.layout === 'vertical' && vtReload.dual === '1' && near(vtReload.card.width,272,0.75) && near(vtReload.card.height,vt.card.height,0.8), '刷新页面 / 重开面板后仍保持竖向 2×2，不丢用户选择')
  await mouseMove(vtReload.btn.box.cx, vtReload.btn.box.cy); await sleep(300)
  check(await pressLayoutButton(), '重开后仍可直接点右上同一个按钮切回')
  await mouseMove(4, 4); await sleep(240)
  hz = await layoutInfo()
  check(hz.layout === 'horizontal' && hz.dual === null && hz.fitScale === null && hz.transform === 'none' && hz.stored.layout === 'horizontal' && near(hz.card.width,512,0.75) && near(hz.card.height,224.33,1.2) && near(hz.card.left,16,2) && near(hz.card.bottom,624,1.2), `切回后恢复原始 512×224 横版并记住横向选择，无任何缩放变换（实测 ${hz.card.width}×${hz.card.height}）`)
  await evaluate(`localStorage.setItem('dsh-agent-quota.layout.v1','rotate-90')`)
  await openPreview({ demo: 'normal' }); await mouseMove(4, 4); await sleep(240)
  const invalidLayout = await layoutInfo()
  check(invalidLayout.layout === 'horizontal' && invalidLayout.dual === null && invalidLayout.fitScale === null && invalidLayout.transform === 'none' && near(invalidLayout.card.width,512,0.75), '存储里是非法排布值时安全回落到原始横版')

  // 真实改变窗口宽高：横版尺寸、字号、环位和工具点击区保持原样，不被自动缩小或拉伸；默认左下锚定随视口高度更新。
  const windowCases = [[620, 640], [960, 640], [1280, 800], [1536, 791], [1600, 900], [1920, 1080], [2560, 1440]]
  for (const [w, h] of windowCases) {
    await viewport(w, h, 1); await sleep(280)
    const fixed = await layoutInfo()
    const ok = fixed.layout === 'horizontal' && fixed.dual === null && fixed.fitScale === null && fixed.transform === 'none'
      && near(fixed.card.width,512,0.75) && near(fixed.card.height,224.33,1.2)
      && near(fixed.rings.codex.width,104.53,0.75) && near(fixed.card.left,16,2) && near(fixed.card.bottom,h-16,1.3)
      && near(fixed.btn.box.width,22,0.8) && fixed.scrollWidth<=fixed.clientWidth+1
      && fixed.card.right<=w-6.5 && fixed.card.top>=6.5
    check(ok, `${w}×${h} 窗口：原横版尺寸始终 ${fixed.card.width}×${fixed.card.height}，圆环 ${fixed.rings.codex.width}、按钮 ${fixed.btn.box.width}px 均不缩放，仍贴左下且完整可见`)
  }
  await viewport(960,640,1); await sleep(260); const fixedMinAgain=await layoutInfo()
  await viewport(1536,791,1); await sleep(280); const fixedLargeAgain=await layoutInfo()
  check(near(fixedMinAgain.card.width,512,0.75) && near(fixedMinAgain.card.height,224.33,1.2) && near(fixedLargeAgain.card.width,512,0.75) && near(fixedLargeAgain.card.height,224.33,1.2) && fixedLargeAgain.transform==='none' && fixedLargeAgain.fitScale===null, `同一页面热改变窗口 960×640→1536×791 后横版仍约 512×224，无变换、无数据缩放标记`)
  await capture('dock-horizontal-actual-1536x791.png')
  // 保存的靠右位置在横版仍是原来的可见区夹取规则，不被缩放逻辑误伤。
  await evaluate(`localStorage.setItem('dsh-agent-quota.pos.v1', JSON.stringify({left:1110,top:480,anchored:false}))`)
  await openPreview({ demo: 'normal' }); await mouseMove(4, 4); await sleep(260)
  const hSavedEdge = await layoutInfo()
  check(hSavedEdge.transform==='none' && hSavedEdge.fitScale===null && near(hSavedEdge.card.width,512,0.75) && hSavedEdge.card.right<=1536-6.5 && hSavedEdge.card.bottom<=791-6.5 && hSavedEdge.card.left>=6.5 && hSavedEdge.card.top>=6.5, `旧窗口留下的靠右位置被夹回可见区，原横版不缩放（right=${hSavedEdge.card.right}, bottom=${hSavedEdge.card.bottom}）`)
  await evaluate(`localStorage.clear()`)
  await viewport(960, 640, 1)
  await openPreview({ demo: 'normal' }); await mouseMove(4, 4); await sleep(240)

  // 任意位置切换时只换排布，锚住原来最近的两条屏幕边。
  const movedH = await dragDockTo(340, 20)
  check(near(movedH.left,340,2) && near(movedH.top,20,2), `横向可正常拖动，且可放到窗口右上附近（${movedH.left},${movedH.top}）`)
  await mouseMove(movedH.left+ (movedH.width-40), movedH.top+7); await sleep(250)
  const rightHit = await evaluate(`(()=>{const b=document.querySelector('.aq-layout-toggle');const r=b.getBoundingClientRect();const e=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return !!e&&(e===b||b.contains(e))})()`)
  await pressLayoutButton(); await mouseMove(4,4); await sleep(240)
  vt = await layoutInfo()
  check(rightHit && vt.layout==='vertical' && near(vt.card.right,movedH.right,2) && near(vt.card.top,movedH.top,2) && near(vt.card.left,movedH.left+movedH.width-272,2), `在右上方切换保持原右缘与顶缘，不会把面板突然甩回左下（right=${vt.card.right}, top=${vt.card.top}）`)
  // 高卡在 640 高窗口里底边夹取更早：放到 (100,150) 仍完整可见，再切横排验证底缘锚定。
  const movedV = await dragDockTo(100, 150)
  check(near(movedV.left,100,2) && near(movedV.top,150,2) && movedV.bottom<=640-6.5 && near(movedV.bottom,movedV.top+movedV.height,0.8), `竖向 2×2 同样可以直接拖动，较长卡片自动夹在可见区内（${movedV.left},${movedV.top}，高 ${movedV.height}）`)
  await mouseMove(movedV.left+100,movedV.top+7); await sleep(250)
  await pressLayoutButton(); await mouseMove(4,4); await sleep(240)
  hz = await layoutInfo()
  check(hz.layout==='horizontal' && near(hz.card.left,100,2) && near(hz.card.bottom,movedV.bottom,2), '拖到中下部后横竖切换保持左缘与底缘，布局转换不丢当前位置')

  // 设置是临时详细视图：开设置临时回到原宽面板，关闭后恢复先前选的排布。
  await evaluate(`localStorage.clear(); localStorage.setItem('dsh-agent-quota.layout.v1','vertical')`)
  await openPreview({ demo: 'normal', settings: '1' }); await mouseMove(4,4); await sleep(260)
  let openedSettings = await layoutInfo()
  check(openedSettings.layout==='vertical' && openedSettings.dual===null && openedSettings.fitScale===null && !openedSettings.btn && openedSettings.settings && near(openedSettings.card.width,512,1), '打开详细设置时暂用未缩放的 512px 面板并隐藏排布按钮，避免挤坏设置')
  await evaluate(`document.querySelector('.aq-tools .aq-iconbtn[aria-label="显示设置"]').click()`); await mouseMove(4,4); await sleep(360)
  vt = await layoutInfo()
  check(vt.layout==='vertical' && vt.dual==='1' && !!vt.btn && near(vt.card.width,272,0.75) && near(vt.card.height,445.2,1.2), '关闭设置后自动恢复之前选的竖向 2×2 与工具按钮，无需再切一次')
  await openMenu(); await choose('费用摘要'); await esc(); await mouseMove(4,4); await sleep(240)
  const withoutFee = await layoutInfo()
  check(withoutFee.layout==='vertical' && withoutFee.dual===null && !withoutFee.btn && near(withoutFee.card.width,512,1), '隐藏费用栏导致右区不完整时自动退回经典布局并移除切换按钮，不显示残缺 2×2')
  await openMenu(); await choose('费用摘要'); await esc(); await mouseMove(4,4); await sleep(360)
  vt = await layoutInfo()
  check(vt.layout==='vertical' && vt.dual==='1' && !!vt.btn && near(vt.card.width,272,0.75), '重新显示费用栏后自动恢复完整的竖向 2×2')

  // 低额度 / 耗尽的周额度提醒在竖向分别跟着所属圆环，不能叠到另一个池或盖住名字。
  await openPreview({ demo: 'low', layout: 'vertical' }); await mouseMove(4,4); await sleep(260)
  let lowRem = await reminderGeometry()
  await capture('dock-vertical-low.png')
  const vLowInfo = await layoutInfo()
  const lowGem = lowRem.all.find(x=>x.pools==='self'||x.pools.split(' ').includes('self'))
  const lowCla = lowRem.all.find(x=>x.pools==='external'||x.pools.split(' ').includes('external'))
  check(vt.layout==='vertical' && lowRem.all.length===3 && lowRem.codex.badge && lowRem.codex.badge.hours==='45' && lowGem && lowGem.hours==='33' && lowCla && lowCla.hours==='33' && lowRem.glmBadges===0, '竖排低额度：Codex 45h、Gemini 自己的33h、Claude 自己的33h 分别显示，GLM 仍无提醒')
  const insideRingRightBottom = (badge,ring) => !!badge && !!ring && badge.left>ring.cx && badge.right<=ring.right+20 && badge.top>ring.cy && badge.bottom<=ring.bottom+14
  check(insideRingRightBottom(lowRem.codex.badge.rect,lowRem.codex.ring) && insideRingRightBottom(lowGem.rect,lowRem.selfRing) && insideRingRightBottom(lowCla.rect,lowRem.externalRing), '竖排三个倒计时各自贴在对应圆环右下角，不集中叠到 Claude 身上')
  check(lowGem.title.includes('Gemini') && lowCla.title.includes('Claude') && lowGem.rect.top<lowCla.rect.top-20 && lowRem.selfName.top<lowCla.rect.top, '竖向两个同小时提醒不合并成一条：Gemini 的在上环、Claude 的在下环，各自的真实剩余时间仍可查')
  check(lowRem.all.every(x=>!overlaps(x.rect,lowRem.selfName)&&!overlaps(x.rect,lowRem.externalName)&&x.rect.left>=lowRem.card.left&&x.rect.right<=lowRem.card.right&&x.rect.top>=lowRem.card.top&&x.rect.bottom<=lowRem.card.bottom), '竖排倒计时徽章不压住两个池的名字、不越出面板')
  await openPreview({ demo: 'empty', layout: 'vertical' }); await mouseMove(4,4); await sleep(260)
  const emptyRem = await reminderGeometry()
  await capture('dock-vertical-empty.png')
  check(emptyRem.all.length===3 && emptyRem.all.every(x=>x.hours==='45'||x.hours==='33'||x.hours==='38') && emptyRem.selfName && emptyRem.externalName && emptyRem.codex.badge.hours==='45', '竖排耗尽态：Codex 45h、Gemini 33h、Claude 38h 均保留，各自按所属池显示')
  check(emptyRem.all.filter(x=>x.pools==='self'||x.pools==='external').every(x=>insideRingRightBottom(x.rect,x.pools==='self'?emptyRem.selfRing:emptyRem.externalRing)) && emptyRem.all.every(x=>!overlaps(x.rect,emptyRem.selfName)&&!overlaps(x.rect,emptyRem.externalName)&&x.rect.left>=emptyRem.card.left&&x.rect.right<=emptyRem.card.right&&x.rect.top>=emptyRem.card.top&&x.rect.bottom<=emptyRem.card.bottom), '竖排耗尽态的两个提醒随各自环定位，不重叠名字、不溢出、不互换归属')
  await openPreview({ demo: 'low', layout: 'horizontal' }); await mouseMove(4,4); await sleep(260)
  const hLow = await reminderGeometry()
  const hLowInfo = await layoutInfo()
  await capture('dock-horizontal-low.png')
  const hLowCodex = hLowInfo.badges.find(b=>b.pools==='codex'||b.pool==='codex')||hLowInfo.badges[0]
  check(vLowInfo.badges.length===3 && vLowInfo.badges.every(b=>nearBox(b.box,hLowCodex.box,0.6)&&near(b.box.height,19,0.5)&&b.type.fs===hLowCodex.type.fs&&b.type.fw===hLowCodex.type.fw&&b.type.lh===hLowCodex.type.lh&&b.type.ff===hLowCodex.type.ff), `竖向三枚倒计时徽章沿用横排规格：高 ${vLowInfo.badges[0].box.height}px、字 ${vLowInfo.badges[0].type.fs}/${vLowInfo.badges[0].type.fw}、宽 ${vLowInfo.badges[0].box.width}px 与本卡内的 45h 徽章同大，位置随所属大环`)
  const hLowMerged = hLow.all.find(x=>x.pools.includes('self')&&x.pools.includes('external'))
  check(hLow.all.length===2 && hLow.codex.badge.hours==='45' && hLowMerged && hLowMerged.hours==='33' && hLow.glmBadges===0 && hLow.all.every(x=>!overlaps(x.rect,hLow.selfName)&&!overlaps(x.rect,hLow.externalName)&&x.rect.left>=hLow.card.left&&x.rect.right<=hLow.card.right&&x.rect.top>=hLow.card.top&&x.rect.bottom<=hLow.card.bottom), '原横版低额度：Codex 右下 45h，Antigravity 两池在 Gemini/Claude 中间合显 33h；不压名字、不溢出，GLM 无提醒')
  await openPreview({ demo: 'empty', layout: 'horizontal' }); await mouseMove(4,4); await sleep(260)
  const hEmpty = await reminderGeometry()
  await capture('dock-horizontal-empty.png')
  check(hEmpty.all.length===3 && hEmpty.codex.badge.hours==='45' && hEmpty.all.filter(x=>x.pools==='self'||x.pools==='external').map(x=>x.pools+':'+x.hours).sort().join(',')==='external:38,self:33' && hEmpty.all.every(x=>!overlaps(x.rect,hEmpty.selfName)&&!overlaps(x.rect,hEmpty.externalName)&&x.rect.left>=hEmpty.card.left&&x.rect.right<=hEmpty.card.right&&x.rect.top>=hEmpty.card.top&&x.rect.bottom<=hEmpty.card.bottom), '原横版耗尽态：Codex 45h，Gemini 33h 与 Claude 38h 分列，三项归属正确且不重叠、不越界')
  // 异常态：过期角标、未登录/数据异常状态行与底栏的字号仍与横排同源，且只让卡片按内容长高，不挤出边界。
  await openPreview({ demo: 'error', layout: 'vertical' }); await mouseMove(4,4); await sleep(260)
  const errV = await layoutInfo()
  await capture('dock-vertical-error.png')
  const errVStatuses = errV.chanInfo.filter(c=>c.status)
  const errVFlags = errV.chanInfo.filter(c=>c.flag)
  check(near(errV.card.width,272,0.75) && near(errV.card.height,475.2,1.5) && errV.scrollWidth<=errV.clientWidth+1 && errV.card.top>=6.5 && errV.card.bottom<=640-6.5 && errV.dual==='1' && errV.fitScale===null && errV.transform==='none', `竖向异常态保持 272 宽、按状态行自然长到约 ${errV.card.height} 高，不缩放且完整留在视口内`)
  check(errVStatuses.length===3 && errVFlags.length===1 && errVFlags[0].flagText==='过期' && errVStatuses.map(c=>c.statusText).sort().join(',')===['数据异常','未登录','未登录'].sort().join(',') && errV.chanInfo.every(c=>c.name&&c.name.width>0&&containsBox(errV.card,c.name)), '竖向异常态显示 Codex「过期」、Gemini/Claude「未登录」、GLM「数据异常」，四个角色名都保留')
  check(errVFlags.every(c=>containsBox(errV.card,c.flag)) && errVStatuses.every(c=>containsBox(errV.card,c.status)&&c.status.bottom<=errV.fee.top+0.5) && errVStatuses.filter(c=>c.id==='antigravity').every(c=>containsBox(errV.group,c.status)) && errV.badges.length===0, '状态行与过期角标留在各自区域内：Antigravity 的两条状态在分组框内，不压摘要栏；异常态不误显示倒计时徽章')
  await openPreview({ demo: 'error', layout: 'horizontal' }); await mouseMove(4,4); await sleep(260)
  const errH = await layoutInfo()
  await capture('dock-horizontal-error.png')
  check(near(errH.card.width,512,0.75) && near(errH.card.height,239.33,1.2) && sameFont(errV.type.status,errH.type.status) && sameFont(errV.type.flag,errH.type.flag) && errH.type.status && errH.type.flag, `横排异常态维持约 512×${errH.card.height}；竖向状态行 ${errV.type.status.fs}/${errV.type.status.lh} 与过期角标 ${errV.type.flag.fs}/${errV.type.flag.lh} 的字号、行高、字重、字体族、颜色与横排完全相同`)
  await evaluate(`localStorage.clear()`)

  // ---------- 5.5 悬浮详情鼠标穿透：矮窗口里浮窗在仪表上方，真实指针从 Claude 直上 Gemini 时不能被旧详情占住命中 ----------
  await viewport(900, 700, 1)
  await openPreview({ demo: 'normal', layout: 'vertical', x: '44', y: '210' })
  await mouseMove(4, 4); await sleep(260)
  const tipState = () => evaluate(`(()=>{const tips=Array.from(document.querySelectorAll('.aq-tip'));const tip=tips[0];const r=tip?tip.getBoundingClientRect():null;const hitFor=sel=>{const c=document.querySelector(sel).getBoundingClientRect();const e=document.elementFromPoint(c.left+c.width/2,c.top+48);const h=e&&e.closest?e.closest('.aq-chan'):null;return {tag:e?e.tagName:null,cls:e?String(e.className||''):'',gauge:h?(h.dataset.pool||h.dataset.channel):null}};return {count:tips.length,pe:tips.map(e=>getComputedStyle(e).pointerEvents),overflow:tips.map(e=>getComputedStyle(e).overflowY),text:tip?tip.innerText.replace(/\\s+/g,' '):'',rect:r?{left:r.left,top:r.top,right:r.right,bottom:r.bottom}:null,role:tip?tip.getAttribute('role'):null,tabIndex:tip?tip.tabIndex:null,hover:Array.from(document.querySelectorAll('.aq-chan:hover')).map(e=>e.dataset.pool||e.dataset.channel),hits:{gemini:hitFor('.aq-chan[data-pool="self"]'),claude:hitFor('.aq-chan[data-pool="external"]')}}})()`)
  const verticalClaude = await rectOne('.aq-chan[data-pool="external"]')
  const verticalGemini = await rectOne('.aq-chan[data-pool="self"]')
  const claudePoint = [Math.round(verticalClaude.left + verticalClaude.width / 2), Math.round(verticalClaude.top + 48)]
  const geminiPoint = [Math.round(verticalGemini.left + verticalGemini.width / 2), Math.round(verticalGemini.top + 48)]
  await mouseMove(claudePoint[0], claudePoint[1]); await sleep(260)
  const tipClaude0 = await tipState()
  check(tipClaude0.count === 1 && tipClaude0.text.includes('Claude · GPT') && tipClaude0.hover.join(',') === 'external' && tipClaude0.role === 'tooltip' && tipClaude0.tabIndex === -1, '竖排矮窗口悬停 Claude：正常显示外包池详情，仅是提示层，不能被键盘聚焦')
  check(tipClaude0.pe.length === 1 && tipClaude0.pe.every((v) => v === 'none') && tipClaude0.rect.top < geminiPoint[1] && tipClaude0.rect.bottom > geminiPoint[1] && tipClaude0.rect.bottom <= verticalClaude.top + 1 && tipClaude0.hits.gemini.gauge === 'self', `Claude 浮窗实际盖在 Gemini 指针位置上（浮窗 ${tipClaude0.rect.top.toFixed(1)}–${tipClaude0.rect.bottom.toFixed(1)}，Gemini 取样点 y=${geminiPoint[1]}），但已鼠标穿透，隐藏在其后的 Gemini 仍能收到命中`)
  // 沿鼠标真实移动轨迹逐小步上移；一进入 Gemini 就应只有 Gemini 的详情，不能残留 Claude 或短暂叠两层。
  const badCrossings = []
  for (let y = claudePoint[1]; y >= geminiPoint[1]; y -= 2) {
    await mouseMove(claudePoint[0], y); await sleep(8)
    const s = await tipState()
    if (s.hover.includes('self') && !(s.count === 1 && s.text.includes('Gemini') && !s.text.includes('Claude · GPT'))) badCrossings.push({ y, count: s.count, hover: s.hover, head: s.text.slice(0, 48) })
  }
  check(badCrossings.length === 0, `真实鼠标从 Claude 逐点直上 Gemini，途中进入 Gemini 的每一步都立即切换为唯一一份 Gemini 详情，无旧浮窗残留或叠层（异常 ${badCrossings.length} 步）`)
  await sleep(160)
  const tipGemini0 = await tipState()
  check(tipGemini0.count === 1 && tipGemini0.text.includes('Antigravity · 极其猫') && tipGemini0.text.includes('Gemini') && tipGemini0.text.includes('剩余：92%') && !tipGemini0.text.includes('Claude Opus') && tipGemini0.hover.join(',') === 'self' && tipGemini0.hits.gemini.gauge === 'self' && tipGemini0.pe.join(',') === 'none', '指针到达 Gemini 后只显示自家池详情，健康态 5 小时额度 92%，命中与悬停均在 Gemini')
  await capture('hover-vertical-pass-through.png', ['.aq-card', '.aq-tip'])
  // 反向也一样：Gemini 的浮窗（此时在下方盖住 Claude）不能挡住指针回到 Claude。
  await mouseMove(claudePoint[0], claudePoint[1]); await sleep(40)
  const tipBack = await tipState()
  check(tipBack.count === 1 && tipBack.text.includes('Claude · GPT') && tipBack.text.includes('剩余：74%') && !tipBack.text.includes('剩余：92%') && tipBack.hover.join(',') === 'external' && tipBack.hits.claude.gauge === 'external' && tipBack.pe.join(',') === 'none', '从 Gemini 直接下移到 Claude（穿过 Gemini 的浮窗）也立即切回 Claude 详情，双向无阻挡')
  await mouseMove(4, 4); await sleep(30)
  const tipGone = await tipState()
  check(tipGone.count === 0 && tipGone.hover.length === 0, '鼠标离开仪表后详情立即收起，无需再等延迟计时')
  // DeepSeek 计费浮窗共用同一套样式，也必须穿透并让位给上方仪表。
  const feeBtn = await rectOne('.aq-agent')
  await mouseMove(feeBtn.left + 30, feeBtn.top + 25); await sleep(260)
  const tipFee = await tipState()
  check(tipFee.count === 1 && tipFee.text.includes('DeepSeek · 计费摘要') && tipFee.text.includes('1,284,000') && tipFee.pe.join(',') === 'none' && tipFee.hover.length === 0, '悬停 DeepSeek 计费入口仍正常显示摘要，计费浮窗同样鼠标穿透')
  await mouseMove(claudePoint[0], claudePoint[1]); await sleep(40)
  const tipAfterFee = await tipState()
  check(tipAfterFee.count === 1 && tipAfterFee.text.includes('Claude · GPT') && !tipAfterFee.text.includes('计费摘要') && tipAfterFee.hover.join(',') === 'external' && tipAfterFee.pe.join(',') === 'none', '从 DeepSeek 计费入口直接移到 Claude，只留下 Claude 详情，计费浮窗未占住命中')
  await mouseMove(4, 4); await sleep(30)

  // ---------- 5.6 点仪表切来源：真鼠标选 GLM、槽位持久化／互换、横竖排都可用 ----------
  const SLOTS_KEY = 'dsh-agent-quota.slots.v1'
  await evaluate(`localStorage.removeItem(${JSON.stringify(SLOTS_KEY)})`)
  await viewport(1000, 720, 1)
  await openPreview(stageParams('normal', { x: '48', y: '60' }))
  await mouseMove(4, 4); await sleep(120)
  check((await names()) === 'Codex,Gemini,Claude,GLM' && (await evaluate(`Array.from(document.querySelectorAll('.aq-chan')).map(e=>e.dataset.slot).join(',')`)) === '0,1,2,3', '默认四槽仍按 Codex、Gemini、Claude、GLM 显示，外观与顺序沿用原版')
  const restoreHover = await evaluate(`(()=>{const e=document.querySelector('.aq-chan[data-slot="0"] .aq-figure');return {transform:getComputedStyle(e).transform,srcLength:e.getAttribute('src')?.length||0}})()`)
  const codexBox = (await rects('.aq-chan'))[0]
  await mouseMove(codexBox.left + codexBox.width / 2, codexBox.top + 44); await sleep(240)
  const hoverAfter = await evaluate(`(()=>{const e=document.querySelector('.aq-chan[data-slot="0"] .aq-figure');return {transform:getComputedStyle(e).transform,tip:document.querySelector('.aq-tip')?.innerText||''}})()`)
  check(restoreHover.transform === 'none' && hoverAfter.transform !== 'none' && hoverAfter.tip.includes('Codex · 小龙娘') && hoverAfter.tip.includes('5 小时额度'), '悬停头像仍会放大，原有详情也保留')
  await clickAt(codexBox.left + codexBox.width / 2, codexBox.top + 44); await sleep(160)
  const swBox = await rectOne('.aq-switcher')
  const swState = await evaluate(`(()=>{const el=document.querySelector('.aq-switcher');const items=[...el.querySelectorAll('.aq-switcher-item')];return {targets:items.map(e=>e.dataset.target),texts:items.map(e=>e.innerText.replace(/\\s+/g,' ').trim()),current:items.filter(e=>e.getAttribute('aria-checked')==='true').map(e=>e.dataset.target),glm:el.querySelector('[data-target="glm"] img')?.getAttribute('src'),tip:!!document.querySelector('.aq-tip')}})()`)
  const cardBox0 = await rectOne('.aq-card')
  const overlap = Math.max(0, Math.min(swBox.right, cardBox0.right) - Math.max(swBox.left, cardBox0.left)) * Math.max(0, Math.min(swBox.bottom, cardBox0.bottom) - Math.max(swBox.top, cardBox0.top))
  check(swState.targets.join(',') === 'codex,antigravity:self,antigravity:external,glm' && swState.current.join(',') === 'codex' && swState.texts.some(t=>t.includes('GLM-5.3')&&t.includes('智谱')), '点 Codex 仪表弹出四个可选来源，当前项有勾，含 GLM-5.3')
  check(!!swState.glm, 'GLM-5.3 在菜单里显示嘎啦嘛头像素材')
  check(swBox.left >= 7 && swBox.top >= 7 && swBox.right <= 1000 - 7 && swBox.bottom <= 720 - 7 && overlap === 0 && !swState.tip, `来源菜单完整留在视口内、不压住仪表卡，打开时让位旧详情（菜单 ${Math.round(swBox.width)}×${Math.round(swBox.height)}，重叠 ${overlap}`)
  await capture('source-switcher-horizontal.png', ['.aq-card', '.aq-switcher'])
  const pickRect = await rectOne('.aq-switcher-item[data-target="glm"]')
  await clickAt(pickRect.left + pickRect.width / 2, pickRect.top + pickRect.height / 2); await sleep(180)
  await mouseMove(4, 4); await sleep(80)
  const switched = await evaluate(`(()=>{const a=document.querySelector('.aq-chan[data-slot="0"]'),b=document.querySelector('.aq-chan[data-slot="3"]');return {first:a.dataset.channel,a:a.querySelector('.aq-figure-img')?.getAttribute('src'),b:b.querySelector('.aq-figure-img')?.getAttribute('src'),saved:JSON.parse(localStorage.getItem(${JSON.stringify(SLOTS_KEY)})||'null'),menu:!!document.querySelector('.aq-switcher')}})()`)
  check((await names()) === 'GLM,Gemini,Claude,Codex' && switched.first === 'glm' && switched.a && switched.b && switched.saved?.join(',') === 'glm,antigravity:self,antigravity:external,codex' && !switched.menu, '真实点选 GLM 后与原 Codex 槽互换，选择已落盘')
  await openPreview(stageParams('normal', { x: '48', y: '60' }))
  await mouseMove(4, 4); await sleep(120)
  check((await names()) === 'GLM,Gemini,Claude,Codex', '刷新页面后记住刚才的 GLM 槽位交换')
  await openPreview(stageParams('normal', { layout: 'vertical', x: '48', y: '60' }))
  await mouseMove(4, 4); await sleep(180)
  const vG = await evaluate(`Array.from(document.querySelectorAll('.aq-chan')).sort((a,b)=>Number(a.dataset.slot)-Number(b.dataset.slot)).map(e=>{const r=e.getBoundingClientRect();return {slot:e.dataset.slot,left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height}})`)
  const vClear = await evaluate(`(()=>{const r=s=>{const e=document.querySelector(s);const b=e.getBoundingClientRect();return {l:b.left,t:b.top,r:b.right,b:b.bottom,w:b.width,h:b.height}};return {card:r('.aq-card'),tipPE:getComputedStyle(document.querySelector('.aq-tip')||document.body).pointerEvents}})()`)
  check(vG.length === 4 && vG.map(x => x.slot).join(',') === '0,1,2,3' && Math.abs(vG[0].left - vG[3].left) < 0.1 && Math.abs(vG[1].left - vG[2].left) < 0.1 && vG[0].left < vG[1].left && vG[0].top < vG[3].top && vG[1].top < vG[2].top && (await evaluate(`document.querySelectorAll('.aq-group .aq-chan').length`)) === 2 && Math.abs(vClear.card.w - 272) < 0.1, '竖排切换后仍保持左列上下两格、右侧 Antigravity 两格成组，卡宽仍 272')
  await capture('source-switcher-vertical-glm.png', ['.aq-card'])
  await clickAt(vG[0].left + vG[0].width / 2, vG[0].top + 56); await sleep(180)
  const vMenu = await evaluate(`(()=>{const el=document.querySelector('.aq-switcher');if(!el)return null;const r=el.getBoundingClientRect();return {current:el.querySelector('.aq-switcher-item.on')?.dataset.target,where:[...el.querySelectorAll('.aq-switcher-where')].map(e=>e.innerText),left:r.left,right:r.right,top:r.top,bottom:r.bottom}})()`)
  const vCard = await rectOne('.aq-card')
  const vOverlap = vMenu && Math.max(0, Math.min(vMenu.right, vCard.right) - Math.max(vMenu.left, vCard.left)) * Math.max(0, Math.min(vMenu.bottom, vCard.bottom) - Math.max(vMenu.top, vCard.top))
  check(vMenu && vMenu.current === 'glm' && vMenu.where.length === 3 && vMenu.where.every(t => t === '已显示') && vMenu.left >= 7 && vMenu.right <= 993 && vMenu.top >= 7 && vMenu.bottom <= 713 && vOverlap === 0, '竖排也能点开切换；给其余三个已占用的来源标「已显示」，菜单不压仪表')
  await capture('source-switcher-vertical.png', ['.aq-card', '.aq-switcher'])
  await esc(); await sleep(100)
  check(!(await evaluate(`!!document.querySelector('.aq-switcher')`)), 'Esc 可关闭来源菜单')
  await clickAt(vG[0].left + vG[0].width / 2, vG[0].top + 56); await sleep(140)
  const swapRect = await rectOne('.aq-switcher-item[data-target="codex"]')
  await clickAt(swapRect.left + swapRect.width / 2, swapRect.top + swapRect.height / 2); await sleep(160)
  check((await names()) === 'Codex,Gemini,Claude,GLM' && (await evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(SLOTS_KEY)})||'null')?.join(',')`)) === 'codex,antigravity:self,antigravity:external,glm', '选另一个已显示的来源时两槽互换，不产生重复渠道，也不影响 Gemini／Claude')
  await evaluate(`localStorage.removeItem(${JSON.stringify(SLOTS_KEY)})`)

  // ---------- 5.9 OpenRouter：三层左侧（品牌 / 余额 / 实际提供方+折扣），右侧三列同基线；tokens 单位在标签行 ----------
  const orState = () => evaluate(`(()=>{const f=document.querySelector('.aq-fee');if(!f)return null;
    const box=s=>{const e=document.querySelector(s);if(!e)return null;const r=e.getBoundingClientRect();return {t:r.top,b:r.bottom,l:r.left,r:r.right,w:r.width,h:r.height}};
    const stats=Array.from(f.querySelectorAll('.aq-stat')).map(e=>{const b=e.querySelector('b'),lab=e.querySelector('span'),br=b.getBoundingClientRect(),lr=lab.getBoundingClientRect(),vsm=b.querySelector('small'),lsm=lab.querySelector('small');return {cls:e.className,label:lab.innerText,text:b.innerText,placement:e.dataset.unitPlacement||null,labelSuffix:lsm?lsm.innerText:'',valueSuffix:vsm?vsm.innerText:'',labelScrollW:lab.scrollWidth,labelClientW:lab.clientWidth,labelTop:lr.top,valueTop:br.top,scrollW:b.scrollWidth,clientW:b.clientWidth}});
    return {provider:f.dataset.feeProvider,kind:f.dataset.feeKind,state:f.dataset.orState,title:box('.aq-or-title'),tag:box('.aq-or-tag'),tagText:(document.querySelector('.aq-or-tag')||{}).innerText||'',tagPresent:!!document.querySelector('.aq-or-tag'),balance:box('.aq-or-balance'),balanceText:(document.querySelector('.aq-or-balance')||{}).innerText||'',prov:box('.aq-or-provider'),provName:box('.aq-or-provider-name'),provText:(document.querySelector('.aq-or-provider-name')||{}).innerText||'',disc:box('.aq-or-discount'),discText:(document.querySelector('.aq-or-discount')||{}).innerText||'',meta:(document.querySelector('.aq-or-top')?document.querySelector('.aq-agent-meta').innerText:''),stats,card:box('.aq-card'),fee:box('.aq-fee')};})()`)
  const waitOr = async (want) => { for (let i = 0; i < 60; i++) { const st = await orState(); if (st && st.state === want) return st; await sleep(100) } return orState() }
  const orThreeAligned = (st) => st.stats.length === 3 && st.stats.every((s, i, a) => Math.abs(s.labelTop - a[0].labelTop) < 0.3 && Math.abs(s.valueTop - a[0].valueTop) < 0.3)
  const orNoClip = (st) => st.stats.every((s) => s.scrollW <= s.clientW + 0.5)
  const orLayers = (st) => st.title && st.balance && st.prov && st.title.b <= st.balance.t + 0.6 && st.balance.b <= st.prov.t + 1.2
  await viewport(900, 700, 2)
  await openPreview({ or: 'stepfun', host: '1', x: '44', y: '32' })
  let ost = await waitOr('ok')
  check(ost && ost.provider === 'openrouter' && ost.kind === 'usage-cost' && ost.title && !ost.tagPresent && ost.meta.replace(/\s+/g, '|') === 'OpenRouter|$28.41|提供方|StepFun|-75%' && !ost.meta.includes('估算') && !ost.meta.includes('预付费'), `OpenRouter 栏：只剩品牌 + 美元余额，下行为实际提供方 StepFun 与 -75%，不出现「预付费」或「估算」字样（实得 ${ost && ost.meta.replace(/\n/g, '|')}）`)
  check(ost.title.t < ost.stats[0].labelTop - 6 && orLayers(ost) && ost.balance.t >= ost.title.b - 0.5, `左侧三层依次往下：OpenRouter 比右侧「本会话费用」高 ${(ost.stats[0].labelTop - ost.title.t).toFixed(1)}px，余额 $28.41 在第二行，提供方在第三行`)
  check(ost.provName && ost.disc && ost.discText === '-75%' && ost.disc.l >= ost.provName.r - 0.8 && Math.abs(ost.disc.t - ost.provName.t) < 2.5 && ost.prov.r <= ost.fee.w + ost.fee.l, '折扣徽章贴在模型提供方名称右边（同属提供方行），-75% 按比例 0.75 显示')
  const orUsage = ost.stats.find(s => s.cls.includes('usage'))
  check(orThreeAligned(ost) && ost.stats.map(s => s.text.replace(/\s+/g, '')).join(',') === '¥3.09,5373.8万,3' && orNoClip(ost) && orUsage.placement === 'label' && orUsage.labelSuffix === 'tokens' && orUsage.valueSuffix === '' && orUsage.labelScrollW <= orUsage.labelClientW + 0.5, `右侧三列标签与数值分别在同一条水平线上；tokens 单位提到「本会话用量」标签行、数值行只留「${orUsage && orUsage.text}」，标签和数值都不截断（${ost.stats.map(s => s.label + ' / ' + s.text).join(' ／ ')}）`)
  await capture('or-stepfun.png', ['.aq-card'], 16)
  // 悬停详情核对数据来源（悬停即打开；再点击会切换为关闭）
  const orBtn = await rectOne('.aq-agent')
  await mouseMove(orBtn.left + orBtn.width / 2, orBtn.top + 24); await sleep(320)
  const orTip = await text('.aq-tip')
  check(orTip.includes('OpenRouter · 本会话费用估算') && orTip.includes('账户余额：$28.41') && orTip.includes('实际提供方：StepFun') && orTip.includes('当前折扣：-75%') && orTip.includes('来源：本插件本地用量账本') && orTip.includes('不是充值扣款实单'), '悬停 OpenRouter 费用栏可看到余额、实际提供方、折扣的数据来源与本会话估算说明')
  await mouseMove(4, 4); await sleep(160)
  // 无折扣（Morph）
  await openPreview({ or: 'morph', host: '1', x: '44', y: '32' })
  ost = await waitOr('ok')
  check(ost.provText === 'Morph' && ost.discText === '无折扣' && ost.disc && ost.disc.l >= ost.provName.r - 0.8 && orLayers(ost) && orThreeAligned(ost) && orNoClip(ost) && ost.balanceText === '$28.41', '实际提供方为 Morph 时显示「无折扣」，徽章同样贴在提供方名右边，三列仍对齐')
  await capture('or-morph.png', ['.aq-card'], 16)
  // 旧值 + 多端点混合折扣
  await openPreview({ or: 'mixed', host: '1', x: '44', y: '32' })
  ost = await waitOr('ok')
  check(ost.balanceText.includes('$28.41') && ost.balanceText.includes('旧值') && ost.provText === 'Modal' && ost.discText === '-50%' && orLayers(ost) && orThreeAligned(ost) && orNoClip(ost), '余额取数失败后保留上次值并标「旧值」，多端点混合折扣以最高折扣显示（Modal -50%）')
  // 首次回复尚未可查 → 查询中，不给假折扣
  await openPreview({ or: 'pending', host: '1', x: '44', y: '32' })
  ost = await waitOr('pending')
  check(ost.provText === '查询中…' && ost.disc === null && ost.balanceText === '$28.41' && orLayers(ost) && orThreeAligned(ost), '生成记录尚在查询时提供方写「查询中…」，折扣位留空不臆造')
  // 无凭据/取数失败 → 明确显示不可用，且仍保留本会话费用
  await openPreview({ or: 'nokey', host: '1', x: '44', y: '32' })
  ost = await waitOr('error')
  check(ost.state === 'error' && ost.balanceText === '—' && ost.provText === '—' && ost.disc === null && orThreeAligned(ost) && ost.stats[0].text.replace(/\s+/g, '') === '¥3.09', 'OpenRouter 取数失败时余额与提供方显示「—」、不打假折扣，本会话费用仍按旧账本显示')
  // 竖排 272：品牌整行在上，下面三列同基线
  await viewport(900, 760, 2)
  await openPreview({ or: 'stepfun', host: '1', layout: 'vertical', x: '44', y: '32' })
  ost = await waitOr('ok')
  check(ost.card && Math.abs(ost.card.w - 272) < 0.1 && ost.title.t < ost.balance.t && ost.balance.t < ost.prov.t && orThreeAligned(ost) && orNoClip(ost) && ost.discText === '-75%' && ost.card.b <= 760, `竖排 272px 下 OpenRouter 同样三层往下、三列同基线、单位不截断（实得卡宽 ${ost.card.w}、卡高 ${ost.card.h.toFixed(1)}）`)
  await capture('or-vertical-stepfun.png', ['.aq-card'], 16)

  // 1× 原始像素检查
  await viewport(660, 320, 1)
  await openPreview(stageParams('normal'))
  await mouseMove(4, 4); await sleep(220)
  const micro = await capture('micro-1x.png')
  check(micro.width <= 660 && micro.height <= 320 && await evaluate(`Array.from(document.querySelectorAll('.aq-chan img.aq-figure-img')).every(e=>e.complete&&e.naturalWidth===256)`), '1× 原始像素头像全部清晰解码')

  // ---------- 5.10 四家扩展供应商（Kimi / Grok / 千问 / DeepSeek）：换槽呈现、六档状态、悬停诚实说明与底部会话路由选图 ----------
  await evaluate(`localStorage.clear()`)
  await viewport(1000, 720, 1)
  await openPreview(stageParams('providers', { x: '48', y: '60' }))
  await mouseMove(4, 4); await sleep(200)
  // 打开槽位切换菜单，确认四家已识别供应商自动出现且每项都有独立 256px WebP 角色图
  const pSlot0 = (await rects('.aq-chan'))[0]
  await clickAt(pSlot0.left + pSlot0.width / 2, pSlot0.top + 44); await sleep(180)
  const pSw = await evaluate(`(()=>{const el=document.querySelector('.aq-switcher');if(!el)return null;const items=[...el.querySelectorAll('.aq-switcher-item')];return {targets:items.map(e=>e.dataset.target),imgs:items.filter(e=>['kimi','grok','qwen','deepseek'].includes(e.dataset.target)).map(e=>{const im=e.querySelector('img');return {id:e.dataset.target,ok:!!im&&im.complete&&im.naturalWidth===256,src:im?im.getAttribute('src'):''}})}})()`)
  check(pSw && pSw.targets.join(',') === 'codex,antigravity:self,antigravity:external,glm,kimi,grok,qwen,deepseek' && pSw.imgs.length === 4 && pSw.imgs.every((x) => x.ok) && new Set(pSw.imgs.map((x) => x.src)).size === 4, '已接入四家新供应商自动出现在来源菜单，且各自显示独立 256px 透明 WebP 角色图')
  await esc(); await sleep(80)

  // 用真实鼠标把四个槽位依次切换成 kimi / grok / qwen / deepseek
  const targetOrder = ['kimi', 'grok', 'qwen', 'deepseek']
  for (let i = 0; i < targetOrder.length; i++) {
    const slotBox = await rectOne(`.aq-chan[data-slot="${i}"]`)
    await clickAt(slotBox.left + slotBox.width / 2, slotBox.top + 44); await sleep(150)
    const itemBox = await rectOne(`.aq-switcher-item[data-target="${targetOrder[i]}"]`)
    await clickAt(itemBox.left + itemBox.width / 2, itemBox.top + itemBox.height / 2); await sleep(160)
  }
  await mouseMove(4, 4); await sleep(200)
  const pCards = await evaluate(`(()=>{const api=window.__AgentQuotaInternals;const chans=[...document.querySelectorAll('.aq-chan')];return {names:chans.map(e=>e.querySelector('.aq-name')?.innerText),arts:chans.map(e=>e.querySelector('.aq-figure-img')?.dataset.art),moods:chans.map(e=>e.dataset.mood),statuses:chans.map(e=>e.querySelector('.aq-statustext')?.innerText||''),ok:chans.every(e=>{const im=e.querySelector('.aq-figure-img');return im&&im.complete&&im.naturalWidth===256}),exactSrc:[chans[0].querySelector('.aq-figure-img')?.getAttribute('src')===api.PROVIDER_CHIBI_ART.kimi.full,chans[1].querySelector('.aq-figure-img')?.getAttribute('src')===api.PROVIDER_CHIBI_ART.grok.normal,chans[2].querySelector('.aq-figure-img')?.getAttribute('src')===api.PROVIDER_CHIBI_ART.qwen.normal,chans[3].querySelector('.aq-figure-img')?.getAttribute('src')===api.PROVIDER_CHIBI_ART.deepseek.strained],arcs:chans.map(e=>e.querySelectorAll('.aq-arc').length),cardW:document.querySelector('.aq-card').getBoundingClientRect().width}})()`)
  check(pCards.names.join(',') === 'Kimi,Grok,千问,DeepSeek' && pCards.ok && pCards.exactSrc.every(Boolean), '四槽真实切换为 Kimi / Grok / 千问 / DeepSeek：各自渲染本家 256px WebP 对应档位图，零串角色')
  check(pCards.arts.join(',') === 'kimi-full,grok-normal,qwen-unknown,deepseek-strained' && pCards.arcs.join(',') === '2,1,0,1' && pCards.statuses[2] === '已接入' && near(pCards.cardW, 512, 1), '四家档位与环弧诚实精确：Kimi 双环 full、Grok 参考预算 37% normal、千问无假弧灰显并标「已接入」、DeepSeek 预算 18% strained，卡宽保持 512px 不挤爆')
  await capture('providers-four-slots.png', ['.aq-card'], 16)

  // 悬停验证千问与 Grok 的诚实详情说明
  await hoverChannel(1)
  const tipGrok = norm(await text('.aq-tip'))
  check(tipGrok.includes('Grok') && tipGrok.includes('$18.50') && tipGrok.includes('个人参考预算水位（非官方百分比）'), '悬停 Grok 明确区分个人参考预算水位与官方百分比，展示真实美元余额')
  await hoverChannel(2)
  const tipQwen = norm(await text('.aq-tip'))
  check(tipQwen.includes('千问') && tipQwen.includes('42 模型') && tipQwen.includes('未提供余额或额度查询接口'), '悬停千问诚实展示在线模型数与无官方余额接口限制')
  await mouseMove(4, 4); await sleep(100)

  // 直连会话切到 Kimi / Grok / 千问：底部栏按模型厂商固定选用对应家的健康档（不受上方余额档影响）
  for (const [routeProv, expectChar, expectArt] of [
    ['kimi', 'kimi', 'kimi-healthy'],
    ['xai', 'grok', 'grok-healthy'],
    ['dashscope', 'qwen', 'qwen-healthy'],
  ]) {
    await openPreview({ providerRoute: routeProv, host: '1', x: '44', y: '32' })
    await sleep(360)
    const rFee = await evaluate(`(()=>{const f=document.querySelector('.aq-fee');const im=f?.querySelector('.aq-fee-avatar');const api=window.__AgentQuotaInternals;const vendor=im?.dataset.avatarVendor;const expected=(api.PROVIDER_CHIBI_ART[vendor]?.healthy)||(api.CHIBI_ART[vendor]?.healthy);return {prov:f?.dataset.feeProvider,char:im?.dataset.avatarCharacter,vendor,art:im?.dataset.art,mood:im?.dataset.mascotMood,model:im?.dataset.avatarModel||null,same:im?.getAttribute('src')===expected,ok:!!im&&im.tagName==='IMG'&&im.complete&&im.naturalWidth===256,dim:im?.dataset.avatarDim||null}})()`)
    check(rFee.prov === routeProv && rFee.char === expectChar && rFee.vendor === expectChar && rFee.art === expectArt && rFee.mood === 'healthy' && rFee.same && rFee.ok && !rFee.dim, `直连路由 ${routeProv}：底部栏按模型厂商显示 ${expectChar} 的健康档（${expectArt}），不跟随余额档灰显或换脸`)
  }
  // OpenRouter（聚合渠道）：按实际回复的 or.provider.model 切换模型厂商健康档；DeepSeek 模型→健康小鲸鱼
  await openPreview({ or: 'stepfun', host: '1', x: '44', y: '32' })
  await waitOr('ok')
  const orBadge = await evaluate(`(()=>{const el=document.querySelector('.aq-fee .aq-fee-avatar');const api=window.__AgentQuotaInternals;return {tag:el?.tagName,char:el?.dataset.avatarCharacter,vendor:el?.dataset.avatarVendor,art:el?.dataset.art,model:el?.dataset.avatarModel,mood:el?.dataset.mascotMood,ok:!!el&&el.tagName==='IMG'&&el.complete&&el.naturalWidth===256,same:el?.getAttribute('src')===api.PROVIDER_CHIBI_ART.deepseek.healthy,dim:el?.dataset.avatarDim||null}})()`)
  check(orBadge.tag === 'IMG' && orBadge.char === 'deepseek' && orBadge.vendor === 'deepseek' && orBadge.art === 'deepseek-healthy' && orBadge.model === 'deepseek/deepseek-v4.1-flash-20261214' && orBadge.mood === 'healthy' && orBadge.same && orBadge.ok && !orBadge.dim, 'OpenRouter 实际模型 deepseek/…：底部显示健康小鲸鱼（deepseek.healthy），与提供方 Fireworks 无关；不再显示 OR 字母')
  await evaluate(`document.querySelector('.aq-agent')?.click()`)
  await sleep(140)
  const orTipShown = norm(await text('.aq-tip'))
  check(orTipShown.includes('实际模型：deepseek/deepseek-v4.1-flash-20261214'), 'OpenRouter 悬停/聚焦详情如实展示上游实际模型 ID，便于核对头像厂商来源')

  // OpenRouter 上游换成其他厂商模型：底部图标跟随模型家族切到各自健康档，而不是继续显示 DeepSeek
  for (const [modelId, vendor] of [
    ['qwen/qwen3-coder', 'qwen'],
    ['x-ai/grok-4-fast', 'grok'],
    ['moonshotai/kimi-k2-thinking', 'kimi'],
    ['anthropic/claude-sonnet-4.5', 'claude'],
    ['google/gemini-2.5-pro', 'antigravity'],
    ['openai/gpt-5.1', 'codex'],
    ['z-ai/glm-4.6', 'glm'],
    ['meta-llama/llama-4-scout', 'deepseek'],
  ]) {
    await evaluate(`localStorage.clear()`)
    await openPreview({ or: 'stepfun', orModel: modelId, host: '1', x: '44', y: '32' })
    await waitOr('ok')
    const got = await evaluate(`(()=>{const el=document.querySelector('.aq-fee .aq-fee-avatar');const api=window.__AgentQuotaInternals;const vendor=el?.dataset.avatarVendor;const expected=(api.PROVIDER_CHIBI_ART[vendor]?.healthy)||(api.CHIBI_ART[vendor]?.healthy);return {tag:el?.tagName,vendor,char:el?.dataset.avatarCharacter,art:el?.dataset.art,model:el?.dataset.avatarModel,mood:el?.dataset.mascotMood,src:el?.getAttribute('src')||'',expected:expected||'',ok:!!el&&el.tagName==='IMG'&&el.complete&&el.naturalWidth===256}})()`)
    check(got.tag === 'IMG' && got.vendor === vendor && got.char === vendor && got.art === vendor + '-healthy' && got.model === modelId && got.mood === 'healthy' && got.ok && got.src === got.expected, `OpenRouter 实际模型 ${modelId} → ${vendor}.healthy 健康档，256px 解码正常且图片字节精确对应`)
  }

  // DeepSeek 官方底部栏可在设置抽屉切换为「大肥鱼六档（按余额/预算水位）」并切回峰谷小鲸鱼
  await evaluate(`localStorage.clear()`)
  await openPreview({ providerRoute: 'deepseek-official', host: '1', x: '44', y: '32' })
  await sleep(360)
  const dsBefore = await evaluate(`document.querySelector('.aq-fee .aq-fee-avatar')?.dataset.art`)
  await evaluate(`document.querySelector('.aq-tools .aq-iconbtn[aria-label="显示设置"]')?.click()`)
  await sleep(220)
  const changed = await evaluate(`(()=>{const sel=Array.from(document.querySelectorAll('.aq-settings select')).find(s=>Array.from(s.options).some(o=>o.value==='quota'));if(!sel)return false;const setter=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set;setter.call(sel,'quota');sel.dispatchEvent(new Event('change',{bubbles:true}));return true})()`)
  await sleep(260)
  const dsQuota = await evaluate(`(()=>{const im=document.querySelector('.aq-fee .aq-fee-avatar');return {art:im?.dataset.art,src:im?.getAttribute('src'),expect:window.__AgentQuotaInternals.PROVIDER_CHIBI_ART.deepseek.strained,ok:!!im&&im.complete&&im.naturalWidth===256}})()`)
  check(changed && dsBefore === 'deepseek-healthy' && dsQuota.art === 'deepseek-quota-strained' && dsQuota.src === dsQuota.expect && dsQuota.ok, '官方 DeepSeek 底部默认固定健康小鲸鱼（deepseek-healthy），不随峰谷切换；设置里主动开启六档模式后仍可实时切至 ai-quota-24-v3 大肥鱼六档图')
  await evaluate(`localStorage.clear()`)

  // ---------- 6. 原版横排与可切换竖排总览 ----------
  await viewport(1400, 1600, 1)
  const galleryUrl = pathToFileURL(path.join(here, 'gallery.html')).href
  await send('Page.navigate', { url: galleryUrl })
  await sleep(400)
  for (let i = 0; i < 60; i++) {
    try {
      if (await evaluate(`Array.from(document.querySelectorAll('iframe')).every(f=>{try{return f.contentWindow.__previewReady===true}catch(e){return false}})`)) break
    } catch { /* 加载中 */ }
    await sleep(100)
  }
  await sleep(700)
  const gallery = await evaluate(`(()=>{const frames=Array.from(document.querySelectorAll('iframe.frame-v')).map(f=>{try{const d=f.contentWindow.document,c=d.querySelector('.aq-card');const r=f.getBoundingClientRect(),cell=f.closest('.cell').getBoundingClientRect(),card=c.getBoundingClientRect();return {n:d.querySelectorAll('.aq-chan').length,dual:c.dataset.dual,layout:c.dataset.layout,w:card.width,h:card.height,cardTop:card.top,cardBottom:card.bottom,expect:f.dataset.expectLayout,frameH:f.clientHeight,frameW:f.clientWidth,fit:r.left>=cell.left-0.5&&r.right<=cell.right+0.5&&r.top>=cell.top-0.5&&r.bottom<=cell.bottom+0.5&&card.left>=0&&card.right<=f.clientWidth+0.5&&card.top>=0&&card.bottom<=f.clientHeight+0.5}}catch(e){return {n:-1}}});const footer=document.querySelector('footer').getBoundingClientRect();return {frames,footerBottom:footer.bottom,scrollH:document.documentElement.scrollHeight,vh:window.innerHeight,text:document.body.innerText}})()`)
  const frames = gallery.frames
  const galleryShots = await evaluate(`Array.from(document.querySelectorAll('img.shot')).map(e=>({src:e.getAttribute('src'),loaded:e.complete&&e.naturalWidth>0,w:e.naturalWidth,h:e.naturalHeight}))`)
  const expectedShots = ['shots/dock-horizontal-normal.png','shots/dock-horizontal-tools.png','shots/dock-horizontal-low.png','shots/dock-horizontal-empty.png']
  const galleryCopy = await text('header')
  check(galleryShots.length === expectedShots.length && expectedShots.every((src,i)=>galleryShots[i].src===src&&galleryShots[i].loaded&&galleryShots[i].w===548&&galleryShots[i].h===261), `经典横排总览四张真实截图全部加载，均为原版同尺寸 ${galleryShots[0].w}×${galleryShots[0].h}px，没有用不同大小的缩放图冒充`)
  check(galleryCopy.includes('原版横排') && galleryCopy.includes('撤回整卡缩放') && galleryCopy.includes('固定尺寸') && !galleryCopy.includes('自动缩放'), '总览文案明确当前只保留原版固定尺寸横排与可切换竖排，不再宣传已撤回的自动缩放')
  check(frames.length === 4 && frames.every((f) => f.n === 4 && f.dual === '1' && f.layout === f.expect && f.expect === 'vertical' && Math.abs(f.w - 272) < 0.05), '竖排四个实时实例均正常渲染，四仪表 2×2 保持 272px 宽，不受横排缩放影响')
  check(frames.every((f,i)=>f.fit && Math.abs(f.h-(i===3?475.2:445.2))<1.5) && frames.every((f,i)=>i===3?Math.abs(f.h-475.2)<1.5:Math.abs(f.h-445.2)<1.5), `竖排四个实时实例均完整露出大环、底栏与徽章，不只是画面上半截：健康/低/耗尽约 445px、异常约 475px（实测 ${frames.map(f=>f.w.toFixed(0)+'×'+f.h.toFixed(1)).join('、')}）`)
  check(gallery.scrollH<=gallery.vh && gallery.footerBottom<=gallery.vh-2 && gallery.text.includes('v0.15.0') && gallery.text.includes('沿用原横排的大环') && gallery.text.includes('沿用你确认的排版'), `总览页完整容纳全部内容且页脚可见（内容高 ${gallery.scrollH} ≤ 视口 ${gallery.vh}，页脚底 ${gallery.footerBottom.toFixed(1)}），文案说明竖排沿用横排规格并保留 tokens 在标签行`)
  await captureFullViewport('overview.png')
  check(!pageErrors.length, '全部页面零控制台错误与未捕获异常')
  console.log(`ALL PASS (${passed} checks)`)
} finally {
  if (cdp) { try { await Promise.race([cdp.send('Browser.close'), sleep(800)]) } catch {} cdp.close(); await sleep(500) }
  try { child.kill() } catch { /* ignore */ }
  if (child.pid && child.exitCode === null && child.signalCode === null) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  await sleep(500)
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 })
}
