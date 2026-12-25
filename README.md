# dsh-agent-quota · 多智能体资源与余额监控 Dock

当前版本 **0.18.0**（新增 OpenCode Go 订阅制 / Zen API 按量计费识别、官方窗口额度、月低额徽章与可选 Console 余额；完全独立、内置费用统计窗口、会话费用徽标与输入区会话累计条；支持历史账本只读增量合并、按实际模型切换角色头像与同厂计费接入跟随。对话流逐次调用用量行按用户要求撤下，不再显示）。

DeepSeek Harness（DSH）网页端左下角悬浮多智能体资源监控 Dock：默认四枚仪表展示 **龙娘**（Codex / GPT 订阅额度）、**Antigravity（Gemini / Claude）**、**智谱 BigModel GLM** 官方额度，并在运行时**自动识别已接入的 Kimi / Moonshot、Grok / xAI、通义千问（百炼）与 DeepSeek**，按供应商身份自动选用各自专属的六档角色头像（`ai-quota-24-v3` 24 枚内嵌透明 WebP），同时内置独立的 **DeepSeek 官方余额、今日用量/费用、北京时间峰谷时段识别（只读展示当前时段与宿主当前默认模型，默认模型调度由 `dsh-flash-pool` 独占）** 以及 **OpenRouter 会话余额/实际模型/提供方/折扣** 展示。底部图标按**实际模型厂商**选该家健康档：DeepSeek 模型恒用健康小鲸鱼（峰谷仅保留价格文字徽章，不再切换两套表情图）；其他模型用各自健康档。支持横排与 2×2 竖排一键切换、拖拽锚定、紧凑胶囊收起、六档额度头像、阈值预警与周额度重置倒计时。

## 为什么是完全独立版（0.14.0）

- **零外部插件依赖**：内置 `lib/deepseekBilling.js` 独立提供 DeepSeek 官方余额查询（支持 `deepseek-official` 官方 API Key 与 `deepseek-account` 宿主原生登录态）、实时 `session/event` 本地用量记账（落盘 `~/.dsh/agent-quota/usage.jsonl`）、今日/历史用量汇总、当前会话用量查询，以及与宿主峰谷调度共用同一份规则的北京时间峰谷与 2026–2027 中国法定节假日判定。
- **统计起始与估算口径透明**：本插件自有实时账本 `~/.dsh/agent-quota/usage.jsonl` 自 0.14.0 首次运行起实时记录，不会静默回填历史或其他插件账本；0.17.0 起可用 `tools/migrate-legacy-ledger.mjs --apply` 把旧插件的 `usage.jsonl` 只读增量迁移到 `~/.dsh/agent-quota/legacy`；统计、会话徽标与累计条读取「实时 + 历史迁移」合并视图，重叠事件按实时账本优先去重，不改写旧账本原始文件。所展示费用均基于单价与峰谷规则估算，未配价渠道记为 `unpriced` 并单列，不伪造金额，**不代表完整官方账单，实际扣费以官方账单为准**。
- **不调用 `/api/token-monitor/*`**：所有前端请求全部走本插件自有同源鉴权接口 `/api/agent-quota/*`，无需安装 `dsh-damage-pulse` 或 `dsh-pet`。
- **零第三方 npm 运行时依赖**：纯 Node.js 22+ ESM 与零构建纯 `React.createElement` 客户端，无额外依赖下载与原生编译。

## 与 `dsh-damage-pulse` / `dsh-pet` 的共存说明

