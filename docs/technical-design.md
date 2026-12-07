# 技术设计：botmux Remote Runner on AgentCore

本文记录两部分实现：

- **Remote Runner provider**：和 botmux 跑在同一台机器上（AWS 上的 botmux 主机，或者本机）的 Node 进程，实现 botmux 的 `remote-runner` 协议，把 botmux 的会话和每一轮对话映射到 AgentCore Runtime。
- **Claude Code 容器**：把 Claude Code 封装成一个 AgentCore Runtime，在 Instances 计算类型上为每个话题提供独立的实例和持久工作区。

架构、使用方式和部署见 [`README.md`](../README.md)。开发过程中的设计决策和对 AgentCore 行为的实测，记在 [`internal/`](internal/) 下（内部记录，部分已过期）。

## 1. 设计约束

| 约束 | 含义 |
|---|---|
| botmux 核心不改 | 只用 remote-runner 协议 v1 已经提供的能力。协议表达不了的（卡片停止按钮、语音、编排命令）就不做 |
| 一个话题一个远端会话 | runtimeSessionId 由 botmux sessionId 确定性生成，同一个话题永远落到同一个 AgentCore 会话、同一块 EBS 卷 |
| provider 不持久化任何东西 | 恢复所需的全部信息都放在 botmux 持久化的 backend state 里。唯一的外部状态是回收记录表（DynamoDB），它同时供回收 Lambda 使用 |
| 无界面运行 CLI | 容器用 Claude Agent SDK 驱动 CLI（stream-json），不在 tmux 里跑交互式 TUI。终端画面由 provider 渲染 |
| 凭证不进容器 | 容器里没有任何代码托管平台或业务系统的凭证。唯一可选的是客户自己模型后端的 key，它只在容器服务进程里，CLI 和它运行的命令都拿不到（3.11）；以后接入的 MCP，凭证放在 Gateway 一侧（3.8） |

## 2. Remote Runner provider

代码在 `provider/`，入口 `bin/botmux-agentcore-runner.mjs`，协议实现在 `src/runner.mjs`。

### 2.1 进程模型

- botmux worker 为每个会话启动一个 provider 子进程。stdin 上一行一个 JSON 命令，stdout 上一行一个 JSON 事件，诊断信息写 stderr。
- 一个 provider 进程只服务一个 botmux 会话；进程退出不影响远端，远端那一轮会继续跑。
- stdin 关闭（worker 退出）时 provider 直接退出，不取消远端工作。

### 2.2 能力协商

`hello` 时 provider 声明自己的能力，botmux 在命令里给出这个 bot 配置的 `requiredCapabilities`：

| 能力 | 说明 |
|---|---|
| `start` `resume` `turn` `cancel` `detach` `reattach` `status` | 基础能力 |
| `outbound_message` `outbound_message_explicit_mention` `outbound_message_final` | 容器内 `botmux send` |
| `session_tool` `session_tool_schedule` `session_tool_schedule_actor` | 容器内 `botmux history / quoted / bots / skill / schedule` |
| `terminal_screen` `terminal_input` `terminal_resize` | 渲染的终端画面、插话、停止 |
| `turn_recovery` | 重启后接回正在执行的一轮 |

botmux 对其中几类事件有"双方都声明"的要求：final 型 outbound、schedule 工具、schedule Actor 只有在 bot 的 `requiredCapabilities` 里也列出时才合法，否则 botmux 判定协议错误并结束会话。所以 provider 记下 `hello` 里的 `requiredCapabilities`（`hostRequired`），对没启用的请求**在本地拒绝**：把拒绝结果直接回给容器里等待的命令，不发给 botmux。

### 2.3 会话标识和 backend state

```
runtimeSessionId = "bmx-" + botmuxSessionId   （非法字符替换为 -，不足 33 个字符补 0）
remoteSessionId  = runtimeSessionId + "/g" + generation
```

provider 每次通过 `ready` / `status` / `final` / `lineage_changed` 上报 state，botmux 负责持久化：

| 字段 | 含义 |
|---|---|
| `generation` | 计算代次，单调递增。容器进程变了（`bootId` 变化）就加一，botmux 用它丢弃旧代次的晚到事件 |
| `agentThreadId` | Claude Code 的会话 ID。每轮以 `resume=<agentThreadId>` 启动 CLI，多轮对话靠它接续 |
| `providerState.runtimeArn` / `qualifier` / `capacityProviderId` / `runtimeSessionId` / `botmuxSessionId` | 远端定位信息。恢复时以 state 里的值为准，不读当前环境变量 |
| `providerState.bootId` | 上次见到的容器进程 ID |
| `providerState.usageTotals` | 累计 token（输入、输出、缓存读、缓存写），用于卡片上的累计值 |
| `providerState.activeTurn` | 正在执行的一轮，见 2.7。一轮结束就删除 |

botmux 不允许 `providerState` 里出现名字含 `token` 或 `secret` 的键，也不存任何凭证。

### 2.4 命令映射

| 协议命令 | provider 的处理 |
|---|---|
| `start` | 回收记录登记 `active`，调用容器 `hello`（`expectExisting=false`）。工作区已属于别的会话时失败（`workspace_conflict`） |
| `resume` | 见 2.6 |
| `turn` | 回 `status: busy`，记录 `activeTurn` 并发 `lineage_changed`，然后提交并轮询，见 2.5 |
| `cancel`（`/close`） | 取消正在执行的一轮（容器 `cancel_turn`），`StopRuntimeSession`，回收记录改为 `closed`。**只停不删**，卷留给"恢复会话" |
| `detach`（daemon 正常停机） | 等当前这一轮收尾，不取消远端工作 |
| `reattach` | 从 detached 回到 ready |
| `status` | 返回当前状态和 state |
| `outbound_message_result` / `session_tool_result` | 用容器 `tool_result` 转交给容器里等待的命令 |
| `terminal_input` / `terminal_resize` | 见 2.8 |

所有对 AgentCore 的调用都带 `runtimeUserId`（取 runtimeSessionId）。AgentCore 只有在调用方传了 `runtimeUserId` 时才给这次调用签发 workload access token，容器拿它去 Identity 取客户模型后端的 key（3.11）。

### 2.5 一轮的执行

1. **附件**：botmux 把飞书附件以 `<attachments><image path="…"/></attachments>` 的形式写进这一轮的内容，路径只在 botmux 宿主机上存在。provider 只读取 botmux 附件目录（`~/.botmux/data/attachments`）里的文件，合计不超过 20 MiB，随 `start_turn` 以 base64 发给容器，并把路径改写成容器里的 `/mnt/workspace/.botmux/attachments/<turnId>/<NN-文件名>`。
2. **提交**：调用容器 `start_turn`。它按 turnId 幂等，传输失败最多重试 3 次（间隔 2、4 秒）；容器明确拒绝（比如 `busy`）则不重试。
3. **轮询**：每秒调用一次 `poll(turnId, sinceSeq)`，按 seq 增量取事件，每次最多 200 条或 1 MiB。传输失败按 4 倍间隔（最多 10 秒）重试，连续失败超过 `AGENTCORE_POLL_GIVE_UP_MS`（默认 5 分钟）就以 `ambiguous` 结束这一轮。
4. **事件映射**：

| 容器事件 | 协议事件 |
|---|---|
| `thread` | 更新 `agentThreadId`，发 `lineage_changed` |
| `progress` / `tool` / `tool_result` | `progress`。工具调用显示为 `⏺ 名称(参数…)`，结果显示第一行 `  └ …`，同时写进终端画面 |
| `outbound` | `outbound_message`（先经过 2.2 的本地检查；final 型每轮最多一次） |
| `session_tool` | `session_tool`（schedule 工具先经过本地检查，必要时带 `controllerOpenId`，见 2.9） |
| `final` | `final`，带 state 和用量 |
| `failure` | `failure`（`failed` / `ambiguous` / `cancelled`） |

