# 阶段 0 验证记录

> **内部开发记录，不是使用文档。** 这里记的是开发过程中的计划、决策和实测（截至 2026-11），部分内容已经过期，账号和资源 ID 也是开发账号的。使用和部署以 [README](../../README.md) 和[技术设计](../technical-design.md)为准。交付给客户时可以删除 `docs/internal/` 整个目录。

## 账号级设置（2026-10-26）

- `ap-southeast-1` 新增了 CloudWatch Logs 资源策略 `TransactionSearchXRayAccess`：允许 `xray.amazonaws.com` 往 `aws/spans` 和 `/aws/application-signals/data` 写日志。
- trace segment 目的地已从 `XRay` 改为 `CloudWatchLogs`（调用 `UpdateTraceSegmentDestination`，当时状态为 PENDING）。
- 索引采样率保持默认的 0%，没有改。

## 本地验证（未用到 AgentCore；本机 Docker 运行 arm64 容器，模型走 Bedrock `ap-southeast-1`）

| # | 结论 | 说明 |
|---|---|---|
| L1 | `claude-agent-sdk==0.2.174` 的 wheel 里**自带 Claude Code CLI**（`_bundled/claude`） | 镜像里不需要 Node 和 npm，镜像大小 665MB |
| L2 | `BedrockAgentCoreApp.run()` 只有在存在 `/.dockerenv` 或设置了 `DOCKER_CONTAINER` 时才监听 `0.0.0.0`，否则只监听 `127.0.0.1` | 本机的 Docker 兼容运行时里没有 `/.dockerenv`。镜像里固定设置 `DOCKER_CONTAINER=1`，不依赖运行时的行为 |
| L3 | 服务进程用 root 运行（以便接管挂载卷的属主），**Claude Code CLI 通过 SDK 的 `user=` 选项以 `agent`（uid 1000）运行** | `bypassPermissions` 在非 root 下正常工作，没有弹出首次使用的引导或权限确认（对应 S6 的本地部分）。注意：SDK 只切换 uid，CLI 新建文件的 gid 是 0 |
| L4 | `hello`、`start_turn`、`poll`、`status` 跑通；`/ping` 在执行期间为 `HealthyBusy`，结束后回到 `Healthy` | 首轮 "Reply with exactly: pong" → 事件依次为 `thread`、`progress`、`thread`、`final`；用量为 in=14305（其中 cache create 14303）、out=4，模型 `global.anthropic.claude-sonnet-5-5`，费用约 $0.038 |
| L5 | 用 `resumeThreadId` 接着上一轮对话可以正常工作 | 第二轮让它"写入上次让你回复的那个词"，写出的 `hello.txt` 内容是 `pong`；`Write` 和 `Bash` 两次工具调用的 `tool` 和 `tool_result` 事件完整 |
| L6 | 本机 Docker 兼容运行时的 bind mount 对容器内 root 也不可写 | 只影响本地测试，改用 named volume 即可。AgentCore 的 EBS 挂载是否可写，在 S6 里验证 |

## AgentCore 上的验证（2026-10-26，`ap-southeast-1`，Instances，`m7g.large`）

资源 ID 见 `infra/spike/state.json`。用到的脚本：`infra/spike/invoke.py`（调用容器接口并计时）、`exec.py`（在 session 里执行命令）、`evaluate.py`（按需评估）。

