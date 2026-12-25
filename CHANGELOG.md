# Changelog

## 0.19.0 (2026-12-25)

- **修复热重载后切会话底部栏不跟着切换**：`/api/agent-quota/display-scope` 的 `scopeTracker` 是内存态，插件热重载即清空；空闲会话（尤其龙娘 acp-codex）没有新 assistant stream 重填，前端模型目录又读不到当前选择时，`sessionRoute` 会沿用上一个会话的渠道。现在 `display-scope` 在内存无记录时调用 `readLatestDshSessionRoute(sid)` 从 DSH 会话日志（zstd/明文）回退解析最后渠道/模型（优先级：assistant/message source、model/selection、request/header、request/context；缓存 60 秒），再不行用本地账本该会话最后一条记录兜底。新增 `test/codexUsage.test.mjs` 1 项（共 6 项）；全量 175 项通过。
- **订阅制底部栏改版（acp-codex）**：新增 `acpCodexSubscriptionInfo(providerId, channels)`：识别 `acp-codex` 路由 → 用 codex 渠道快照的 `planType` 映射订阅方名称（`prolite/pro`→`ChatGPT Pro`、`plus`→`ChatGPT Plus`、其余 `ChatGPT`），并取各启用窗口 `remainingPercent` 的最小值作为「最小窗口额度」。FeeBar 在订阅态：① 去掉「本会话费用」，第一个指标改为「最小窗口额度 XX%」（无有效窗口显示 `—`）；② 不再渲染「读取中…/暂无数据」徽标，头部只显示订阅方名称（如 ChatGPT Pro）；③ 保留「本会话用量」「请求次数」；tooltip 标题也改为「订阅方 · 本会话用量」。非订阅渠道保持原样。新增 `test/subscriptionFooter.test.mjs` 3 项（名称/最小窗口助手、Pro 单周 100% 渲染无本会话费用与暂无数据、Plus 双窗口取最小 95%）；全量 174 项通过。
- **修复 acp-codex（龙娘订阅）本会话用量一直为空**：DSH 的 `acp-codex` `assistant/message` 不带 `data.usage`，账本零记录 → 底部栏「本会话用量 / 请求次数」全空。新增 `lib/codexUsage.js`：由消息 `source.replayState.response.agentSessionId` 对应 Codex 线程，增量读取 `<CODEX_HOME>/sessions/**/rollout-*-<id>.jsonl` 的 `event_msg/token_count`，用 `info.total_token_usage` 的相邻差值还原每次请求用量（与 `last_token_usage` 逐项一致、跳过重复事件），换算为账本口径（`inputTokens`=未命中缓存输入，`cacheReadTokens`=cached_input_tokens，`cacheWriteTokens`、`outputTokens`、`reasoningTokens`）。`createUsageLedger.onSessionEvent` 自动入账（provider=`acp-codex`）；`/api/agent-quota/fee/usage` 对 acp-codex 额外从 DSH 会话日志（zstd/明文）解析线程并 `syncAcpCodexSession()` 回填旧会话，热重载/重启后首次查看也有数据且幂等。ChatGPT Pro 订阅制没有逐 token 金额 → 「本会话费用」仍如实显示 `—`（unpriced），但「本会话用量（tokens）」「请求次数」正常统计。新增 `test/codexUsage.test.mjs` 5 项；全量 171 项通过。
- **修复龙娘 Pro 订阅显示「已过期」**：额度适配器原先固定读 `~/.codex/auth.json` 与 `~/.codex/sessions`；DSH 龙娘（ACP）实际使用 `cordis.patch.yml` 里 dsh-acp-adapter 配置的独立 `CODEX_HOME`，升级 Pro 后旧目录令牌 401 → 快照停留在旧 Plus 样本。现在按「环境变量 `CODEX_HOME` → profile 配置 → `~/.codex`」解析同一登录态（含 app-server 子进程环境），并按窗口时长识别长周期：Pro（`prolite`）把 604800 秒周额度放在 primary 位、secondary 为空时也显示为「周额度」且 `kind=long`。
- **新增「龙娘 API」（OpenAI Platform）来源**：自动发现宿主 `openai` provider（`OPENAI_API_KEY`）；额度走 ChatGPT Pro 赠送的每月 API credits，普通 sk- key 调 credit_grants 会 403，因此只读平台登录会话：优先 `OPENAI_SESSION_KEY`（sess-…），否则从本机 Chromium `platform.openai.com` 的 `oai-auth:onboard` accessToken 经只读登录接口换短时 sess- 会话；读 `total_granted / total_used / total_available` 生成官方比例环（剩余/总额）与剩余美元金额，可像其他扩展来源一样在「选择这个位置显示的来源」菜单里切换任意槽位。模型调用仍走 bili 上游代理（api.openai.com → mihomo 7892）。
- 新增 `test/codexProAndOpenAI.test.mjs`（8 项）：CODEX_HOME 解析、Pro/Plus 窗口分类、credit_summary 解析、被压缩 leveldb 中的 onboard 令牌提取、onboard→sess→额度接口、显式 sess 与过期/未配置分支。
- **龙娘 API 专属头像**：用户 2026-12-25 提供的金钥匙 Q 版图（原图 1254×1254 透明 PNG）→ 256×256 透明 WebP（`assets/openai-api/avatar.webp`，源码 `source.png`）→ `tools/embed_chibi_assets.mjs` 生成 `OPENAI_API_ART` 段写入客户端；`CHANNEL_STYLE.openai.icon='openai'`，`chibiAvatar/providerAvatar/avatarForProviderCharacter` 均走这张图，所有档位同一张（不再借用龙娘订阅头像）。测试新增 2 项（专属头像、单周环外圈）。
- **只有周额度时画外圈**：`evaluateRings` 原先见 `kind==='long'` 就判内圈；现改为仅当同时存在非长周期窗口时才把 long 放内圈。Pro 龙娘只有一个周额度环 → `isInner=false`，半径/描边与其它渠道外圈一致；Plus 的 5h 外圈 + 周内圈保持不变。
- **Codex 渠道的界面显示名改为「龙娘」**：Codex 额度即 GPT 订阅额度，仪表标题、悬浮详情、显示设置、来源切换菜单与底栏费用摘要统一只显示 **龙娘**，不加「小」字、不拼别称后缀，来源菜单也不再带副标题小字（与 Gemini、OpenCode 一样按自己的名字展示）。内部渠道 id、配置键、账本与 Codex 适配器的读取逻辑保持不变，已有设置与缓存直接沿用。
- 新增 `test/codexDisplayName.test.mjs` 回归：覆盖前后端渠道名、底栏费用渠道名、仪表、设置与来源菜单渲染（龙娘不带后缀/小字），以及内部 id 不变。

