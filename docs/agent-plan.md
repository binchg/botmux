# Agent Plan 模型与用量面板

在即时会话卡显示月方案金额、真实内部周额度、当前线程参考费用、当前模型的额度/队列/负载，以及下一降级参考。上下箭头展开全部 TraeX 模型的状态与参考单价，并提供会话模型下拉。选择模型只修改本会话的下一轮；可再次选择自动选模恢复既有降级策略。新增目录型号只作为手动候选，不改变原自动路由或受管网关限制。

`data/session-card-customization.json` 按准确 AppID 开启，其它机器人默认不展示：

```json
{
  "bots": {
    "<target-app-id>": {
      "agentPlan": { "monthlyUsd": 1500, "billingMode": "pending" }
    }
  }
}
```

修改时合并保留既有机器人及展示偏好。`billingMode` 为 `pending`（计费口径待确认）、`allowance`（月度可用额度）或 `subscription`（固定订阅费，另按量收费）。没有确认前不把 $1,500 当作剩余额度。

## 数据口径

- 模型目录：使用该机器人的 TraeX 环境，每分钟后台通过 `model/list` 查询。`model/internalUsage/read` 独立提供内部周额度的剩余比例、余额、上限和重置时间；该数字没有美元单位。模型的 `is_internal_usage_limit=false` 明确显示“不扣内部周额度”，不能把共享余额冒充每模型独立余额。
- 全局队列人数未返回时显示“未提供”，负载大于 100% 也不换算为人数。同时展示本 bot 的真实活跃排队请求数量，只统计存活运行器的明确排队回执，与其它机器人隔离。
- 本轮队列：只展示当前存活请求的明确排队回执，不复用健康文件中的历史队列位置。
- 下一降级：复用原路由排序、冷却和跨通道保留名额；仅作参考，真实准入发生在请求时。固定模式下明确提示不会自动降级。
- Token：复用原生线程用量统计，输入已包含缓存；输入、输出、缓存分别展示，不重复加缓存。
- 参考费用：通过 `kaboo-cli api GET /api/usage/model-prices` 读取 USD/百万 Token 价表，关闭 CLI 自动升级，不上传用量。按原生回执逐段归属模型、对累计 Token 求增量；输入中的缓存读写和输出中的推理均不重复收费。精确型号优先，日期版本可使用明确标注的同系列基础价；无法匹配不猜价，并标注定价覆盖比例。显示当前线程累计和北京时间本月的本线程费用，不用它扣减整个账号的月余额。
- 价格表每六小时刷新，显示上游价表日期和“非官方实扣”；内部周额度与 $1,500 月方案独立展示。公司官方账单可继续通过下面的契约接入。
- 两类探测子进程单独补齐公司内网直连名单并剥离 PM2 IPC 描述符，避免 daemon 代理环境阻断内部接口或使 Node CLI 异常退出；不改全局网络环境。
- 快照失败：保留上次目录并标为旧快照，禁止基于旧目录手动切换。关闭/接管会话不展示账号面板。

## 账单适配契约

公司尚未提供官方账单 API 时，金额显示未知。未来的官方适配器可将当前账期快照原子更新到 `data/agent-plan-billing-<target-app-id>.json`。此文件不应包含 Token、密钥或请求正文。以下数字仅用于说明字段：

```json
{
  "version": 1,
  "appId": "<target-app-id>",
  "currency": "USD",
  "periodStart": "2026-12-01T00:00:00Z",
  "periodEnd": "2027-01-01T00:00:00Z",
  "observedAt": "2026-12-19T02:00:00Z",
  "spentUsd": 234.5,
  "remainingUsd": 1265.5,
  "limitUsd": 1500
}
```

必须提供 `spentUsd`，其它金额可省略。只接受匹配机器人、USD、当前账期、非未来时间的非负有限数字。15 分钟以上的快照标为过期；上个账期的数据不显示为本期。仅明确为 `allowance` 且官方快照包含 `limitUsd` 时，才允许用官方上限减实扣得到余额；订阅模式不会相减。

## 验证

定向发布门禁包含账期/错账号/未知金额、目录失败与缓存、输入缓存不重复、当前队列、权限校验、跨会话隔离、固定/自动切换，以及精简卡对原生折叠控件的保留。发布后回读飞书实际消息中的面板 JSON、目标进程版本和其它机器人 PID。

布局预览由实际卡片 JSON 生成，供核对折叠与展开内容；它不是飞书客户端截图。

![Agent Plan 卡片布局预览](assets/agent-plan-card.png)

