# 扩展：把其他 CLI 接成远端运行

本仓库已经把 **Claude Code** 和 **Codex** 封装成了 AgentCore Runtime。Codex 就是按本文的方法接进来的。本文说明再接入一种编码 CLI（比如 OpenCode）时：
- 整套方案里哪些部分能原样复用，哪些要新写或修改；
- 每种 CLI 要回答的 7 个问题；
- 按什么顺序做。

实现细节见 [`technical-design.md`](technical-design.md)：Claude Code 驱动在 §3.5，Codex 驱动在 §3.10，模型代理在 §3.11。

> **Codex 那一列是实测过的**（codex-cli 0.166.0，2026-11-01，本机加 AgentCore 端到端）。**OpenCode 那一列没有实测过**，CLI 迭代很快，动手前请对照当时版本的官方文档和实际输出逐项核对。

**接入 Codex 的实际工作量**：新增 `containers/codex/`（驱动、`app.py`、Dockerfile），CDK 里加一组 Codex 资源，`configure-bot.sh` 加 `--agent codex`。provider 一行没改。`containers/common/` 只加了一个共用的技能同步函数和模型代理（两种 CLI 都在用）。

## 1. 分层：哪些和 CLI 无关

```
botmux ⇄ provider ⇄ AgentCore Runtime ⇄ 容器服务（Service）⇄ 驱动（TurnDriver）⇄ CLI
         ── 和 CLI 无关 ──────────────────────────────────    ── 每种 CLI 一份 ──
```

provider 只认容器的 `/invocations` 接口和事件格式，完全不知道背后是哪个 CLI；容器服务负责事件日志、工具 socket、clone、trace 这些通用工作。**每种 CLI 要写的只有驱动，以及镜像和配置。**

## 2. 复用清单

| 部分 | 位置 | 能否复用 | 说明 |
|---|---|---|---|
| provider | `provider/` | **原样复用** | 协议层，和 CLI 无关。新 CLI 用一个新的 bot，`env` 指向新的 runtime 即可。唯一的例外见 §5.1 |
| 回收记录、回收 Lambda | `provider/src/ledger.mjs`、`reaper/` | **原样复用** | 回收 Lambda 支持多个 capacity provider（`CAPACITY_PROVIDER_IDS`），只要把新的 ID 加进去 |
| 容器服务 | `containers/common/botmux_container/service.py` | **原样复用** | 只依赖驱动接口（§3） |
| 事件日志 | `eventlog.py` | **原样复用** | |
| 工具 socket、`botmux` 命令、git 凭证 helper | `tools.py`、`bin/botmux`、`bin/git-credential-botmux` | **原样复用** | 驱动只需把 `BOTMUX_TURN_ID` 传给 CLI 子进程（§4.4） |
| 仓库 clone | `repo.py` | **原样复用** | GitHub PAT、clone 到 `/mnt/workspace/project` |
| 一轮一个 trace、用量 CLIENT span | `turn_trace.py` | **原样复用** | 只要驱动的收尾事件带上统一格式的用量（§3.2） |
| Registry MCP 代理 | `bin/mcp-proxy-lenient` | **原样复用** | 是个标准的 stdio MCP 服务器，任何支持 stdio MCP 的 CLI 都能用 |
| 入口脚本、otelcol | `entrypoint.sh`、`otel-collector-config.yaml` | **基本复用** | CLI 的 metrics 名称和属性不同，`transform/insights` 里的规则和 EMF 维度可能要调整；CLI 不导出 OTLP metrics 时可以不启动 otelcol |
| 技能同步 | `skills.py` | **要参数化** | 现在写死为 `$CLAUDE_CONFIG_DIR/skills/<name>/SKILL.md`。要改成由驱动给出目标目录；CLI 不支持技能目录时就跳过（§4.6） |
| AgentCore 入口 | `containers/claude-code/app.py` | **复制后改一行** | 换成新的驱动类，其余（`lifespan`、`_turn_start` / `_turn_end`、`_token_fetcher`）照搬 |
| 驱动 | `containers/claude-code/claude_driver.py` | **新写** | 见 §3、§4 |
| Dockerfile | `containers/claude-code/Dockerfile` | **新写**（大部分照抄） | 换 CLI 的安装方式和环境变量 |
| CDK | `infra/cdk/lib/stack.mjs` | **要修改** | 增加镜像、runtime（以及 capacity provider）等，见 §6 |
| 远程运行说明（系统提示词追加段） | `claude_driver.py` 的 `REMOTE_DELIVERY_NOTE` | **内容复用，注入方式要改** | 每种 CLI 注入系统提示词的方式不同（§4.3） |