| # | 结果 | 数据与说明 |
|---|---|---|
| S1 冷启动 | ✅ | **新 session 首次调用 `hello`：73.4s、53.4s、53.9s、73.4s**（四次测量）。镜像 665MB，没有用 EBS 快照。`StopRuntimeSession` 后实例还在运行，此时恢复只要 **5.7s**；实例因空闲停止后再恢复要 **95.7s**（见 S8b）。都在 `handshakeTimeoutMs` 的上限 300s 以内 |
| S2 可观测性 | ✅ | 运行时日志组的 `spans` 流里有 scope 为 `openinference.instrumentation.claude_agent_sdk` 的 `AGENT`（`ClaudeAgentSDK.query`）和 `TOOL`（Bash、Read）两类 span，`session.id` 等于 runtimeSessionId，`input.value`、`output.value` 和 `llm.model_name` 都在。stop 再恢复后的那一轮也归到同一个 session.id 下 |
| S3 评估 | ✅ | 按需调用 `Evaluate`：Helpfulness（单轮级）0.67 / 0.83，GoalSuccessRate（会话级）1.0，ToolSelectionAccuracy（工具调用级）1.0 / 1.0。有 32 个内置和第三方评估器可用 |
| S4 CLI 自带遥测 | ✅（部分） | otelcol 中转进程正常启动（约 1s 就健康）。Claude Code 的 metrics（`claude_code.token.usage`、`cost.usage`、`session.count`、`active_time.total`）同时进了 EMF 命名空间 `botmux-agentcore/CodingAgents` 和 CloudWatch 的 OTLP 指标库（PromQL 能查到），带有 `@resource.user.email` 和 `@resource.user.id`，也就是 Coding Agent Insights 用的数据源。**CLI 的日志事件没有导出**：转发链路本身用测试日志验证过是通的，推测是 CLI 每轮结束退出得太快，日志没来得及 flush，后续再查 |
| S5 Codex 走 Bedrock | ⏭ | 放到第二期 |
| S6 权限和身份 | ✅（调整了设计） | **容器的 root 没有任何 capability**（CapEff=0），不能 chown，也不能切换用户。EBS 卷的属主是 `nobody:agentcore-runtime-user`，权限 2775；AgentCore 给 PID 1 加了附加组 65536，靠这个组获得写权限（另外起的 exec shell 没有这个组）。所以 CLI 和服务进程用同一个身份运行，并设置 `IS_SANDBOX=1`；`bypassPermissions` 正常工作，也没有弹出首次使用的引导 |
| S7 删除 session | ✅ | `DeleteCapacityProviderSession` 返回 `Deprovisioning`，几分钟后实例变为 terminated，**30 GiB 工作卷和 16 GiB 根卷都被删除**。实例和卷都带有 `bedrock-agentcore:runtime-session-id` 标签，回收任务可以靠它对账 |
| S8 stop 后恢复 | ✅ | `StopRuntimeSession` 后用同一个 ID 调用：`bootId` 变了，标记文件 `matched`，Claude 用 resume 记得上一轮的内容，文件还在。**但 EC2 实例没有停止**，这一步只重启了容器 |
| S8b 实例空闲停止后恢复 | ✅ | 在 `idleInstanceTimeout=300` 的 capacity provider 上：runtime 空闲 180s，再加上实例空闲 300s 后，实例进入 stopped，随后被终止。用同一个 ID 调用时，AgentCore **开了一台新实例并挂回两块卷**，耗时 95.7s；标记文件 `matched`，对话能接上（还记得 codeword） |
| S9 本机资源占用 | ⏸ | 需要先有 provider，挪到阶段 3 完成后再测 |
| S10 删除后再调用 | ✅（符合预期） | 已删除的 runtimeSessionId 再调用**不会报错**：AgentCore 开了一台新实例、配了一块空卷（冷启动 53.3s）。标记文件检查返回 `lost`。这证明 provider 必须在调用之前先查本地回收记录，否则每次都要白付一次开机费用 |

### 对计划的影响

1. **D10 要修正**：`StopRuntimeSession` 不会停 EC2，实例只在 capacity provider 的 `idleInstanceTimeout` 到期后才停止。这个参数**只能在创建 capacity provider 时设置**（之后只能改描述）。正式环境的 capacity provider 必须设置它（建议 1800s）；否则关闭的会话会一直占着 EC2，最长 14 天。
2. 每个 session 有**两块** EBS 卷（16 GiB 根卷和 30 GiB 工作卷），关闭后保留期间的存储费用按 46 GiB 计算。
3. 镜像里服务进程和 CLI 用同一个身份运行，并设置 `IS_SANDBOX=1`，见 S6。
4. 阶段 2 遗留的待办：让 CLI 的日志事件能正常导出（比如调整导出间隔，或在结束前 flush）。