## 方舟套餐驱动

为一个机器人生成独立配置，并使用该套餐实际支持的模型：

```sh
node scripts/stage-agent-plan.mjs /absolute/private/root <AppID> <主模型> <降级模型>
npm install --prefix /absolute/private/root/runtime --save-exact node@24.24.0 @deepseek-ai/dsh@0.3.0-rc.4
```

`bot-env.json` 只合并到对应机器人。设置 `ARK_AGENT_PLAN_CODEX_BIN` 为实际 Codex 入口的绝对路径，使用套餐专属 API Key 写入目录下的 `api-key`（权限 `0600`）。确认两个驱动使用 `/api/plan/v3` 并验证成功后，再切换该机器人的现有运行器。官方 DeepSeek Harness 使用独立 `DSH_HOME` 和 ACP，Codex 使用独立 `CODEX_HOME`。设置 `ARK_AGENT_PLAN_DENY_PERSONAL_CODEX=1` 可提前关闭这个机器人的个人 Codex 启动和兜底，包括旧固定模型。套餐路由启用后候选只接受两个套餐执行器。

AFP 使用官方 Ark CLI 的 `usage plan`。将方舟授权配置在独立目录 `<root>/quota`，明确设置 `ARK_AGENT_PLAN_ARKCLI_BIN`、`ARK_AGENT_PLAN_ACCOUNT` 及 `ARK_AGENT_PLAN_QUOTA_PROFILE`，企业席位同时提供 `ARK_AGENT_PLAN_SEAT`。面板核对返回账号、Profile 和席位，按官方生效周期展示已用和剩余 AFP，最多每分钟刷新。上游未提供队列人数时显示未知。用量授权缺失、过期或不匹配时显示暂无有效数据，当前线程 Token 仍使用各执行器自身的记录。

需要保护其他机器人当前安装时，经 `deploy:dev -- --bot <AppID> --isolated-target` 发布。构建输出以及版本存入该机器人的独立发布目录，验证远端提交后切换目标入口，回读其他机器人的 PID 和共享命令。

## Codex 菜单前置 Ark

菜单按 `Cx Ark`（Codex 使用方舟套餐）、`Cx`（原生 Codex）、`Tx`（TraeX）排列。只有 `Cx` 显示 Fast。切换同名型号可用 `切换到 Cx Ark 6.2s`、`切换到 Cx 6.2s` 或 `切换到 Tx 6.2s`。双入口选单隐藏豆包、Coze 和 Ark Code Latest，保留原始目录用于已有会话的校验。

原生 Codex 与 TraeX 共用菜单的机器人可按 AppID 单独启用 Ark。双端配对时只配置实际执行任务的主端。保留原来的新话题默认值和会话选择。Ark 在两端菜单排在前面，按当前目录最高档启动，不展示 Fast。可用 `切换到 Ark 6.2a`、`切换到 Ark 6.2s XH` 或 `切换到 Ark Kimi`。切换执行器时，当前任务保留原线程，新请求进入目标线程，再切回时恢复原线程。

1. 用本机 `ark-connector plan get`、`proxy status`、`models codex` 确认员工席位、回环端点和可选档位。使用现有 Connector 专属的 Codex 配置，保留 `connector-codex.key` 的私有权限。不要替换个人 Codex 登录。
2. 仅在主端设置与 AppID 一致的 `TRAEX_COMPANY_MENU_APP_ID`。在 `~/.botmux/providers/<AppID>/` 创建独立的 `ark-codex/`（0700）及 `ark-menu.json`（0600）。后者只含 `appId`、`root`（已有 Connector 套餐根目录）、`bin`（原生 Codex 绝对路径）、`endpoint`（本机回环 /v1 地址）、`seatHash`（席位 ID 的 SHA-256）与 `models`（已实测的原始 ID 数组）。不要写入密钥。
3. 启动后回读模型列表，确认 `ark:` 前缀和最高档位。用隔离会话检查执行器为 `agent-plan-codex`，上游提供方为 `ark-agent-plan`。同一席位的 Ark 与 Tx 共用额度。估算费用只用于参考。
4. 目录、代理或席位校验失败时暂停使用 Ark，不自动切换扣费来源。停用前先将相关会话切回可用入口，等当前任务结束，再移除私有菜单文件并定向重载。

