# botmux × AgentCore 工作计划

> **内部开发记录，不是使用文档。** 这里记的是开发过程中的计划、决策和实测（截至 2026-11），部分内容已经过期，账号和资源 ID 也是开发账号的。使用和部署以 [README](../../README.md) 和[技术设计](../technical-design.md)为准。交付给客户时可以删除 `docs/internal/` 整个目录。

> 状态：**第 3 版，2026-11-01 按实现现状校订**。第 2 版（2026-10-26）已获批并开始实施；阶段 0、1、2、3、5 已完成，阶段 6 部分完成，阶段 7 已完成 3 项。
>
> 第 3 版的变更：
> - 去掉"review 通过前不写代码"等过期说明，补充第 9 节"实施状态"和第 10 节"下一步"。
> - 按实际代码修正第 2、4、5 节（目录结构、容器接口、协议映射里的 detach / reattach / remoteSessionId 格式等）。
> - 区域统一为东京 `ap-northeast-1`；新加坡只保留在阶段 0 的历史记录里。
> - 阶段 7 里已完成的 `outbound_message`、`session_tool`、GitHub 走 Gateway 标为完成。
> - 第 2 版没有的内容：Agent Registry 技能下发、只读和读写两份 PAT、provider 墓碑状态。
> - 第 9.2 节逐项写明做不到或没做的能力的原因和可行性。
> - 第 10.1 节：只改 provider 和容器就能补上的五项协议能力，拆成 TODO-0 到 TODO-5（含容器改用 `ClaudeSDKClient`、上下文占用改用 `get_context_usage()`、Web 终端进行中插话）。

## 0. 已确认的前提

| 项 | 结论 | 核实情况 |
|---|---|---|
| AWS 账号 | `870414140965` | STS GetCallerIdentity |
| 区域 | **东京 `ap-northeast-1`**。阶段 0 在新加坡 `ap-southeast-1` 做，2026-10-26 迁到东京，因为新加坡还没有 Agent Registry | 东京的 trace segment 目的地已是 `CloudWatchLogs`，状态 ACTIVE（2026-11-01 只读查询） |
| 模型 | `global.anthropic.claude-sonnet-5-5`（`cdk.json` 的 `botmux:model`）；bot 配置的 `model` 会经 `start` 透传给容器，覆盖默认值 | — |
| 实例 | arm64（`LINUX_ARM64`），`m7g.large` | — |
| 第一期范围 | **只做 Claude Code**，Codex 放到第二期 | — |
| 联调环境 | 本机 botmux v3.50.0（`~/.botmux/bin/botmux`）。**测试 bot `cli_aa5456cd0238dc03` 已改成 remote-runner**，指向本仓库的 provider。日常在用的 bot `cli_aa569f…` 不动 | `~/.botmux/bots.json`（2026-11-01 只读检查） |
| 代码仓库 | `botmux-agentcore/` 是独立的 git 仓库 | — |
| VPC | **新建**（CDK 管理，2 个可用区、1 个 NAT） | 第 7 节问题 5 |

## 1. 目标与非目标

**目标**

- botmux 继续跑在本地或 EC2 上，负责飞书侧的全部工作。Claude Code（第二期加 Codex）跑在 **AgentCore Runtime 的 Instances 计算类型**里，一个飞书话题对应一个 AgentCore session，独占一台 EC2 和一块工作卷。
- 通过 botmux 现成的 `remote-runner` 后端接入，**botmux 核心代码不做改动**，只改 `bots.json` 配置。
- 每个 bot 一对一对应一个 AgentCore runtime，按 bot 路由。
- 能用上 AgentCore 自带的**可观测性**（GenAI Observability 的 trace、Runtime 指标、Coding Agent Insights 的用量）和**评估**（在线评估见第 9 节的说明）。

**非目标（本期不做）**

- 不把 botmux daemon 本身搬进 AgentCore。
- 不做飞书侧的 ask 卡片、handoff、workflow，也不做会话改名：remote-runner 协议本身表达不了。所以 **AgentCore bot 不能当多话题编排者**，只能被本机的编排 bot 派活。
- 不做轮内打断：botmux 对 remote-runner 的 `turn_interrupt` 固定返回 `unsupported`（`botmux/src/worker.ts`），要改 botmux 核心。`/close` 仍会取消正在执行的一轮。
- 不做 `/adopt`：它接管的是本机 tmux 等终端里已经在跑的 CLI 进程。（`/relay` 只是把 botmux 会话换到另一个群或话题，和后端无关，见第 9.2 节。）
- 不追求和本机 PTY 方案功能完全一致。远端 Web 终端（`terminal_*` 能力）是阶段 7 的可选项。

## 2. 总体架构（已实现）

```
飞书 ─► botmux daemon ─► worker（每个话题一个）
                           └─ RemoteRunnerBackend 拉起子进程
                                └─ provider：provider/bin/botmux-agentcore-runner.mjs（Node，本机，每个会话一个进程）
                                     │ stdin/stdout：botmux.remote-runner v1 JSONL
                                     │ SigV4：InvokeAgentRuntime / StopRuntimeSession / DeleteCapacityProviderSession
                                     │ DynamoDB：回收记录表
                                     ▼
              AgentCore Runtime botmux_claude_code（Instances，capacity provider 空闲 1800s 停机）
              └─ 容器：/invocations 服务（按 op 分发）─► Claude Agent SDK ─► Claude Code CLI ─► Bedrock
                   ├─ MCP：AgentCore Gateway（SigV4，mcp-proxy-lenient）
                   │     ├─ github 目标：GitHub 官方 MCP，读写 PAT 只在 Gateway 侧注入
                   │     └─ registry 目标：Agent Registry 检索
                   ├─ git：只读 PAT，credential helper 经 /tmp/botmux-tool.sock 向服务索取
                   ├─ 技能：每轮开始前把 Registry 里已审批的 SKILL 同步到 $CLAUDE_CONFIG_DIR/skills
                   ├─ botmux 命令（精简版）：经 outbound_message / session_tool 回到本机 botmux
                   ├─ 遥测：ADOT + OpenInference span（运行时日志组 spans 流）
                   │        + otelcol 中转进程（CLI 自带 metrics → EMF）
                   └─ EBS 工作卷挂在 /mnt/workspace（代码 project/、CLAUDE_CONFIG_DIR、事件日志 .botmux/）

回收 Lambda（EventBridge 每小时一次）：删除关闭满 7 天的会话；对长期无消息的会话、孤儿实例和孤儿卷告警
```

## 3. 关键设计决策