5. **用量**：`final` 的 `usage` 包括 `generation`、累计 `tokens`、本轮 `turnTokens`、模型和推理强度，以及 `context`（上下文占用：`usedTokens`、`windowTokens`、`percentUsed`）。`context` 原样取自 CLI 自己的 `/context` 统计，取不到就填 `null`，从不估算。
6. **代次变化**：`poll` 返回的 `bootId` 和上次不同，说明容器进程换了，provider 先发 `lineage_changed`（generation 加一），再转发后续事件。

### 2.6 恢复会话和远端资源消失

`resume` 有两种模式：`reattach`（daemon 或 worker 重启后自动重连，以及 `/close` 路径）和 `rebuild`（用户点"恢复会话"）。

```
查回收记录 ── deleted ──────────────▶ 远端已回收（workspace_expired）
     │
     ▼ 标记 active，调用 hello(expectExisting=true)
     ├─ ResourceNotFoundException ──▶ runtime 已删除（runtime_gone），回收记录标 deleted
     ├─ workspace ≠ matched ────────▶ 挂上来的是一块空盘（workspace_lost）：
     │                                立刻 DeleteCapacityProviderSession，回收记录标 deleted
     └─ matched ──▶ observeBoot（rebuild 时强制 generation 加一）
                    ├─ 有 activeTurn 且是 reattach ──▶ 恢复这一轮（2.7）
                    └─ 否则 ready
```

- **为什么先查回收记录**：用一个已经删除的 runtimeSessionId 调用 AgentCore，不会报错，而是悄悄新建一台实例和一块空卷。只有回收记录知道这个会话是否已被删除。
- **工作区归属标记**：容器第一次 `hello` 时把 botmux sessionId 写进 `/mnt/workspace/.botmux/session.json`。恢复时如果标记不存在或不一致，说明不是原来的卷，provider 绝不把它当成原来的对话。
- **远端已消失时**：
  - `rebuild`：直接失败，提示在话题里发新消息开新会话。
  - `reattach`：进入**墓碑**状态，照常报告 `ready`，这样 botmux 的 `/close` 能完成（不存在远端工作，"已取消"不证自明）；之后每一轮都失败，提示先 `/close` 再发新消息；`cancel` 在墓碑状态下不调用任何远端接口。

### 2.7 turn_recovery

目标是：provider 或 botmux 意外退出（不是正常 detach）后，正在执行的那一轮能接回来。

- **记录**：`turn` 开始时，provider 把 `{turnId, dispatchAttempt, startedAtMs, trustedCaller, lastSeq}` 写进 `providerState.activeTurn` 并发 `lineage_changed`，由 botmux 持久化。`trustedCaller` 只保留 botmux 在 `recoveredTurn` 里接受的三个字段（`requestUserOpenId`、`requestLarkAppId`、`senderType`），从不回写 `botOwner`，那是 botmux 每轮重新核实的。
- **断点**：每转发一条事件更新内存里的 `lastSeq`，每 30 秒或每 50 条事件持久化一次（发 `lineage_changed`）。
- **清除**：`final` 携带的 state 里已经删掉 `activeTurn`；`failure` 之后再发一次 `lineage_changed`；`cancel` 在报告 closed 之前删掉。
- **恢复**：`resume`（reattach）时如果 state 里有 `activeTurn`，provider 在 `ready` 里带上 `recoveredTurn`（`generation` 取当前 state 的代次），然后从 `lastSeq` 继续轮询。三种情况都由容器的 `poll` 统一给出结果：
  - 这一轮还在跑，或停机期间已经跑完：拿到剩余事件和 `final`，结果照常回到飞书；
  - 容器在此期间重启过：`poll` 返回 `instance_restarted`（`ambiguous`）；
  - 这一轮从没到达容器：`poll` 返回 `unknown_turn`，以 `ambiguous` 结束。
- **代价**：上次持久化之后已经转发过的事件会再发一次，卡片上最多重复 50 条进度。

### 2.8 终端画面、插话和停止

远端没有真实终端，provider 自己渲染一块画面（`src/screen.mjs`）：

- **内容**：每轮开头一行 `› <这一轮的内容>`，之后是进度、工具调用（青色）、工具结果（灰色，出错时红色）、插话（黄色）、结束行（`✔` / `✗`）。只保留最近 2000 行。输出里的控制字符会被去掉，模型的输出没法移动光标。
- **布局**：画面行数固定为 `rows`：正文取最后几行，按 `cols` 折行（中日韩等宽字符算两个单元格），然后是一条分隔线和一行输入行。输入行为空时显示提示（"回车插话 / Ctrl+C 停止"，或"本轮已结束，请在飞书里继续"）。
- **发送**：每次发完整画面（`terminal_screen`），不发增量；`sequence` 单调递增，最多每秒 2 次，期间的变化合并到下一次。画面只用于显示，一轮是否结束仍以 `final` / `failure` 为准。
- **`terminal_resize`**：校验 generation 后按新尺寸重绘，并以 `status` 应答。
- **`terminal_input`**：输入是原始字节，provider 自己做行编辑：
  - 可见字符追加到输入行，退格（`0x7f` / `0x08`）删除最后一个字符；
  - 回车：把这一行交给容器 `inject_input`，排进正在进行的这一轮；没有正在进行的一轮时，只在画面上提示；
  - Ctrl+C（`0x03`）或单独的 Esc：调用容器 `interrupt_turn`；
  - 方向键、功能键、粘贴标记等转义序列一律跳过；
  - 不是当前 generation 的输入直接丢掉；每条输入都以 `status` 应答。

### 2.9 容器内 botmux 命令的转发

- **outbound_message**：`botmux send` 的请求原样转发，路由（哪个群、哪个话题）完全由 botmux 根据这一轮决定。`--final` 对应 `responseKind: "final"`：bot 没启用 `outbound_message_final`，或者这一轮已经发过一次，就在本地拒绝。botmux 回执 `delivered` 后，后面的协议 `final` 只用来结束这一轮，正文不会重复投递。
- **session_tool**：bot 没启用 `session_tool_schedule` 时，schedule 工具在本地拒绝。`controllerOpenId`（schedule Actor）只在同时满足以下条件时才带上：bot 启用了 `session_tool_schedule_actor`；这一轮是 bot 发起的（`senderType: bot`）；botmux 在这一轮的 `trustedCaller.botOwner` 里给出了 owner（要求接收方 bot 配了 `botActorOwnerBindings`）。值只来自这个字段，从不取自消息正文或模型参数；botmux 还会再核对这个人能不能操作。

### 2.10 AWS 凭证

provider 用宿主机的默认凭证链（`@aws-sdk/credential-provider-node`）：在 botmux 主机上就是实例角色，在本机就是本机配置的凭证。每份凭证最多缓存 5 分钟（`src/credentials.mjs`）。默认凭证链对没有过期时间的凭证（比如 `aws configure` 写入的临时 key）会永久缓存，用户在终端里刷新凭证后，长时间运行的 provider 仍会一直用过期的那份。

## 3. 容器：Claude Code 和 Codex

### 3.1 镜像

`containers/claude-code/Dockerfile`，arm64，基础镜像 `python:3.12-slim-bookworm`，用多阶段构建：