## 3. 驱动接口

### 3.1 要实现的方法

```python
class MyCliDriver:
    agent_kind = "codex"                      # 出现在 hello 响应里

    def cli_version(self) -> str: ...

    async def run(self, req: TurnRequest, emit: Emit) -> None:
        """跑完一轮。必须且只能 emit 一个 final 或 failure；也可以直接抛异常（服务补 driver_error）。"""

    # 可选：没有就不实现，服务会对 inject_input / interrupt_turn 返回 not_accepting_input / interrupted=false，
    # /close 时退回到取消 asyncio 任务。
    async def inject(self, turn_id: str, text: str) -> bool: ...
    async def interrupt(self, turn_id: str) -> bool: ...
```

`TurnRequest` 里有：`turn_id`、`prompt`（附件路径已经改写成容器里的路径）、`resume_thread_id`（上一轮的会话 ID，第一轮为空）、`model`、`reasoning_effort`、`attachments`（容器里的文件路径）、`caller`（`unionId` / `openId` / `email`）、`runtime_session_id`。

### 3.2 要发出的事件

| 事件 | 字段 | 何时发 |
|---|---|---|
| `thread` | `threadId` | 拿到 CLI 的会话 ID 时（可以多次）。provider 把它存为 `agentThreadId`，下一轮作为 `resume_thread_id` 传回来 |
| `progress` | `text` | 模型输出的文字 |
| `tool` | `toolUseId`、`name`、`input`（字符串，建议截断到 4000 字符） | 工具调用开始 |
| `tool_result` | `toolUseId`、`isError`、`output` | 工具调用结束 |
| `final` | `content`、`usage` | 这一轮成功结束 |
| `failure` | `code`、`message`、`status`（`failed` / `ambiguous` / `cancelled`）、`retryable`、`usage?` | 这一轮失败或被中断 |

`usage` 的格式（每轮的值，不是会话累计值）：

```json
{ "in": 53611, "out": 131, "cacheReadTokens": 35631, "cacheCreateTokens": 17974,
  "model": "…", "costUsd": 0.12,
  "context": { "usedTokens": 18019, "windowTokens": 1000000, "percentUsed": 2 } }
```

- `in` **包含**缓存读写的 token，和 OpenTelemetry GenAI 的语义一致。provider 用它算卡片上的用量，`turn_trace.py` 用它补控制台汇总用的 CLIENT span。
- `context` 只能填 CLI 自己报告的数字；CLI 不提供就不要填，**不要按模型窗口去估算**。
- 字段缺了不会出错，只是卡片和控制台上少显示一项。

`outbound` / `session_tool` 事件不需要驱动管：CLI 里运行的 `botmux` 命令通过工具 socket 发出，服务自动写进事件日志。

## 4. 每种 CLI 要解决的问题

下面 7 项是每接一种 CLI 都要逐项回答的问题。前两列是 Claude Code 和 Codex 现在的做法，最后一列是 OpenCode 的候选方案（需确认）。