| # | 决策 | 理由 | 被否决的方案 |
|---|---|---|---|
| D1 | 用 remote-runner 后端，botmux 核心零改动 | 协议已经覆盖生命周期、generation 防护、usage、outbound_message 和 session_tool | 改造原生 claude-code 适配器（它重度依赖本地文件系统和读屏，不可行） |
| D2 | 计算类型用 **Instances** | 会话最长 14 天，EBS 在发版后数据保留，支持 x86_64 | microVM（最长 8 小时，session storage 是预览版且每次发版都清空） |
| D3 | 一个话题一个 session（一台 EC2） | 隔离最好，`session.id` 和话题天然一一对应 | 多个话题共用一个 session（话题之间无隔离，评估会话会混在一起） |
| D4 | 容器只对外暴露 `/invocations`，内部按 `op` 分发：**异步执行加轮询拉取事件** | 一轮对话可能超过 1 小时，单次 HTTP 流式调用的最长时长没有查到依据；事件持久化后能断点续拉 | 单次调用流式返回整轮；用交互终端读屏（示例项目的做法，脆弱，并且每个 runtime 最多 10 个 shell） |
| D5 | Claude 侧用 **Python Claude Agent SDK** 驱动。SDK 的 wheel 自带 CLI，镜像里不需要 Node | 有官方 OpenInference 插桩 | 直接执行 `claude -p`（没有 span）。代价：SDK 是无界面的，没有 TUI，远端终端能力很难做真（见第 10 节） |
| D6 | Codex 侧用 `codex exec --json` 加自己写的 OpenInference 转换器（**第二期**） | 评估支持列表里没有 Codex，它自带的 trace 是内部 span，识别不了 | Codex 自带的 `[otel] trace_exporter`；`codex app-server` |
| D7 | 模型都走 Bedrock 和执行角色的 IAM | 不需要任何 API key | 用 OpenAI 或 Anthropic API key |
| D8 | provider 用 Node 写，只依赖 AWS SDK（`client-bedrock-agentcore`、`client-dynamodb` / `lib-dynamodb`、`credential-provider-node`、`node-http-handler`）。**不打包**：bot 配置的 `cliPathOverride` 直接指向本仓库的入口文件 | botmux 宿主机本来就有 Node；每个会话一个进程，启动快、占用小 | Python provider（启动慢、内存占用大） |
| D9 | 路由信息放进每个 bot 的 `env`；会话一旦创建，就以 `providerState` 里冻结的值为准 | 改 bot 配置不会把已有会话路由到别的 runtime | 每次都按当前 env 路由 |
| D10 | **分两步回收**：`/close` 只调 `StopRuntimeSession`，卷保留；rebuild 用同一个 runtimeSessionId 再次调用，generation 加 1；关闭满 N 天由回收 Lambda 调 `DeleteCapacityProviderSession` | botmux 的 `closed` 可以撤销（"恢复会话"），关闭时就删卷会让恢复后的对话接不上；AgentCore 没有列出 session 的 API，所以必须自己记录 | 关闭时立即删除；从不删除 |
| D10a | capacity provider 必须设置 `idleInstanceTimeout`（**1800s**） | S8 实测 `StopRuntimeSession` 只停容器，EC2 继续运行，要等这个超时才停。参数只能在创建时设置 | 不设置（关闭的会话最长占着 EC2 14 天） |
| D11 | provider 没有任务时只是一个空闲的 Node 进程，不做任何轮询 | botmux 的空闲挂起对 remote-runner 不生效，会话 active 期间本机一直有一个 worker 加一个 provider 进程 | — |
| D12 | 回收记录存 **DynamoDB**，回收任务用 **EventBridge 每小时一次 + Lambda** | 和 provider 所在机器解耦；条件写入防止"恢复会话"和回收竞争 | 本机 SQLite + 定时任务 |
| D13 | GitHub 用**两份 PAT**：读写 PAT 只给 Gateway，只读 PAT 给容器里的 git。**已改（2026-11-09）**：去掉 GitHub MCP 目标和读写 PAT，容器里的 git 和 gh 用一份有写权限的 PAT，权限靠 PAT 范围和分支保护限定（technical-design §3.8） | CLI 能读到 git 拿到的任何凭证，读写 token 不能进容器 | 一份 PAT 进容器 |
| D14 | 远端资源确定不在时，rebuild 直接失败；reattach（含 `/close` 走的恢复）进入**墓碑状态**：报告 ready，每一轮都失败并提示先 `/close` | 否则 `/close` 永远完成不了，会话卡在 active | reattach 也失败（会话无法关闭） |
| D15 | 容器给每一轮建一个根 span `botmux.turn`，关掉 `/invocations` 的 HTTP span | provider 每秒 poll 一次，按 HTTP 请求记 trace 会把一个会话拆成成百上千个 trace | 每个请求一个 trace |

## 4. 目录结构（实际）

```
botmux-agentcore/
├── PLAN.md / README.md
├── docs/spike-results.md            阶段 0 的验证记录（新加坡）
├── provider/                        botmux 侧的 provider（Node）
│   ├── bin/botmux-agentcore-runner.mjs
│   ├── src/{runner,agentcore-client,ledger,attachments,credentials}.mjs
│   └── test/（单元测试 + e2e-agentcore.mjs，后者真实开 EC2）
├── containers/
│   ├── common/
│   │   ├── botmux_container/{service,eventlog,repo,skills,tools,turn_trace}.py
│   │   ├── bin/{botmux,git-credential-botmux,mcp-proxy-lenient}
│   │   └── otelcol 配置、entrypoint
│   ├── claude-code/{Dockerfile,app.py,claude_driver.py,requirements.txt}
│   └── tests/（pytest）
├── reaper/                          回收 Lambda（index.mjs + src/reaper.mjs）
├── infra/
│   ├── cdk/                         一个栈 BotmuxAgentCore
│   ├── registry/publish_skill.py    把 SKILL.md 发布为已审批的 Registry 记录
│   └── spike/                       阶段 0 的脚本
└── examples/{bots.json.example, skills/github-pr-via-gateway}
```

第 2 版计划里的 `docs/container-api.md` **还没有写**（`provider/src/runner.mjs` 的注释引用了它），当前的接口约定以第 5.1 节和 `service.py` 为准。`containers/codex/` 属于第二期。

## 5. 接口约定（已实现）

### 5.1 容器 `/invocations`（按 `op` 分发，请求和响应都是 JSON）

成功响应统一是 `{ok:true, bootId, ...}`，失败是 `{ok:false, error:{code, message}}`。

