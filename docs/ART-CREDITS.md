# 头像署名、来源与加工记录

0.15.1 的运行时客户端共内嵌 **51 枚**透明 WebP：
- 原有四家服务商（Codex / Gemini / Claude / GLM）的六档角色头像（`art-v8` / DSH-Quota-v8，24 枚）
- 新增四家服务商（Kimi / Grok / 千问 / DeepSeek）的六档角色头像（`ai-quota-24-v3`，24 枚）
- 底部 DeepSeek 峰谷小鲸鱼的峰价、谷价、中性回退（3 枚）

全部来自用户提供或既有已核验素材，不在本地调用生成模型重绘，也不依赖外部网络资源。

## 一、四仪表六档头像（当前运行时 `assets/art-v8`）

当前运行时来自用户于 2026-12-21 提供并指定替换的 **`DSH-Quota-v8.zip`**（10,688,799 字节，SHA-256 `e0318747bf1ba7e8d534df3744b1f097d2a8bcb4d941fbf434399fe8e3fc59a9`）。

- 四家角色：`codex`（龙娘 / Codex）、`antigravity`（Gemini / 极其猫）、`claude`（Claude）、`glm`（GLM / 嘎啦嘛）。
- 每家六档：`healthy`（元气满满）、`calm`（从容）、`strained`（吃力）、`exhausted`（硬撑）、`critical`（即将耗尽）、`depleted`（用完），共 24 张 512×512 透明 RGBA PNG；目录和状态文件名沿用 v7。
- **v8 更新 16 张、保留 8 张**（与素材包 `README.txt` 一致，并逐张对照 `art-v7` 原稿哈希核验）：
  - `codex`：更新 `calm / strained / exhausted`；沿用 `healthy / critical / depleted`。
  - `antigravity`：更新 `healthy / calm / exhausted / critical / depleted`；沿用 `strained`。
  - `claude`：更新 `healthy / strained / exhausted / critical`；沿用 `calm / depleted`。
  - `glm`：更新 `healthy / calm / exhausted / critical`；沿用 `strained / depleted`。
- 原始 PNG、v8 自带 `preview.png` 与 `README.txt` 逐字节保存在 `assets/art-v8/source/`；每张来源/输出哈希及 `relation_to_v7`（`updated` / `preserved`）写在 `assets/art-v8/manifest.json`，由 `test/assets.test.mjs` 固定核验。
- 加工只做等比归一化，不改角色、表情或配色：`tools/build_chibi_v8_assets.py` 沿用 v7 口径，按 alpha ≥ 16 求可见轮廓，以预乘 alpha 的 Lanczos 缩放使最长可见边约为 248px，居中放进 256×256 透明画布，输出品质 93、`alpha_quality=100, exact=True` 的 WebP，写入 `assets/art-v8/<角色>/<档位>.webp`。
- `tools/embed_chibi_assets.mjs` 将这 24 枚 v8 WebP 的原始字节包成 data URI，写入 `client.js` 的 `CHIBI_ART`；`docs/preview.svg` 中对应角色内嵌图同步更新。四家的 `healthy/calm/strained/exhausted/critical/depleted` 来自对应同名文件。

### 来源与署名（v8 素材包说明）