## 0.18.0 (2026-12-23)

- **新增 OpenCode Go 订阅制 / Zen API 按量识别**：自动发现宿主两条路由与各自凭据，按当前路由区分计费方式并读取实际模型；OpenCode 可加入来源菜单并替换 / 交换任意模型提供方位。角色美术跟随接入的模型家族，不冒充独立厂商。
- **订阅制显示官方窗口百分比**：Go 只读官方 usage，已用百分比换算剩余百分比并驱动既有六档头像。仪表只画 5 小时与周两个圆环，圆环下保留渠道名，不再写计费说明或模型副标题；底栏订阅制的「本会话费用」改为「5小时已用 xx%」，保留会话 tokens 与请求次数。
- **月额度改为低额徽章**：不常驻占环、不进常规明细；仅在剩余严格低于 10%（含 0%）时，在圆环外显示「月：8%」样式的小徽章。提示、恢复时间与使用量仍可查看。
- **API 按量显示真实余额并修复启用状态**：可选通过 Console 会话与工作区 ID 读取 Zen 钱包余额（仅 `balanceMicroCents`），成功时用官方渠道金额样式展示，正余额和 API 按量入口用正常启用配色，不再灰显成未知；余额为零才表现耗尽。仅配置推理 Key 时不伪造金额，只标「API 按量」。
- **调度改为只读监控**：默认模型调度与主路由交由 `dsh-flash-pool` 独立负责，本插件只读展示当前峰谷时段与宿主当前默认模型，不再写入或切换默认模型；`scheduleAction` 与 `defaultModelSchedule` 写入均返回 `409 schedule_readonly`。
- **查询韧性与传输改进**：Codex 适配器新增受限直读通道（只读官方用量/重置卡明细，带刷新与降级缓存保护）；Antigravity 区分明确未登录与可重试的超时/进程错误；engine 增加强制刷新、有限缓存与在途竞态保护；补齐 `codexTransport`、`queryAdapterResilience`、`engineResilience` 回归。
- 同步更新适配器、发现、客户端仪表与底栏、OpenCode 离线回归、说明与语法检查；全量 150 项测试通过（0 失败），OpenCode 专项、语法检查均通过。