| op | 请求 | 响应 | 说明 |
|---|---|---|---|
| `hello` | `{botmuxSessionId, expectExisting, repository?:{url, branch?}}` | `{agentKind, cliVersion, workspace, repository?}` | `bootId` 是容器进程启动时生成的随机值，用来判断有没有换过容器。`workspace` 取值：`created`（`expectExisting=false`，新写入了标记文件 `.botmux/session.json`）、`matched`（标记存在且 sessionId 一致）、`lost`（标记存在但 sessionId 不一致，或 `expectExisting=true` 但标记不存在）。只在不是 `lost` 时才 clone 仓库到 `/mnt/workspace/project`，并且只在还没有 checkout 时 clone |
| `start_turn` | `{turnId, prompt, resumeThreadId?, model?, reasoningEffort?, attachments?[], caller?}` | `{accepted:true, duplicate}` | 立即返回，后台执行。同一个 `turnId` 重复提交返回 `duplicate:true`（幂等）；另一轮还在执行时返回错误 `busy`；没调过 `hello` 返回 `workspace_not_initialized`。附件合计上限 20 MiB |
| `poll` | `{turnId, sinceSeq}` | `{events:[{seq, type, ...}], done}` | 事件类型：`progress`、`tool`、`tool_result`、`thread`（带 agentThreadId）、`outbound`、`session_tool`、`final`（带本轮 usage）、`failure` |
| `cancel_turn` | `{turnId}` | `{cancelled}` | 取消正在执行的一轮，最多等 10 秒 |
| `status` | — | `{activeTurnId, lastThreadId}` | |
| `tool_result` | `{turnId, operationId, result}` | `{resolved}` | 把 botmux 对 `outbound_message` / `session_tool` 的处理结果交回容器里等待的 `botmux` 命令 |

- 事件日志写在 `/mnt/workspace/.botmux/turns/<turnId>/events.jsonl`，`seq` 单调递增。
- 有任务在跑时 `/ping` 返回 `HealthyBusy`（`BedrockAgentCoreApp` 的 async task 计数）。
- 容器里的 `botmux` 命令和 git credential helper 通过 Unix socket `/tmp/botmux-tool.sock` 和服务通信。

### 5.2 provider ↔ botmux 协议映射

| botmux 命令 | provider 的行为 |
|---|---|
| `hello` | 返回 `provider:"agentcore"` 和能力列表：基础七项（start、resume、turn、cancel、detach、reattach、status），加上 `outbound_message`、`outbound_message_explicit_mention`、`session_tool`、`session_tool_schedule` |
| `start` | 从 env 读路由信息；`runtimeSessionId = "bmx-" + sessionId`，不足 33 个字符时补 0；**先**在回收记录里登记 `active`，再调容器 `hello`（触发开机）。返回 `ready`，状态为 `{generation:1, remoteSessionId:"<runtimeSessionId>/g1", providerState:{runtimeArn, qualifier, capacityProviderId, runtimeSessionId, botmuxSessionId, bootId, usageTotals}}`。容器返回 `lost` 时失败（`workspace_conflict`） |
| `resume`（reattach 和 rebuild 都走这里） | ① **调用 AgentCore 之前**先查回收记录，状态是 `deleted` 就不开机（`workspace_expired`）。② 回收记录改回 `active`，防止回收 Lambda 同时删卷。③ 用同一个 `runtimeSessionId` 调 `hello`（`expectExisting:true`）。runtime 已删除时返回 `runtime_gone`；`workspace` 不是 `matched` 时，说明拿到的是一块空卷，provider 立刻调 `DeleteCapacityProviderSession` 删掉这个误建的 session，并返回 `workspace_lost`。④ 上面三种远端已不在的情况：**rebuild** 直接返回 `failure`，botmux 回滚到 `closed`；**reattach** 进入墓碑状态（D14）。⑤ 通过检查后：reattach 时 `bootId` 变了 generation 才加 1；**rebuild 总是加 1**。`remoteSessionId` 改成 `<runtimeSessionId>/g<generation>`，保留 `agentThreadId` |
| `turn` | 调 `start_turn`（传输失败重试 3 次），返回 `status: busy`；之后每秒 `poll` 一次，事件映射为 `progress`、`outbound_message`、`session_tool`；`thread` 事件和轮中出现的 bootId 变化都映射为 `lineage_changed`；最后发带 `usage` 的 `final`（`context` 固定为 `null`），或 `failure`。poll 连续失败超过 `AGENTCORE_POLL_GIVE_UP_MS`（默认 300s）就放弃这一轮 |
| `outbound_message_result` / `session_tool_result` | 转成容器的 `tool_result` |
| `cancel`（`/close`） | 有在执行的一轮就先调 `cancel_turn`；再调 `StopRuntimeSession`（**不删除**）；回收记录改为 `closed` 并写入关闭时间；返回 `status: closed`。墓碑状态下直接返回 `closed` |
| `detach`（daemon 正常退出） | **等当前这一轮结束**（等待时长由 botmux 的 drain 预算控制），然后返回 `status: detached`。不取消远端任务 |
| `reattach` | 只在 `detached` 状态下有效，不调用容器，直接返回 `status: ready` |
| `status` | 返回 provider 本地的状态，不调用容器 |

## 6. 分阶段任务

### 阶段 0：关键假设验证 ✅ 已完成（2026-10-26，新加坡）

结果见 `docs/spike-results.md`。S1–S4、S6–S8b、S10 都通过；**S5（Codex）放到第二期；S9（本机资源占用）还没测**，挪到阶段 6。阶段 0 的资源已删除。

对计划的修正都已体现在本文：D10a（实例空闲超时）；每个 session 有两块卷（16 GiB 根卷 + 30 GiB 工作卷，保留期按 46 GiB 计费）；服务进程和 CLI 用同一个身份运行，并设置 `IS_SANDBOX=1`（容器的 root 没有任何 capability）。

### 阶段 1：容器接口约定和公共框架 ✅ 基本完成

- ✅ `containers/common`：按 `op` 分发的服务、事件日志、`/ping`、entrypoint（先起 otelcol 并做健康检查）、otelcol 配置、单元测试。
- ❌ `docs/container-api.md` 没有写（见第 4 节）。

### 阶段 2：Claude Code 容器 ✅ 已完成

- 镜像 arm64；Agent SDK 自带 CLI；`DISABLE_AUTOUPDATER=1`；`CLAUDE_CONFIG_DIR=/mnt/workspace/.claude`；`IS_SANDBOX=1` 加 `bypassPermissions`。
- 系统提示追加一段 `REMOTE_DELIVERY_NOTE`：告诉模型最终回复会自动送达，不需要调用 `botmux send`。
- 插桩：OpenInference + ADOT；`session.id`、`user.id`、`botmux.turn_id` 通过 baggage 写到每个 span 上。
- CLI 自带遥测：只导出 metrics，发到容器内的 otelcol，再转成 EMF。
- 第 2 版没有的：仓库 clone、Registry 技能同步、Gateway MCP、只读 git 凭证、容器内 `botmux` 命令、附件。

### 阶段 3：provider（Node）✅ 已完成

- 第 5.2 节的映射；回收记录（DynamoDB）；附件（读 `turn.content` 里引用的本机附件，随 `start_turn` 发送并改写路径）。
- AWS 凭证用宿主机的默认凭证链，每 5 分钟重新解析；可以用 `AWS_PROFILE` assume 部署输出的 `ProviderRoleArn`。
- 测试：单元测试（用 botmux 的协议解析器逐行校验输出）；端到端测试 `test/e2e-agentcore.mjs`，场景有默认的两轮对话、`tools`、`repo`、`git`。

### 阶段 4：Codex 容器 ⏭ 第二期