- **费用显示不重复**：0.17.0 起本插件在 `conversation.session.header.actions`、`sidebar.session.row.trailing` 显示会话金额，在 `conversation.composer.dock` 显示输入区会话累计条。与 `dsh-damage-pulse` 同时启用时，本插件隐藏旧插件同名的会话金额节点（`[data-dsh-token-monitor-session-cost]`）与旧累计条（`[data-token-monitor-stats]`），只保留一份读数；旧插件仍可自行记账，直到被停用。0.17.1 起已撤下对话流逐次用量行：不再注册 `conversation.chat.node`，也不再注册相关事件定义，旧会话与新调用都不显示该行。
- **可选避重开关（整条悬浮栏）**：如果同时安装了 `dsh-damage-pulse` 且不希望屏幕出现两条余额悬浮栏，可在右上角「显示设置 → 与其他插件共存」或右键菜单手动开启 **「隐藏 dsh-damage-pulse 悬浮条（可选）」**（默认关闭）；关闭它不影响上面的会话金额与累计条去重。
- **独立数据目录**：本插件的设置、缓存、实时账本与迁移历史保存在 `~/.dsh/agent-quota/`（`settings.json`、`cache.json`、`usage.jsonl`、`legacy/`）。迁移工具只读旧账本，不修改旧插件源码、配置或原始数据；停用旧插件也不会删除它的任何文件。

## 额度与费用来源

| 模块 | 数据来源 | 失败/无凭据行为 |
| --- | --- | --- |
| **龙娘**（界面显示名只有这两个字，不带别名后缀；内部渠道 id 仍为 `codex`） | 本机 Codex 登录态与官方订阅用量（5 小时 / 周额度 + 个人预留刻度 + 重置卡提醒）；Codex 用的就是 GPT 订阅额度 | 保留明确标注的旧值，或展示未登录/异常原因，不伪造余额 |
| **Antigravity** | 本机 `agy` CLI 的 Gemini 与 Claude 双池官方额度 | 缺失或单池停用按真实状态展示，未知不当 0 |
| **GLM / 嘎啦嘛** | **严格跟随当前接入**：在 DSH 中实际使用订阅 provider（如 `bigmodel-coding`）时，只用它的凭据请求智谱 GLM Coding Plan 官方配额 `GET https://open.bigmodel.cn/api/monitor/usage/quota/limit`，按 `data.level` 显示 5 小时/周窗口；实际使用资源包 provider（如 `bigmodel`）时，只用对应凭据请求 `GET https://open.bigmodel.cn/api/biz/tokenAccounts/list/my`。切换后旧接入数值立即清空并马上重查；当前接入报错或耗尽时保留它的真实状态，不借另一接入的余量顶替。无法获取当前路由时，才按旧的兼容规则探测（订阅可用优先，独立 Key 别名 `ZAI_CODING_CN_API_KEY` / `GLM_CODING_API_KEY`） | 未配置凭据、接口失败或无有效窗口时标明具体原因，不伪造余量 |
| **Kimi / Moonshot** | ① **Kimi Code**（`KIMI_CODING_API_KEY` / `KIMI_CODE_API_KEY` / `KIMI_API_KEY`）：只读 `GET https://api.kimi.com/coding/v1/usages`（真实百分比窗口，直接驱动六档）；② **Moonshot API**（`MOONSHOT_API_KEY`）：只读 `GET https://api.moonshot.cn/v1/users/me/balance`（金额，不猜百分比）。知道 DSH 当前接入时只查对应线路，不混合或互相兜底；切换时旧值立即清空并马上重查 | 未配置时不发请求、不伪装已接入；401/字段缺失如实报错；纯金额未设参考预算时展示真实余额（余额 ≤ 0 判耗尽），配置个人参考预算后按预算水位驱动六档 |
| **Grok / xAI** | ① **Management API**（`XAI_MANAGEMENT_API_KEY` + `XAI_TEAM_ID`）：只读 `GET https://management-api.x.ai/v1/billing/teams/{team_id}/prepaid/balance`；② **标准 API Key**（`XAI_API_KEY` / `GROK_API_KEY`）：先试 `GET https://api.x.ai/v1/billing/credits`，无账单权限（403/404/405）时降级只读 `GET https://api.x.ai/v1/models` 验证连通性 | 未配置不发请求；标准推理 Key 无账单权限时诚实展示「已接入（仅连通性）」且不编造金额或百分比；有余额时按纯金额/个人参考预算规则展示 |
| **通义千问（百炼 / DashScope）** | `DASHSCOPE_API_KEY` / `QWEN_API_KEY` / `ALIYUN_DASHSCOPE_API_KEY` 只读 `GET https://dashscope.aliyuncs.com/compatible-mode/v1/models`（支持自定义 HTTPS `baseURL` 或宿主 provider 配置） | **官方推理 API Key 未开放余额或额度查询接口**：仅诚实展示连通性与在线模型概况，灰显 `normal` 头像且不画假百分比弧；401/403 明确报鉴权失败 |
| **DeepSeek 余额** | `deepseek-official`（通过宿主凭据服务或 `DEEPSEEK_API_KEY` 请求官方 `GET /user/balance`）与 `deepseek-account`（可选接入宿主原生 `deepseekAccount` 服务）；可同时在上方槽位以「大肥鱼六档」展示余额状态，底部栏默认使用 `ai-quota-24-v3` 的健康小鲸鱼，不再按峰价/谷价切换头像（峰谷只保留文字徽章），设置里仍可主动开启「大肥鱼六档」 | 凭据缺失或上游失败时返回明确不可用状态与原因；不混用 API Key 与账号余额；未设参考预算且余额 > 0 时仅展示金额、不猜百分比 |
| **本地用量与费用（估算）** | 监听宿主 `session/event`（`assistant/message`）的模型用量，用公开单价与峰谷规则实时估算并写入 `~/.dsh/agent-quota/usage.jsonl`；`tools/migrate-legacy-ledger.mjs --apply` 可只读增量导入旧插件历史账本，统计窗口与 API 展示合并视图；会话徽标与输入区累计条都读这套自有数据 | 未登记模型或未配价渠道记为 `unpriced`，金额处显示 `—`/未计价并单列库存，不当作免费；实际扣费以官方账单为准 |
| **OpenRouter** | `OPENROUTER_API_KEY` 只读查询 `/credits`、`/generation`、`/models/.../endpoints` | 无密钥或失败时标旧值或不可用，不泄露凭据 |
| **OpenCode** | 宿主 `opencode-go` 路由的 Key（如 `OPENCODE_GO_API_KEY`）只读官方订阅用量接口，展示 5 小时 / 周两个圆环，月额度仅在剩余低于 10% 时以圈外徽章提醒；独立 Zen 路由（`OPENCODE_ZEN_API_KEY` / `OPENCODE_API_KEY`）识别为 API 按量。可选 `OPENCODE_CONSOLE_COOKIE` + `OPENCODE_CONSOLE_ORG_ID` 只读 Console 余额接口，按官方余额样式展示金额 | 未配置不请求；401/429/字段缺失如实标明；Zen 推理 Key 本身查不到钱包余额，Console 未配置或失败时只显示 API 按量，不伪造金额或百分比；凭据不泄漏到错误文案 |
| **龙娘 API（OpenAI Platform）** | 宿主 `openai` provider（`OPENAI_API_KEY`）接入的 ChatGPT Pro 赠送 API credits：普通 sk- key 查不到余额，只读平台会话 `OPENAI_SESSION_KEY`（sess-…），或从本机 Chromium `platform.openai.com` 的 `oai-auth:onboard` accessToken 换短时 sess- 会话；读 `/v1/dashboard/billing/credit_grants` 的 `total_granted / total_used / total_available`，用官方「剩余÷总额」画环并显示剩余美元金额 | 未配置 API Key 不探测；平台登录失效或只拿到 401/403 时诚实报未登录，不伪造百分比；令牌不写入快照或日志 |

