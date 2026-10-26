# botmux × AgentCore 工作计划

> 状态：**第 2 版草案，待 review**。review 通过前不写代码、不创建任何 AWS 资源。
>
> 第 2 版的变更：写入第 7 节问题的答复；按 botmux 的会话生命周期修改 D10、5.2 节、阶段 0 和阶段 5；Codex 移到第二期。

## 0. 已确认的前提

| 项 | 结论 | 核实情况（2026-10-26，只读查询） |
|---|---|---|
| AWS 账号 | 当前账号 `870414140965` | STS GetCallerIdentity |
| 区域 | ~~新加坡 `ap-southeast-1`~~ → **东京 `ap-northeast-1`**（2026-10-26 迁移：AgentCore Registry 在新加坡还在规划中，东京已可用） | `ListCapacityProviders` 和 `ListAgentRuntimes` 能正常调用，目前都是空的 |
| 模型 | `global.anthropic.claude-sonnet-5-5` | 在该区域的推理配置文件列表里，状态为 ACTIVE |
| 实例架构 | arm64（`LINUX_ARM64`） | — |
| 第一期范围 | **只做 Claude Code**，Codex 放到第二期 | — |
| 联调环境 | 本机 botmux v3.50.0（`~/.botmux/bin/botmux`，单文件二进制，内置 remote-runner）。**专用测试 bot：`cli_aa5456cd0238dc03`**（目前 `cliId=claude-code`，联调时改成 remote-runner）。日常在用的 bot `cli_aa569f…` **不动** | 在二进制里能找到 remote-runner 协议常量和配置校验代码；在 `~/.botmux/bots.json` 里能看到这两个 bot |
| 代码仓库 | `botmux-agentcore/` 建成独立的 git 仓库 | — |
| Transaction Search | 该区域的 trace segment 目的地当前是 `XRay`，需要改成 `CloudWatchLogs`。**这是账号和区域级别的改动，已获同意**，在阶段 0 第一步执行 | 只读查询 `GetTraceSegmentDestination` 的结果 |
| VPC | 已有 3 个 VPC，其中 `vpc-079e657b3666fd8db` 已有一个可用的 NAT 网关 | Instances 必须用 VPC；可以复用这个 VPC，也可以新建（待确认） |

## 1. 目标与非目标

**目标**

- botmux 继续跑在本地或 EC2 上，负责飞书侧的全部工作；Claude Code 和 Codex 跑在 **AgentCore Runtime 的 Instances 计算类型**里，一个飞书话题对应一个 AgentCore session（独占一台 EC2 和一块 EBS 卷）。
- 通过 botmux 现成的 `remote-runner` 后端接入，**botmux 核心代码不做改动**，只改 `bots.json` 配置。
- 每个 bot 一对一对应一个 AgentCore runtime（Claude Code runtime 或 Codex runtime），按 bot 路由。
- 能用上 AgentCore 自带的**可观测性**（GenAI Observability 的 trace、Runtime 指标、Coding Agent Insights 的用量）和**评估**（在线评估和按需评估）。

**非目标（本期不做）**

- 不把 botmux daemon 本身搬进 AgentCore。
- 不做飞书侧的 ask 卡片、handoff、workflow（remote-runner 协议本身不支持）。
- 不追求和本机 PTY 方案功能完全一致。远端 Web 终端（`terminal_*` 能力）放到第 7 阶段，作为可选项。

## 2. 总体架构

```
飞书 ─► botmux daemon ─► worker（每个话题一个）
                           └─ RemoteRunnerBackend 拉起子进程
                                └─ provider：botmux-agentcore-runner（Node，本机进程，按会话各起一个）
                                     │ stdin/stdout：botmux.remote-runner v1 的 JSONL 协议
                                     │ SigV4：InvokeAgentRuntime / StopRuntimeSession / DeleteCapacityProviderSession
                                     ▼
              AgentCore Runtime（Instances 计算类型，共用一个 capacity provider）
              ├─ claude_code_agent：Python 服务 + Claude Agent SDK → Claude Code CLI
              │     遥测：OpenInference 自动插桩 + ADOT（span，供评估）
              │           + otelcol 中转进程（CLI 自带的 metrics 和 logs）
              └─ codex_agent：Python 服务 + `codex exec --json` → Codex CLI
                    遥测：自己写的 OpenInference 转换器 + ADOT
                          + otelcol 中转进程
              每个 session：EBS 挂到 /mnt/workspace（代码、CLAUDE_CONFIG_DIR、CODEX_HOME、事件日志）
```

