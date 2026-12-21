// 运行：node test/assets.test.mjs
// 素材账本：
//   1) DSH-Quota-v8.zip 的 24 张透明原稿（四家 × 六档）→ 256px 透明 WebP → 客户端 CHIBI_ART 内嵌字节；v7 仅作历史归档。
//   2) DeepSeek 峰价/谷价（art-v8-price）与中性回退（art-v6/deepseek/healthy）→ DEEPSEEK_PRICE_ART 三态。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.dirname(here)
const dir = path.join(root, 'assets', 'art-v8')
const v7Dir = path.join(root, 'assets', 'art-v7')
const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
const client = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex')
const pngSize = (buf) => [buf.readUInt32BE(16), buf.readUInt32BE(20)]
const channels = ['codex', 'antigravity', 'claude', 'glm']
const states = ['healthy', 'calm', 'strained', 'exhausted', 'critical', 'depleted']
const expectedArchive = 'e0318747bf1ba7e8d534df3744b1f097d2a8bcb4d941fbf434399fe8e3fc59a9'
const expectedV7Archive = 'c432170416d48a21aaca49a3c495bacd9cb609b9ee98a001b2fbaa4aa1cad361'
const expectedSourceHashes = {
  'codex/healthy': '6b31fd8a00dd0e84e95506f2323945b13bae2b2f599314146a704ff2f01718cd',
  'codex/calm': 'd26496c0222e123bb7ee114f9325059115222170dadd5e9b9fe438514c1e0b9f',
  'codex/strained': '1e06c2d3db24419461d0a09dbba770c52e97ec4fcbbf61d0657d29c3825f6b5b',
  'codex/exhausted': '92c1eae5947902fb199d63b89efab5f5c1bdbb127c01196a523f5fe52a64b32b',
  'codex/critical': '4fe4cf059a7660dcbe7c06b443ef9e1c9c9ef4910b12ee24772acf1aad699b44',
  'codex/depleted': '1495842f0a63648c37486db08385df7d725bc96123539b65d622889ac4a5c8e2',
  'antigravity/healthy': 'dd033cc0a9a38e3bb7f1d4539136bef60b2f46c70547767f53fbeb5f3413370f',
  'antigravity/calm': '18b3142760b5d53345de03f27ccfe0cb27de3dabe3ec105bfc3ce5a70a63882b',
  'antigravity/strained': '54f980256f41c68906c403398155b59d67d5fab37f2c07700e305e626511cae4',
  'antigravity/exhausted': '1a9f25d2c5904a7a8b97e309269fe5cebcef324704e60aba5a20097cd0dd5217',
  'antigravity/critical': 'bc5161fbcedf4a0a37890e50120cfab3c35d966fbb12066dde8921ee93059ec7',
  'antigravity/depleted': '8593dfd140eca8fb4fc804756d50f8470add9f7c2a478d01925145b698b9c774',
  'claude/healthy': '5646ec2a17a9cfd0d23f1beec7c916709e3181bf24dbaf5a9398ca1eb2bbc853',
  'claude/calm': '402b6154826015b434dd5412191d33c421751fb3e357e7785bbe545200f4ae85',
  'claude/strained': '831866787b0b3bd197c6961e212bf9c1b2822c674b01e37672298acfec6d45d2',
  'claude/exhausted': '748d74dd4eb5b1003deed22aad18f72ef6cab5872fb4d524c1a9d6f2dacfecff',
  'claude/critical': '35636bdf4e7448f652999d48737300f2dcce4d8d3ed6439a224c28c1cfb4ba3d',
  'claude/depleted': '711db3ca23a0ef346ba19ccf2393cd09ad32e69ba38ddec7b4c371a577dea64a',
  'glm/healthy': '760a1c9c5e83ed823b33f0f8737c8b1c3a12d98ce459a49ccb1a6c48626a08f8',
  'glm/calm': '0cf85164f055d0dc8f79478935539fb307ad030d91945df8e5ed799593567b71',
  'glm/strained': 'c2015cf041b02246ea8d55bc160543d920e4ade99050cb03536d96880bc66f67',
  'glm/exhausted': 'e41d05fa8fdfa6aca760ba0edd89211919f0d97c9ed0e518a77b5f9959913633',
  'glm/critical': '43788c8b13beb3019315b26e0954a9be894c634da6fa3a9cf1b3d1dfadf3451c',
  'glm/depleted': 'f7b7d39b594008234b01aaa7906660a8849695247bcf708925826aa6a36af8ac',
}