## 凭据与隐私安全

- 所有 API 密钥（`DEEPSEEK_API_KEY`、`OPENROUTER_API_KEY`、`BIGMODEL_CODING_API_KEY`（Coding Plan 订阅专用）、`BIGMODEL_API_KEY`（传统资源包）、`KIMI_CODING_API_KEY` / `KIMI_CODE_API_KEY` / `KIMI_API_KEY`、`MOONSHOT_API_KEY`、`XAI_MANAGEMENT_API_KEY` + `XAI_TEAM_ID`、`XAI_API_KEY` / `GROK_API_KEY`、`DASHSCOPE_API_KEY` / `QWEN_API_KEY` / `ALIYUN_DASHSCOPE_API_KEY` 等）**只留在服务端宿主进程内**，优先从宿主 `llm` / `settings` / `credentials` 服务自动发现，再回退环境变量或 `$DSH_HOME/.credentials.yaml`。
- 所有 HTTP 路由（共 12 条精确路由）均强制 `auth: 'required'` 并执行同源准入校验（兼容旧版 `connection.requestRejection`/`connection.admit` 与 DSH 0.3.0+ `webServer` `peer` 鉴权）。
- 接口响应、前端状态、错误消息与日志均经过脱敏处理，绝不返回任何密钥、Cookie、授权头或会话对话正文。
- 停用本插件后，悬浮 Dock 与后台轮询均会停止（默认模型/峰谷调度由 `dsh-flash-pool` 管理，不受本插件停用影响）；已保存在 `~/.dsh/agent-quota/` 的配置与本地账本保留不变。