## 3. 关键设计决策（review 重点）

| # | 决策 | 理由 | 被否决的方案 |
|---|---|---|---|
| D1 | 用 remote-runner 后端，botmux 核心零改动 | 协议已经覆盖生命周期、generation 防护、usage、outbound_message 和 session_tool | 改造原生 claude-code 适配器（它重度依赖本地文件系统和读屏，不可行） |
| D2 | 计算类型用 **Instances** | 会话最长 14 天，EBS 在发版后数据保留，支持 x86_64 | microVM（最长 8 小时，session storage 是预览版且每次发版都清空） |
| D3 | 一个话题一个 session（一台 EC2） | 隔离最好，`session.id` 和话题天然一一对应 | 多个话题共用一个 session（话题之间无隔离，评估会话会混在一起） |
| D4 | 容器只对外暴露 `/invocations`，内部按 `op` 分发：**异步执行加轮询拉取事件** | 一轮对话可能超过 1 小时，单次 HTTP 流式调用的最长时长没有查到依据；事件持久化后能断点续拉 | 单次调用流式返回整轮；用交互终端读屏（示例项目的做法，脆弱，并且每个 runtime 最多 10 个 shell） |
| D5 | Claude 侧用 **Python Claude Agent SDK** 驱动 | 有官方 OpenInference 插桩，评估能直接识别 | 直接执行 `claude -p`（没有 span，评估用不上） |
| D6 | Codex 侧用 `codex exec --json` 加自己写的 OpenInference 转换器 | 评估支持列表里没有 Codex，它自带的 trace 是内部 span，识别不了 | Codex 自带的 `[otel] trace_exporter`；`codex app-server`（复杂度高，留到后续） |
| D7 | 模型都走 Bedrock 和执行角色的 IAM | Claude 用 `CLAUDE_CODE_USE_BEDROCK=1`，Codex 用 `model_provider` 的 aws 配置（示例项目已验证），不需要任何 API key | 用 OpenAI API key |
| D8 | provider 用 Node 写，不写其他依赖，只用 `@aws-sdk/client-bedrock-agentcore` | botmux 宿主机本来就有 Node；每个会话一个进程，启动快、占用小 | Python provider（启动慢、内存占用大） |
| D9 | 路由信息放进每个 bot 的 `env`；会话一旦创建，就以 `providerState` 里冻结的值为准 | 改 bot 配置不会把已有会话路由到别的 runtime | 每次都按当前 env 路由 |
| D10 | **分两步回收**：botmux 关闭会话时只调 `StopRuntimeSession`，EBS 保留；会话恢复（rebuild）时用同一个 runtimeSessionId 再次调用，generation 加 1；关闭超过 N 天的会话，由回收任务调 `DeleteCapacityProviderSession` 删除 | botmux 的 `closed` 可以撤销（卡片上有「恢复会话」，对应 resume rebuild，并且要尽量保留 agentThreadId），关闭时就删 EBS 会让恢复后的对话接不上；同时 AgentCore 没有列出 session 的 API，所以必须自己记录并定期回收 | 关闭时立即删除；从不删除 |
| D10a | **（阶段 0 修正）capacity provider 必须设置 `idleInstanceTimeout`（建议 1800s）** | S8 实测：`StopRuntimeSession` 只停容器，EC2 实例继续运行；实例要等 `idleInstanceTimeout` 到期才停止，停止后再恢复时，会开新实例并挂回 EBS（约 96s）。这个参数只能在创建时设置 | 不设置（关闭的会话会一直占着 EC2，最长 14 天） |
| D11 | provider 没有任务时只是一个空闲的 Node 进程，不做任何轮询 | botmux 的空闲挂起只对 tmux、herdr、zellij、zmx 生效，remote-runner 会话只要是 active，本机就一直有一个 worker 加一个 provider 进程 | — |

## 4. 目录结构（计划）