assert.equal(manifest.schema, 'agent-quota-chibi-v8')
assert.equal(manifest.archive, 'DSH-Quota-v8.zip')
assert.equal(manifest.archive_sha256, expectedArchive)
assert.equal(manifest.canvas, 256)
assert.equal(manifest.visible, 248)
assert.equal(manifest.alpha_cutoff, 16)
assert.deepEqual(manifest.states, states)
assert.deepEqual(Object.keys(manifest.characters), channels)
assert.equal(manifest.runtime, true)
const v7Manifest = JSON.parse(fs.readFileSync(path.join(v7Dir, 'manifest.json'), 'utf8'))
assert.equal(v7Manifest.archive_sha256, expectedV7Archive, 'v7 历史归档保持原样')

const begin = client.indexOf('// BEGIN CHIBI_ART')
const end = client.indexOf('// END CHIBI_ART')
assert.ok(begin >= 0 && end > begin, '客户端应有生成的 CHIBI_ART 资源段')
assert.match(client.slice(begin, begin + 140), /source PNGs in assets\/art-v8/, '运行时素材应指向第八版素材')
const embedded = client.slice(begin, end)
let checked = 0
const codexOutputs = new Set()
const relationCounts = { updated: 0, preserved: 0 }
for (const ch of channels) {
  const set = manifest.characters[ch]
  assert.deepEqual(Object.keys(set), states)
  const blockAt = embedded.indexOf(`    ${ch}: {`)
  assert.ok(blockAt >= 0, `CHIBI_ART 应含 ${ch}`)
  const nextAt = embedded.indexOf('\n    },', blockAt)
  const ownBlock = embedded.slice(blockAt, nextAt)
  for (const state of states) {
    const item = set[state]
    const key = ch + '/' + state
    const source = fs.readFileSync(path.join(dir, 'source', ch, state + '.png'))
    const webp = fs.readFileSync(path.join(dir, ch, state + '.webp'))
    assert.equal(source.length, item.source.bytes, `${key} 原稿字节数`)
    assert.equal(sha(source), expectedSourceHashes[key], `${key} 应逐字节来自本次用户素材包`)
    assert.equal(item.source.sha256, expectedSourceHashes[key])
    const v7Source = fs.readFileSync(path.join(v7Dir, 'source', ch, state + '.png'))
    const relation = sha(source) === sha(v7Source) ? 'preserved' : 'updated'
    assert.equal(item.relation_to_v7, relation, `${key} 与 v7 原稿的更新/沿用关系`)
    relationCounts[relation]++
    assert.deepEqual(pngSize(source), [512, 512], `${key} 原稿尺寸`)
    assert.deepEqual([item.source.width, item.source.height], [512, 512])
    assert.ok(source[25] === 6 && source[24] === 8, `${key} 原稿应为 8-bit RGBA，不把透明背景压成实色`)
    assert.equal(webp.subarray(0, 4).toString('latin1'), 'RIFF')
    assert.equal(webp.subarray(8, 12).toString('latin1'), 'WEBP')
    assert.equal(webp.subarray(12, 16).toString('latin1'), 'VP8X')
    assert.ok((webp[20] & 0x10) !== 0, `${key} WebP 应携带透明通道`)
    assert.equal(item.output.width, 256)
    assert.equal(item.output.height, 256)
    assert.equal(item.output.bytes, webp.length)
    assert.equal(item.output.sha256, sha(webp))
    const [x0, y0, x1, y1] = item.output.visible_bbox
    assert.equal(x1 - x0, item.output.visible_width)
    assert.equal(y1 - y0, item.output.visible_height)
    assert.equal(Math.max(item.output.visible_width, item.output.visible_height), 248, `${key} 最长可见边`)
    assert.ok(x0 >= 3 && y0 >= 3 && x1 <= 253 && y1 <= 253, `${key} 应保留透明边距`)
    assert.equal(item.layout.slot_css_px, 44)
    assert.equal(item.layout.longest_outline_css_px, Number((248 * 44 / 256).toFixed(3)))
    const own = ownBlock.match(new RegExp(`^      ${state}: 'data:image/webp;base64,([^']+)',?$`, 'm'))
    assert.ok(own, `${key} 应在客户端内嵌`)
    assert.deepEqual(Buffer.from(own[1], 'base64'), webp, `${key} 内嵌字节应与独立 WebP 文件相同`)
    if (ch === 'codex') codexOutputs.add(item.output.sha256)
    checked++
  }
  const ownStates = [...ownBlock.matchAll(/^      ([a-z]+): 'data:/gm)].map((m) => m[1])
  assert.deepEqual(ownStates, states, `${ch} 内嵌必须恰为六档且顺序正确`)
}
assert.equal(checked, 24)
assert.deepEqual(relationCounts, { updated: 16, preserved: 8 }, 'v8 应更新 16 张、沿用 8 张')
assert.equal(manifest.totals.updated_from_v7, 16)
assert.equal(manifest.totals.preserved_from_v7, 8)
assert.equal((embedded.match(/data:image\/webp;base64,/g) || []).length, 24, 'CHIBI_ART 恰含四家 × 六档 = 24 枚透明 WebP')
assert.ok(!/^\s+(?:deepseek|medium|low|dead|unknown): 'data:/m.test(embedded), 'CHIBI_ART 不再混入旧状态名或旧的 DeepSeek 内嵌块')
// v6 旧版龙娘四张的输出哈希；v7 全部六张（含新 calm/exhausted）都必须是重新绘制的图。
for (const oldCodexHash of [
  'e458e25190fec037abe7d362127cd9e7b6e4bbccbb88a3ce9357b2890cb484f7',
  '7faec15b09993cd0a54c804919d272ce98f47f2ff7c8d788262fd2f0eadc53ba',
  'a43a13836e8a45b8d9daad7d1368ae9212923985c0f7af0b605686370d4a4d82',
  '65cce0ce847bb5be92839ccb65c6cec5808264cef34353617224bdddee98c040',
]) {
  assert.ok(!codexOutputs.has(oldCodexHash), 'v7 龙娘六档中不得混入 v6 旧图：' + oldCodexHash)
}
assert.equal(codexOutputs.size, 6, '龙娘六档应是六张不同的图')
for (const ref of ["const QUOTA_TIERS = ['healthy', 'calm', 'strained', 'exhausted', 'critical', 'depleted']", "dragon: 'codex'", "cat: 'antigravity'", "fox: 'glm'", "claude: 'claude'"] ) {
  assert.ok(client.includes(ref), '应保留六档到四家的映射：' + ref)
}

// ---------- DeepSeek 峰谷图保持原样，中性回退独立保留 ----------
const priceDir = path.join(root, 'assets', 'art-v8-price')
const priceManifest = JSON.parse(fs.readFileSync(path.join(priceDir, 'manifest.json'), 'utf8'))
const expectedPriceSheetHash = 'cb200da79fc455c2ee63ecf0613b8dd5f71ba3a1d3cd007b692604f54ca7f891'
assert.equal(priceManifest.schema, 'agent-quota-deepseek-price-v8')
assert.equal(priceManifest.source_sheet.sha256, expectedPriceSheetHash)
assert.equal(priceManifest.source_sheet.width, 1774)
assert.equal(priceManifest.source_sheet.height, 887)
assert.equal(priceManifest.source_sheet.split_x, 887)
assert.equal(priceManifest.canvas, 256)
assert.equal(priceManifest.visible, 248)
assert.deepEqual(Object.keys(priceManifest.variants), ['peak', 'valley'])
assert.equal(priceManifest.variants.peak.side, 'left', '峰价必须对应原图左侧（鼓嘴捧橙色太阳圆牌）')
assert.equal(priceManifest.variants.valley.side, 'right', '谷价必须对应原图右侧（举手开心笑带绿闪光）')

const pBegin = client.indexOf('// BEGIN DEEPSEEK_PRICE_ART')
const pEnd = client.indexOf('// END DEEPSEEK_PRICE_ART')
assert.ok(pBegin >= 0 && pEnd > pBegin, '客户端应有独立的 DEEPSEEK_PRICE_ART 资源段')
assert.match(client.slice(pBegin, pBegin + 180), /source PNGs in assets\/art-v8-price \+ neutral assets\/art-v6\/deepseek\/healthy\.webp/)
const priceEmbedded = client.slice(pBegin, pEnd)
assert.equal((priceEmbedded.match(/data:image\/webp;base64,/g) || []).length, 3, '峰谷+中性资源段恰含 3 枚透明 WebP')
assert.deepEqual([...priceEmbedded.matchAll(/^    ([a-z]+): 'data:/gm)].map((m) => m[1]), ['peak', 'valley', 'neutral'])

const expectedPriceOutputHashes = {
  peak: 'fcc7ed17ddd4afd405672b83f6515bd1bdc9d49e6439be72d9eeec760112fd92',
  valley: 'fc7637b3eafb4489851fb87c9fd93bae4cdcd98e12f1c11160ef8327b535b902',
}
const priceBufs = {}
for (const mode of ['peak', 'valley']) {
  const item = priceManifest.variants[mode]
  const srcPng = fs.readFileSync(path.join(priceDir, item.source_png.path))
  const cleanPng = fs.readFileSync(path.join(priceDir, item.clean_png.path))
  const webp = fs.readFileSync(path.join(priceDir, item.output.path))
  assert.equal(srcPng.length, item.source_png.bytes, `${mode} 源 PNG 字节数`)
  assert.equal(sha(srcPng), item.source_png.sha256, `${mode} 源 PNG 哈希`)
  assert.deepEqual(pngSize(srcPng), [887, 887], `${mode} 源 PNG 应为 887×887 半幅原裁`)
  assert.ok(srcPng[25] === 6 && srcPng[24] === 8, `${mode} 源 PNG 应为 8-bit RGBA`)
  assert.equal(cleanPng.length, item.clean_png.bytes, `${mode} 透明成品 PNG 字节数`)
  assert.equal(sha(cleanPng), item.clean_png.sha256, `${mode} 透明成品 PNG 哈希`)
  assert.deepEqual(pngSize(cleanPng), [512, 512], `${mode} 透明成品 PNG 应为 512×512`)
  assert.ok(cleanPng[25] === 6 && cleanPng[24] === 8, `${mode} 透明成品 PNG 应为 8-bit RGBA`)
  assert.equal(webp.subarray(0, 4).toString('latin1'), 'RIFF')
  assert.equal(webp.subarray(8, 12).toString('latin1'), 'WEBP')
  assert.equal(sha(webp), expectedPriceOutputHashes[mode], `${mode} 峰谷成品必须保持原字节，不能被新版角色图覆盖`)
  assert.equal(item.output.width, 256)
  assert.equal(item.output.height, 256)
  assert.equal(item.output.bytes, webp.length)
  assert.equal(item.output.sha256, sha(webp))
  const [x0, y0, x1, y1] = item.output.visible_bbox
  assert.equal(x1 - x0, item.output.visible_width)
  assert.equal(y1 - y0, item.output.visible_height)
  assert.ok(Math.max(item.output.visible_width, item.output.visible_height) >= 246 && Math.max(item.output.visible_width, item.output.visible_height) <= 248, `${mode} 最长可见边接近 248px`)
  assert.ok(x0 >= 3 && y0 >= 3 && x1 <= 253 && y1 <= 253, `${mode} 应保留透明边距`)
  assert.ok(item.output.transparent_ratio >= 0.25, `${mode} 背景透明比例合理`)
  const match = priceEmbedded.match(new RegExp(`^    ${mode}: 'data:image/webp;base64,([^']+)',?$`, 'm'))
  assert.ok(match, `${mode} 应在客户端 DEEPSEEK_PRICE_ART 内嵌`)
  const decoded = Buffer.from(match[1], 'base64')
  assert.deepEqual(decoded, webp, `${mode} 内嵌字节应与独立 WebP 文件逐字节一致`)
  priceBufs[mode] = decoded
}
const neutralWebp = fs.readFileSync(path.join(root, 'assets', 'art-v6', 'deepseek', 'healthy.webp'))
assert.equal(sha(neutralWebp), '16e9c688366b7ca4dc11dd440825b4ef660655e5e93f1a064aedd41dab00e33f', 'DeepSeek 中性回退仍为原版图，未被误换')
const neutralEmbedded = priceEmbedded.match(/^    neutral: 'data:image\/webp;base64,([^']+)',?$/m)
assert.ok(neutralEmbedded, 'neutral 应内嵌在 DEEPSEEK_PRICE_ART')
assert.deepEqual(Buffer.from(neutralEmbedded[1], 'base64'), neutralWebp, 'neutral 内嵌字节应与原图一致')
priceBufs.neutral = Buffer.from(neutralEmbedded[1], 'base64')
assert.notDeepEqual(priceBufs.peak, priceBufs.valley, '峰价图与谷价图必须不同')
assert.notDeepEqual(priceBufs.peak, priceBufs.neutral, '峰价图不得回退成中性图')
assert.notDeepEqual(priceBufs.valley, priceBufs.neutral, '谷价图不得回退成中性图')

// 若稳定源图路径存在，则校验原图未被修改
const stableSheet = process.env.DSH_QUOTA_PRICE_SHEET || ''
if (stableSheet && fs.existsSync(stableSheet)) {
  assert.equal(sha(fs.readFileSync(stableSheet)), expectedPriceSheetHash, '原双联图 SHA-256 必须原封不动')
}

// ---------- ai-quota-24-v3 四家新供应商 × 六档（24 枚）逐字节核验 ----------
const v3Dir = path.join(root, 'assets', 'candidates', 'ai-quota-24-v3')
const v3Manifest = JSON.parse(fs.readFileSync(path.join(v3Dir, 'manifest.json'), 'utf8'))
const v3Chars = ['kimi', 'grok', 'qwen', 'deepseek']
const v3States = ['full', 'healthy', 'normal', 'strained', 'critical', 'depleted']
const expectedV3Archive = '7dce69ffd3225de3af4bbb9f078baf6896ca840cb8d044ed2aeb69a657f5376c'
assert.equal(v3Manifest.schema, 'agent-quota-candidate-art/v1')
assert.equal(v3Manifest.id, 'ai-quota-24-v3')
assert.equal(v3Manifest.status, 'integrated')
assert.equal(v3Manifest.runtime_integration, true)
assert.equal(v3Manifest.embedded_in_client, true)
assert.equal(v3Manifest.archive_sha256, expectedV3Archive)
assert.deepEqual(v3Manifest.states, v3States)
assert.deepEqual(Object.keys(v3Manifest.characters), v3Chars)
assert.deepEqual(v3Manifest.state_mapping, {
  healthy: 'full', calm: 'healthy', strained: 'normal', exhausted: 'strained', critical: 'critical', depleted: 'depleted', unknown: 'normal',
})

const v3Begin = client.indexOf('// BEGIN PROVIDER_CHIBI_ART')
const v3End = client.indexOf('// END PROVIDER_CHIBI_ART')
assert.ok(v3Begin >= 0 && v3End > v3Begin, '客户端应有生成的 PROVIDER_CHIBI_ART 资源段')
const v3Embedded = client.slice(v3Begin, v3End)
const v3Hashes = new Set()
let v3Checked = 0
for (const ch of v3Chars) {
  const charMeta = v3Manifest.characters[ch]
  assert.deepEqual(Object.keys(charMeta.states), v3States)
  const blockAt = v3Embedded.indexOf(`    ${ch}: {`)
  assert.ok(blockAt >= 0, `PROVIDER_CHIBI_ART 应含 ${ch}`)
  const nextAt = v3Embedded.indexOf('\n    },', blockAt)
  const ownBlock = v3Embedded.slice(blockAt, nextAt)
  for (const state of v3States) {
    const item = charMeta.states[state]
    const key = `v3/${ch}/${state}`
    const source = fs.readFileSync(path.join(v3Dir, 'source', ch, state + '.png'))
    const webp = fs.readFileSync(path.join(v3Dir, ch, state + '.webp'))
    assert.equal(source.length, item.source.bytes, `${key} 原稿字节数`)
    assert.equal(sha(source), item.source.sha256, `${key} 原稿 SHA-256 逐字节完整`)
    assert.deepEqual(pngSize(source), [512, 512], `${key} 原稿尺寸`)
    assert.ok(source[25] === 6 && source[24] === 8, `${key} 原稿应为 8-bit RGBA`)
    assert.equal(webp.subarray(0, 4).toString('latin1'), 'RIFF')
    assert.equal(webp.subarray(8, 12).toString('latin1'), 'WEBP')
    assert.equal(webp.subarray(12, 16).toString('latin1'), 'VP8X')
    assert.ok((webp[20] & 0x10) !== 0, `${key} WebP 应携带透明通道`)
    assert.equal(item.output.width, 256)
    assert.equal(item.output.height, 256)
    assert.equal(item.output.bytes, webp.length)
    assert.equal(item.output.sha256, sha(webp))
    const own = ownBlock.match(new RegExp(`^      ${state}: 'data:image/webp;base64,([^']+)',?$`, 'm'))
    assert.ok(own, `${key} 应在客户端 PROVIDER_CHIBI_ART 内嵌`)
    assert.deepEqual(Buffer.from(own[1], 'base64'), webp, `${key} 内嵌字节应与独立 WebP 一致`)
    v3Hashes.add(item.output.sha256)
    v3Checked++
  }
  const ownStates = [...ownBlock.matchAll(/^      ([a-z]+): 'data:/gm)].map((m) => m[1])
  assert.deepEqual(ownStates, v3States, `${ch} 内嵌必须恰为六档且顺序正确`)
}
assert.equal(v3Checked, 24)
assert.equal(v3Hashes.size, 24, 'ai-quota-24-v3 的 24 张 WebP 应互不重复')
assert.equal((v3Embedded.match(/data:image\/webp;base64,/g) || []).length, 24, 'PROVIDER_CHIBI_ART 恰含四家 × 六档 = 24 枚透明 WebP')

console.log('PASS 24/24 张 DSH-Quota-v8 原稿哈希、512 RGBA、256 透明 WebP、客户端内嵌字节一致；更新 16 / 沿用 8 与归档一致')
console.log('PASS 运行时 CHIBI_ART 来自 art-v8；art-v7 历史归档保持原样；v8 龙娘六档互不重复且未混入 v6 旧图')
console.log('PASS 3/3 张 DeepSeek 小鲸鱼：峰价、谷价保持原字节，未知中性回退独立且内嵌一致')
console.log('PASS 24/24 张 AI-Quota-24-v3（Kimi/Grok/千问/DeepSeek）原稿逐字节完整、256 透明 WebP 与 PROVIDER_CHIBI_ART 内嵌字节一致')
console.log('素材来源归档 SHA-256（v8）：' + expectedArchive)
console.log('历史归档 SHA-256（v7）：' + expectedV7Archive)
console.log('扩展素材归档 SHA-256：' + expectedV3Archive)
console.log('峰谷小鲸鱼原图 SHA-256：' + expectedPriceSheetHash)