计划不变：固定 Codex 版本；`CODEX_HOME=/mnt/workspace/.codex`；`codex exec --json` 和 `codex exec resume`；`codex_otel_mapper.py` 把事件映射成 OpenInference span；拿录下来的真实输出做快照测试。容器公共部分（`containers/common`）可以直接复用。

### 阶段 5：基础设施（CDK）✅ 已完成

一个栈 `BotmuxAgentCore`：

- 网络：新建 VPC（2 个可用区、1 个 NAT、S3 网关端点），安全组只允许出站。
- 计算：capacity provider（`m7g.large`、工作卷 30 GiB、`idleInstanceTimeout=1800`）和 runtime `botmux_claude_code`（会话空闲 1800s 结束，`UNIFIED_TRACES_DESTINATION_ENABLED=true`）。
- 工具：Gateway（`github`、`registry` 两个目标）、Agent Registry。
- 日志：KMS 加密的日志组，保留 30 天。
- 回收：DynamoDB 回收记录表；回收 Lambda 每小时一次；孤儿实例、孤儿卷、删除失败三项告警。
- IAM：执行角色；给本机 provider 用的托管策略和角色 `ProviderRole`，只允许 `InvokeAgentRuntime`、`InvokeAgentRuntimeForUser`、`StopRuntimeSession`、删除本 capacity provider 的会话、读写回收记录表。第 2 版设想的"每个 bot 一个调用角色"没有做，目前只有一个 bot。
- Transaction Search：东京的 trace segment 目的地已是 `CloudWatchLogs`。**这不是 CDK 管理的**，换账号或区域部署时要手动设置。
- 在线评估：见第 9 节。

### 阶段 6：联调 🟡 部分完成

- ✅ `examples/bots.json.example`；测试 bot 已接入。
- ✅ 端到端测试脚本覆盖多轮接续、容器内工具、仓库 clone 和技能、只读 git。
- ⬜ 还没有书面记录的验证（在测试飞书群）：
  - 长任务（超过 15 分钟）。
  - botmux 重启后的恢复。
  - `/close` 后 stop 但卷保留，再点"恢复会话"能接上。
  - 把保留期 N 临时改短，确认被回收后再恢复会明确失败。
  - 实例空闲停止后，下一条消息能拉起实例并接上对话（约 96s）。
  - 群空闲自动关闭（3 天）。
- ⬜ S9：大量 remote-runner 会话同时 active 时本机的进程数和内存占用，以及 `maxLiveWorkers` 对 remote-runner 生不生效。
- ⬜ GenAI 看板、Coding Agent Insights 按话题和用户核对一遍。

### 阶段 7：增强（可选）

| # | 项 | 状态 |
|---|---|---|
| 1 | `outbound_message`：容器内 `botmux send`（文字，最多 4 张图，@提及） | ✅ 完成（没有用第 2 版设想的进程内 MCP 工具，改成 CLI 加 Unix socket） |
| 2 | `session_tool`：history、quoted、bots list、skill、schedule | ✅ 完成 |
| 3 | `turn_recovery`：provider 重启后接着拉取仍在执行的那一轮 | ⬜ TODO-2 |
| 4 | 删除卷之前把对话记录归档到 S3，超过保留期后仍能接上对话 | ⬜ |
| 5 | `terminal_screen` / `terminal_input`：远端 Web 终端和卡片截图 | ⬜ TODO-3（伪屏幕 + 进行中插话 + 停止，不做完整 TUI） |
| 6 | GitHub 凭证走 AgentCore Gateway | ✅ 完成（D13） |
| 7 | 第二期：Codex 容器（阶段 4） | ⬜ |

## 7. 待确认问题（已全部关闭）

2026-10-26 全部按建议值确认：N=7 天；测试群开启空闲自动关闭，3 天；M=14 天，只告警；孤儿实例第一期只告警；新建 VPC；实例用 `m7g.large`。

## 8. 风险

| 风险 | 影响 | 应对 / 现状 |
|---|---|---|
| Instances 冷启动慢 | 新话题首条回复要等 55–100 秒 | `handshakeTimeoutMs=300000`（上限）。可选优化：EBS 快照预热、缩小镜像 |
| 一个话题一台 EC2，成本高 | 费用。群里真人各用独立会话时，按人数和话题数成倍增加 | 实例空闲 30 分钟停机；关闭后 7 天删卷。保留期内每个会话按 46 GiB 计算存储费 |
| 实例和卷是 EC2 托管资源，默认看不到 | 忘了回收会一直计费 | 回收 Lambda 对账并告警；查看时加 `--include-managed-resources` |
| 修改 capacity provider 的计算配置会替换它 | **删除它下面所有会话和卷** | README 和 `cdk.json` 里已警告。正式使用前定好规格 |
| 统一遥测把完整的代码和命令输出写进 CloudWatch | 敏感数据泄露 | KMS 加密、保留 30 天；必要时关闭内容采集 |
| OpenInference 的 Claude SDK 插桩库版本还很早（0.1.x） | span 结构可能变化 | 固定版本 |
| remote-runner 下 botmux 有功能损失 | 用户体验 | 第 1 节的非目标，加上第 9 节的"能力对照"，事先告知使用方 |
| provider 依赖本仓库的绝对路径 | 移动或删除目录后 bot 启动失败 | 换机器时重新 clone、`npm ci`，并改 `cliPathOverride` |

## 9. 实施状态（2026-11-01）

### 9.1 和本机 botmux 相比的能力对照

判断依据是 botmux 源码（`../botmux`）和本仓库代码。标"未实测"的没有在飞书里验证过。

| 能力 | 现状 |
|---|---|
| 流式卡片 | 进度、工具调用、最终回复、token 用量都有；**没有终端截图、翻屏、接管**；不显示上下文占用（TODO-1） |
| 多 bot 协作、外部触发（Webhook / API） | 可用 |
| 定时任务 | 可用。缺 `session_tool_schedule_actor`：bot 发起的那一轮不能替真人创建或管理定时任务 |
| 群内真人独立会话 | 可用，每个会话独立的 EC2 和卷；botmux 本机的 git worktree 对 remote 后端不适用 |
| 发送内容 | 只能发文字和图片（最多 4 张，合计 2 MiB），不能发文件或语音；没有 ask 卡片 |
| 零注入模式（`promptInjection: none`） | **不可用**，见 9.2 |
| 多话题编排 | **不能当编排者，当子 bot 也只能完成一半**，见 9.2 |
| Web 终端、卡片截图、停止当前这一轮 | 不可用；TODO-3 能补上大部分（只读画面、进行中插话、终端里 Ctrl+C 停止），见 9.2 |
| 卡片上的停止按钮、`/adopt` | 不可用，见 9.2 |
| `/relay` | 应该可用（未实测），见 9.2 |
| Oncall | 部分可用，见 9.2 |
| 语音总结（TTS） | **不可用**，见 9.2 |
| 重启时正在执行的一轮 | 不会接回来（缺 `turn_recovery`）；远端会跑完，结果留在事件日志里 |