- 参考图库：[梗鲸设定图库](https://aigengtu.com/refs)。
- Claude Q 版原图：`gj-claude-qchibi-sundress.jpeg`，作者 **不愧是刘秀敏（X @BKSLXM）**，来源为[原帖](https://x.com/BKSLXM/status/2128125327897759786)。素材包说明标注为 AI 重绘衍生图。
- 其余角色署名与设定来源沿用用户前版素材包说明，见下方历史归档；本插件未自行改变原图署名或授权口径。
- **历史归档**：`assets/art-v7` 保留上一版 `DSH-Quota-v7.zip`（11,504,363 字节，SHA-256 `c432170416d48a21aaca49a3c495bacd9cb609b9ee98a001b2fbaa4aa1cad361`）完整原稿与归一化输出，不再嵌入运行时。

## 二、底部 DeepSeek 小鲸鱼：峰价、谷价与中性回退

### 1. 峰价 / 谷价（`assets/art-v8-price`，保持原字节）

来自用户于 2026-12-17 提供的 1774×887 透明 RGBA 双联原图（原文件由提供者保管，SHA-256 `cb200da79fc455c2ee63ecf0613b8dd5f71ba3a1d3cd007b692604f54ca7f891`，原图保持只读未改）。

| 变体 | 原图位置 | 表现特征 | 业务对应 |
| --- | --- | --- | --- |
| `deepseek-peak` | 左半幅（`0..887`） | 鼓嘴皱眉、双手捧橙色太阳圆牌、白色女仆头饰与围裙、蓝鲸尾 | 实时峰价（`peak === true`），与太阳「峰价」徽章同步 |
| `deepseek-valley` | 右半幅（`887..1774`） | 眯眼张嘴开心笑、双手举拳、头部两侧绿色四角星闪光、蓝鲸尾 | 实时谷价（`peak === false`），与月牙「谷价」徽章同步 |

`tools/build_price_assets.py` 先校验原双联图哈希，再沿透明中缝裁出两张 887×887 源 PNG；做轻度 alpha 电平整理，保留平滑抗锯齿边缘，预乘 alpha 重采样输出 512×512 成品 PNG 与 256×256 WebP。峰、谷两枚输出哈希在 `test/assets.test.mjs` 固定为原字节，v7 换图不会覆盖它们，也不会把峰谷或中性图混用。

### 2. 中性回退（`DEEPSEEK_PRICE_ART.neutral`）

v7 素材包只包含四家余额角色，不含小鲸鱼。原 `assets/art-v6/deepseek/healthy.webp`（256×256 WebP，SHA-256 `16e9c688366b7ca4dc11dd440825b4ef660655e5e93f1a064aedd41dab00e33f`）保留为中性回退，内嵌在独立的 `DEEPSEEK_PRICE_ART.neutral`。费用不可用、无官方费用视图、或时间超出内置峰谷规则时显示该图，并隐藏峰价/谷价徽章，不冒充任一计费时段。普通模型额度未知时也不会借它冒充角色余额；四家未知态用自己的 `calm` 图灰显并标「未知」。

### 3. 历史归档：v6 与早期美术来源

- `assets/art-v6` 保留自用户 **`DSH-Quota-v6.zip`**（2026-12-17，SHA-256 `ac46334f86fad95c6f4019019f087ef5b536fcb47ff15f6efe555acad70f487a`）的 20 张原稿、归一化 WebP 与来源记录。v0.13.0 起 v6 四家头像不再写入 `CHIBI_ART`，该目录只作历史归档与上述 DeepSeek 中性图来源。
- v6 说明记载：参考图库为[梗鲸设定图库](https://aigengtu.com/refs)与[在线索引](https://aigengtu.com/public/refs.json)；Claude Q 版参考图作者 **不愧是刘秀敏（X @BKSLXM）**，来源为[三视图原帖](https://x.com/BKSLXM/status/2128125327897759786)；Antigravity 的 Gemini、GLM 与小鲸鱼沿用同作者 Q 版设定；Codex 旧版白发蓝角设定来源为 ZipZipPipe 的[龙娘设定](https://www.bilibili.com/opus/1238613841710940181)（CC BY-NC-SA 4.0）。v7 已将 Codex 六档全部重绘为本次素材包中的龙娘图。

## 三、新增四家供应商六档头像（运行时 `assets/candidates/ai-quota-24-v3`）

来自用户提供的 **`AI-Quota-24-v3.zip`**（2026-12-21，9,378,964 字节，SHA-256 `7dce69ffd3225de3af4bbb9f078baf6896ca840cb8d044ed2aeb69a657f5376c`）。

- 四家角色：`kimi`（Kimi / Moonshot）、`grok`（Grok / xAI）、`qwen`（通义千问 / 阿里云百炼）、`deepseek`（大肥鱼 / DeepSeek）。
- 原生六档命名：`full`（满额）、`healthy`（充足）、`normal`（正常）、`strained`（吃力）、`critical`（将耗尽）、`depleted`（已用完），共 24 张 512×512 透明 RGBA PNG。原稿逐字节保留在 `assets/candidates/ai-quota-24-v3/source/`，每张哈希登记在 `assets/candidates/ai-quota-24-v3/manifest.json` 并由 `test/assets.test.mjs` 固定校验。
- 归一化流程与 `art-v7` 同口径：`tools/build_candidate_art.py` 以 `alpha >= 16` 求轮廓，预乘 alpha Lanczos 缩放到最长可见边约 248px，居中放进 256×256 透明画布输出 WebP（`quality=93, alpha_quality=100, exact=True`），不重绘、不改色。
- `tools/embed_chibi_assets.mjs` 将这 24 枚 WebP 原字节写入 `client.js` 的独立生成段 `PROVIDER_CHIBI_ART`，与既有 `CHIBI_ART`（当前 `art-v8`）及 `DEEPSEEK_PRICE_ART`（峰谷小鲸鱼）严格隔离、互不覆盖。
- **统一六档 → v3 六档保序映射**：`healthy`（70–100%）→ `full`、`calm`（45–70%）→ `healthy`、`strained`（25–45%）→ `normal`、`exhausted`（10–25%）→ `strained`、`critical`（0–10%）→ `critical`、`depleted`（0%）→ `depleted`；未知/仅金额未设预算/仅连通性 → `normal` 灰显，绝不误判为 0 或满额。

## 四、自动核验

`node test/assets.test.mjs` 逐张核验 24 张 `art-v8` 原稿 + 24 张 `ai-quota-24-v3` 原稿的 SHA-256、512×512 8-bit RGBA、256px 透明 WebP 输出与客户端内嵌字节逐字节一致，并核验 v8 相对 v7 为 16 更新 / 8 沿用、v7 历史归档未改；同时核验 DeepSeek 峰谷两图保持原输出哈希、中性图仍为原字节。`node --test test/quotaTiers.test.mjs test/providers.test.mjs` 核验六档边界、供应商身份映射、纯金额/连通性诚实降级与无串角色保证。