| 问题 | Claude Code（已实现） | Codex（已实现、实测） | OpenCode（未实测，需确认） |
|---|---|---|---|
| 4.1 怎么无界面地跑一轮 | Claude Agent SDK 的 `ClaudeSDKClient`（stream-json） | `codex exec --json`，每轮一个进程，输出 JSONL 事件；提示词从 stdin 传（参数写 `-`） | `opencode serve` 起本地 HTTP 服务，用它的 SDK / HTTP 接口创建会话、发消息、订阅事件流；或者 `opencode run`（一次性） |
| 4.2 怎么接续上一轮 | `resume=<session_id>`，对话记录在 `CLAUDE_CONFIG_DIR`（卷上） | `codex exec resume <thread_id>`，`CODEX_HOME=/mnt/workspace/.codex` 放在卷上 | 指定已有会话 ID 继续；数据目录要指到 `/mnt/workspace` 下 |
| 4.3 远程运行说明怎么注入 | `system_prompt` 预设 + `append` | `config.toml` 的 `developer_instructions` | agent 配置里的 prompt / instructions |
| 4.4 权限和环境变量 | `bypassPermissions` + `IS_SANDBOX=1`；子进程环境里带 `BOTMUX_TURN_ID`，清空 `PYTHONPATH` | `--dangerously-bypass-approvals-and-sandbox`；子进程环境同左，并去掉 `OTEL_*` | 权限配置里全部放行；子进程环境同左 |
| 4.5 怎么接 Bedrock | `CLAUDE_CODE_USE_BEDROCK=1`，执行角色的凭证 | 内置的 `amazon-bedrock` provider，用 SigV4 调用 `bedrock-mantle` 上的 Responses 接口。模型 ID 不带区域前缀（`openai.gpt-6.1-sol`）；东京暂时没有 GPT 系列，默认用 us-east-1。IAM 权限是 `bedrock-mantle:CreateInference` 等 | 内置的 Amazon Bedrock provider（默认凭证链） |
| 4.6 MCP 和技能 | `mcp_servers` 选项；技能目录 `$CLAUDE_CONFIG_DIR/skills` | `[mcp_servers.agentcore]`（stdio）。**MCP 子进程只拿到很小的固定环境，要用 `env_vars` 按名字转发 AWS 凭证**。技能目录 `$CODEX_HOME/skills` | 配置里的 MCP（local / stdio）；技能目录看 OpenCode 当前是否支持 |
| 4.7 中途插话、中断、上下文占用 | `query()` / `interrupt()` / `get_context_usage()` | 不能插话；SIGINT 中断后进程直接退出，不发收尾事件；不报告上下文占用。用量是会话累计值，要和上一轮相减 | 中断会话（abort）；插话可以在当前回复结束后再发一条消息；上下文占用看接口是否返回 |
| 自定义模型后端 | Anthropic 兼容（`ANTHROPIC_BASE_URL`） | 只支持 Responses 兼容（`wire_api = "chat"` 已不再支持） | 看它支持哪些 provider 类型 |

### 4.1 无界面运行和事件映射

驱动的核心是把 CLI 的输出映射成 §3.2 的事件。以 `codex exec --json` 为例（已实测，完整映射见技术设计 §3.10，录下的真实输出在 `containers/tests/fixtures/codex/`）：

| CLI 输出 | 映射成 |
|---|---|
| 会话开始（带 thread ID） | `thread` |
| 模型的文字消息 | `progress` |
| 命令执行、文件修改、MCP 工具调用的开始 / 结束 | `tool` / `tool_result` |
| 这一轮完成（带 usage） | 累加用量；进程退出后发 `final`，正文用最后一条模型消息 |
| 这一轮失败或报错 | `failure` |

几个实现要点：
- **子进程一定要管住**：读 stdout 用逐行异步读取；进程非零退出、又没发出完成事件时，要发 `failure`。
- **cached tokens 的口径**：Codex 的 usage 里缓存的输入 token 是单独一项。合成 `in` 时要先确认它是不是已经包含在 input 里，避免重复相加。
- **用录下来的真实输出做快照测试**：把一轮真实运行的 JSONL 保存成测试数据，测映射逻辑（PLAN 阶段 4 的计划）。

### 4.2 会话接续

- CLI 的数据目录（对话记录、配置、缓存）**必须放在 `/mnt/workspace` 下**，否则实例空闲停机后就丢了。
- `thread` 事件里给的 ID 必须是下一轮能直接用来恢复的那个 ID。
- 第一轮 `resume_thread_id` 为空，要新建会话。

### 4.3 远程运行说明

`REMOTE_DELIVERY_NOTE` 的内容和 CLI 无关，可以原样复用：最终回复自动送达、可以用哪些 `botmux` 子命令、`/mnt/workspace` 以外不持久、git 和 gh 有 GitHub 凭证（推新分支、`gh pr create` 开 PR）。

