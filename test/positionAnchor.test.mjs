// 运行：node --test test/positionAnchor.test.mjs
// 额度卡的横向定位契约：用户落点存为左/右锚点；临时尺寸变化、窗口缩放只影响可见坐标，锚点不被改写。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const clientSource = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
const sandbox = { window: { __ModuleLoader__: { load() {} }, innerWidth: 1280, innerHeight: 720 } }
vm.runInNewContext(clientSource, sandbox, { filename: 'client.js' })
const { resolveAnchoredLeft, anchorFromPosition, anchorFromStored } = sandbox.window.__AgentQuotaInternals

const near = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-9, `${message || ''} 期望 ${expected}，实际 ${actual}`)
const rightGap = (left, vw, w) => vw - left - w
const visible = (left, vw, w) => left >= 7 - 1e-9 && left + w <= vw - 7 + 1e-9
// vm 里创建的对象原型属于另一个 realm，转成普通值再比较结构。
const plain = (value) => value === null ? null : JSON.parse(JSON.stringify(value))

test('右锚贴边：卡片临时变宽向左让位，变窄后回到原右间距，多次切换不累积漂移', () => {
  const vw = 1920
  const anchor = { side: 'right', right: 7 }
  const vertical = 272
  const home = resolveAnchoredLeft(anchor, vw, vertical)
  near(home, 1641, '竖排初始左坐标')
  near(rightGap(home, vw, vertical), 7, '竖排右间距')

  // 切会话时费用摘要暂空/设置临时打开都会让卡片短暂变宽；每次只改变可见 left，anchor 始终是同一个对象且未被修改。
  const snapshot = JSON.parse(JSON.stringify(anchor))
  for (const w of [460, 512, 272, 460, 272, 512, 272]) {
    const left = resolveAnchoredLeft(anchor, vw, w)
    assert.ok(visible(left, vw, w), `宽 ${w} 时完整可见`)
    near(rightGap(left, vw, w), 7, `宽 ${w} 时仍贴右`)
    assert.deepEqual(anchor, snapshot, '求解过程不改写锚点')
    if (w === 460) near(left, 1453, '三槽横排从 272 变宽到 460 时左缘只临时让 188px')
    if (w === 512) near(left, 1401, '满排/设置从 272 变宽到 512 时左缘只临时让 240px')
    if (w === 272) near(left, home, `恢复竖排宽 ${w} 后精确回原位`)
  }
})

test('右锚不要求贴边：离右边界留多少，宽度变化后就保持多少', () => {
  const anchor = { side: 'right', right: 96 }
  for (const [w, expected] of [[272, 912], [460, 724], [512, 672], [272, 912]]) {
    near(resolveAnchoredLeft(anchor, 1280, w), expected, `1280 宽视口、卡宽 ${w}`)
  }
})

test('左锚：卡片变宽越右界只临时夹取，变窄/恢复后回到用户选定的左坐标', () => {
  const anchor = { side: 'left', left: 600 }
  const vw = 960
  for (const [w, expected] of [[272, 600], [460, 493], [512, 441], [460, 493], [272, 600]]) {
    const left = resolveAnchoredLeft(anchor, vw, w)
    assert.ok(visible(left, vw, w), `宽 ${w} 时完整可见`)
    near(left, expected, `卡宽 ${w}`)
  }
  near(resolveAnchoredLeft(anchor, vw, 272), 600, '经历两轮临时夹取后仍回到 600')
})