## 0.17.1 (2026-12-22)

- **撤下对话流逐次用量行**：用户明确该旧功能并未启用且逐次小字行样式不好看。本版不再注册 `conversation.chat.node` 的 `agent-quota-usage` 渲染器，也不再注册相关会话事件定义；旧会话与新调用都不再显示逐次 token/费用小字行。
- **保留其余费用读数**：输入区「本次会话」累计条、会话标题/行尾费用徽标、费用统计窗口全部保留，数据来源、计价与历史合并逻辑不变；旧插件保持停用，账本与原始数据未改动。
- `test/usageSeats.test.mjs` 同步断言只注册 `conversation.composer.dock` 会话累计条，不再注册 `conversation.chat.node` 或事件定义。

## 0.17.0 (2026-12-22)

- **费用统计窗口**：左下角额度 Dock 悬停右上角工具条点击柱状图「费用统计」，或右键菜单「费用统计…」，打开插件自己的深色统计面板。支持今日/昨日/近7天/近30天/全部，按渠道/模型/会话筛选；展示总费用（本地估算）、请求数、缓存命中率、输入/输出/缓存读/缓存写 tokens、分项费用（输入/缓存读写/输出），并明确列出未计价次数与库存、不计入费用合计。分组可切换按模型/渠道/会话/按天/按来源，调用明细按北京时间倒序分页（25 条/页），显示每条渠道、模型、会话、tokens、逐条费用与来源（实时/历史）。
- **统一统计接口接入前端**：统计窗口直接读取插件既有同源只读接口 `/api/agent-quota/fee/statistics`、`/breakdown`、`/records`；数据来自实时账本与历史迁移账本的合并视图，不调用旧插件的 `/api/token-monitor/*`。
- **会话费用徽标**：会话标题旁与左侧会话行尾显示金额，优先宿主会话投影、缺失回退新插件合并账本；同时隐藏旧插件同名重复金额节点，旧插件继续启用时也不会出现两份。
- **输入区会话累计条**：在 `conversation.composer.dock` 注册新插件自有累计条，显示本次会话估算费用、总 tokens、调用次数、上行（未缓存输入+缓存写入）与下行输出，数据来自新插件合并账本；旧插件的累计条被隐藏，不重复显示；保留宿主内置的速度与缓存命中 pill。
- **对话流单次用量标记**（该展示已在 0.17.1 按用户要求撤下，不再注册或显示）：0.17.0 曾按 `assistant/message` 中的模型用量生成独立行；相关纯函数保留供内部测试，不影响账本与统计。
- **计价与历史合并**：DeepSeek 官方峰谷计价与已生效的 OpenRouter 固定价（`deepseek/deepseek-v4.1-flash-1214`，显式自定义价优先）；旧账本通过 `tools/migrate-legacy-ledger.mjs --apply` 只读增量导入到 `~/.dsh/agent-quota/legacy`，重叠事件按实时账本优先去重，不改写旧账本原始文件；统计与费用徽标按上述数据源展示真实置信度。
- **范围说明**：实时账本不会静默回填历史或其他插件账本，只有显式运行只读迁移工具才按事件去重合并旧历史；展示费用始终是本地估算，实际扣费以官方账单为准。本版迁移的是会话费用显示、输入区会话累计条与对话流单次用量行。旧插件的每日预算越线、峰谷切换、连续缓存命中异常的外部推送（鲸鱼气泡/可选微信 ClawBot）默认关闭，未在本版接入；也未新增第三方计价规则的编辑界面。
- 新增 `test/usageSeats.test.mjs` 覆盖新席位注册、单次用量节点、按次查价（已计价/未计价/缺记录）、会话累计条与格式化；`npm test` 现纳入统计、历史合并、会话徽标、计价与用量席位共 18 个核心测试文件。

## 0.16.1 (2026-12-21)