```
botmux-agentcore/
├── PLAN.md                      ← 本文件
├── docs/
│   ├── container-api.md         容器 /invocations 的接口约定（第 1 阶段产出）
│   └── spike-results.md         第 0 阶段的验证记录
├── provider/                    botmux 侧的 provider（Node）
│   ├── bin/botmux-agentcore-runner.mjs
│   ├── src/{protocol,session,agentcore-client,poller,state}.mjs
│   └── test/
├── containers/
│   ├── common/                  公共部分：Python 服务框架、事件日志、/ping 判断、otelcol 配置、entrypoint
│   ├── claude-code/             Dockerfile、app.py（Agent SDK 驱动）
│   └── codex/                   Dockerfile、app.py、codex_otel_mapper.py
├── reaper/                      回收任务：关闭超过 N 天的会话删除 EBS、对账孤儿实例
├── infra/                       CDK：capacity provider、Claude runtime（Codex 第二期）、IAM、日志组、评估配置
└── examples/bots.json.example   两个 bot 的配置示例
```

## 5. 接口约定

### 5.1 容器 `/invocations`（按 `op` 分发，请求和响应都是 JSON）

| op | 请求 | 响应 | 说明 |
|---|---|---|---|
| `hello` | `{botmuxSessionId, expectExisting}` | `{bootId, agentKind, cliVersion, capabilities, workspace}` | `bootId` 是这个容器进程启动时生成的随机值，用来判断有没有换过实例。`workspace` 的取值：`created`（`expectExisting=false`，新写入了标记文件）、`matched`（标记文件存在且 sessionId 一致）、`lost`（`expectExisting=true`，但标记文件不存在或 sessionId 不一致）|
| `start_turn` | `{turnId, prompt, resumeThreadId?, model?, reasoningEffort?, attachments?[], caller?}` | `{accepted:true, bootId}`，或重复提交时返回 `{accepted:false, reason}` | 立即返回，后台执行；同一个 `turnId` 重复提交是幂等的 |
| `poll` | `{turnId, sinceSeq}` | `{bootId, events:[{seq, type, ...}], done}` | 事件类型：`progress`、`tool`、`thread`（带 agentThreadId）、`usage`、`final`、`failure` |
| `cancel_turn` | `{turnId}` | `{cancelled}` | 中断正在执行的一轮（杀掉 SDK 或 CLI 子进程） |
| `status` | — | `{bootId, activeTurnId?, lastThreadId?}` | provider 恢复会话时用 |

- 事件日志写在 `/mnt/workspace/.botmux/turns/<turnId>/events.jsonl`，`seq` 单调递增。
- 有任务在跑时 `/ping` 返回 `HealthyBusy`，用"后台任务计数"加"扫描 `/proc` 看 CLI 进程"两种方式一起判断；`time_of_last_update` 只在状态变化时更新。

### 5.2 provider ↔ botmux 协议映射

| botmux 命令 | provider 的行为 |
|---|---|
| `hello` | 返回 `provider:"agentcore"` 和能力列表（第一期：base 七项，即 start、resume、turn、cancel、detach、reattach、status） |
| `start` | 从 env 读路由信息，生成 `runtimeSessionId = "bmx-" + sessionId` 并补齐到至少 33 个字符；调用容器 `hello`（这一步会触发开机，容器在 EBS 上写入标记文件 `session.json`）；把会话写进本地回收记录；返回 `ready`，状态为 `{generation:1, remoteSessionId, providerState:{runtimeArn, qualifier, capacityProviderId, runtimeSessionId, bootId}}` |
| `resume`（reattach） | 以 `providerState` 为准调用容器 `status`。`bootId` 没变就直接 `ready`；变了说明换过实例，generation 加 1，发 `lineage_changed` |
| `resume`（rebuild） | ① **调用 AgentCore 之前**先查本地回收记录，如果这个 session 已经被删除，直接返回 `failure`（`workspace_expired`），不开机也不计费。② 否则用 `providerState` 里**同一个** `runtimeSessionId` 调用容器的 `hello`，AgentCore 会开一台新实例并挂回原来的 EBS（不管之前是空闲超时、14 天到期还是主动 stop，都走这条路）。③ 容器检查 EBS 上的标记文件 `/mnt/workspace/.botmux/session.json`，文件不存在或 sessionId 对不上，说明拿到的是一块空卷：返回 `failure`（`workspace_lost`），provider 立刻删除这个误建的 session。④ 通过检查后：generation 加 1，`remoteSessionId` 改成 `<runtimeSessionId>#g<generation>`，保留 `agentThreadId`。provider 在 ready 之前失败时，botmux 会回滚，会话回到 `closed`（`session-manager.ts` 的 `resumeSession`） |
| `turn` | 调 `start_turn`，返回 `status: busy`；然后循环调 `poll`，事件映射为 `progress`；`thread` 事件映射为 `lineage_changed` 并写入 agentThreadId；最后发带 `usage` 的 `final`，或 `failure` |
| `cancel`（botmux 关闭会话） | 调 `cancel_turn`，再调 `StopRuntimeSession`（**不删除**），把关闭时间写进回收记录，然后返回 `status: closed` |
| `detach` | 停止轮询，返回 `status: detached`，远端任务继续执行 |
| `reattach` / `status` | 调容器 `status`，返回当前状态 |