注入方式要换成新 CLI 的机制。不要写进仓库里的 `AGENTS.md`：会把仓库弄脏，而且被提交时还会带进 PR。优先用配置级的指令，或者放在 CLI 用户级配置目录下（也在卷上）。

### 4.4 权限和环境

- 远端无人值守，必须关闭所有交互式审批，否则这一轮会卡住，直到轮询超时。
- CLI 子进程的环境变量：
  - `BOTMUX_TURN_ID`：容器里的 `botmux` 命令和 git 凭证 helper 靠它找到这一轮；
  - `PYTHONPATH=""`：不让 ADOT 自动插桩 CLI 运行的每个 Python 程序；
  - 如果 CLI 自己导出 OTLP，指向 `http://127.0.0.1:4318`，并清空服务继承下来的 OTLP 头。
- Linux 用户：Instances 上容器里的 root 没有 capabilities，通过 AgentCore 加给 PID 1 的附加组写卷。CLI 以同一身份运行最简单；切换用户会写不了卷。

### 4.5 模型和 Bedrock

- 执行角色已经有 `bedrock:InvokeModel*` 权限，覆盖 `foundation-model/*` 和 `inference-profile/*`。新 CLI 只要用默认凭证链（容器里就是执行角色）调用 Bedrock。
- 有的 CLI 只支持 OpenAI 兼容接口：这种情况要先确认它能否直连 Bedrock（Bedrock 的兼容接口，或者在 CLI 里配一个走 AWS 签名的 provider）。实在不行，才考虑在容器里加一个本地代理。
- 默认模型通过环境变量传给容器（比如 `BOTMUX_CODEX_MODEL`），在 CDK 的 runtime 环境变量里设置。

### 4.6 MCP 和技能

- **MCP**：把 `mcp-proxy-lenient <BOTMUX_GATEWAY_URL> --service bedrock-agentcore --region <region>` 配成这个 CLI 的一个 stdio MCP 服务器，环境变量加上 `PYTHONPATH=""` 和 `OTEL_SDK_DISABLED=true`。MCP 工具声明了 outputSchema、但 Gateway 只返回文本时，代理已经处理了这个问题。注意：不同 CLI 给 MCP 工具名加的前缀不同，系统提示词里提到工具名的地方要跟着改。
- **技能**：`skills.py` 把 Registry 里的 `SKILL.md` 写进 CLI 的技能目录。改造方法：
  1. 把目录作为参数传给 `sync_skills`，由驱动决定；
  2. CLI 支持技能目录时，写到它的用户级技能目录（在卷上）；
  3. 不支持时，可以把技能列表和摘要拼进远程运行说明，让模型需要时用 `registry___` 工具读全文；
  4. 实在不需要，就跳过同步。

### 4.7 插话、中断、上下文占用

这三项都是可选的，provider 会根据容器的响应降级：
- **没有插话能力**：不实现 `inject`。在 Web 终端回车时，画面上会提示插话没送达。
- **只能用信号中断**：`interrupt` 可以给 CLI 进程发 SIGINT，然后照常把这一轮收尾成 `failure`（`cancelled`）。
- **拿不到上下文占用**：不填 `context`，卡片上就不显示这一段。

做插话时，要先想清楚"这一轮什么时候结束"。插进去的消息，CLI 可能并进正在进行的回复，也可能单独再回复一次。Claude Code 靠会话状态帧区分这两种情况，见技术设计 §3.5；换了 CLI 要找它对应的信号。没有可靠信号的话，宁可不做插话。

## 5. 需要修改的公共代码

### 5.1 provider：能力声明跟着容器走（建议）

现在 provider 静态声明终端、插话等能力。换成不支持插话或中断的 CLI，功能上仍然正确（会在本地降级），但声明的能力和实际不符。建议：
- 容器 `hello` 的响应里返回驱动支持的功能，比如 `{"features": ["inject", "interrupt", "context"]}`；
- provider 在画面提示里只显示真正可用的操作。

协议能力仍然照常声明，因为 botmux 的 `hello` 发生在 provider 连接容器之前。