- **同一厂商切换计费接入时立即跟随**：实时读取 DSH 默认模型选择与真正发起的模型调用所用的 provider，区分 GLM 资源包（`bigmodel`）与编程订阅（`bigmodel-coding`）、Kimi/Moonshot 与 DeepSeek 账号/官方 API；只换同厂另一接入时也立即生效，不再被“上次默认 provider”挡住。
- **切过去就按新接入重新查，不拿旧账单冒充**：旧接入的缓存与额度环立即清空，不等待常规 300 秒周期，也不等待 30 秒总轮询；在途的旧接入响应即使晚到也作废并自动重查新接入。当前接入失败或归零时保留真实状态，不从另一条线路借余额兜底。
- **区分默认选择与实际生效路由**：首次默认选择只建立基线，不覆盖已经发生的真实调用；默认模型在同一 provider 下明确改选也生效；默认先为聚合商再切回直连同样生效；非起始流事件不会误切换。
- **按真实 provider 取凭据**：从宿主已配置路由解析 GLM 两条产品线的独立凭据，只在服务端交给对应适配器；前端快照与缓存不包含密钥。
- 新增 `test/activeRoute.test.mjs` 独立回归并纳入 `npm test`：覆盖默认路由/真实调用、无缓存与失败态切换、在途请求竞态、清空路由、GLM/Kimi/DeepSeek 按接入严格取数及凭据不泄露。

## 0.16.0 (2026-12-21)

- **GLM 接入 Coding Plan 订阅且自动按产品路由**：旧版只查 `BIGMODEL_API_KEY` 的 Token 资源包接口，接上 `bigmodel-coding`（Lite 订阅）后仍显示已耗尽的旧包。现在优先读取独立凭据 `BIGMODEL_CODING_API_KEY`（兼容 `ZAI_CODING_CN_API_KEY` / `GLM_CODING_API_KEY`）并请求独立官方配额接口 `GET https://open.bigmodel.cn/api/monitor/usage/quota/limit`；解析 `data.level` 与 `data.limits[]` 的 `CREDIT_LIMIT` / `TOKENS_LIMIT`：unit=3 为 5 小时窗口、unit=6 为周窗口，分别显示 Credits/Token 余量、百分比、重置时间，双弧渲染沿用通用多环逻辑。
- **同厂资源包与订阅分开识别、按真实可用额度切换**：订阅凭据/接口与资源包凭据/接口不同，分别解析；订阅有效且仍有可用额度时只展示订阅；仅在未配置订阅 Key，或订阅报错/额度全 0 而旧资源包仍有正余量时才切到资源包并在详情注明；旧包已耗尽时不会覆盖订阅的 0% 或具体错误。资源包兼容路径保留给仍在使用它的其他用户，不影响当前订阅优先。
- 新增 `test/glmCoding.test.mjs` 覆盖真实接口结构夹具、缺字段/0 额/token 窗口、401/业务码、同厂自动切换与旧包兼容。

## 0.15.3 (2026-12-21)

- **公开发布清理**：移除源码中的本机绝对路径（Codex 的 Node 可执行文件改由 `DSH_NODE_PATH`、npm 全局目录、`PATH` 与标准安装目录通用解析；测试/预览临时目录统一用 `os.tmpdir()`；原始素材双联图改由 `--sheet` 显式提供；署名文档移除本地副本路径）。功能逻辑、素材像素与供应商识别规则不变。
- 补全 npm/GitHub 发布元数据：`author`、`repository`、`homepage`、`bugs` 指向 `fuleiwww-ctrl/dsh-agent-quota`。

## 0.15.2 (2026-12-21)

- **底部图标按实际模型厂商选健康档**：OpenRouter 等聚合渠道优先用实际回复的 `or.provider.model`（尚无实际记录时用当前路由模型）解析厂商；直连渠道按路由模型/供应商解析。DeepSeek 模型固定显示 `ai-quota-24-v3` 的 `deepseek.healthy` 小鲸鱼，不再按峰价/谷价换表情图（峰谷仍保留为文字价格徽章）；Kimi → `kimi.healthy`、Grok → `grok.healthy`、千问 → `qwen.healthy`；Claude / Google Gemini（Antigravity）/ GLM / OpenAI GPT（Codex 龙娘）→ `art-v8` 对应角色 `healthy`；未收录的模型家族（如 Meta Llama）回退插件自己的健康小鲸鱼。底部图标不再按上方余额档灰显或换脸；顶部额度环保持原有六档状态动态。
- OpenRouter 悬停详情新增「实际模型」及实际/当前路由模型不一致说明；旧峰谷三态素材与助手函数保留兼容但不再是底部默认展示。`deepseekFooterArt` 的默认选项文案改为「健康小鲸鱼（默认）」，可选六档模式仍保留。
- 验证补充：模型 slug→厂商解析、八家健康图逐字节对应、未知模型回退、OpenRouter 实际模型优先、直连路由与官方 DeepSeek 固定健康档。