## 6. 分阶段任务

### 阶段 0：关键假设验证（需要 AWS 账号，**每次创建资源前都会先征得你的确认**）

| 验证项 | 通过标准 |
|---|---|
| S1 Instances 冷启动 | 记录首次调用、停止后恢复各需要多久，并测"镜像大小"和"有没有 EBS 快照"两个变量 → 用来决定 `handshakeTimeoutMs` 和空闲超时 |
| S2 Instances 上的可观测性 | 一个最小的 Agent SDK 容器在 GenAI 看板里能看到 AGENT 和 TOOL 两类 span，`session.id` 等于 runtimeSessionId |
| S3 评估 | 对 S2 产生的会话跑一次按需评估，能出分 |
| S4 ADOT 和 otelcol 同时运行 | 两条链路互不冲突（端口、runtime 默认注入的 ADOT 环境变量），Coding Agent Insights 能看到数据 |
| S5 Codex 走 Bedrock | `codex exec --json` 用执行角色调 Bedrock 成功，`resume` 能接着上一轮 |
| S6 非 root 用户和权限跳过 | Agent SDK 的 `bypassPermissions` 在非 root 的 `agent` 用户下能用，首次启动没有弹窗 |
| S7 删除会话 | `DeleteCapacityProviderSession` 之后，实例和 EBS 确实都被回收（用 `describe-instances --include-managed-resources` 确认） |
| S8 stop 后恢复 | 同一个 runtimeSessionId 先 `StopRuntimeSession`，再调用：EBS 能挂回来，标记文件还在，Claude 的对话能 resume |
| S9 本机资源占用 | 让大量（比如 20 个）remote-runner 会话同时 active，记录本机的进程数和内存占用，确认 `maxLiveWorkers` 对 remote-runner 生不生效 |
| S10 删除后再调用 | 用一个已经 `DeleteCapacityProviderSession` 的 runtimeSessionId 再调用，确认 AgentCore 是新建一个空卷的 session 还是直接报错。5.2 节里 rebuild 的两层检查都依赖这个结果 |

执行顺序：**第一步**先把 `ap-southeast-1` 的 trace segment 目的地改成 `CloudWatchLogs`（已获同意），再建验证用的资源（VPC、capacity provider、最小 runtime，每一项创建前都会列清单给你确认），然后依次跑 S1–S10。全部做完后**删除验证用的资源**。

产出：`docs/spike-results.md`。**如果任何一项不通过，先回来调整计划，再往下做。**

### 阶段 1：容器接口约定和公共框架

- 写 `docs/container-api.md`，把 5.1 节定成正式约定，包括错误码和幂等规则。
- `containers/common`：
  - Python 服务（基于 `BedrockAgentCoreApp`），按 `op` 分发；
  - 事件日志库（追加写、按 `seq` 读、崩溃后能恢复）；
  - `/ping` 的判断逻辑；
  - entrypoint：先启动 otelcol 并做健康检查，再启动主服务；
  - otelcol 配置（参照示例项目，SigV4 签名后转发到 CloudWatch Logs、EMF 和 OTLP metrics）。
- 单元测试：事件日志、op 分发、幂等。用一个假的驱动，不调真实 CLI。

### 阶段 2：Claude Code 容器

