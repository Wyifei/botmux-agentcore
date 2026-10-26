# botmux × Amazon Bedrock AgentCore

让 botmux 的话题会话在 **AgentCore Runtime（Instances 计算类型）** 上运行 Claude Code，botmux 本身仍然跑在本机。设计和验证记录见 [`PLAN.md`](PLAN.md) 和 [`docs/spike-results.md`](docs/spike-results.md)。

```
飞书 → botmux daemon → worker → provider（本机进程，remote-runner JSONL 协议）
      → InvokeAgentRuntime → AgentCore session（每个话题一台 EC2 和一块 EBS）
      → Claude Agent SDK → Claude Code CLI → Bedrock
```

| 目录 | 内容 |
|---|---|
| `containers/` | 容器：`/invocations` 接口（hello、start_turn、poll、cancel_turn、status），Claude Code 驱动，otelcol 中转进程 |
| `provider/` | botmux remote-runner provider（`bin/botmux-agentcore-runner.mjs`） |
| `reaper/` | 回收任务 Lambda：删除关闭超过保留期的会话；对孤儿实例和卷告警 |
| `infra/cdk/` | 全部 AWS 资源 |
| `infra/spike/` | 阶段 0 的调试脚本 |

## 部署

```bash
(cd provider && npm ci) && (cd reaper && npm ci) && (cd infra/cdk && npm ci)
cd infra/cdk
npx cdk bootstrap aws://<account>/<region>       # 每个账号和区域只需要做一次
npx cdk deploy BotmuxAgentCore --outputs-file outputs.json
```

参数在 `infra/cdk/cdk.json` 的 `context` 里（实例规格、实例和会话的空闲超时、模型、保留天数、评估采样率等）。
⚠️ capacity provider 的计算配置（实例规格、卷大小、实例空闲超时）**只能在创建时设置**，修改这些参数会替换 capacity provider，并删除它下面所有会话和卷。

## 接入 botmux

用部署输出的值修改 bot 配置（见 [`examples/bots.json.example`](examples/bots.json.example)），然后重启 daemon：

| `env` | 值来自 |
|---|---|
| `AGENTCORE_RUNTIME_ARN` | 输出 `RuntimeArn` |
| `AGENTCORE_CAPACITY_PROVIDER_ID` | 输出 `CapacityProviderId` |
| `AGENTCORE_LEDGER_TABLE` | 输出 `LedgerTable` |
| `AWS_REGION` | 部署所在的区域 |

provider 使用 botmux 宿主机上的默认 AWS 凭证。如果要用最小权限，可以配置一个 profile，assume 输出里的 `ProviderRoleArn`，再在 `env` 里设置 `AWS_PROFILE`。

`remoteRunner.handshakeTimeoutMs` 要设成 `300000`：一个新话题的第一条消息需要开一台 EC2，大约 55–100 秒。

## 资源在哪里看

- **实例和 EBS 卷是 EC2 托管资源**，默认在 EC2 控制台和 `describe-instances` / `describe-volumes` 里都看不到，但一直在计费。要查看，可以在命令里加 `--include-managed-resources`，或者在 EC2 控制台的账户属性里打开托管资源可见性。实例和卷都带有 `bedrock-agentcore:runtime-session-id` 标签，对应 `bmx-<botmux sessionId>`。
- 回收记录：DynamoDB 表（输出 `LedgerTable`），每个会话一条，状态为 active、closed、deleting 或 deleted。
- 回收任务每小时运行一次，指标在 CloudWatch 命名空间 `botmux-agentcore/Reaper` 下。孤儿实例、孤儿卷、删除失败这三项有告警。
- 追踪和评估：CloudWatch → GenAI Observability；运行时日志组 `/aws/bedrock-agentcore/runtimes/botmux_claude_code-*-DEFAULT`。
- 用量：GenAI Observability → Coding Agent Insights；EMF 命名空间 `botmux-agentcore/CodingAgents`。

## 测试

```bash
(cd containers && ../.venv/bin/python -m pytest -q tests)
(cd provider && npm test)          # 用 botmux 自带的协议解析器逐行校验输出
(cd reaper && npm test)
```