## 0.15.1 (2026-12-21)

运行时四家角色头像替换为用户提供的 **`DSH-Quota-v8.zip`**：

- **更新 16 张、沿用 8 张**：Codex（重绘 `calm / strained / exhausted`，保留 `healthy / critical / depleted`）、Antigravity Gemini（重绘 `healthy / calm / exhausted / critical / depleted`，保留 `strained`）、Claude（重绘 `healthy / strained / exhausted / critical`，保留 `calm / depleted`）、GLM（重绘 `healthy / calm / exhausted / critical`，保留 `strained / depleted`）。逐张关系与 SHA-256 记录在 `assets/art-v8/manifest.json`。
- **原稿归档与归一化**：24 张 512×512 RGBA PNG 逐字节保存于 `assets/art-v8/source/`，`tools/build_chibi_v8_assets.py` 按既有口径输出 256×256 透明 WebP 到 `assets/art-v8/<角色>/<档位>.webp`；只做等比归一化，不重绘、不改色。
- **运行时替换**：`tools/embed_chibi_assets.mjs` 的 `CHIBI_ART` 改读 `art-v8` 并更新 `client.js`；`docs/preview.svg` 同步换成 v8 对应图；`assets/art-v7` 保持原样作为历史归档。
- **不受影响**：Kimi / Grok / 千问 / DeepSeek 的 `PROVIDER_CHIBI_ART`（`ai-quota-24-v3`，24 枚）逐字节保留；底部 DeepSeek 峰谷小鲸鱼与中性回退（3 枚）保持原字节；供应商识别、额度/费用逻辑与 API 均未改动。
- **验证**：`node test/assets.test.mjs` 核验 v8 原稿/输出/内嵌字节与 16+8 归档关系；`npm test`、`node preview/run-preview.mjs` 全套回归通过。

## 0.15.0 (2026-12-21)

新增四家供应商自动识别与运行时六档角色头像集成（Kimi / Grok / 千问 / DeepSeek）：

- **内嵌 `ai-quota-24-v3` 四家六档透明 WebP（24 枚）**：`tools/embed_chibi_assets.mjs` 新增独立生成段 `PROVIDER_CHIBI_ART`，将用户提供的 `kimi / grok / qwen / deepseek × full / healthy / normal / strained / critical / depleted` 24 枚 256px 透明 WebP 内嵌至 `client.js`；原稿逐字节保留于 `assets/candidates/ai-quota-24-v3/source/`；既有 `art-v7`（24 枚）与底部 DeepSeek 峰谷小鲸鱼（3 枚）保持逐字节不变。
- **统一六档保序映射与严格防串角色**：新增 `lib/providerIdentity.js`，统一前后端 `providerId → character` 映射（覆盖 `kimi`/`moonshot`/`kimi-code`、`xai`/`grok`、`qwen`/`dashscope`/`通义`/`千问`、`deepseek`/`deepseek-official`/`deepseek-account` 及既有四家）；未知或第三方聚合商（如 OpenRouter）严格返回 `null` 并渲染中性品牌徽标，绝不把某家角色图套给另一家。
- **宿主凭据自动发现与四家只读适配器**：新增 `lib/providerDiscovery.js` 与 `lib/adapters/{kimi,grok,qwen,deepseek}.js`：
  - **Kimi**：支持 Kimi Code 官方订阅百分比窗口（`GET https://api.kimi.com/coding/v1/usages`）与 Moonshot 官方余额（`GET https://api.moonshot.cn/v1/users/me/balance`）；
  - **Grok / xAI**：支持官方 Management API 预付余额（`XAI_MANAGEMENT_API_KEY` + `XAI_TEAM_ID`）与标准 API Key（先试 `/v1/billing/credits`，无账单权限时诚实降级为 `/v1/models` 连通性检查）；
  - **通义千问（百炼）**：核实官方推理 API Key 未提供公开余额/额度接口，通过只读 `/compatible-mode/v1/models` 诚实展示连通性与模型概况，不伪造百分比或金额；
  - **DeepSeek**：复用自有 `deepseekBilling` 余额服务（15s 缓存与单飞），支持独立余额槽位大肥鱼六档展示，底部栏默认保留峰谷小鲸鱼并支持在设置切换为大肥鱼六档。