- Dockerfile：以 arm64 为默认；固定 CLI 版本；用非 root 的 `agent` 用户；`DISABLE_AUTOUPDATER=1`；预先写好 `~/.claude.json` 和 `settings.json`（跳过引导和信任目录弹窗）；`CLAUDE_CONFIG_DIR=/mnt/workspace/.claude`。
- `app.py`：用 Agent SDK 的 `query()` 执行一轮，resume 用 `agentThreadId`；把 SDK 的消息流映射成事件；usage 从 result 消息里取。
- 插桩：在依赖里加 `openinference-instrumentation-claude-agent-sdk>=0.1.3` 和 `aws-opentelemetry-distro>=0.18.0`，用 `opentelemetry-instrument` 启动；按 OTEL baggage 设置 `session.id`。
- CLI 自带遥测：`CLAUDE_CODE_ENABLE_TELEMETRY=1`，发到本地 otelcol；`OTEL_RESOURCE_ATTRIBUTES` 里带上 `user.id`（来自 `caller`）。
- 本地测试：`docker run` 加本机凭证，用 curl 跑一遍 `hello`、`start_turn`、`poll`。

### 阶段 3：provider（Node）

- 实现 5.2 节的映射。参照 `botmux/examples/remote-runner/reference-runner.mjs`。
- **协议一致性测试**：直接 import botmux 的 `src/adapters/backend/remote-runner-protocol.ts`，用 `parseRemoteRunnerEventLine` 和 `normalizeRemoteRunnerBackendState` 校验 provider 输出的每一行。
- 用假的 AgentCore client（只在内存里）测试：start、turn、断线续拉、bootId 变化导致 generation 加 1、cancel 和 delete、detach 和 reattach、超时和失败分类（retryable 与否）。
- 附件：读 `turn.content` 里引用的本机附件路径，放进 `start_turn.attachments`（base64，总量上限另定）。

### 阶段 4：Codex 容器（**第二期**，第一期跳过）

- Dockerfile：固定 Codex 版本；`CODEX_HOME=/mnt/workspace/.codex`；启动时生成用户级 `config.toml`，里面写 Bedrock 的 `model_provider` 和 `[otel]` 配置（logs 和 metrics 发到 otelcol，`trace_exporter="none"`）。
- `app.py`：首轮执行 `codex exec --json --sandbox danger-full-access`，后续执行 `codex exec resume <thread_id> --json`；把 JSONL 事件映射成事件。
- `codex_otel_mapper.py`：把 `turn.*` 映射为 AGENT span，把 `command_execution`、`mcp_tool_call`、`file_change` 映射为 TOOL span。scope 设为 `openinference.instrumentation.codex_exec`，并带上 `session.id`。
- 测试：拿一段录下来的真实 `codex exec --json` 输出，对生成的 span 结构做快照测试。

### 阶段 5：基础设施（CDK）

- capacity provider：allowed instance types、VPC 和子网、EBS 卷模板、**`idleInstanceTimeout`（必填，建议 1800s，创建后不能修改）**、`maxLifetime`。
- 两个 runtime：网络从 capacity provider 继承；`lifecycleConfiguration` 先设空闲 30–60 分钟（按 S1 的结果调整）；`UNIFIED_TRACES_DESTINATION_ENABLED=true`。
- IAM：
  - 执行角色：调 Bedrock 模型、写日志和 `logs:PutResourcePolicy`、`PutMetricData`。
  - 每个 bot 一个调用角色：只允许 `InvokeAgentRuntime`（资源同时写 `runtime/<id>` 和 `runtime/<id>/runtime-endpoint/*`）、`StopRuntimeSession`、`DeleteCapacityProviderSession`。
- 一次性的账号设置：开启 Transaction Search；日志组加 KMS 加密、设置保留期。
- 在线评估配置：先选 2–3 个内置评估器，采样率 10%。
- **回收任务（必做，从阶段 7 提上来）**：一个定期执行的小程序（本机定时任务或 EventBridge 加 Lambda，选型在实现时定）。
  - 回收记录：每个 session 一条，内容包括 runtimeSessionId、capacityProviderId、botmux sessionId、状态（active、closed、deleted）、关闭时间、最后活动时间。由 provider 在 start、cancel、resume 时更新，存储位置（本机 SQLite 或 DynamoDB）在实现时定。
  - 规则 1：会话关闭超过 N 天，调 `DeleteCapacityProviderSession`，记录改为 `deleted`。
  - 规则 2（孤儿资源）：用标签 `bedrock-agentcore:capacity-provider-id` 查出还在运行的实例，和回收记录对账。没有记录的实例先告警；是否自动删除待你确认。
  - 规则 3：会话还是 active，但远端实例已经停了，并且超过 M 天没有新消息，先告警（对应用户没有点关闭、群也没有开启空闲自动关闭的情况）。