## 宿主 API 一览（均需同源鉴权）

- `GET /api/agent-quota/snapshot`：获取全部渠道额度快照、配置与当前峰谷状态
- `POST /api/agent-quota/refresh`：手动触发全部或单渠道刷新
- `GET /api/agent-quota/settings`：读取设置与只读峰谷状态；`POST` 仅更新可写设置（刷新间隔、渠道显隐、预警阈值等），默认模型/峰谷调度由 `dsh-flash-pool` 独占，携带 `defaultModelSchedule` 或 `scheduleAction` 的调度写入返回 `409 schedule_readonly`
- `GET /api/agent-quota/display-scope?sessionId=...`：查询当前会话正在执行或最后执行的供应商/模型
- `GET /api/agent-quota/openrouter?sessionId=...&model=...`：查询 OpenRouter 只读余额、实际提供方与端点折扣
- `GET /api/agent-quota/fee/balance?provider=auto|deepseek-official|deepseek-account`：查询 DeepSeek 官方余额（自有接口）
- `GET /api/agent-quota/fee/usage-summary?range=today|yesterday|7d|30d|all&provider=...`：查询本地账本用量与费用汇总（自有接口）
- `GET /api/agent-quota/fee/statistics?range=...&provider=...&model=...&sessionId=...&origin=live|legacy&status=priced|unpriced|disabled&from=YYYY-MM-DD&to=YYYY-MM-DD`：统一统计汇总（请求数、tokens、缓存命中、费用、分项费用、未计价库存与来源）
- `GET /api/agent-quota/fee/breakdown?by=provider|model|session|day|currency|origin&...`：按维度分组汇总（统计窗口「分组汇总」的数据源）
- `GET /api/agent-quota/fee/records?limit=25&offset=0&order=desc&...`：过滤后的分页调用明细（统计窗口「调用明细」的数据源）
- `GET /api/agent-quota/fee/session-costs`：实时 + 历史迁移合并的会话费用汇总（会话徽标与输入区累计条兜底数据源）
- `GET /api/agent-quota/fee/usage?sessionId=...&provider=...`：查询指定会话的合并账本逐条记录（新额度插件统计/账本接口；0.17.1 起对话流不再据此展示逐次用量行）

## 安装

适用于 Node.js 22+ 与 DeepSeek Harness（`^0.2.2-alpha.2 || ^0.2.3-alpha.1 || ^0.3.0-alpha.1 || ^0.3.0-rc.1`）：

```bash
# 从 npm 安装（上架后）
dsh plugin --profile desktop add dsh-agent-quota

# 或从本地打包好的 .tgz 安装
dsh plugin --profile desktop add ./dsh-agent-quota-0.18.0.tgz

# 仅升级/重建旧历史索引（只读旧账本，可重复运行）
node tools/migrate-legacy-ledger.mjs --apply
```

也可在 DSH 桌面端 **插件（Plugins） → 添加插件（Add plugin）** 中选择本地插件目录或 `.tgz` 包。

## 界面交互与六档额度头像