### 9.2 做不到或没做的项：原因和可行性

可行性分三类：**provider 能做**（只改本仓库）、**要改 botmux**（违反 D1，需要向上游提需求）、**做不到**（本质上不成立）。

| 能力 | 为什么现在不行 | 后续可行性 |
|---|---|---|
| **零注入模式** | botmux 只允许本机后端（pty、tmux、herdr、zellij、zmx）开零注入（`botmux/src/core/zero-prompt-support.ts` 的 `ZERO_PROMPT_LOCAL_BACKENDS`），给 remote-runner bot 配 `promptInjection: none` 会被拒绝。实际上 remote-runner 收到的注入已经很少（只有 schedule 那一条技能目录），容器侧再追加一段固定的 `REMOTE_DELIVERY_NOTE` | **要改 botmux**，改动可能不大：remote-runner 的最终回复本来就是结构化 `final`，不用读 transcript，满足零注入"自动捕获最终回复"的前提。真正需要它的场景是当编排的子 bot（下一行） |
| **多话题编排：当编排者** | 编排要用 `botmux dispatch`（开话题派活）、`botmux report`、`botmux observe` 和飞书任务（lark-task）。remote-runner 的 `session_tool` 白名单只有 history、quoted、bots.list、skill、schedule，协议文档写明 handoff、workflow 等写操作"在协议层无法表达"。容器里也没有 lark-cli 和飞书凭证 | **要改 botmux**：在协议里加 `dispatch`、`report` 等 session_tool，并逐项定义授权边界，工作量和评审成本都大。**现实的做法：编排者用本机 bot，AgentCore bot 只当执行者** |
| **多话题编排：当子 bot** | 能接活、在子话题里干活并回复。但简报要求子 bot 完成后①用 lark-task 把飞书任务标成完成，②用 `botmux report` 把结果回报给编排者的话题。这两件 AgentCore bot 都做不到，所以**任务面板不会自动更新，编排者也不会被唤起** | 三条路，可以组合：① 编排者自己去子话题看结果或查进度（不用改代码，但流程变慢）；② **要改 botmux**：让 remote-runner 支持零注入，用零注入自带的"最终回复自动回报给派活方"机制（`worker-pool.ts` 里的 `reportInsteadOfAt`）；③ **provider 能做**：在 Gateway 上挂一个飞书任务 MCP，让子 bot 自己标完成。这条要给 Gateway 一份飞书应用凭证，并控制它能动哪些任务 |
| **可交互 Web 终端、卡片截图、接管** | provider 没声明 `terminal_screen` / `terminal_input`。更根本的原因是 D5：容器用 Agent SDK 驱动 CLI，是无界面模式，远端根本没有一块"终端画面"可以传 | **provider 能做大部分**（TODO-3）：按事件渲染一块"伪屏幕"作为 `terminal_screen`，卡片截图、翻屏、只读 Web 终端就有内容；容器改用 `ClaudeSDKClient` 后，Web 终端里**进行中的这一轮可以插话**（回车后作为一条新消息排进当前这一轮），Ctrl+C / Esc 能停止当前这一步。**做不到**的是：一轮结束后在终端里开下一轮（一轮只能由 botmux 发起），以及和本机一样的完整 TUI（菜单、快捷键、`/` 命令），后者要在 tmux 里跑交互式 CLI，等于推翻 D5。阶段 7 原计划的 `InvokeAgentRuntimeCommandShell` 只能另开一个 shell，看不到 SDK 驱动的那个 CLI，不再考虑 |
| **轮内打断（卡片上的停止）** | botmux 对 remote-runner 的 `turn_interrupt` 固定返回 `unsupported`（`botmux/src/worker.ts`），协议里没有"只停这一轮、不关会话"的命令 | 卡片上的停止按钮**要改 botmux**：加一个协议命令，provider 这边接上容器的 `cancel_turn` 就行。**只改 provider 的替代办法**：在 Web 终端里按 Ctrl+C / Esc（TODO-3） |
| **`/adopt`** | 它接管的是本机终端里已经在跑、但不是 botmux 启动的 CLI 进程。AgentCore 里的 CLI 是 provider 启动的，不存在"别人启动、要被接管"的进程；本机的会话也没法搬到 AgentCore 去，进程和内存状态搬不走 | **做不到**，概念上不成立 |
| **`/relay`** | 之前判断成"不可用"是错的。`/relay` 是把一个 botmux 会话从一个群或话题换到另一个（`botmux/src/core/worker-pool.ts` 的 `transferSession`），过程是 detach 再 reattach，和后端无关；话题对应的 runtimeSessionId 由 botmux sessionId 决定，换群后不变，接的还是同一台实例和同一块卷 | **应该已经可用，需要实测**。注意：provider 的 detach 会等当前这一轮结束，所以只能在空闲时 relay（botmux 本来也会拒绝忙碌中的会话） |
| **Oncall：在项目目录排查** | botmux 的 `/oncall bind <路径>` 绑的是本机目录，远端用不到；AgentCore bot 的工作目录是 `AGENTCORE_GIT_REPO` clone 下来的只读仓库。容器跑在新建的 VPC 里，只能出公网，碰不到本机和内网的日志、进程、配置，也没有 kubectl 之类的工具 | **provider 能做（部分）**：① 每个 oncall bot 配自己的 `AGENTCORE_GIT_REPO`，代码层面的排查就够了；② 在 Gateway 上挂 CloudWatch Logs、告警等 MCP 目标，或者把 VPC 和业务网络打通（对等连接、Transit Gateway），能查线上数据。要不要开放这些、给多大权限，属于安全决策。依赖本机环境的排查**做不到** |
| **语音总结（TTS）** | 之前判断成"应该可用"是错的。点 🔊 按钮时，botmux 往会话里注入一段指令，让模型调用 `botmux send --voice`（`botmux/src/im/lark/card-handler.ts`）。而 `outbound_message` 协议明确不允许发语音，容器里的 `botmux` 命令也没有 `--voice` | **要改 botmux**：给 `outbound_message` 加一个语音字段（比如只传文字，由宿主合成语音）。provider 和容器这边改动很小 |
| **`session_tool_schedule_actor`** | provider 没有声明。这项要求 provider 自己有一套可信的方式，判断 bot 发起的那一轮代表哪位真人 | **provider 能做**（TODO-4），只认 botmux 在 `trustedCaller.botOwner` 里给出的 owner |
| **`turn_recovery`、上下文占用、`outbound_message_final`** | 没做 | **provider 能做**，见第 10.1 节的 TODO-1、TODO-2、TODO-5 |

### 9.3 进行中的改动（2026-11-01，工作区里尚未提交）