- 先确认 `@aws/agentcore-cdk` 的 `AgentCoreApplication` 是否支持 Instances，不支持就用 L1 资源。

### 阶段 6：联调

- 写 `examples/bots.json.example`：两个 bot，`cliId` 和 `backendType` 都是 `remote-runner`，`cliPathOverride` 指向 provider，`env` 里写路由信息，加上 `remoteRunner.expectedProvider` 和 `handshakeTimeoutMs`，`displayName` 用来区分两个 bot。
- 只改测试 bot `cli_aa5456cd0238dc03` 的配置；改之前先备份 `~/.botmux/bots.json`。
- 在测试飞书群验证：新话题首轮（冷启动）、多轮接续、长任务（超过 15 分钟）、botmux 重启后恢复、关闭后 stop 但 EBS 保留、关闭后点「恢复会话」能接上对话、超过 N 天被回收后再恢复会明确失败（可以临时把 N 设成很短来测）。
- 可观测性和评估：在 GenAI 看板里能找到对应话题的 trace，在线评估能出分，Coding Agent Insights 能按用户看到用量。
- **这一步需要在 live botmux 上部署配置，执行前会先确认。**

### 阶段 7：增强（可选，按优先级）

1. `outbound_message`：容器里给 Claude 注册一个进程内 MCP 工具 `botmux_send`；事件经 provider 转成协议消息；结果回传给容器，作为工具的返回值。
2. `session_tool`：history、schedule 等。
3. `turn_recovery`：provider 重启后，接着拉取仍在执行的那一轮。
4. 删除 EBS 前归档对话记录：回收任务删除 session 之前，先把 `$CLAUDE_CONFIG_DIR/projects/**/*.jsonl` 归档到 S3。超过 N 天后用户再恢复会话时，新建 session 并把对话记录拷回来，对话能接上；代码工作区需要重新 clone，并在第一轮明确告知用户。
5. `terminal_screen` 和 `terminal_input`：用 `InvokeAgentRuntimeCommandShell` 让 Web 终端能查看远端（参照示例项目的 `_drive_shell`）。
6. GitHub 凭证走 AgentCore Gateway。
7. 第二期：Codex 容器（即阶段 4）。

## 7. 待确认问题

第 1 版的 5 个问题已经答复，结论见第 0 节。下面 6 项在 2026-10-26 **全部按建议值确认**：N=7 天；测试群开启空闲自动关闭，3 天；M=14 天，只告警；孤儿实例第一期只告警；新建 VPC；实例用 `m7g.large`。计划获批，从阶段 0 开始执行。

1. **N：关闭后保留几天再删除 EBS？** 建议 7 天。
2. **群空闲自动关闭**：要不要给测试 bot 所在的群开启？建议开启，3 天。
3. **M：active 但长期没有消息的会话**，多少天后告警？建议 14 天。只告警，不自动删除。
4. **孤儿实例**：回收任务发现没有记录的实例时，是自动删除还是只告警？建议第一期只告警。
5. **VPC**：复用已有的 `vpc-079e657b3666fd8db`（有 NAT 网关），还是为这个项目新建一个？建议新建，便于以后整体清理。
6. **实例规格**：arm64 已确定，型号建议先用 `m7g.large`（2 vCPU、8 GiB 内存），可以吗？

## 8. 风险

| 风险 | 影响 | 应对 |
|---|---|---|
| Instances 冷启动太慢（几分钟级） | 新话题首次回复很慢 | 用 S1 测出来；`handshakeTimeoutMs` 最大只能设 300 秒，超过就改成"先返回 ready，把开机放进第一轮"；用 EBS 快照预热 |
| 一个话题一台 EC2，成本高 | 费用 | 空闲超时设短；之后按需要评估多个话题共用一台 |
| 统一遥测把完整的代码和命令输出写进 CloudWatch | 敏感数据泄露 | KMS 加密、日志保留期、只给少数人读权限；必要时关闭内容采集（代价是评估用不了） |
| OpenInference 的 Claude SDK 插桩库版本还很早（0.1.x） | span 结构可能变化 | 固定版本，S2 和 S3 验证后再升级 |
| remote-runner 下 botmux 有功能损失（ask、发文件、完整 skill） | 用户体验 | 事先告知客户；阶段 7 补上 outbound_message 和 session_tool |