- **四仪表与按需自动发现换槽**：保持 4 槽紧凑尺寸（横排 512px / 竖排 2×2 272px）不挤爆。当本机识别到已配置的 Kimi / Grok / 千问 / DeepSeek 时，自动将其带专属角色头像加入槽位来源菜单。
  - **底部按实际模型厂商选健康档**：OpenRouter 等聚合渠道按 OpenRouter 实际返回的模型 ID（优先 `or.provider.model`，尚无实际记录时用当前路由模型）判断厂商，直连渠道按路由模型/供应商判断；DeepSeek 模型 → `ai-quota-24-v3` 的 `deepseek.healthy` 小鲸鱼（峰价/谷价只留文字徽章，不再切图）；Kimi / Grok / 千问 → 各家 `healthy`；Claude / Gemini（Google）/ GLM / OpenAI GPT（龙娘）→ `art-v8` 对应角色 `healthy`。Meta Llama 等尚无专属角色的模型先回退我们自己的健康小鲸鱼，绝不冒充其他厂商。
- **横排 / 2×2 竖排**：悬停右上角工具条可切换经典横排与 2×2 竖排并记住选择；支持拖拽与左右缘自动锚定、收起为紧凑状态胶囊。
- **两套六档头像与诚实映射**：
  - 既有四家（Codex / Antigravity Gemini / Claude / GLM）使用 `art-v8`（DSH-Quota-v8）六档：`70–100%` `healthy`（元气满满）/ `45–70%` `calm`（从容）/ `25–45%` `strained`（吃力）/ `10–25%` `exhausted`（硬撑）/ `0–10%` `critical`（即将耗尽）/ `0%` `depleted`（用完），未知回退 `calm` 灰显。v8 更新 16 张、沿用 8 张；旧版 `art-v7` 原样留档，不再嵌入客户端。
  - 新增四家（Kimi / Grok / 千问 / DeepSeek）使用内嵌 `ai-quota-24-v3` 六档，按有效剩余百分比从高到低一一保序映射：`70–100%` → `full`（满额）/ `45–70%` → `healthy`（充足）/ `25–45%` → `normal`（正常）/ `10–25%` → `strained`（吃力）/ `0–10%` → `critical`（将耗尽）/ `0%` → `depleted`（已用完）；未知、仅金额未设预算或仅连通性时回退本家 `normal` 灰显，不当成 0 或满额。
  - **纯金额与连通性诚实边界**：有真实官方百分比（如 Kimi Code）直接映射上方槽位的六档；纯金额（Moonshot / xAI Credits / DeepSeek）默认不瞎设人民币/美元阈值——余额 ≤ 0 明确判为 `depleted`，余额 > 0 且未填参考预算时仅展示真实金额；用户可在「显示设置 → 扩展供应商与参考预算」填入个人参考预算启用六档水位（并在浮层显式标注「个人参考预算水位，非官方百分比」）；底部栏统一采用“模型厂商健康档”，默认不随余额档改变；官方 DeepSeek 在设置里仍可主动切换为「大肥鱼六档（按余额/预算水位）」。GLM 同厂多产品规则：同一家可以同时出售资源包与订阅，但凭据名、监测接口、响应结构和额度单位不同，适配器按产品分别探测，不会用一套 API 的字段解释另一套响应；素材来源与加工见 [docs/ART-CREDITS.md](docs/ART-CREDITS.md)。

## OpenCode：订阅制与 API 按量分开显示（0.18.0）