test('窗口真实变窄时左右两侧都留在可见区，重新变宽回到原锚点', () => {
  const w = 272
  const rightAnchor = { side: 'right', right: 7 }
  for (const vw of [1920, 1280, 960, 640, 400, 300, 279, 278, 279, 400, 640, 960, 1280, 1920]) {
    const actualW = Math.min(w, vw - 14)
    const left = resolveAnchoredLeft(rightAnchor, vw, actualW)
    assert.ok(visible(left, vw, actualW), `右锚视口 ${vw} 完整可见（left=${left}）`)
    near(rightGap(left, vw, actualW), 7, `右锚视口 ${vw} 保持 7px 右间距`)
  }
  near(resolveAnchoredLeft(rightAnchor, 1920, w), 1641, '右锚窗口恢复后回原位')

  const leftAnchor = { side: 'left', left: 500 }
  for (const [vw, expected] of [[1920, 500], [960, 500], [800, 500], [700, 421], [500, 221], [300, 21], [279, 7], [300, 21], [700, 421], [960, 500], [1920, 500]]) {
    const actualW = Math.min(w, vw - 14)
    const left = resolveAnchoredLeft(leftAnchor, vw, actualW)
    assert.ok(visible(left, vw, actualW), `左锚视口 ${vw} 完整可见（left=${left}）`)
    near(left, expected, `左锚视口 ${vw}`)
  }
})

test('左右边界对所有真实卡片宽度都成立', () => {
  for (const vw of [300, 360, 460, 526, 640, 800, 960, 1280, 1920]) {
    for (const nominal of [164, 220, 272, 320, 460, 512]) {
      const w = Math.min(nominal, vw - 14)
      for (const anchor of [{ side: 'left', left: 7 }, { side: 'left', left: 600 }, { side: 'left', left: 99999 }, { side: 'right', right: 7 }, { side: 'right', right: 96 }, { side: 'right', right: 99999 }]) {
        const left = resolveAnchoredLeft(anchor, vw, w)
        assert.ok(visible(left, vw, w), `vw=${vw} w=${w} ${JSON.stringify(anchor)} -> left=${left} 越界`)
      }
    }
  }
})

test('拖拽落点按最近的水平边落锚；重置/默认左缘是 16px', () => {
  assert.deepEqual(plain(anchorFromPosition(100, 960, 512)), { side: 'left', left: 100 })
  assert.deepEqual(plain(anchorFromPosition(340, 960, 512)), { side: 'right', right: 108 })
  assert.deepEqual(plain(anchorFromPosition(441, 960, 512)), { side: 'right', right: 7 })
  assert.deepEqual(plain(anchorFromPosition(100, 960, 272)), { side: 'left', left: 100 })
  assert.deepEqual(plain(anchorFromPosition(580, 960, 272)), { side: 'right', right: 108 })
  assert.deepEqual(plain(anchorFromPosition(300, 900, 300)), { side: 'left', left: 300 }, '正中央归左锚，行为确定')
  near(sandbox.window.__AgentQuotaInternals.defaultPosition(512, 225).left, 16, '默认位置仍在左下 16px 留白')
})

test('存储格式向后兼容：新格式读回意图，旧格式按左缘意图迁移', () => {
  assert.deepEqual(plain(anchorFromStored({ left: 1641, top: 20, anchored: true, anchor: 'right', right: 7 })), { side: 'right', right: 7 })
  assert.deepEqual(plain(anchorFromStored({ left: 441, top: 20, anchored: true, anchor: 'left', intentLeft: 600 })), { side: 'left', left: 600 }, '临时夹取后的实际 left 不覆盖左锚意图')
  assert.deepEqual(plain(anchorFromStored({ left: 600, top: 20, anchored: true })), { side: 'left', left: 600 }, '旧版 anchored 记录')
  assert.deepEqual(plain(anchorFromStored({ left: 1110, top: 480, anchored: false })), { side: 'left', left: 1110 }, '旧版未 anchored 记录')
  assert.equal(anchorFromStored(null), null)
  assert.equal(anchorFromStored({ top: 20 }), null)
  assert.equal(resolveAnchoredLeft(null, 960, 512), null)
  assert.equal(resolveAnchoredLeft({ side: 'left', left: NaN }, 960, 512), null)
})

test('旧版只存左坐标也不会永久漂移：临时越界夹取后随可用宽度恢复', () => {
  const legacy = anchorFromStored({ left: 600, top: 20, anchored: true })
  const vw = 960
  const trace = [272, 460, 512, 272].map((w) => resolveAnchoredLeft(legacy, vw, w))
  assert.deepEqual(trace, [600, 493, 441, 600])
})