| 阶段 | 做什么 | 进入最终镜像的部分 |
|---|---|---|
| `fetch` | 下载固定版本、校验过校验和的 otelcol、Maven 3.9、可选的 Gradle 8（构建参数 `WITH_GRADLE`，对应 `botmux:imageWithGradle`），Codex 镜像还有 Codex 二进制 | 解压后的程序本身；curl、压缩包、unzip 都不进去 |
| `jdk` | 从 `eclipse-temurin:8-jdk-jammy` 取 JDK 8（Debian 12 没有 OpenJDK 8 的软件包），删掉 `src.zip`、示例和手册页 | `/opt/java/openjdk` |
| `python` | 两个虚拟环境：服务及其依赖（`/opt/app-venv`），以及 MCP 代理 `mcp-proxy-for-aws`（`/opt/mcp-proxy`，和服务的依赖、ADOT 插桩隔开） | 两个虚拟环境，不含 pip 缓存 |
| 最终镜像 | 只装运行时用的系统包：git、ripgrep、jq、curl、wget、zip/unzip、xz、make、procps、less、openssl、gnupg、shellcheck、sudo、logrotate | — |

基础镜像（`PYTHON_IMAGE`、`JDK_IMAGE`）都取自 ECR Public，避免 CodeBuild 拉 Docker Hub 时被限流。两个 Dockerfile 的工具链部分完全相同，修改时要同步。

| 组成 | 用途 |
|---|---|
| JDK 8、Maven、可选的 Gradle | Java 开发。`MAVEN_OPTS=-Dmaven.repo.local=/mnt/workspace/.m2/repository`，`GRADLE_USER_HOME=/mnt/workspace/.gradle`，依赖缓存在持久卷上。Gradle 选 8.x，因为 Gradle 9 要 Java 17 才能运行。Gradle 默认不装：实测它是最大的一层（压缩后 131 MB，JDK 8 是 51 MB、Maven 是 9 MB），而用 `./gradlew` 的项目会自己下载对应的版本 |
| `otelcol-contrib` | 接收 CLI 自带的 OTLP metrics，签名后发到 CloudWatch |
| `/opt/mcp-proxy` 里的 `mcp-proxy-for-aws` | 以 SigV4 连接 AgentCore Gateway |
| `claude-agent-sdk`（内置 Claude Code CLI）、`bedrock-agentcore`、`openinference-instrumentation-claude-agent-sdk`、`aws-opentelemetry-distro`、`httpx` | 驱动 CLI、AgentCore 入口、trace、模型代理 |
| `/usr/local/bin/botmux`、`mcp-proxy-lenient` | 见 3.6、3.8 |

**有意没装的**：C 编译器（gcc 系列体积大，Java 开发用不到）、数据库客户端、Docker（Testcontainers 这类依赖 Docker 的测试在 AgentCore 实例里跑不了）。需要时加到最终镜像的 `apt-get install` 里。GitHub CLI（gh）也不装：这一版不接 GitHub。

主要环境变量：

| 变量 | 作用 |
|---|---|
| `CLAUDE_CODE_USE_BEDROCK=1` | CLI 调用 Bedrock |
| `CLAUDE_CONFIG_DIR=/mnt/workspace/.claude` | CLI 的配置、对话记录和技能都放在持久卷上 |
| `IS_SANDBOX=1` | 允许以 root 使用 `bypassPermissions`。Instances 上容器里的 root 没有 Linux capabilities，实例本身就是隔离边界 |
| `OTEL_PYTHON_STARLETTE_EXCLUDED_URLS=invocations,ping` | 不为 HTTP 请求生成 span，见 3.9 |
| `OTEL_BAGGAGE_SPAN_ATTRIBUTE_KEYS=user.id,botmux.turn_id` | 让 ADOT 把这两个 baggage 写到每个 span 上 |

启动顺序（`common/entrypoint.sh`）：先启动 otelcol 并等它健康（最多 30 秒，失败只记日志，不阻塞），再以 `opentelemetry-instrument python app.py` 启动服务。

### 3.2 `/invocations` 接口

AgentCore 把每次 `InvokeAgentRuntime` 交给 `app.py` 的入口，`Service.handle` 按 `op` 分发（`common/botmux_container/service.py`）。成功的响应是 `{ok: true, bootId, …}`，失败是 `{ok: false, error: {code, message}}`，provider 把后者当作 `ContainerOpError`，不重试。

错误信息会显示到飞书里，所以只放错误码和通用说明，最多带上异常类名；原始异常、git 或 CLI 的 stderr 只写进运行时日志。容器内 `botmux` 命令收到的 `bridge_error` 也一样。provider 这一侧同理：`ContainerOpError` 的消息已经由容器处理过，原样转发；AWS SDK 或网络错误只把类名发给 botmux，完整错误写进 provider 日志。

| op | 请求 | 响应 / 行为 |
|---|---|---|
| `hello` | `botmuxSessionId`、`expectExisting` | `agentKind`、`cliVersion`、`workspace`（`created` / `matched` / `lost`） |
| `start_turn` | `turnId`、`prompt`、`resumeThreadId?`、`model?`、`reasoningEffort?`、`attachments?`、`caller` | `{accepted, duplicate}`。同一个 turnId 重复提交返回 `duplicate`；已有一轮在跑时返回 `busy` |
| `poll` | `turnId`、`sinceSeq` | `{events, done}`。这一轮没结束、但当前进程里没有对应任务时（容器换过进程），补一条 `instance_restarted` 失败并标记结束 |
| `cancel_turn` | `turnId` | 先尝试干净中断（等 10 秒），不行再取消任务 |
| `status` | — | `activeTurnId`、`lastThreadId` |
| `tool_result` | `turnId`、`operationId`、`result` | 交给容器里等待的 `botmux` 命令 |
| `inject_input` | `turnId`、`text`（最多 8000 字符） | 排进正在进行的这一轮，并在进度里加一行"↳ 用户插话：…"；这一轮已在结束时返回 `not_accepting_input` |
| `interrupt_turn` | `turnId` | `{interrupted}` |

### 3.3 工作区布局

```
/mnt/workspace/                      EBS 卷，按会话持久，跨实例重启
├── project/                         CLI 的工作目录
├── .claude/                         CLAUDE_CONFIG_DIR
│   ├── projects/…/<thread>.jsonl    Claude Code 的对话记录（resume 读它）
│   └── skills/<name>/SKILL.md       从 Registry 同步的技能
└── .botmux/
    ├── session.json                 工作区归属标记（botmuxSessionId）
    ├── thread.json                  最近一次的 agentThreadId
    ├── turns/<turnId>/events.jsonl  每轮的事件日志（seq 从 1 递增）
    ├── turns/<turnId>/done          结束标记
    ├── attachments/<turnId>/        这一轮的飞书附件
    └── registry-skills.json         由同步安装的技能清单
```

`/mnt/workspace` 以外的东西（`/tmp`、系统目录里装的软件包、后台进程）不会跨实例保留。

### 3.4 一轮在容器里怎么跑

- `start_turn` 校验完参数、建好事件日志后立即返回；这一轮在后台的 asyncio 任务里运行。
- 任务运行期间，`app.add_async_task` 让 AgentCore 的 `/ping` 报告 `HealthyBusy`，实例不会在这一轮进行中因空闲被回收。
- 驱动产生的每个事件都追加到事件日志，带递增的 seq。日志在持久卷上，provider 断开多久都能从断点读。
- 服务在内存里记着每个事件在文件里的位置，`poll` 直接从请求的 seq 往后读，不重读整个文件，所以一轮跑一天也不会越拉越慢（3 万条、40 MB 的日志，每次 `poll` 约 0.5 ms）。这个索引每个容器进程只建一次；建的时候顺便截掉崩溃时写了一半的最后一行，免得下一条事件接在它后面一起丢掉。
- 每轮必须以一个 `final` 或 `failure` 收尾：驱动没有发就补一个 `no_final` 失败；被取消补 `cancelled`；驱动抛异常补 `driver_error`。
- 结束时，根 span 和用量 span 由 `on_task_end` 钩子根据这条收尾事件补齐（3.9）。