- 每一轮一个 trace：根 span `botmux.turn`（`turn_trace.py`），关掉 `/invocations` 的 HTTP span（D15）。
- 关掉 CLI 的日志事件导出，删除 `/botmux-agentcore/claude-code/telemetry` 日志组。原因：日志组一直是空的，阶段 0 的 S4 遗留问题没解决。
- **从 CDK 里删除在线评估配置**（`evalSamplingPercent`、`EvaluationRole` 等）。2026-11-01 已部署，`botmux_claude_code_eval` 已删除。第 1 节的"评估"目标要相应改成"只保留按需评估"或删掉。
- 镜像改由 CodeBuild 在部署时构建（`@aws/agentcore-cdk` 的构建组件），本机不再需要 Docker。
- **TODO-0 到 TODO-6 已实现**，单元测试覆盖，部署和 e2e 结果见下一条：
  - 容器：`ClaudeSDKClient`、`inject_input` / `interrupt_turn`、`final` 带 `usage.context`、`botmux send --final`、每轮一个汇总用量的 CLIENT span。
  - provider：声明 `terminal_*`、`turn_recovery`、`session_tool_schedule_actor`、`outbound_message_final`。只在 bot 的 `requiredCapabilities` 也列出时才发 final 型 outbound、schedule 工具和 Actor，否则在本地拒绝，避免 botmux 判定协议错误。
  - 还没在飞书里实测：恢复（杀掉 provider）、Web 终端插话和停止、Actor、`--final`。需要先给测试 bot 配上 `requiredCapabilities`（见 `examples/bots.json.example`）并重启 daemon。

### 9.4 Codex 和客户模型后端（2026-11-01，分支 `feat/codex-remote`）

- **Codex 已接入**：新增 `containers/codex/`（`codex exec --json` 驱动）和 CDK 里的 `botmux_codex` runtime 及 capacity provider，`configure-bot.sh --agent codex`，主机上用 `codex-remote` 启动。阶段 0 的 S5 在本机完成；AgentCore 上的端到端测试通过：默认场景（两轮对话，第二轮记得第一轮）和 `tools` 场景（`botmux` 命令、Gateway 的 36 个 MCP 工具、Registry 搜索）。
- **Codex 的已知差异**：模型默认在 us-east-1 调用（东京的 bedrock-mantle 暂时没有 GPT 系列）；不报告上下文占用；不能插话；用量是会话累计值，要相减。
- **客户自己的模型后端**：容器内透明代理加 AgentCore Identity，见技术设计 §3.11。单元测试覆盖了 beta 头透传、流式回传、key 缓存和 401 后刷新；**还没有接真实的客户后端做端到端测试**。
- Claude Code 的回归测试通过：默认场景的用量和上下文占用都和改动前一致。

## 10. 下一步

按"收益 / 工作量"排序。前提仍然是 D1：**botmux 核心不改**。下面的项只改本仓库（provider、容器、CDK），以及 `bots.json` 里 `remoteRunner.requiredCapabilities` 的配置。

| 优先级 | 项 | 收益 | 工作量 | 说明 |
|---|---|---|---|---|
| P0 | 收尾进行中的改动：提交、部署，并验证一轮只产生一个 trace | 可观测性可用 | 小 | 部署前确认要不要去掉在线评估（第 9.3 节） |
| P0 | 完成阶段 6 的飞书联调清单和 S9 | 保证生命周期在真实使用下没问题 | 中，主要是人工 | 恢复、回收、重启这几条路径只有单元测试和 e2e 覆盖，没有在飞书里实测过。顺带实测 `/relay`，以及 AgentCore bot 当编排子 bot 的效果（第 9.2 节） |
| P1 | TODO-0：容器改用 `ClaudeSDKClient` | TODO-1 和 TODO-3 的前提 | 小到中，约 1 天 | 见 10.1 |
| P1 | TODO-1：上报上下文占用 | 卡片显示上下文窗口用了多少 | 小，约半天 | 见 10.1 |
| P1 | TODO-2：`turn_recovery` | botmux 或 provider 重启不丢结果 | 中，1–2 天 | 见 10.1 |
| P1 | TODO-3：伪屏幕、进行中插话、终端停止 | 卡片截图、翻屏、Web 终端、停止当前这一步 | 中，3–4 天（不含 TODO-0） | 见 10.1 |
| P1 | 写 `docs/container-api.md` | 第二期 Codex 容器要按这份约定实现 | 小 | 把第 5.1 节和错误码、幂等规则固定下来；TODO-0 和 TODO-3 新增的 op 一起写进去 |
| P2 | TODO-4：`session_tool_schedule_actor` | bot 派活的那一轮也能替 owner 管理定时任务 | 小到中，约 1 天 | 见 10.1 |
| P2 | TODO-5：`outbound_message_final` | 模型可以自己发带图的最终回复 | 小，约半天 | 见 10.1 |
| P2 | 删除卷之前把对话记录归档到 S3 | 保留期过后仍能接上对话 | 中 | 回收 Lambda 不能进卷，要在删除之前唤起会话让容器自己上传，或者在每次 `/close` 时上传 |
| P2 | 降成本：EBS 快照预热、缩小镜像、按实际使用调整空闲超时 | 冷启动时间、费用 | 中 | 改 capacity provider 的计算配置会删除所有会话，要先迁移或选在没有会话的时候 |
| P3 | 协议之外的补充（10.2） | 发文件、子 bot 标完成飞书任务、Oncall 查线上数据 | 各自中等 | 每一项都要先定安全边界 |
| P3 | 第二期：Codex 容器 | 多 CLI | 大 | 阶段 4 |
| P3 | 每个 bot 一个调用角色 | 最小权限 | 小 | 有第二个 bot 时再做 |
| 上游 | 向 botmux 提需求：remote-runner 支持零注入、`outbound_message` 支持语音、轮内打断命令 | 子 bot 自动回报、语音总结、卡片停止按钮 | 不在本仓库 | 第 9.2 节里标"要改 botmux"的项。按需要程度排序，子 bot 自动回报最有用 |

### 10.1 只改 provider 和容器的五项能力（TODO-0 到 TODO-5）

remote-runner 协议已经支持、但 provider 还没声明或没实现的能力有五项：`usage.context`、`turn_recovery`、`terminal_screen` / `terminal_input` / `terminal_resize`、`session_tool_schedule_actor`、`outbound_message_final`。五项都可以只改本仓库完成。启用每一项时，还要把对应的能力名加进 bot 的 `remoteRunner.requiredCapabilities`（`usage.context` 不用：它是 `final` 上的可选字段，不是 capability）。

#### TODO-0：容器改用 `ClaudeSDKClient`（前提）

**现状**：`claude_driver.py` 用一次性的 `query(prompt=...)`：一轮开始时交一次 prompt，跑完就结束，中途塞不进新消息，也拿不到 CLI 的上下文统计。

**做法**：改用 SDK 的 `ClaudeSDKClient`（`claude-agent-sdk==0.2.174` 已有）。一轮对应一次 `connect` → `query(prompt)` → `receive_response()` → `disconnect`，`resume`、MCP、`bypassPermissions` 等参数照旧。用到它的三个方法：