### 5.2 技能同步参数化

见 §4.6，`sync_skills` 增加目标目录参数，`ClaudeDriver` 传 `$CLAUDE_CONFIG_DIR/skills`。

### 5.3 可观测性

- `turn_trace.py` 的根 span 和 CLIENT 用量 span 不用改。
- **AGENT / TOOL span 要自己补**：OpenInference 现在没有 Codex、OpenCode 的插桩，trace 里只会有根 span 和用量 span。可以在驱动里根据 §4.1 映射出来的工具事件，自己开 TOOL span（`openinference.span.kind=TOOL`，带输入输出），再加一个 AGENT span 包住整轮。这就是 PLAN 里 `codex_otel_mapper.py` 的计划。
- CLI 自带的 OTLP trace 一般是它内部的 span，不是模型调用或工具调用，不能直接用；默认关掉。

## 6. CDK 和 bot 配置

### 6.1 资源

- **镜像**：再加一组 `ContainerRepository` + `ContainerImageBuilder`，`dockerfile` 指向新的 Dockerfile（构建上下文仍是 `containers/`，`common/` 照常复制进镜像）。
- **runtime**：新建一个 runtime，比如 `botmux_codex`：
  - 环境变量换成新 CLI 的（默认模型等），`BOTMUX_GATEWAY_URL`、`BOTMUX_REGISTRY_ID`、`BOTMUX_GIT_CLONE_PROVIDER` 照搬；
  - `filesystemConfigurations` 同样挂到 `/mnt/workspace`。
- **capacity provider**：建议每种 CLI 用自己的 capacity provider，规格和空闲超时可以分开调，删除或替换也互不影响。共用一个 capacity provider 是否可行，需要确认。新的 ID 要加到回收 Lambda 的 `CAPACITY_PROVIDER_IDS` 里，provider 托管策略里的 `DeleteCapacityProviderSession` 资源也要包含它。
- **执行角色**：可以共用。如果新 CLI 需要额外权限，比如别的模型或别的服务，按最小权限单独加。
- **日志**：运行时日志组的 KMS 和保留期设置、CLI metrics 日志组，都要按新 runtime 的名字再加一份。KMS 密钥策略里允许的日志组名前缀也要包含新 runtime。
- **provider 权限**：provider 托管策略里的 `InvokeAgentRuntime*` 资源加上新 runtime。

### 6.2 bot 配置

在 `bots.json` 里新加一个 bot（一个飞书应用对应一个 CLI），配置和 Claude Code 的 bot 相同，只是 `env` 里的 `AGENTCORE_RUNTIME_ARN` 和 `AGENTCORE_CAPACITY_PROVIDER_ID` 换成新的。runtimeSessionId 由 botmux sessionId 决定，不同 bot 的会话天然分开。

## 7. 实施顺序和验收

1. **阶段 0 验证**：在一个临时 runtime 里手工跑通无界面一轮、会话接续、Bedrock 调用、stdio MCP、以 Instances 上的身份写卷。先确认 §4 的 7 个问题，再写驱动。
2. **驱动**：先只做 `run`（无插话、无中断），用录下的真实输出做快照测试。
3. **镜像和 CDK**：新 Dockerfile、`app.py`、新 runtime，部署。
4. **端到端**：`provider/test/e2e-agentcore.mjs` 直接可用：指向新的 runtime ARN，跑默认场景（两轮，第二轮记得第一轮）和 `tools`、`repo`、`git` 场景。`steer` 场景只在实现了插话之后再跑。
5. **可观测性**：确认一轮一个 trace，控制台的 Sessions 页有 token；再补 AGENT / TOOL span。
6. **可选能力**：中断、插话、上下文占用，以及 §5.1 的功能声明。
7. **飞书实测**：在测试群里过一遍 README 的使用方式和生命周期（空闲后恢复、`/close`、恢复会话）。

验收标准和 Claude Code 一致：单元测试覆盖事件映射和收尾的正确性（每轮恰好一个 `final` 或 `failure`）；端到端默认场景通过；卡片上用量正确；空闲停机后再发消息能接上对话。