### 3.5 Claude Code 驱动

`containers/claude-code/claude_driver.py`，基于 Claude Agent SDK 的 `ClaudeSDKClient`。

**每轮一次连接**：`connect` → `query(prompt)` → 读取响应 → 读上下文占用 → `disconnect`。主要选项：

| 选项 | 值 |
|---|---|
| `resume` | 上一轮的 `agentThreadId`，CLI 从卷上的对话记录接上 |
| `permission_mode` | `bypassPermissions` |
| `system_prompt` | `claude_code` 预设，末尾追加一段远程运行说明：最终回复会自动送达飞书；有哪些 `botmux` 子命令可用；`--final` 只在答案需要附图时用；`/mnt/workspace` 以外不持久；装了哪些工具 |
| `setting_sources` | `user`、`project`（加载卷上的技能和仓库里的 CLAUDE.md） |
| `mcp_servers` | `agentcore`：经 `mcp-proxy-lenient` 连到 Gateway（3.8） |
| `env` | `BOTMUX_TURN_ID`（容器内 `botmux` 命令据此找到这一轮）、清空 `PYTHONPATH`（免得 ADOT 插桩 CLI 运行的每个 Python 程序）、CLI 的 OTLP metrics 配置、`OTEL_RESOURCE_ATTRIBUTES` 里的 `user.id`、`CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1` |

每轮开始前先同步 Registry 技能（3.7），有变化时发一条进度 `📚 Registry skills: +名称 -名称`。

**消息到事件**：`init` 系统消息和每个 `ResultMessage` 提供 `thread`；assistant 文本是 `progress`；工具调用是 `tool`（参数截断到 4000 字符）；工具结果是 `tool_result`。

**插话和这一轮什么时候结束**：一轮里插了话，CLI 有两种处理方式：把插话并进正在进行的回复（只出一个 `ResultMessage`），或者答完当前回复后再单独回复一次（再出一个 `ResultMessage`）。驱动靠 CLI 的会话状态帧 `session_state_changed`（`running` / `idle`，"idle" 表示不再欠任何回复）区分：

```
loop:
  读一个响应（receive_response，到 ResultMessage 为止）
  结束条件：这一轮没有插话 / 被中断 / 已见 idle / 这个响应里没有结果
  否则继续读下一个响应；它的第一帧最多等 60 秒，等到 idle 或超时都算结束
```

决定结束时先把这一轮标为"正在结束"，此后的插话和中断都会被拒绝，不会丢进已经断开的连接。用量把这一轮所有 `ResultMessage` 加起来（输入含缓存读写，费用取最后一次）。

**中断**：`interrupt()` 让 CLI 停下当前这一步，这一轮以 `failure`（`interrupted`，`cancelled`）收尾，会话不关闭。

**上下文占用**：结束、断开之前调用 `get_context_usage()`（10 秒超时），把 `totalTokens`、`maxTokens`、`percentage` 作为 `usedTokens`、`windowTokens`、`percentUsed` 放进收尾事件的用量里。失败只记日志，不影响收尾。

### 3.6 工具 socket：容器内的 `botmux` 命令

服务在 `/tmp/botmux-tool.sock`（权限 `600`）上监听，一个连接一个 JSON 请求、一个 JSON 应答（`common/botmux_container/tools.py`）。

- **`botmux` 命令**（`common/bin/botmux`）：`send`（文字或 `--content-file`、最多 4 张图片合计 2 MiB、`--mention` / `--mention-back` / `--no-mention`、`--response-kind progress|auxiliary|final`（`--final` 同 final）；这些参数和 botmux 注入给模型的说明一致。文件、视频、语音、卡片会被明确拒绝，因为 provider 只转发文字和图片）、`history`、`quoted`、`bots list`、`skill …`、`schedule …`。请求带上环境变量里的 `BOTMUX_TURN_ID`，服务把它写成这一轮的 `outbound` / `session_tool` 事件，provider 转发给 botmux，结果经 `tool_result` 回来，命令最多等 180 秒。目标群、话题和权限都由 botmux 决定，命令里没有任何路由参数。

### 3.7 技能同步

`skills.py`：Claude Code 只从固定目录加载技能，通过 Registry MCP 读到的技能只是一段文本。所以每轮开始前，服务列出 Registry 里已审批的 `SKILL` 记录，批量读取，把每条记录的 `SKILL.md` 写到 `$CLAUDE_CONFIG_DIR/skills/<name>/`。只替换或删除自己安装过的技能（清单在 `registry-skills.json`），不覆盖同名的手工技能。Registry 出错不阻塞这一轮。

### 3.8 Gateway 和以后接入的 MCP

- 容器里只有一个 MCP 服务器 `agentcore`：`mcp-proxy-lenient` 用执行角色以 SigV4 连到 Gateway。Gateway 用 IAM 认证，现在只有一个目标：`registry`（Agent Registry 的 MCP，用 Gateway 角色签名）。
- **不接 GitHub**：镜像里没有 gh，也没有 git 凭证 helper，容器里没有任何代码托管平台的凭证。git 仍然装着，可以在本地做版本管理、clone 公开仓库。
- 容器里的 `mcp-proxy-lenient` 是 `mcp-proxy-for-aws` 加一个补丁：在 `list_tools` 结果里去掉每个工具的 `outputSchema`。MCP 服务器可能声明 outputSchema（之前接过的 GitHub MCP 就声明了），但经 Gateway 只返回文本结果；代理内部的 MCP 客户端（mcp 1.30 的 `ClientSession`）会拒绝"声明了 schema 却没有结构化内容"的结果。以后接的 MCP 也靠它兼容。
- 代理以 `PYTHONPATH=""`、`OTEL_SDK_DISABLED=true` 运行，不受服务插桩的影响。

**以后接入飞书和其他 MCP（预留，这一版没有实现）**

Gateway 把所有 MCP 目标聚合成一个 MCP 服务器。新增一个目标后，两种 CLI 从下一轮起就能通过 `agentcore` 看到它的工具，工具名是 `<目标名>___<工具名>`，镜像、驱动和 provider 都不用改。步骤：

1. **把凭证放进 AgentCore Identity**（和 Gateway 同一账号、同一区域）：
   - OAuth：OAuth2 credential provider，这里只能用两腿（`CLIENT_CREDENTIALS`，应用身份）。三腿（`AUTHORIZATION_CODE`）和 token exchange（`TOKEN_EXCHANGE`）要求 Gateway 入站能识别员工，而这里的入站是 AWS_IAM，调用方永远是共享的执行角色，见下面「员工身份」；
   - API key：API key credential provider；
   - MCP 服务器本身在 AWS 上（AgentCore Runtime、API Gateway、Lambda 函数 URL、另一个 Gateway）时，可以直接用 Gateway 角色的 IAM（SigV4）。

   凭证只在 Gateway 一侧使用，不进容器，agent 拿不到。