- **纯金额与连通性诚实边界**：余额是金额不是百分比，不默认硬编码人民币/美元阈值；余额 ≤ 0 判 `depleted`，余额 > 0 且未配预算时仅展示真实金额；用户可在设置抽屉为余额型供应商配置可选「个人参考预算」启用六档水位（浮层显式标注非官方百分比）。
- **测试与无头预览扩充**：新增 `test/providers.test.mjs`，扩展 `test/assets.test.mjs` 与 `preview/run-preview.mjs` 真实无头浏览器端到端实测全部新角色换槽、悬停与会话路由头像切换。

## 0.14.0 (2026-12-21)

完全独立可发布改造版（Standalone Marketplace Release）：

- **移除第三方费用插件依赖**：新增 `lib/deepseekBilling.js`，原生提供 DeepSeek 官方余额查询（支持 `deepseek-official` 官方 API `/user/balance` 与 `deepseek-account` 宿主原生登录态余额）、实时 `session/event` 本地用量账本（`~/.dsh/agent-quota/usage.jsonl`）、今日/历史汇总与当前会话用量明细。
- **明确统计起始与估算口径**：自有账本自 0.14.0 首次运行起实时记录，不回填历史或 `dsh-damage-pulse` 旧账本（首次安装/切换当天仅统计启用后的调用）；今日/会话费用均基于公开单价与峰谷规则估算（第三方未配价显示 `unpriced`），实际扣费以官方账单为准，并在费用详情浮层、设置抽屉、README 与 locale 描述中明确呈现。
- **新增三条自有同源鉴权路由**：
  - `GET /api/agent-quota/fee/balance`
  - `GET /api/agent-quota/fee/usage-summary`
  - `GET /api/agent-quota/fee/usage`
- **前端彻底切换**：`client.js` 与离线预览 `preview/harness.html` 全面改用 `/api/agent-quota/fee/*`，不再请求 `/api/token-monitor/*`，无需安装 `dsh-damage-pulse` 或 `dsh-pet`。
- **共存友好（默认不隐藏其他插件 DOM）**：隐藏 `dsh-damage-pulse` 悬浮条开关默认改为**关闭**，并在「显示设置 → 与其他插件共存」与右键菜单中提供明确可选开关。
- **完善市场发布资产**：
  - `package.json` 去除 `private`，补齐 `engines.dsh`、`engines.node`、`keywords`、`license`、可选 `peerDependencies` 与精简的发布 `files` 白名单；
  - 更新 `locale/en.json`（sentence case 标题）与 `locale/zh.json` 完整透明说明及 `meta.detail`；
  - 规范化 `icon.svg` 为透明底 `36×36` 矢量图标，新增符合 `dsh-doc` 规范的 `docs/DETAIL.md`、`docs/DETAIL.zh.md` 与 `640×300` 自包含无文字 `docs/preview.svg`；
  - 补齐 `LICENSE`（含 MIT 原插件参考署名）与本 `CHANGELOG.md`。
- **扩展自动化测试**：新增 `test/deepseekBilling.test.mjs` 与 `test/packaging.test.mjs`，覆盖自有计费与余额接口、凭据脱敏、无外部插件路径、默认不隐藏 DOM 及打包规范校验。

## 0.13.0

- 四家角色升级为 `assets/art-v7` 六档透明 WebP 头像（`healthy / calm / strained / exhausted / critical / depleted`），Codex 六档重绘。
- 告警阈值与六档头像表情完全解耦；保留 DeepSeek 峰价/谷价/中性三态小鲸鱼。
- 适配 DSH `0.3.0-rc.3` `webServer` `peer` 鉴权与 HMR 重载事务隔离。