- `query()`：会话进行中再发一条消息（TODO-3 的插话）；
- `interrupt()`：干净地停下当前这一步，替代现在直接取消 asyncio 任务（TODO-3 的停止，以及 `/close` 时的 `cancel_turn`）；
- `get_context_usage()`：和 CLI 里 `/context` 命令同一份数据（TODO-1）。

**要验证**：OpenInference 插桩对 `ClaudeSDKClient` 是否和对 `query()` 一样生成 AGENT / TOOL span，以及 `botmux.turn` 根 span 下的结构不变。插桩只认 `query()` 的话，就要自己补 span，或者 TODO-1 先用后面写的备选做法、TODO-3 先只做伪屏幕。

**测试**：容器 pytest 用假的 client 覆盖正常结束、失败、中途插话、中断；e2e 的默认场景（两轮对话、第二轮记得第一轮）照常通过。

#### TODO-1：上报上下文占用

**现状**：卡片上 `本轮 ↑49.6K · 累计 ↑1.2M · 缓存命中 87%` 统计的是 token **消耗**。"本轮"是这一轮所有模型调用的输入加起来：每调一次工具，整段对话都会重发一遍，所以同一段上下文会被重复计数。它适合算成本，但看不出对话现在有多长。**上下文占用**是一个状态：此刻对话历史占了模型窗口的多少，比如 `上下文 62K/<窗口> (31%)`。botmux 卡片本来就会显示这一段（`botmux/src/im/lark/md-card.ts`），超过阈值还会提示"建议压缩"。provider 现在把 `usage.context` 固定填 `null`，所以这一段不显示。

**用处**：让用户知道这个话题还能聊多久。快满时 Claude Code 会自动压缩历史，前面的细节可能丢失，用户可以提前开新话题或者让它先总结。

**做法**：
1. 容器：一轮结束、断开 client 之前调 `get_context_usage()`，把 `totalTokens`、`maxTokens`、`percentage` 随 `final` 事件带上。数字和 CLI 的 `/context` 一致，不用自己按模型查窗口大小。
2. provider：填进 `usage.snapshot.context = {usedTokens, windowTokens, percentUsed}`。容器没给（调用失败、旧镜像）时保持 `null`，不估算。
3. 备选做法（TODO-0 推迟时）：记下这一轮**最后一条** assistant 消息的 usage，`input_tokens + cache_read_input_tokens + cache_creation_input_tokens` 就是当前上下文长度，只填 `usedTokens`，不填窗口和百分比。**不能**用 result 消息里的汇总 usage，那是整轮累加的。
4. 测试：provider 的单元测试用 botmux 的协议解析器校验 `context` 字段；容器测试覆盖 `get_context_usage()` 失败时不影响 `final`。

**验收**：飞书卡片显示 `上下文 N/<窗口> (x%)`；多轮之后数值增长，压缩之后会下降；和在同一会话里跑 `/context` 的结果一致。

**工作量**：小，约半天（不含 TODO-0）。

#### TODO-2：`turn_recovery`

**现状**：botmux 或 provider 进程意外退出（不是正常 detach）后，正在执行的那一轮不会被接回来。远端会跑完，结果留在工作区的事件日志里，但不会推到飞书。

**做法**：
1. provider 收到 `turn` 后，在 `status: busy` 之后发一次 `lineage_changed`，把 `{turnId, dispatchAttempt, startedAtMs, trustedCaller}` 写进 `providerState.activeTurn`；这一轮收口（`final` / `failure`）时清掉。botmux 会持久化 `providerState`，provider 进程不用自己存任何东西。
2. reattach 时，provider 用容器的 `status` 判断：
   - `bootId` 没变，`activeTurnId` 等于 `providerState.activeTurn.turnId`，或者这一轮的事件日志已经 `done`：在 `ready` 里带上 `recoveredTurn`（`generation` 必须等于当前 state 的 generation），然后从 seq 0 开始 poll。容器已经结束的话会直接拿到 `final`，补发到飞书。
   - `bootId` 变了：容器重启过，那一轮已经死了，`ready` 之后马上对这一轮发 `failure`，说明原因。
3. `trustedCaller.botOwner` 只是回传给 botmux 做形状校验，不会写回，不用特殊处理。
4. 在 bot 的 `requiredCapabilities` 里加 `turn_recovery`。顺带的好处：botmux 的"跨副本接管 active 会话"也要求这一项（`botmux/src/core/session-manager.ts` 的 `activeCanonicalTakeoverUnsupportedReason`）。

**要注意**：从 seq 0 重新 poll 会把之前已经发过的 `progress` 再发一遍，卡片上会重复。可以在 `providerState.activeTurn` 里记最后转发的 seq（每次更新都要发 `lineage_changed`，不能太频繁，比如每 30 秒或每 50 条一次）。

**测试**：provider 单元测试覆盖三种情况：恢复后接着跑完；停机期间已经结束；容器重启导致这一轮丢失。e2e 加一个场景：一轮跑到一半杀掉 provider，重启后能拿到 `final`。

**工作量**：中，1–2 天。

#### TODO-3：伪屏幕、进行中插话、终端停止

**现状**：provider 没声明终端能力。卡片没有截图，"显示输出"、翻屏没有内容，Web 终端是空的。

**能做到的**：

| 场景 | 做法 |
|---|---|
| 卡片截图、翻屏、只读 Web 终端 | provider 把进度、工具调用、工具结果渲染成一块带 ANSI 颜色的文字画面（风格接近 Claude Code 的界面），作为 `terminal_screen` 发出：带当前 `generation`、单调递增的 `sequence`、`cols` / `rows`。有新事件时刷新，限制频率（比如最多每秒 2 次）。每次发的是完整画面，不是增量 |
| 窗口大小 | 声明 `terminal_resize`，收到后按新的列数和行数重新渲染，用 `status` 确认。只读的 Web 终端会跟随 provider 上报的大小，不会改动画面 |
| **这一轮进行中插话** | 声明 `terminal_input`。按键是原始字节，provider 自己做行编辑：把字符回显到画面底部的输入行，处理退格，回车时把这一行交给容器的新 op `inject_input`，容器调 `client.query()` 排进当前这一轮。Claude 读到后接着干，最后仍以这一轮的 `final` 收尾，结果照常回飞书。卡片进度里加一行"↳ 用户插话：…"，让飞书侧也看得到 |
| **停止当前这一步** | Ctrl+C 或 Esc 映射成容器的 `interrupt`（`client.interrupt()`）。这一轮以 `failure`（`status: cancelled`）收尾，会话不关闭，下一条飞书消息照常开新一轮。这是不改 botmux 时唯一的"停止"入口：卡片上的停止按钮仍然不可用 |
| 回答 Claude 中途的提问 | 可能可以：现在是 `bypassPermissions`，不会弹权限确认；Claude 用提问工具问问题时，可以接 SDK 的回调，把终端里的输入作为回答。**未验证**，放到最后 |