2. **在 `infra/cdk/lib/stack.mjs` 里加一个 `CfnGatewayTarget`**，照着 `RegistryTarget` 写：`targetConfiguration.mcp.mcpServer.endpoint` 填 MCP 服务器地址，`credentialProviderConfigurations` 填第 1 步的凭证；目标名就是工具名的前缀。
3. **给 `GatewayRole` 加权限**：用 CloudFormation 创建的目标不会自动给 Gateway 角色加权限。OAuth 要 `bedrock-agentcore:GetWorkloadAccessToken`、`GetResourceOauth2Token`；API key 要 `GetWorkloadAccessToken`、`GetResourceApiKey`；两种都还要对应 secret 的 `secretsmanager:GetSecretValue`。资源范围按 AgentCore 文档"Set up outbound authorization"里的写法，限定到这个 Gateway 的 workload identity 和这一个凭证。
4. **部署**。目标默认的 listing mode（`DEFAULT`）在创建时同步一次工具列表；MCP 服务器的工具变了，要调用 `SynchronizeGatewayTargets` 重新同步。
5. **在远程运行说明里加一句**（两个驱动的 `REMOTE_DELIVERY_NOTE`）：新工具的名字前缀和用途，模型才知道什么时候用它。这一步要重建镜像。

**先定权限边界**：一个目标对所有话题、所有员工都可见，执行角色的 `InvokeGateway` 不区分员工。用应用身份（两腿 OAuth、API key、IAM）时，agent 能做的就是这个应用能做的事，任何员工都能借 agent 用到，包括员工本人没有权限的数据。飞书的接法（用应用身份还是员工身份、开放哪些 API）还没定，所以这一版不实现。

**飞书的应用身份**：飞书的 tenant_access_token 不是标准的 client credentials 流程，2 小时过期（未验证能否直接做 `CLIENT_CREDENTIALS` 或 API key 目标）。更稳妥的做法是把飞书 MCP 部署成 AgentCore Runtime 上的 MCP 服务器，由它自己用 App Secret 换 token，Gateway 目标用 IAM（SigV4）。要单独建一个权限最小的飞书应用，不能复用 botmux 机器人的应用，否则拿到它的 token 就能绕开 botmux 往任何群发消息。

**员工身份（按员工本人的飞书权限访问）**：在现在的架构里，Gateway 的三腿 OAuth 走不通：
- Gateway 入站是 AWS_IAM，看不到是哪个员工，token vault 无法按员工分开存。换成 JWT 入站需要自建签发方（比如 provider 每轮为本轮请求人签一个短期 JWT）、换掉容器里的 MCP 客户端，并为飞书单独建一个 JWT Gateway（Registry 还要走 IAM）。
- 三腿 OAuth 需要一个浏览器能访问的回调页，由它调用 `CompleteResourceTokenAuth` 完成 session binding（10 分钟内有效）。botmux 主机没有入站端点。
- 三腿 OAuth 的目标不能用 `DYNAMIC` listing；`DEFAULT` 下创建目标时要管理员先完成一次授权（`CREATE_PENDING_AUTH`）。用 CDK 部署时要用 `mcpToolSchema` 预先给出工具列表（之后不能再 Synchronize）；CloudFormation 遇到 `CREATE_PENDING_AUTH` 会怎样，文档没有写。

不改 botmux 核心、可行的做法是**由 provider 自己做飞书的设备码授权**（botmux 本机后端也用这种方式）：provider 申请设备码，经 `outbound_message` 把授权链接发到话题并 @ 请求人；拿到 token 后用 user_info 核对授权人就是本轮的 `requestUserUnionId`；加密保存并负责刷新；每轮只把本轮请求人的短期 token 随 `start_turn` 交给容器。代价是 token 进了容器，模型能看到，上一轮员工的 token 在过期前仍然有效。这条路要改 provider、容器（飞书工具、每轮注入和清除 token、远程运行说明）和 CDK（飞书应用 secret、token 存储和 KMS）。

### 3.9 可观测性的实现

**一轮一个 trace**（`common/botmux_container/turn_trace.py`）：

- provider 每秒调用一次 `poll`。如果每个 HTTP 请求都生成一个 server span，一个会话会被拆成成百上千个只有一个请求的 trace。所以关掉 `/invocations` 和 `/ping` 的 Starlette 埋点。
- 这一轮的任务开始时（`on_task_start`），在一个**全新的** context 里开根 span `botmux.turn`（SERVER），并把 `session.id`（runtimeSessionId）、`user.id`、`botmux.turn_id` 放进 baggage。之后技能同步的 AWS 调用、OpenInference 的 AGENT span 和 TOOL span 都是它的子 span。
- 结束时（`on_task_end`）写 `botmux.turn.status`；失败时标 ERROR，并写 `error.type`。
- 模型代理从 Identity 取 key 的调用不属于任何一轮的 trace，在 `untraced()` 里执行（设置 OpenTelemetry 的 suppress-instrumentation 标记），不生成单个调用组成的 trace。

**控制台汇总视图的 token**：GenAI Observability 的 Sessions 页、Agent 概览页和 trace 顶部的合计，只统计 `kind = CLIENT` 且带 `gen_ai.request.model` 的 span（它预期每次模型调用一个 CLIENT span）。Claude Code 在 CLI 子进程里调用模型，Python 这边看不到逐次调用，OpenInference 的 AGENT span 又是 INTERNAL。所以每轮结束时补一个 CLIENT span `chat <模型>`：

- 时间范围和根 span 一致，字段有 `gen_ai.operation.name=chat`、`gen_ai.request.model`、`gen_ai.usage.input_tokens`（含缓存，符合 OpenTelemetry GenAI 语义）、`gen_ai.usage.output_tokens`、`gen_ai.usage.cache_read.input_tokens`、`gen_ai.usage.cache_write.input_tokens`、`botmux.usage.aggregated=true`，以及 `session.id`、`user.id`、`botmux.turn_id`。
- 只写这一轮的值，不写会话累计值；AGENT span 不被汇总，所以不会重复计算。
- 收尾事件没有用量时不补这个 span。

**CLI 自带的 metrics**：CLI 的 OTLP metrics 只发往容器内的 otelcol（`127.0.0.1:4318`），日志事件和 trace 导出都关掉。otelcol 用执行角色签名，同时写 EMF（命名空间 `botmux-agentcore/CodingAgents`）和 CloudWatch 的 OTLP metrics 端点（Coding Agent Insights）。邮箱形状的 `user.id` 会被复制成 `user.email`。

### 3.10 Codex 驱动

`containers/codex/codex_driver.py`。镜像（`containers/codex/Dockerfile`）和 Claude Code 的结构相同：一样的容器服务、otelcol、MCP 代理和 `botmux` 命令。区别有三点：CLI 换成固定版本、校验过 sha256 的 Codex 二进制（官方 musl 静态构建）；还要装配套程序 `codex-code-mode-host`，因为 `gpt-6.1-terra` 这类模型会让 Codex 用 "code mode" 工具，没有它，每次工具调用都会以 `failed to spawn code-mode host` 失败，构建时会检查它是否存在；以及 `CODEX_HOME=/mnt/workspace/.codex`。

**每轮一个进程**：第一轮运行 `codex exec --json`，之后每轮运行 `codex exec resume <thread_id>`。提示词从 stdin 传入，所以不受命令行参数长度的限制。固定参数：
- `--dangerously-bypass-approvals-and-sandbox`：无人值守运行，实例本身就是隔离边界；
- `--skip-git-repo-check`；
- `-C /mnt/workspace/project`。

**配置**：每轮开始前重写 `CODEX_HOME/config.toml`：

| 配置项 | 值 |
|---|---|
| 模型 | 默认 `model_provider = "amazon-bedrock"`。Codex 内置这个 provider，用默认凭证链做 SigV4 签名，调用 `bedrock-mantle.<codexModelRegion>.api.aws` 上的 OpenAI Responses 接口。执行角色需要 `bedrock-mantle:CreateInference` 等权限，它和 `bedrock:InvokeModel` 是两套不同的权限 |
| 远程运行说明 | `developer_instructions`，内容和 Claude Code 的相同。不写进仓库里的 `AGENTS.md` |
| MCP | `[mcp_servers.agentcore]` 指向 `mcp-proxy-lenient`。Codex 只给 MCP 子进程传一个很小的固定环境（HOME、PATH 等），所以要用 `env_vars` 按名字转发 AWS 的凭证和区域变量，否则代理没法签名、启动失败。值不写进配置文件 |
| 遥测 | `[otel]` 只导出 metrics，发往容器内的 otelcol；日志事件和 trace 都关闭 |