- **自动区分计费方式**：从宿主 `llm` 配置发现 `opencode-go`（订阅制 Go）与 `opencode`（Zen API 按量）两条路由及各自凭据，互不混用；同时配置两条时广告牌跟随当前会话路由。旧配置的 `opencode-go` 也可识别。
- **订阅制额度**：Go 的官方用量 `percent` 是已用百分比，转换为剩余百分比驱动既有六档头像与配色。仪表常驻只画 5 小时 / 周两个圆环；月额度不占常规圆环和明细，仅当剩余低于 10%（含 0%）时在圆环外显示「月：8%」小徽章，六档头像仍参考包含月额度在内的全部官方窗口。圆环下只保留渠道名，不再写「Go 订阅 · 模型名」这类说明；计费方式与当前模型由底栏交代。
- **计费方式、当前模型与余额样式**：底栏区分订阅制与 API 按量，并显示取自当前会话路由的模型。角色美术按模型家族取健康档（DeepSeek 模型 → 小鲸鱼），OpenCode 没有独立模型家族美术时不冒充别家。Zen API 按量有 Console 余额时，仪表用与官方渠道相同的金额样式显示可用余额，正余额使用正常启用配色；只提供推理 Key、读不到余额时只标「API 按量」，不画假百分比，也不把正常可用的渠道显示成灰色未知状态。
- **可选 Console 余额读取**：OpenCode 的钱包余额不在推理 API 内。除 Zen 推理凭据外，另在环境变量或宿主凭据中提供 `OPENCODE_CONSOLE_COOKIE`（Console 会话）与 `OPENCODE_CONSOLE_ORG_ID`（工作区 ID），即可只读 `GET https://opencode.ai/console/api/billing/status` 的 `balanceMicroCents`。仅显示钱包余额，不拿 `availableMicroCents` 顶替，不换算成订阅百分比；会话只发往固定官方地址，响应、快照和错误文案均不含凭据或 Cookie。
- **可替换模型提供方位置**：在来源菜单中选 OpenCode 即可替换任意槽位；已占用时交换位置。菜单副标题直接写「订阅制 · 5h 已用 x%」或「API 按量计费」。
- **底栏**：Go 订阅制且当前模型走该路由时，「本会话费用」改为「5小时已用 xx%」，保留本会话 tokens 与请求次数；无数据/旧值不伪造 0%。Zen API 按量仍按本地账本显示本会话费用估算，徽章标「API 按量」。

## 费用统计与用量读数（0.17.1）

- **打开统计窗口**：鼠标悬停左下角额度 Dock，右上角工具条出现柱状图按钮「费用统计」，点击即开；也可右键 Dock 选择「费用统计…」。窗口为独立覆盖层，`Esc`、右上角 × 或点击遮罩关闭。
- **筛选与汇总**：时间范围今日 / 昨日 / 近7天 / 近30天 / 全部；可按渠道、模型、会话组合筛选。汇总卡给出本地估算总费用、请求数、缓存命中率、总 tokens 与输入 / 输出 / 缓存读 / 缓存写 tokens；分项费用拆分输入、缓存读写与输出，三者之和等于总费用（单币种时）。
- **未计价透明**：费用旁或提示条会说明未计价调用次数；未计价调用不计入费用合计，明细行标「未计价」，不按 0 元冒充免费。
- **分组与明细**：分组可切按模型 / 渠道 / 会话 / 按天 / 按来源；调用明细按北京时间倒序，每页 25 条，可上一页/下一页，展示渠道、模型、会话短号、输入、缓存读、输出、逐条费用与实时/历史来源。
- **会话费用徽标**：会话标题旁与左侧会话行尾显示金额（优先宿主投影，缺失用自有合并账本）；旧插件同名节点被隐藏。
- **输入区累计条**：输入框下方显示「本次会话 ¥费用 总 tokens 调用次数 ↑上行 ↓下行」，读新插件自有合并账本；旧插件累计条被隐藏，宿主自带速度/缓存命中 pill 保留。
- **对话流逐次用量行已撤下（0.17.1）**：0.17.0 曾把每次模型调用显示成对话流内的一行；用户明确该旧功能并未启用且不喜欢这种小字行样式。0.17.1 起不再注册 `conversation.chat.node` 与相关事件定义，旧会话与新调用都不显示该行。相关纯函数只留作内部测试，不影响账本与统计。
- **提醒口径**：会话金额徽标是消费显示，不是预算提醒；旧插件的每日预算越线、峰谷切换、连续缓存命中异常提醒（鲸鱼气泡或可选微信 ClawBot，默认关闭）不在 0.17.1 的迁移范围内，本版没有新增业务推送开关。

## 本地开发与自验

```bash
npm run check:syntax
npm test
npm run test:assets
npm run pack:check
```

测试全部基于本地隔离夹具，不调用真实计费模型、不修改运行中 DSH 配置、不写入账户额度。

## 许可证与署名

本项目基于 [MIT License](LICENSE) 开源。DeepSeek 官方价格表口径、法定节假日表与宿主账号余额结构解析参考自 MIT 许可的 `dsh-damage-pulse`，角色美术素材署名与加工记录见 [docs/ART-CREDITS.md](docs/ART-CREDITS.md)。