主端选模、额度行和回复页脚可显示套餐倍率。Ark 选项取 Connector 的 `displayFactor`，TraeX 优先取本人席位目录的 `DisplayFactor`，冷启动只复用已核验同席位的 Ark 条目。用量行按实际运行型号匹配席位，切换待生效时保留当前轮倍率。未提供倍率的条目和原生 Codex 不标倍率。倍率仅作参考，不参与账单或估算金额计算。

如果只剩 Codex 和 TraeX，先看启动卡提示或模型列表 API 的 `arkIssue`。遇到 `update_required` 时，在主端运行 `ark-connector update check --json --no-input` 核对版本，按官方流程空闲升级后检查 `ark-connector proxy status` 和 `ark-connector models codex`。失败结果只缓存 5 秒，启动卡可点「刷新模型」立即重试，保留原选择和截止时间。已启动的话题用回复菜单重新选择。副端沿用主端最新同步的目录，无需另配席位。

### Cx Ark 强弱协同

跨文件任务可在模型菜单选择「Cx Ark · 6.2s H × DS L」，当前话题后续请求都走协同。切换到单模型即可退出。只用一次时，在消息首行输入 `/plan-exec <需求>`，例如「/plan-exec 修复加法函数并补齐负数测试」。普通话题和新建话题的默认设置不变。简单修改可直接选单模型。

组合键为 `ark:plan-exec`，定义见 `src/services/plan-exec-mode.ts`，编排入口为 `src/services/plan-exec-run.ts`。双入口菜单只在同一方舟席位支持两个指定档位时提供此项，按规划和执行的顺序分别显示倍率。固定档位，无 Fast。不切换到原生 Cx 或 Tx。

已绑定的双端话题也支持单独发送「切换到强弱协同」。主端校验目录后保存组合，未绑定的话题使用菜单。

固定协同下，连续追问复用同一条 Sol 规划线程和同一条 DS 执行线程。运行器退出后，DS 按原线程恢复。Sol 保持无工具隔离，重启时新建，按绑定核验上次完成的 DS 轮次后接收简短的可见问答。话题、目录、席位、选模版本或执行线程变更时丢弃旧规划绑定。不同项目建议另开话题。在普通模式下单次使用 `/plan-exec`，Sol 在本次结束后释放。

1. GPT-6.2-Sol High 根据当前 Git 工作区的有限源码片段生成至多 1200 字的只读计划。
2. DeepSeek-1214 Low 在执行线程改码并验证。清单和报告在内存中传递，无需在业务仓库创建临时文件。
3. 原 Sol 线程按用户原文、后续补充、执行报告及当前仓库的 Git 差异无工具终审。差异最多 32 KiB，包含新增源码，省略文件时说明审查范围。其它仓库的改动不在自动采集范围内。出现实质问题时最多将五条意见交回原执行线程修补一次。纯问答没有工具调用和文件变更且可根据题面独立作答时，Sol 可以直接给出最终答案。

规划和终审期间收到的追问会交给同一执行线程。执行中沿用单模型追问机制。协同中单独发送「暂停」会请求中止本次操作，已完成的改动保留。单独询问「卡住了」可获取阶段状态。具体行为和复测方法见[飞书会话卡片变更记录](session-card-changelog.md)。

## 员工个人席位

为指定机器人设置 `ARK_AGENT_PLAN_BYTECLOUD_APP_ID`、本人席位 ID 的 SHA-256 `ARK_AGENT_PLAN_BYTECLOUD_SEAT_HASH`，以及私有的 `ARK_AGENT_PLAN_BYTECLOUD_ENDPOINTS_FILE`。接口文件提供 `origin`、`ownSeat`、`seatInfo`、`usage`、`catalog` 五个字段。面板用现有用户授权按分钟只读查询，每次确认本人席位与绑定匹配。受管接口地址、账号信息与令牌不进入源码或外发日志。官方 USD 月度窗口、席位与团队 Token/RPM/TPM 上限、模型倍率分别展示。缓存命中率采用线程输入中缓存读取的占比；回合速率仅在有同线程的输出增量时展示。账期预测为线性外推，至少有 24 小时且暂停使用旧快照推算。

`ARK_AGENT_PLAN_QUEUE_PRIORITY` 按逗号给出主模型顺序，`ARK_AGENT_PLAN_QUEUE_BACKUPS` 单列备选。席位目录校验可展示适用的倍率，实际推理还需对官方 Connector 可用模型做准入核验。设置 `strictModelOrder` 的已授权套餐路由优先按模型顺序选择，再在同型号内选择执行器。Connector 模式只接受本地回环代理，两个执行器各用独立的官方工具凭据和目录，运行时没有个人 Codex 的探测或回退。