**事件映射**：

| Codex 事件 | 容器事件 |
|---|---|
| `thread.started` | `thread`，也就是 `agentThreadId` |
| `item.completed` 中的 `agent_message` | `progress`；最后一条作为 `final` 的正文 |
| `item.started` / `item.completed` 中的 `command_execution`、`mcp_tool_call`、`file_change`、`web_search` | `tool` / `tool_result`，工具名分别是 `shell`、`mcp__<server>__<tool>`、`apply_patch`、`web_search` |
| `turn.completed` | 用量（见下） |
| `turn.failed` / 进程异常退出 | `failure` |
| `reasoning`、`todo_list`、警告 | 不显示 |

**用量**：`turn.completed` 里的 `usage` 是整个会话的累计值，不是这一轮的值。实测第三轮的输入 45936 = 第二轮的 34389 + 11547。所以驱动把每个会话上一轮的累计值记在 `.botmux/codex-usage.json` 里，用相减的差值作为这一轮的用量：
- `input_tokens` 包含缓存的部分；
- `cached_input_tokens` 对应缓存读，`cache_write_input_tokens` 对应缓存写；
- 累计值变小了，说明是新会话，就直接用当前值。

Codex 不报告上下文窗口的占用，所以不填 `context`。

**中断**：发 SIGINT。Codex 收到后直接退出，不发 `turn.completed` 也不发 `turn.failed`，所以由驱动发 `failure`（`cancelled`）收尾。`codex exec` 不支持一轮进行中再塞消息，所以驱动没有实现 `inject`，Web 终端里回车插话会提示没送达。

**trace**：Codex 没有 OpenInference 插桩，驱动自己生成 span：一个 AGENT span（`Codex.exec`）包住整轮，每个工具调用一个 TOOL span，都挂在 `botmux.turn` 下面。控制台汇总用的 CLIENT span 照常由 `turn_trace.py` 根据收尾事件的用量补上。

**日志**：Codex 的 stderr 逐行以 `[codex]` 开头写进容器日志，同时保留最后 20 行，用在失败信息里。

**microVM 上不能用**（2026-12-07 实测）：Codex 把会话索引存在 `CODEX_HOME` 下的 SQLite 数据库 `state_5.sqlite` 里，`codex exec resume` 要靠它找到上一轮。microVM 的会话存储在 VM 里是 NFSv4.0 挂载（`127.0.0.1:/export`，`local_lock=none`），SQLite 用不了文件锁：数据库文件一直是 0 字节，直接用 SQLite 也报 `database is locked`。所以每个话题的第一轮正常，从第二轮起 resume 失败（`thread/resume failed: list_turns is not supported yet`）。EC2 runtime 的工作区是 EBS 卷，没有这个问题。

可行的改法（没有实现）：microVM 上设置 `CODEX_SQLITE_HOME` 把数据库放到本地磁盘（比如 `/tmp/botmux-sqlite`）；每轮开始前，本地没有数据库时从 `/mnt/workspace/.botmux/codex-sqlite/` 复制回来；每轮结束后（包括被中断、被取消），先用 `sqlite3` 打开本地数据库，回滚未完成的事务、执行 `PRAGMA wal_checkpoint(TRUNCATE)`，再写临时文件、改名覆盖，保存回会话存储。另一种办法是给 microVM runtime 挂 EFS（支持完整的文件锁）。

### 3.11 客户自己的模型后端（模型代理）

默认两种 CLI 都用执行角色调用 Bedrock。配置了 `botmux:<agent>ModelBackend` 后，runtime 会多出几个环境变量：`BOTMUX_MODEL_BACKEND_URL`、`_KIND`、`_CREDENTIAL`（Identity 里 API key 凭证的名字），以及可选的 `_AUTH_HEADER`、`_AUTH_PREFIX`。容器服务据此在 `127.0.0.1:8765` 启动一个代理（`common/botmux_container/model_proxy.py`）：

```
CLI ──(占位 key)──▶ 127.0.0.1:8765 代理 ──(真实 key)──▶ 客户后端
                         ▲
                服务进程从 AgentCore Identity 取 key（最多缓存 5 分钟；后端返回 401/403 时清空缓存）
```

- **CLI 那一侧**：
  - Claude Code 设置 `ANTHROPIC_BASE_URL`、占位的 `ANTHROPIC_API_KEY`，以及 `CLAUDE_CODE_USE_BEDROCK=0`；
  - Codex 写一个 `model_provider = "botmux-backend"`（`wire_api = "responses"`，`env_key` 指向占位 key）。Codex 0.166 已经不再支持 `wire_api = "chat"`。
- **透明转发**：请求的方法、路径、查询参数、请求体和所有请求头（包括 `anthropic-beta`、`anthropic-version`、`openai-beta`）都原样转发，响应（包括 SSE 流）按原始字节回传，不做解码。代理只做三件事：
  - 去掉 CLI 发来的凭证头（`authorization`、`x-api-key`、`api-key`），换成真实 key；
  - 去掉逐跳头（hop-by-hop headers）；
  - 改写 `Host`。

  所以 CLI 升级、新增 beta 头都不需要改代理。
- **不抢信号**：代理是服务进程里的第二个 uvicorn 服务器，关掉了它的 `capture_signals`，SIGTERM 仍由 AgentCore 应用自己处理。
- **安全边界**：key 不出现在 CDK 配置、CloudFormation 模板、runtime 环境变量、磁盘和 CLI 的环境里。模型运行的命令可以通过这个本地代理调用后端，但拿不到 key，用量要靠后端自己限额。
- **部署时校验**：类型不匹配时部署直接报错（Claude Code 必须是 `anthropic`，Codex 必须是 `openai-responses`）。驱动启动时也会再检查一次。


**运维要点**：
- agent 运行的命令拿不到 key，但能通过本地代理调用后端，所以要在后端设置限额。后端在公网上时，最好再用 PrivateLink 或 VPC 对等连接限制访问来源。
- 环境变量和 Codex 的配置在会话启动时确定：改了后端配置，只有新会话生效。删掉某个后端的 Identity 凭证后，还在用它的旧会话会因为取不到 key 而失败，需要 `/close`。

**验证一个会话走的是哪个后端**：让 agent 运行下面的命令，不要问模型（它只能按模型名猜）。

| CLI | 命令 | 走自己的后端时会看到 |
|---|---|---|
| Claude Code | `env \| grep -E "ANTHROPIC_BASE_URL\|ANTHROPIC_API_KEY\|CLAUDE_CODE_USE_BEDROCK\|BOTMUX_MODEL_BACKEND"` | `ANTHROPIC_BASE_URL=http://127.0.0.1:8765`、`ANTHROPIC_API_KEY=botmux-model-proxy`、`CLAUDE_CODE_USE_BEDROCK=0`、`BOTMUX_MODEL_BACKEND_URL=<你的后端>` |
| Codex | `grep -E '^model\|base_url\|env_key' $CODEX_HOME/config.toml; env \| grep BOTMUX_MODEL` | `model_provider = "botmux-backend"`、`base_url = "http://127.0.0.1:8765"`、`BOTMUX_MODEL_BACKEND_URL=<你的后端>` |