**做不到的**：
- 一轮结束后在终端里开下一轮：一轮只能由 botmux 发起，provider 自己跑的结果送不回飞书。这时 provider 在画面上提示"本轮已结束，请在飞书话题里继续"，忽略输入。
- 和本机一样的完整 TUI（菜单、快捷键、`/` 命令）：需要在 tmux 里跑交互式 CLI，推翻 D5，不做。

**要注意**：
- `terminal_input` 要校验 `generation`，不是当前 generation 的输入丢掉，用 `status` 确认收到。
- 插话会让一轮里出现多条 result 消息：容器要等最后一条消息处理完、并且没有排队中的插话时，才发 `final`；usage 要把多条累加起来。
- 画面内容只用来显示，不能当成这一轮的结束信号（协议要求）。

**测试**：provider 单元测试校验 `terminal_screen` 的格式和 `sequence` 单调；行编辑（回显、退格、回车）；Ctrl+C 映射到 `interrupt`；一轮结束后输入被忽略。容器测试覆盖插话后只发一次 `final`。

**工作量**：中，3–4 天（不含 TODO-0）：伪屏幕和 resize 约 2 天，插话和停止约 1–2 天。

#### TODO-4：`session_tool_schedule_actor`

**现状**：由 bot 发起的那一轮（比如本机编排 bot 派活过来）调用 `botmux schedule add` 等写操作时，没有真人身份，会被 daemon 拒绝。

**做法**：
1. 声明 `session_tool_schedule_actor`，并加进 `requiredCapabilities`。
2. schedule 写请求的 `session_tool` 事件里带 `controllerOpenId`。**可信来源只有一个**：botmux 在这一轮 `turn` 命令里铸造的 `trustedCaller.botOwner.openId`。这个字段要求接收方 bot 在 `bots.json` 里配好 `botActorOwnerBindings`。没有这个字段时不带 `controllerOpenId`，维持现状。绝不从消息正文或模型的参数里取。
3. daemon 还会再核对：这个人必须是 bot 管理员和群成员；`update` / `remove` 等只能管同一个人在当前群创建的任务。所以 provider 不会扩大权限。

**测试**：provider 单元测试覆盖有 `botOwner`、没有 `botOwner`、真人发起的一轮（不带 `controllerOpenId`）三种情况。

**工作量**：小到中，约 1 天，主要是配置 `botActorOwnerBindings` 和联调。

#### TODO-5：`outbound_message_final`

**现状**：每一轮的最终回复由协议的 `final` 自动送达，只有文字。模型想把截图作为结论的一部分时，只能先用 `botmux send` 发一条进度消息，再出一条文字回复。

**做法**：
1. 容器里的 `botmux send` 加 `--final` 参数，对应 `responseKind: "final"`；每一轮只允许一次。
2. provider 声明 `outbound_message_final`，并加进 `requiredCapabilities`。
3. botmux 回执 `delivered` 后，provider 照常发协议的 `final` 收口，botmux 不会重复投递正文；`rejected` / `unknown` 时 botmux 会保留协议 `final` 作为兜底。
4. 更新 `REMOTE_DELIVERY_NOTE`：告诉模型只有需要附图时才用 `--final`。

**测试**：provider 单元测试覆盖 `delivered` 后的 `final` 不带正文、`rejected` 后照常带正文。

**工作量**：小，约半天。用处也小，有需求再做。

| P1 | TODO-6：控制台汇总视图显示 token | Sessions / Agent 页能看到每个会话和整个 agent 的 token 总数 | 小，约半天 | 见 10.1 |

#### TODO-6：控制台汇总视图显示 token

**现状**：trace 详情页能看到每轮的 token（AGENT span 上的 `gen_ai.usage.*`），但 GenAI Observability 的 Sessions 页、Agent 概览页，以及 trace 顶部的 "Total tokens" 都显示 0。原因是控制台的汇总查询只统计 `kind = "CLIENT"` 的 span（默认每次模型调用一个 CLIENT span），而 OpenInference 生成的 AGENT span 是 INTERNAL。Claude Code 在 CLI 子进程里调用 Bedrock，Python 这边看不到逐次调用。

**目标**：只要总数：每轮、每个会话、整个 agent 的 token 总量。不要逐次调用的明细。

**做法**：
1. 每轮结束时，在 `botmux.turn` 下补一个 CLIENT span（比如 `chat <model>`），写上控制台查询读取的字段：`gen_ai.request.model`、`gen_ai.usage.input_tokens`、`gen_ai.usage.output_tokens`、`gen_ai.usage.cache_read.input_tokens`、`gen_ai.usage.cache_write.input_tokens`。
2. 数据取自这一轮 SDK 的 ResultMessage usage（有插话时，把这一轮的多次响应加起来，即 `_UsageAccumulator`），和 AGENT span、上报给 botmux 的是同一份。
3. 加一个属性（比如 `botmux.usage.aggregated=true`）标明这是一轮的汇总值，不是一次真实的模型调用。

**防止重复计算**：
- 只写本轮用量，不写 provider 的会话累计值（`usageTotals`）。
- AGENT span 是 INTERNAL，控制台不算，不会和补的 span 叠加。
- 控制台按 `traceId + spanId` 去重，重复导出不会多算。
- 缓存 token 的口径：AGENT span 的 `input_tokens` 已经包含缓存读写；控制台又会单独读缓存字段。部署后要对照一次控制台的输入 token 和费用，确认缓存部分没有被算两遍；如果算重了，就调整 `input_tokens` 的写法。

**待确认**：Token cost 能不能显示，取决于控制台的价格表里有没有 `global.anthropic.claude-sonnet-5-5`。

**测试**：容器 pytest 校验 CLIENT span 的字段，以及插话时的累加；部署后，在控制台对照 trace、Sessions、Agent 三处的 token 数和 provider 上报给 botmux 的数字。

**工作量**：小，约半天，需要重建镜像并部署。

### 10.2 协议之外、只改本仓库能补的

| 项 | 解决什么 | 做法 | 限制 |
|---|---|---|---|
| 发文件 | 现在只能发图片 | 容器把文件传到 S3，`botmux send` 发一条带预签名链接的文字 | 链接有有效期；要决定谁能访问 |
| 子 bot 自己标完成飞书任务 | 编排时任务面板不更新 | 在 Gateway 上挂一个飞书任务 MCP | 要给 Gateway 一份飞书应用凭证，并限制它能动哪些任务。**回报编排者（`botmux report`）仍然做不到**，编排者得自己去看 |
| Oncall 查线上数据 | 远端只有一个只读仓库 | 每个 oncall bot 配自己的 `AGENTCORE_GIT_REPO`；在 Gateway 上挂 CloudWatch Logs、告警等 MCP；必要时打通 VPC 和业务网络 | 属于安全决策；依赖本机环境的排查做不到 |

只改本仓库**做不到**的（第 9.2 节）：当编排者、子 bot 自动回报编排者、零注入、语音总结、卡片上的停止按钮、`/adopt`、ask 卡片。