**实测**（2026-11-02）：接一个同时提供 Anthropic Messages 和 OpenAI Responses 接口的外部网关，Claude Code 和 Codex 都能正常对话、执行命令、上报用量；真实 key 不在 runtime 环境变量、CloudFormation 模板和 `cdk.out` 里，agent 只看得到占位 key（端到端测试的 `keycheck` 场景）。
## 4. 基础设施

一个 CDK 栈 `BotmuxAgentCore`（`infra/cdk/lib/stack.mjs`）。栈名可以用 `botmux:stackName` 修改。

- **资源命名**：所有固定的物理资源名都由 `resourceNames(botmux:namePrefix)` 拼出来，默认前缀是 `botmux`。默认前缀生成的名字和最早部署时完全一致。包括 runtime 和 capacity provider、Gateway、Registry、日志组、ECR 仓库、实例角色和实例配置文件，以及 Reaper 的指标命名空间。这样同一账号和区域里可以用不同的前缀部署多套而不冲突。前缀限制为 1–6 个小写字母或数字，因为实例角色名必须以 AWS 规定的前缀开头，而 IAM 名字最长 64 个字符。
- **每个 agent 一组资源**：镜像、metrics 日志组、capacity provider、runtime 和运行时日志组都由 `agentRuntime()` 生成，Claude Code 和 Codex 各调用一次，只传入不同的部分。调用时显式传入最早部署时的构造 ID，所以 CloudFormation 的逻辑 ID 不变，已有资源不会被替换。重构时对比过默认配置下生成的模板：逻辑 ID 完全一致，capacity provider、runtime、Registry、Gateway 和各个角色的属性逐字节相同。


| 部分 | 实现要点 |
|---|---|
| 网络 | 新 VPC（2 个可用区、1 个 NAT、S3 网关端点），安全组只允许出站 |
| 镜像 | `@aws/agentcore-cdk` 的构建组件：`containers/` 打包为 S3 资产 → 自定义资源触发 CodeBuild（ARM64、SMALL、Docker 层缓存）→ 推到 KMS 加密的 ECR 仓库 `botmux/claude-code`。tag 是源码哈希，触发的 Lambda 最多等 14 分钟 |
| 计算 | capacity provider（`LINUX_ARM64`、实例规格、`idleInstanceTimeout`、每个会话一块 gp3 加密卷）+ runtime（会话空闲超时、卷挂到 `/mnt/workspace`、环境变量）。capacity provider 的计算配置只能在创建时设置 |
| 执行角色 | 拉镜像、写运行时日志和 span、PutMetricData、调用 Bedrock、workload identity、InvokeGateway、读 Registry 技能（`ListDiscoverableRegistryRecords`、`GetDiscoverableRegistryRecord`）；配置了客户模型后端时，再加读它的 key（见下面「客户模型后端」一行） |
| Gateway 角色 | 调用 Registry MCP |
| 日志 | 运行时日志组和 CLI metrics 日志组用同一把 KMS 密钥，统一设置保留期；运行时日志组可能已由 AgentCore 创建，所以用自定义资源"不存在才创建" |
| 回收 | DynamoDB 回收记录表（按 runtimeSessionId，开启 PITR，删除栈时保留）+ 每小时运行的 Lambda + 三个告警 |
| Codex（可选，`botmux:codexEnabled`） | 自己的镜像（ECR `botmux/codex`）、capacity provider（`botmux_codex_cp`）和 runtime（`botmux_codex`）；共用 VPC、执行角色、Gateway、Registry、Identity、回收记录表和回收 Lambda。镜像源码各自排除另一个 CLI 的目录，所以改一个不会让另一个重建。执行角色多了 `bedrock-mantle:*Inference` 等权限 |
| 客户模型后端（可选） | 执行角色只能对配置的凭证执行 `GetResourceApiKey`，只能读对应的 secret |
| provider 权限 | 托管策略和可 assume 的角色：调用所有 runtime、`StopRuntimeSession`、删除所有 capacity provider 下的会话、读写回收记录表 |
| microVM runtime（可选，`botmux:microvmAgents`） | 每个列出的 CLI 再加一个 runtime `<名字>_mvm`：同一个镜像和环境变量，`platformVersion: V2`，VPC 模式（同一组私有子网和安全组），会话存储挂到 `/mnt/workspace`，空闲超时和最长寿命不超过 8 小时。没有 capacity provider，所以 bot 不设 `AGENTCORE_CAPACITY_PROVIDER_ID`：provider 关闭丢失的工作区时用 `StopRuntimeSession` 代替 `DeleteCapacityProviderSession`，回收 Lambda 对这些记录只改回收记录表。只新增资源，不改现有的 EC2 runtime |
| botmux 主机（可选，`botmux:hostEnabled`） | 见下文 |

**botmux 主机**（`BotmuxAgentCoreStack.botmuxHost`）：在 AWS 上跑 botmux 和 provider，调用链变成"飞书 ⇄ botmux（EC2）⇄ provider ⇄ AgentCore"。

- **网络**：放在私有子网，没有公网 IP，安全组没有入站规则。botmux 用出站长连接接飞书，provider 出站调用 AgentCore，都不需要入站。人只能通过 SSM Session Manager 登录，Dashboard 和 Web 终端用 SSM 端口转发访问。
- **权限**：实例角色 = `AmazonSSMManagedInstanceCore` + provider 托管策略 + 中转桶只读。provider 的默认凭证链直接用实例角色，主机上不放任何 AWS 密钥。
- **user data 保持最小、不变**：只写 `/opt/botmux-agentcore/env`（中转桶、区域、栈名、botmux 版本），然后从中转桶下载 `host/bootstrap.sh` 并运行。安装逻辑都在仓库的 `host/` 目录里。改这些脚本不会改 user data；改 user data 会让下一次部署把主机停机再启动。
- **`host/bootstrap.sh`**（首次启动，root）：
  1. 安装 git、jq、CJK 字体（卡片截图用；找不到包时只告警），以及固定版本、校验过 sha256 的 Node（provider 要用；botmux 本身是自包含二进制，不依赖 Node）；
  2. 运行 `update.sh` 安装 provider 和主机脚本；
  3. 以 `ec2-user` 运行 botmux 官方安装脚本，装本项目测试过的版本（`TESTED_BOTMUX_VERSION`，现在是 `v3.56.0`）；`botmux:botmuxVersion` 可以改成别的 tag 或 `latest`。版本默认值写在 `bootstrap.sh` 而不是 user data 里，所以升级测试版本不会让已有主机停机重启；
  4. `loginctl enable-linger ec2-user`，让 botmux 的用户级服务在没有登录会话时也能运行；
  5. 把 `/opt/botmux-agentcore/bin` 加进 `ec2-user` 的 PATH。
- **`host/update.sh`**（ec2-user）：从中转桶同步 `host/` 和 `provider/`，补上执行权限（S3 不保存文件权限，而 botmux 直接执行 provider 入口），然后 `npm ci --omit=dev`。
- **`host/configure-bot.sh --agent claude|codex`**（ec2-user，在 `botmux setup` 之后；`--agent` 必填，决定读哪个 runtime 的部署输出、写哪个启动命令 `claude-remote` / `codex-remote`）：从 CloudFormation 读本栈的 runtime ARN、capacity provider ID 和 `LedgerTable`（主机角色只对本栈有 `cloudformation:DescribeStacks`），选出要接的 bot（`cliId` 为 `remote-runner` 的，或唯一的那个，或 `--app-id`），备份后用 `jq` 写入 `backendType`、`cliPathOverride`、`remoteRunner`、`env`，保留其他字段和手工加的 env，最后启动或重启 botmux。每次运行都重新读部署输出，所以 runtime 被替换后再运行一次就会更新。测试在 `host/test/test-configure-bot.sh`（用桩替换 aws、botmux、id）。
- **发布**：两个 `BucketDeployment` 在每次部署时，把执行部署的那份本地代码里的 `provider/`（不含 `node_modules` 和测试）和 `host/`（不含测试）同步到中转桶。实例在两者都完成后才创建，所以首次启动时文件一定已经在桶里。主机不会自动更新，部署后在主机上运行 `update.sh`。
- **中转桶的 `uploads/`**：给用户上传文件用（自己构建的 botmux、配置文件），7 天后自动删除。SSM 会话不支持 scp，所以文件走这个桶中转。
- **不被误替换**：botmux 的状态（`~/.botmux` 下的 `bots.json`、会话数据库、日志）在根卷上，实例被替换就全丢了。所以 AMI 固定在 `cdk.context.json` 里（`cachedInContext`），不会因为 Amazon Linux 发了新版本而替换实例；实例开启了终止保护；user data 的变化不会触发替换。

**回收 Lambda**（`reaper/src/reaper.mjs`）：

1. `closed` 超过保留期：先做条件更新，把记录从 `closed` 改成 `deleting`（要求 `closedAt` 没变，这样同时发生的"恢复会话"会赢），再 `DeleteCapacityProviderSession`，最后标 `deleted`。删除失败就把记录退回 `closed`。
2. `active` 但超过 `staleDays` 没有消息：只告警。
3. 带本 capacity provider 标签、但回收记录里没有（或已标 deleted）的托管实例和卷：只告警（孤儿）。查询时必须带 `IncludeManagedResources`，否则看不到这些资源。

每次运行输出一行 EMF，指标在 `botmux-agentcore/Reaper`。

## 5. 和原生 botmux 的功能差异

原生是指 botmux 和 CLI 跑在同一台机器上（pty、tmux 等本机后端）。下面是 AgentCore 远端运行时的差异，依据是 botmux 源码和本仓库的实现。

| 能力 | 原生（同机） | AgentCore 远端 | 原因 / 说明 |
|---|---|---|---|
| 支持的 CLI | 20 多种适配器 | Claude Code 和 Codex | 其他 CLI 见 `extending.md` |
| 隔离 | 所有会话共用一台机器和一套文件系统 | 每个话题一台 EC2 和一块 EBS 卷 | 话题之间互不影响，实例是隔离边界 |
| 启动延迟 | 秒级 | 新话题，以及空闲停机后的第一条消息，大约 55–100 秒 | 要开一台 EC2 并挂卷 |
| 流式卡片 | 进度、终端截图原样回传 | 进度、工具调用和结果、token 用量、上下文占用都有；截图是 provider 渲染的画面 | 远端是无界面模式，没有真实终端 |
| Web 终端 | 可写的真终端，完整 TUI（菜单、快捷键、`/` 命令） | 只读画面，加两种操作：回车插话、Ctrl+C / Esc 停止当前这一步。一轮结束后不能在终端里开下一轮 | 一轮只能由 botmux 发起；完整 TUI 要在 tmux 里跑交互式 CLI，和 SDK 驱动的方式冲突 |
| 卡片上的停止按钮（轮内打断） | 支持 | 不支持 | botmux 对 remote-runner 的轮内打断固定返回 unsupported，协议里没有"只停这一轮"的命令。只能用 Web 终端里的 Ctrl+C / Esc |
| `/adopt` 接管本机终端里的会话 | 支持 | 不适用 | 远端的 CLI 由 provider 启动，不存在"别人启动、要被接管"的进程 |
| `/relay` 换群 | 支持 | 应该可用，未实测 | relay 走 detach / reattach，和后端无关；runtimeSessionId 不随群变化。只能在空闲时进行 |
| 零注入模式 | 支持 | 不可用 | botmux 只允许本机后端开零注入，remote-runner bot 配 `promptInjection: none` 会被拒绝 |
| 多话题编排：当编排者 | 支持 | 不支持 | 需要 `botmux dispatch` / `report` / `observe` 和飞书任务，remote-runner 的 session_tool 白名单里没有，容器里也没有飞书凭证 |
| 多话题编排：当子 bot | 支持，完成后自动回报 | 能接活、能回复，但不能标记飞书任务完成，也不能用 `report` 回报编排者 | 同上；零注入的自动回报也用不了 |
| 定时任务 | 支持 | 支持。由 bot 发起的那一轮要替 owner 管理定时任务，需要 bot 配置 `botActorOwnerBindings` | schedule Actor 只认 botmux 核实过的 owner |
| 发消息 | 文字、图片、文件、语音、ask 卡片 | 文字和图片（最多 4 张，合计 2 MiB）；带图的最终回复用 `--final` | outbound_message 协议只支持文字和图片 |
| 语音总结（TTS） | 支持 | 不支持 | 🔊 按钮让模型调用 `botmux send --voice`，协议不允许发语音 |
| 代码和凭证 | 本机代码库、git worktree、本机所有凭证 | 只有卷上的文件；容器里没有 GitHub 等代码托管平台的凭证；没有 worktree | 本机的凭证不进容器；这一版不接 GitHub |
| MCP 和技能 | 本机 CLI 的全部配置 | Gateway 上的 Registry 目标（以后的飞书等 MCP 也挂在 Gateway 上，见 3.8），以及从 Registry 同步的技能；本机的 MCP 和技能用不了 | 远端只看得到卷上和 Gateway 上的东西 |
| Oncall 排查 | 在绑定的项目目录里，能访问本机和内网 | 只有卷上的文件；容器只能出公网，碰不到本机和内网 | 要查线上数据，得在 Gateway 上挂对应的 MCP，或者打通网络 |
| 权限模式 | 按 CLI 配置，可以弹出权限确认 | 固定 `bypassPermissions`，不弹确认 | 无人值守运行，实例本身就是隔离边界 |
| 重启时正在执行的一轮 | 本机后端常驻，进程不随 daemon 退出 | `turn_recovery`：从断点继续拉取结果；最多重复 50 条进度 | 见 2.7 |
| 对话和工作区的保留 | 一直在本机磁盘上 | 在话题的卷上；`/close` 满 7 天后卷被删除，之后无法恢复 | 回收 Lambda 释放卷，控制成本 |
| 可观测性 | 本机日志 | 每轮一个 trace（含 token），GenAI Observability 的会话、agent 汇总，Coding Agent Insights 按用户统计 | 见 3.9 |

## 6. AgentCore 的行为约束（实现依赖的事实）

| 事实 | 影响 |
|---|---|
| 用已删除的 runtimeSessionId 调用会悄悄新建实例和空卷 | 恢复前必须先查回收记录；容器用归属标记做第二道检查 |
| `StopRuntimeSession` 只重启容器，实例和卷还在 | `/close` 只停不删；实例靠 `idleInstanceTimeout` 停止，卷靠回收 Lambda 删除 |
| `DeleteCapacityProviderSession` 删除实例和卷 | 唯一真正释放卷的操作 |
| capacity provider 的计算配置只能在创建时设置 | 改实例规格、卷大小、实例空闲超时会替换 capacity provider，删除所有会话和卷 |
| 实例和卷是 EC2 托管资源，默认看不到 | 查询必须带 `IncludeManagedResources`（CLI 为 `--include-managed-resources`） |
| 只有调用时传了 `runtimeUserId`，才会签发 workload access token | provider 每次调用都传；容器取 Identity 凭证依赖它 |
| `BatchGetDiscoverableRegistryRecord` 没有单独的 IAM 操作，按每条记录检查 `GetDiscoverableRegistryRecord` | 执行角色要对 `registry/<id>/record/*` 授权 |
| Registry 的更新接口要求每个字段都包成 `{"optionalValue": …}` | `publish_skill.py` 原地更新记录时逐层包装 |
