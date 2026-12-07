# botmux × Amazon Bedrock AgentCore

让员工在飞书话题里和 AI agent 对话：每个飞书话题在 **Amazon Bedrock AgentCore Runtime** 上各自运行一个 agent（**Claude Code** 或 **Codex**），有独立的计算环境和持久的工作区。agent 能读员工发来的图片和文件、在工作区里写代码和跑命令，每一轮对话的 trace 和 token 用量都能在 CloudWatch 里看到。

- **飞书接入**：用开源的 [botmux](https://github.com/deepcoldy/botmux) 作为飞书机器人。它运行在本栈创建的一台 EC2（botmux 主机）上。
- **模型**：默认通过 Amazon Bedrock 调用；也可以换成 LiteLLM 等兼容 Anthropic / OpenAI 接口的模型网关，见[换成 LiteLLM](#换成-litellm)。
- **不接 GitHub**：容器里没有任何代码托管平台的凭证。

## 文档

| 文档 | 内容 |
|---|---|
| 本文 | 架构、功能、部署步骤、换成 LiteLLM、运维 |
| [`docs/technical-design.md`](docs/technical-design.md) | 实现细节：provider、容器、模型代理、可观测性、和原生 botmux 的功能差异、以后怎么接飞书等 MCP |
| [`docs/extending.md`](docs/extending.md) | 再接入其他 CLI（比如 OpenCode）的方法 |
| [`examples/bots.json.example`](examples/bots.json.example) | botmux 的 bot 配置示例 |
| `docs/internal/` | 开发过程中的计划和实测记录，内部参考，部分已过期，交付时可以删除 |

## 架构

```
飞书 ⇄ botmux（botmux 主机：EC2，私有子网）⇄ provider（同一台主机上的 Node 进程）
                                                   │ InvokeAgentRuntime（每个话题一个会话）
                                                   ▼
             AgentCore Runtime：每个话题一个会话（默认一台 EC2 + 一块 EBS 卷，挂在 /mnt/workspace）
               └─ 容器：Claude Code（botmux_claude_code）或 Codex（botmux_codex）
                    ├─ 模型：Bedrock（执行角色）；或经容器内的代理调用 LiteLLM 等网关
                    ├─ AgentCore Gateway ─▶ Agent Registry MCP（以后的飞书等 MCP 也挂在这里）
                    └─ botmux 命令：发进度和图片、查历史、定时任务（经 provider 回到 botmux）
```

| 组件 | 作用 |
|---|---|
| botmux 主机 | 一台 EC2，运行 botmux 和 provider。没有公网 IP，不开入站端口，用 SSM Session Manager 登录 |
| provider | botmux 的 `remote-runner` 后端。botmux 为每个会话启动一个 provider 进程，由它把对话转给 AgentCore |
| AgentCore Runtime | 每种 CLI 一个 runtime：`botmux_claude_code` 和 `botmux_codex`，各有自己的 capacity provider。每个话题一个会话，即一台 EC2 实例和一块 EBS 卷，卷上保存文件、对话记录和技能 |
| Gateway | 给 agent 提供 MCP 工具，现在只有 Agent Registry 一个目标 |
| Agent Registry | 存放审批过的技能，每轮自动装进 agent |
| 回收记录表 + 回收 Lambda | 记录每个会话的状态，会话关闭满 7 天后删除它的实例和卷 |

## 能做什么

| 功能 | 说明 |
|---|---|
| 多轮对话 | 一个话题一个会话，agent 记得之前的内容；空闲停机后再发消息也能接上 |
| 读图片和文件 | 飞书里发的图片、文件随这一轮传进容器，agent 直接打开。每轮合计不超过 20 MiB |
| 读引用的消息和群聊历史 | `botmux quoted` 会下载被引用消息的附件；`botmux history` 读历史 |
| 回复 | 最终回复自动发到话题；中途可以发进度、@人、发图片（最多 4 张，合计 2 MiB）。不能发文件、视频、语音和卡片 |
| 定时任务 | `botmux schedule` 增删改查、暂停、恢复 |
| 实时卡片 | 进度、工具调用和结果、本轮和累计 token；Claude Code 还显示上下文占用 |
| Web 终端 | 看这一轮的实时画面；Ctrl+C / Esc 停止当前这一步；Claude Code 还能在一轮进行中插话 |
| 重启不丢结果 | botmux 或 provider 重启时，正在执行的那一轮会被接回来 |
| 技能 | Agent Registry 里审批过的技能每轮自动装进 agent |
| 运行环境 | 镜像里有 Node.js 24、JDK 8、Maven 3.9、Python 3.12，以及 git、ripgrep、jq、curl、wget、zip/unzip、make、gpg、openssl 等常用工具。`/mnt/workspace` 下的文件跨实例重启保留；agent 自己装的工具要放在 `/mnt/workspace/tools` |

**Codex 和 Claude Code 的区别**：卡片上不显示上下文占用；Web 终端里不能插话；Codex 默认在 us-east-1 调用 Bedrock 模型（见[部署前的准备](#部署前的准备)）。

一个飞书 bot 只对应一种 CLI。两种都要用，就建两个 bot。和 botmux 原生运行方式相比，有些功能用不了（零注入、担任编排者、语音、卡片上的停止按钮、`/adopt`），完整对照见[技术设计 §5](docs/technical-design.md#5-和原生-botmux-的功能差异)。

## 使用方式

### 在飞书里

| 操作 | 说明 |
|---|---|
| 在话题里发第一条消息 | 新建远端会话。因为要开一台 EC2，**第一条消息大约要等 55–100 秒**才开始有输出 |
| 接着发消息 | 多轮对话，agent 记得之前的内容 |
| 发图片或文件 | 随这一轮一起传到远端，agent 可以直接打开 |
| `/close` | 关闭会话：停掉正在执行的一轮和远端会话。卷保留 7 天，期间可以"恢复会话" |
| 点"恢复会话" | 接上原来的对话和工作区。卷已经被回收时，会提示开新会话 |

agent 的工作目录是 `/mnt/workspace/project`。

### Web 终端

点卡片上的终端链接打开，要先做端口转发，见[部署第 5 步](#5-访问-dashboard-和-web-终端)。终端里看到的是 provider 渲染的画面，不是真终端：

| 操作 | 效果 |
|---|---|
| 输入文字后回车 | 插话（仅 Claude Code）：这段话排进正在进行的这一轮，卡片上会出现"↳ 用户插话：…" |
| Ctrl+C 或 Esc | 停止当前这一步：这一轮以"已取消"结束，会话不关闭 |
| 一轮结束后输入 | 不起作用，要在飞书话题里发消息开始下一轮 |

## 运行参数和生命周期

| 时间 / 参数 | 值 | 说明 |
|---|---|---|
| 新话题冷启动 | 约 55–100 秒 | 开 EC2、挂卷 |
| 会话空闲超时 | 30 分钟（`sessionIdleSeconds`） | 30 分钟没有新消息，AgentCore 结束会话、停掉容器 |
| 实例空闲超时 | 30 分钟（`instanceIdleSeconds`） | 实例停掉，不再产生计算费用；**卷保留**，继续按 EBS 计费 |
| 空闲后再发消息 | 约 55–100 秒 | 新开一台实例，挂回同一块卷，接上原来的对话 |
| `/close` 之后卷的保留期 | 7 天（`retentionDays`） | 7 天内可以恢复；满 7 天后，回收 Lambda 删除实例和卷，之后无法恢复 |
| 长期没有消息、也没关闭的会话 | 14 天（`staleDays`）后告警 | 只告警，不删除 |
| 实例规格 / 卷大小 | `m7g.large` / 30 GiB 加密 gp3 | 每个话题一份 |

空闲停机后能接上对话，是因为对话记录在话题自己的卷上（Claude Code 在 `/mnt/workspace/.claude`，Codex 在 `/mnt/workspace/.codex`）。**恢复不了**的是进程和内存里的状态（后台进程、启动过的服务），以及 `/mnt/workspace` 以外的文件。

## 部署前的准备

### AWS

| 要求 | 说明 |
|---|---|
| AWS 账号和部署权限 | 部署时会创建 IAM 角色、VPC、EC2、ECR、CodeBuild、Lambda、DynamoDB、KMS、S3 和 AgentCore 资源，建议用有管理员权限的身份部署 |
| 区域 | 区域里要同时有 AgentCore Runtime（含 Instances 计算类型）、Gateway、Identity 和 Agent Registry。默认是东京 `ap-northeast-1` |
| CloudWatch Transaction Search | 在 CloudWatch 控制台的 Application Signals → Transaction Search 里启用，GenAI Observability 才能显示 trace。每个账号和区域设置一次 |
| CDK bootstrap | 部署向导会自动执行 |
| VPC 网段 | 本栈新建 VPC `10.43.0.0/16`。如果要和客户内网（比如内网的 LiteLLM）打通，这个网段不能和对方重叠 |

### 选择模型后端

每种 CLI 单独选择，可以一个用 Bedrock、一个用 LiteLLM。

| | Bedrock（默认） | LiteLLM（或其他兼容网关） |
|---|---|---|
| Claude Code | `botmux:model`，默认 `global.anthropic.claude-sonnet-5-5`，在部署区域调用。账号要已开通这个模型 | LiteLLM 的 Anthropic Messages 接口（`/v1/messages`） |
| Codex | `botmux:codexModel`，默认 `openai.gpt-6.1-sol`，经 Bedrock 的 OpenAI 兼容接口（bedrock-mantle）在 `botmux:codexModelRegion`（默认 **us-east-1**）调用。**提示词和文件内容会发到这个区域** | LiteLLM 的 OpenAI Responses 接口（`/v1/responses`） |
| 凭证 | 不需要 key，用 runtime 的执行角色 | LiteLLM 的 virtual key，存在 AgentCore Identity 里，agent 拿不到 |
| 准备工作 | 见下面的"Bedrock 数据保留" | 见[换成 LiteLLM](#换成-litellm) |

**Bedrock 数据保留（用 Bedrock 跑 Codex 时必须检查）**：Bedrock 按区域设置数据保留模式。Codex 用的 GPT 模型不允许 `none`（零数据保留），如果 `codexModelRegion` 的 bedrock-mantle 设成了 `none`，Codex 每一轮都会报 `data retention mode 'none' is not available for this model`。注意 bedrock-mantle 的设置和 Bedrock 控制台 / 控制面的设置是**分开的**，要单独查：

```bash
eval "$(aws configure export-credentials --format env)"
curl -s --aws-sigv4 "aws:amz:us-east-1:bedrock-mantle" \
  --user "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" -H "x-amz-security-token: $AWS_SESSION_TOKEN" \
  https://bedrock-mantle.us-east-1.api.aws/v1/data_retention
# {"mode":"none",...} 时 Codex 用不了；客户确认可以接受后，用 PUT 同一地址、body {"mode":"default"} 修改
```

改成 `default` 影响这个账号在该区域经 bedrock-mantle 的所有调用：不允许 `none` 的模型，AWS 可能为了滥用检测保留数据（不会发给模型提供方）。详见 [Bedrock 数据保留文档](https://docs.aws.amazon.com/bedrock/latest/userguide/data-retention.html)。

### 飞书

需要能创建企业自建应用的账号。`botmux setup` 会引导创建应用、配置权限。

### 本机工具

| 工具 | 版本 | 用途 |
|---|---|---|
| Node.js 和 npm | ≥ 20 | 运行 CDK |
| AWS CLI | v2 | 部署凭证、创建 Identity 凭证 |
| [Session Manager 插件](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html) | 最新版 | 登录 botmux 主机、端口转发 |
| Python | ≥ 3.9 | 部署向导 `deploy.py` 只用标准库。发布技能、跑容器测试要 ≥ 3.11 和 boto3：`python3 -m venv .venv && .venv/bin/pip install boto3` |

不需要 Docker（镜像在部署时由 CodeBuild 构建），也不需要单独安装 AWS CDK（`npm ci` 时会装上）。

## 部署步骤

整个系统是一个 CDK 栈，默认叫 `BotmuxAgentCore`。

### 1. 获取代码

拿到本仓库后，在根目录执行下面的步骤。仓库里的 `infra/cdk/cdk.json`、`cdk.context.json`、`outputs.json` 带着开发账号的值，部署向导会用你当前的 AWS 账号覆盖 `cdk.json`；`cdk.context.json`、`outputs.json` 会在首次部署时按你的账号重新生成。

**用 LiteLLM 的话**，先按[换成 LiteLLM](#换成-litellm) 的"第一步"准备好 LiteLLM 的地址、模型名和 key，再运行向导。

### 2. 运行部署向导

```bash
python3 deploy.py            # 方括号里是默认值，直接回车即采用
python3 deploy.py --dry-run  # 只预览 cdk.json 的变化，不写入、不部署
```

向导会依次：
1. 检查本机工具和 AWS 凭证，确认部署的账号、区域和栈名；
2. 询问部署参数：
   - 资源名前缀（部署后不要再改）；
   - 每种 CLI 的模型来源：`bedrock`（填模型 ID）或 `own`（填 LiteLLM 等后端的 URL、模型名和 key，key 存进 AgentCore Identity）；
   - 是否部署 Codex、哪些 CLI 再加 microVM runtime（**只建议 Claude Code**，见[用 microVM 跑短任务](#用-microvm-跑短任务)）、是否创建 botmux 主机；
   - 高级参数（实例规格、卷大小、空闲时间、保留期等），一般用默认值；
3. 写入 `infra/cdk/cdk.json`，安装依赖，首次部署时执行 bootstrap，然后部署。

首次部署要创建 VPC、构建镜像、启动 botmux 主机，需要 20–40 分钟。结束时会打印登录 botmux 主机的命令，部署输出写在 `infra/cdk/outputs.json`。参数含义和不用向导的方法见[部署参考](#部署参考)。

### 3. 在 botmux 主机上接入飞书

```bash
# 本机：登录主机（命令就是部署输出里的 BotmuxHostConnect）
aws ssm start-session --region <区域> --target <BotmuxHostInstanceId>

# 主机上：botmux 装在 ec2-user 下
sudo su - ec2-user
sudo tail -n 30 /var/log/cloud-init-output.log   # 首次启动的安装日志，末尾不应该有报错
botmux --version                                 # 应该是 3.56.0
```

主机首次启动时已经自动装好了 botmux（本项目测试过的 v3.56.0）、Node 22、provider 和主机脚本（`/opt/botmux-agentcore/bin`，已加入 PATH）。provider 用主机的实例角色访问 AgentCore，**不需要配置 AWS 密钥**。

接着做三件事：

```bash
# ① 创建飞书应用：终端里显示二维码，用飞书扫码；CLI 选 remote-runner
botmux setup

# ② 把这个 bot 接到 AgentCore（Claude Code 用 --agent claude，Codex 用 --agent codex）
configure-bot.sh --agent claude

# ③ 设为开机自启
botmux autostart enable
botmux status
```

`configure-bot.sh` 从 CloudFormation 读出 runtime ARN 等信息写进 `~/.botmux/bots.json`，然后重启 botmux，可以重复运行。参数：

| 参数 | 说明 |
|---|---|
| `--agent` | 必填。`claude` 或 `codex` |
| `--compute` | `ec2`（默认）或 `microvm` |
| `--app-id` | 要配置的 bot。不填时自动选 `cliId` 为 `remote-runner` 的 bot，或唯一的 bot |
| `--no-restart` | 只改配置，不重启 botmux |

再加一个 bot（比如一个接 Claude Code、一个接 Codex）：

```bash
botmux setup add --create-app --allowed-users <owner> --app-name botmux-codex
botmux setup list                                   # 查新 bot 的 larkAppId
configure-bot.sh --agent codex --app-id <新 bot 的 larkAppId>
```

删除 bot：先在它的话题里 `/close`（否则远端会话和卷会一直留着），再 `botmux setup remove <botmux-N 或 AppID> --yes && botmux restart`。飞书开放平台上的应用要另外删除。

### 4. 在飞书里验证

在飞书里给 bot 发一条消息。第一条要等冷启动，大约 55–100 秒后开始有输出；接着发第二条，确认它记得第一条的内容。只有 `allowedUsers` 里的人发消息 bot 才会回应，用 `botmux setup edit` 修改。

### 5. 访问 Dashboard 和 Web 终端

主机没有入站端口，要用 SSM 端口转发：

```bash
aws ssm start-session --region <区域> --target <BotmuxHostInstanceId> \
  --document-name AWS-StartPortForwardingSession --parameters portNumber=7891,localPortNumber=7891
```

然后在浏览器打开 `http://localhost:7891/?t=<token>`，token 在主机上运行 `botmux dashboard` 获取。Web 终端也一样：转发卡片链接里的端口，再把链接里的主机地址换成 `localhost`。

### 6. 以后更新

改了代码或参数，重新运行 `python3 deploy.py`（或 `cdk deploy`）。CDK 会把你**本地这份代码**里的 `provider/` 和 `host/` 同步到中转桶，但主机不会自动更新，部署后要在主机上运行：

```bash
update.sh && botmux restart
```

- runtime 的配置（模型、模型后端等）只对**新会话**生效，已有话题要 `/close` 后重新开始。
- 往主机传文件：SSM 不支持 scp，先 `aws s3 cp ./文件 s3://<HostTransferBucketName>/uploads/`，在主机上再从同一地址下载。`uploads/` 下的文件 7 天后自动删除。
- 主机的根卷上保存着 botmux 的全部状态（`~/.botmux`）。为了防止主机被误替换：主机开了终止保护；AMI 固定在 `infra/cdk/cdk.context.json` 里，**首次部署后把这个文件提交进版本库，之后不要删除里面的 AMI 条目**。

## 换成 LiteLLM

### 原理

容器里的两种 CLI 本来就支持"自有模型后端"：
- Claude Code 说的是 Anthropic Messages 接口（`/v1/messages`）；
- Codex 说的是 OpenAI Responses 接口（`/v1/responses`）。

LiteLLM 代理同时提供这两个接口，所以把每种 CLI 指向 LiteLLM 的地址、用 LiteLLM 的 virtual key、模型名换成 LiteLLM 里配置的名字即可，代码不用改。

```
CLI ──(占位 key)──▶ 容器内的模型代理 127.0.0.1:8765 ──(virtual key)──▶ LiteLLM ──▶ 你配置的模型
                          ▲
             从 AgentCore Identity 取 key（agent 和它运行的命令都拿不到真实 key）
```

原理细节见[技术设计 §3.11](docs/technical-design.md#311-客户自己的模型后端模型代理)。

### 第一步：准备 LiteLLM

1. **网络**：runtime 跑在本栈 VPC 的私有子网里，经 NAT 网关出公网。
   - LiteLLM 有公网 HTTPS 地址：直接可用。建议在 LiteLLM 前面只放行 NAT 网关的公网 IP：
     ```bash
     aws ec2 describe-nat-gateways --region <区域> \
       --filter Name=tag:aws:cloudformation:stack-name,Values=BotmuxAgentCore \
       --query 'NatGateways[].NatGatewayAddresses[].PublicIp'
     ```
   - LiteLLM 在客户内网：要用 VPC 对等连接、Transit Gateway 或 PrivateLink 把本栈 VPC（`10.43.0.0/16`）和 LiteLLM 所在网络打通，并让 runtime 能解析它的域名。
2. **模型**：在 LiteLLM 的 `model_list` 里给两种 CLI 各配一个模型名，这个 `model_name` 就是后面要填的模型名：
   ```yaml
   model_list:
     - model_name: claude-agent            # 填进 botmux:model（Claude Code 用）
       litellm_params:
         model: <provider>/<model>         # 按 LiteLLM 文档填你实际要用的模型
     - model_name: codex-agent             # 填进 botmux:codexModel（Codex 用）
       litellm_params:
         model: <provider>/<model>
   ```
   - Codex 最好映射到原生支持 Responses 接口的 OpenAI 推理模型；映射到其他模型时，LiteLLM 会做格式转换，部分 Codex 功能（比如推理摘要）可能用不了。
   - Claude Code 可以映射到非 Anthropic 模型，但工具调用的效果取决于模型。
3. **key**：为本系统建一个 LiteLLM virtual key（两种 CLI 可以共用，也可以各建一个），**设置预算和限速**：agent 拿不到 key，但能通过容器里的代理调用 LiteLLM。
4. **先自测**：在一台能访问 LiteLLM 的机器上确认两个接口都通：
   ```bash
   curl -s https://litellm.example.com/v1/messages -H "Authorization: Bearer $LITELLM_KEY" \
     -H "anthropic-version: 2023-06-01" -H "content-type: application/json" \
     -d '{"model":"claude-agent","max_tokens":32,"messages":[{"role":"user","content":"ping"}]}'
   curl -s https://litellm.example.com/v1/responses -H "Authorization: Bearer $LITELLM_KEY" \
     -H "content-type: application/json" -d '{"model":"codex-agent","input":"ping"}'
   ```

### 第二步：用部署向导配置

运行 `python3 deploy.py`，在模型来源处选 `own`：

| 向导的问题 | Claude Code | Codex |
|---|---|---|
| bedrock 或 own | `own` | `own` |
| 后端 URL | LiteLLM 的根地址，**不带 `/v1`**，如 `https://litellm.example.com` | **带 `/v1`**，如 `https://litellm.example.com/v1` |
| 模型名 | LiteLLM 里的 `model_name`，如 `claude-agent` | 如 `codex-agent` |
| key 放在哪个请求头 | `Authorization`（LiteLLM 也接受默认的 `x-api-key`） | 默认 `Authorization` |
| 请求头值的前缀 | `Bearer`（用 `x-api-key` 时填 `-`，表示无前缀） | 默认 `Bearer` |
| 后端的访问 key | LiteLLM virtual key（输入时不显示），存进 Identity，名字是 `<前缀>-claude-model-key` | 存进 `<前缀>-codex-model-key` |

其余步骤和[部署步骤](#部署步骤)相同。之前已经用 Bedrock 部署过，重新运行向导改成 `own` 即可。

### 手工配置（不用向导）

1. 把 key 存进 AgentCore Identity（每种 CLI 一个，也可以共用一个）：
   ```bash
   read -s LLM_KEY && aws bedrock-agentcore-control create-api-key-credential-provider \
     --name botmux-claude-model-key --api-key "$LLM_KEY" --region <区域> && unset LLM_KEY
   ```
   记下返回的 `credentialProviderArn` 和 `apiKeySecretArn.secretArn`。以后换 key，把 `create-` 换成 `update-`，不用重新部署。
2. 修改 `infra/cdk/cdk.json`：
   ```json
   "botmux:model": "claude-agent",
   "botmux:claudeModelBackend": {
     "url": "https://litellm.example.com",
     "kind": "anthropic",
     "authHeader": "Authorization",
     "authPrefix": "Bearer ",
     "credentialProviderArn": "<credentialProviderArn>",
     "credentialSecretArn": "<secretArn>"
   },
   "botmux:codexModel": "codex-agent",
   "botmux:codexModelBackend": {
     "url": "https://litellm.example.com/v1",
     "kind": "openai-responses",
     "credentialProviderArn": "<credentialProviderArn>",
     "credentialSecretArn": "<secretArn>"
   }
   ```
   `kind` 固定：Claude Code 是 `anthropic`，Codex 是 `openai-responses`，写错部署会直接报错。`authHeader` / `authPrefix` 不写时，Claude Code 默认 `x-api-key`、无前缀，Codex 默认 `Authorization: Bearer`。
3. 在 `infra/cdk` 下运行 `npx cdk deploy BotmuxAgentCore --outputs-file outputs.json`。

### 验证

新开一个飞书话题（旧话题还用旧配置），让 agent 运行下面的命令。不要直接问模型"你是谁"，它只能按模型名猜。

| CLI | 让 agent 运行 | 走 LiteLLM 时会看到 |
|---|---|---|
| Claude Code | `env \| grep -E "ANTHROPIC_BASE_URL\|ANTHROPIC_API_KEY\|CLAUDE_CODE_USE_BEDROCK\|BOTMUX_MODEL_BACKEND"` | `ANTHROPIC_BASE_URL=http://127.0.0.1:8765`、`ANTHROPIC_API_KEY=botmux-model-proxy`（占位 key）、`CLAUDE_CODE_USE_BEDROCK=0`、`BOTMUX_MODEL_BACKEND_URL=<LiteLLM 地址>` |
| Codex | `grep -E '^model\|base_url\|env_key' $CODEX_HOME/config.toml; env \| grep BOTMUX_MODEL` | `model_provider = "botmux-backend"`、`base_url = "http://127.0.0.1:8765"`、`BOTMUX_MODEL_BACKEND_URL=<LiteLLM 地址>` |

同时在 LiteLLM 后台的 Logs / Usage 里应该能看到对应的请求。端到端测试的 `keycheck` 场景也能验证这一点（见[测试](#测试)）。

### 注意事项

- **只对新会话生效**：改了后端的话题要 `/close` 后重新开始。删掉 Identity 里的凭证后，还在用它的会话会失败。
- **数据流向变了**：换成 LiteLLM 后，模型调用不再经过 Bedrock，提示词和文件内容发给 LiteLLM 及它背后的模型。上面的 Bedrock 数据保留设置、`codexModelRegion` 对这种 CLI 不再起作用。
- **用量和费用**：卡片和 CloudWatch 上的 token 数照常显示（来自 CLI 自己的统计）。Claude Code 估算的费用按模型名计算，模型名不是 Anthropic 官方名字时不准，以 LiteLLM 后台为准。
- **bot 里的模型名**：bot 配置或 botmux 的模型设置如果指定了模型，也要用 LiteLLM 里的名字。
- **后台小模型**：如果 LiteLLM 日志里出现找不到 `claude-haiku-*` 之类模型名的请求，说明 Claude Code 在用默认的小模型做后台任务，在 `model_list` 里给这个名字也配一个映射即可。
- **测试情况**：这套"自有模型后端"在 2026-11-02 用一个同时提供 Anthropic Messages 和 OpenAI Responses 接口的网关测试过（两种 CLI 都能对话、执行命令、上报用量，agent 只看得到占位 key），**还没有在 LiteLLM 上实测**。建议部署后按上面的"验证"走一遍，再跑一次 `keycheck` 场景。

### 切回 Bedrock

重新运行 `python3 deploy.py`，模型来源选 `bedrock`；或者把 `cdk.json` 里的 `botmux:claudeModelBackend` / `botmux:codexModelBackend` 改回 `null`、模型名改回 Bedrock 模型 ID，再部署。Identity 里的 key 不会自动删除，不用了可以 `aws bedrock-agentcore-control delete-api-key-credential-provider --name <名字>`。

## 可选功能

### 发布技能

```bash
.venv/bin/python infra/registry/publish_skill.py <技能目录>/SKILL.md
```

`SKILL.md` 开头要有 YAML frontmatter，至少包含 `name` 和 `description`。Registry ID 默认从 `infra/cdk/outputs.json` 读取。同名技能已经存在时会原地更新并重新审批。审批过的技能从下一轮起自动装进 agent。

### 用 microVM 跑短任务

AgentCore Runtime 也可以用 serverless 的 microVM 运行同一个镜像：启动快，按实际用量计费。在 `cdk.json` 里设置 `"botmux:microvmAgents": ["claude"]` 后部署，会**新增** runtime `botmux_claude_code_mvm`，现有的 EC2 runtime、会话和卷都不受影响。然后新建一个 bot 接上它：

```bash
botmux setup add --create-app --allowed-users <owner> --app-name botmux-claude-mvm
configure-bot.sh --agent claude --compute microvm --app-id <新 bot 的 larkAppId>
```

| | EC2（默认） | microVM |
|---|---|---|
| 工作区 | EBS 卷，默认 30 GiB | 托管的会话存储，**每个会话最多 1 GB**（预览功能） |
| 会话的最长时间 | 14 天 | 8 小时 |
| 闲置的工作区 | `/close` 满 7 天后删除 | 闲置 14 天后自动清除 |
| 部署新版本 | 卷不受影响 | **runtime 每次更新版本（比如重建镜像），所有会话的工作区都会被清空** |

⚠️ **Codex 目前不能用 microVM**：microVM 的会话存储不支持 SQLite 需要的文件锁，Codex 的状态数据库写不进去，从每个话题的第二轮起就会报 `list_turns is not supported yet`。所以 `microvmAgents` 里不要写 `codex`，Codex 用 EC2。原因和可行的改法见技术设计 §3.10。Claude Code 用 JSONL 文件存对话，没有这个问题。

适合任务短、文件小、对等待时间敏感的场景；需要长期保留工作区、文件多（比如 Maven 依赖很容易超过 1 GB）的，继续用 EC2。

### 以后接入飞书和其他 MCP（预留）

这一版没有接入任何业务 MCP。以后要让 agent 读写飞书文档或调用内部系统，做法是给 Gateway 再加一个目标，镜像和 provider 都不用改；凭证由 Gateway 从 AgentCore Identity 取，不进容器。

经 Gateway 只能用**应用身份**：比如新建一个只读文档的飞书应用，员工把文档分享给这个应用后 agent 才能读到；所有员工共用这个应用的权限，分享给它的文档，任何能用 agent 的员工都能读到。按员工本人的飞书权限访问，需要 provider 另做授权流程。步骤和注意事项见[技术设计 §3.8](docs/technical-design.md#38-gateway-和以后接入的-mcp)。

### 在本机运行 botmux（不用 botmux 主机）

1. 把 `botmux:hostEnabled` 设为 `false` 后部署。
2. 在 `provider/` 目录下运行 `npm ci`。
3. 按 [`examples/bots.json.example`](examples/bots.json.example) 配置 bot，`cliPathOverride` 指向本仓库 `provider/bin/botmux-agentcore-runner.mjs` 的绝对路径，字段说明见[bot 配置参考](#bot-配置参考)。

provider 会使用本机的默认 AWS 凭证。要用最小权限，可以配置一个 assume 部署输出 `ProviderRoleArn` 的 profile，再在 bot 的 `env` 里设置 `AWS_PROFILE`。

## 部署参考

### 部署参数

部署向导会逐项询问这些参数，也可以直接修改 `infra/cdk/cdk.json` 的 `context`。

| 键 | 含义 | 默认值 |
|---|---|---|
| `botmux:account` / `botmux:region` | 部署目标 | 当前账号 / `ap-northeast-1` |
| `botmux:namePrefix` | 所有固定资源名的前缀，1–6 个小写字母或数字。**部署之后不要再改**：改了会替换 runtime 和 capacity provider，删除所有会话和卷 | `botmux` |
| `botmux:instanceTypes` | AgentCore 实例规格 | `["m7g.large"]` |
| `botmux:workspaceGiB` | 每个话题的卷大小 | `30` |
| `botmux:instanceIdleSeconds` | 实例空闲多久后停止 | `1800` |
| `botmux:sessionIdleSeconds` | 会话空闲多久后结束 | `1800` |
| `botmux:model` | Claude Code 的模型（Bedrock 模型 ID，或 LiteLLM 里的模型名） | `global.anthropic.claude-sonnet-5-5` |
| `botmux:claudeModelBackend` / `botmux:codexModelBackend` | 自有模型后端（LiteLLM 等），`null` 表示用 Bedrock。见[换成 LiteLLM](#换成-litellm) | `null` |
| `botmux:codexEnabled` | 是否部署 Codex 的 runtime | `true` |
| `botmux:codexModel` / `botmux:codexModelRegion` | Codex 的模型，以及用 Bedrock 时的调用区域 | `openai.gpt-6.1-sol` / `us-east-1` |
| `botmux:microvmAgents` | 哪些 CLI 再加一个 microVM runtime，只建议 `["claude"]` | `[]` |
| `botmux:retentionDays` | `/close` 后卷的保留天数 | `7` |
| `botmux:staleDays` | 未关闭的会话多少天没消息后告警 | `14` |
| `botmux:logRetentionDays` | 日志保留天数 | `30` |
| `botmux:imageWithGradle` | 镜像里是否预装 Gradle 8（约 130 MB） | `false` |
| `botmux:hostEnabled` | 是否创建 botmux 主机 | `true` |
| `botmux:hostInstanceType` / `botmux:hostVolumeGiB` | botmux 主机的规格和根卷大小 | `t4g.large` / `30` |
| `botmux:botmuxVersion` | 主机上安装的 botmux 版本（release tag，如 `v3.56.0`，或 `latest`）。留空时装本项目测试过的 `v3.56.0`。botmux 几乎每天发版，新版本常常改 remote-runner 协议和给模型的提示，换版本前要先测 | `""` |

- ⚠️ **`instanceTypes`、`workspaceGiB`、`instanceIdleSeconds` 只能在创建时设置**，修改会替换 capacity provider，**删除所有话题的实例和卷**。向导检测到这种修改时会要求输入 `DELETE-VOLUMES` 确认。
- **同一个账号和区域里部署第二套**：换一个 `botmux:namePrefix`，并用 `-c botmux:stackName=<另一个栈名>` 指定栈名。

### 手工部署

不用向导时：先在 `infra/cdk/cdk.json` 里至少把 `botmux:account` 改成你的账号（用 LiteLLM 时再按上文填后端），然后：

```bash
(cd provider && npm ci) && (cd reaper && npm ci) && (cd infra/cdk && npm ci)
cd infra/cdk
npx cdk bootstrap aws://<account>/<region>       # 每个账号和区域只需要做一次
npx cdk deploy BotmuxAgentCore --outputs-file outputs.json
```

### 部署输出

| 输出 | 用途 |
|---|---|
| `BotmuxHostConnect` / `BotmuxHostInstanceId` | 登录 botmux 主机 |
| `HostTransferBucketName` | 往主机上传文件用的 S3 桶 |
| `RuntimeArn`、`CapacityProviderId`、`CodexRuntimeArn`、`CodexCapacityProviderId`、`MicrovmRuntimeArn`、`LedgerTable` | bot 配置用，`configure-bot.sh` 会自动读取 |
| `GatewayUrl`、`RegistryId`、`ProviderRoleArn` | 排查问题和发布技能时用 |

### 删除整个栈

1. 先在各个话题里 `/close`，等回收 Lambda 删除卷，或者接受卷随 capacity provider 一起被删除。
2. 关闭 botmux 主机的终止保护，否则 `cdk destroy` 会失败：
   ```bash
   aws ec2 modify-instance-attribute --instance-id <BotmuxHostInstanceId> --no-disable-api-termination
   ```
3. 在 `infra/cdk` 下运行 `npx cdk destroy BotmuxAgentCore`。
4. 回收记录表和 KMS 密钥设置为删除栈时保留，Identity 里的 key 不归 CDK 管，需要的话手动删除。

## bot 配置参考

`configure-bot.sh` 会写好下面这些字段；在本机运行 botmux 时要手工配置 `~/.botmux/bots.json`：

- `cliId` 和 `backendType` 都是 `remote-runner`，`cliPathOverride` 指向 provider 入口。
- `remoteRunner.expectedProvider` 设为 `agentcore`，`handshakeTimeoutMs` 设为 `300000`（第一条消息要等冷启动）。
- `remoteRunner.requiredCapabilities`：除了七项基础能力，下面这些要列出来才会生效：

| 能力 | 不列会怎样 |
|---|---|
| `session_tool_schedule` | agent 不能管理定时任务 |
| `session_tool_schedule_actor` | 由 bot 发起的那一轮不能替 owner 管理定时任务（还要在接收方 bot 上配置 `botActorOwnerBindings`） |
| `outbound_message_final` | 不能发带图的最终回复 |
| `turn_recovery` | 重启时不会接回正在执行的那一轮 |

`env` 里的变量：

| 变量 | 必填 | 值 |
|---|---|---|
| `AGENTCORE_RUNTIME_ARN` | 是 | 部署输出 `RuntimeArn`（Codex 用 `CodexRuntimeArn`，microVM 用 `MicrovmRuntimeArn`） |
| `AGENTCORE_CAPACITY_PROVIDER_ID` | EC2 runtime 必填 | 部署输出 `CapacityProviderId`（Codex 用 `CodexCapacityProviderId`）；microVM 不设 |
| `AGENTCORE_LEDGER_TABLE` | 是 | 部署输出 `LedgerTable` |
| `AWS_REGION` | 是 | 部署所在的区域 |
| `AGENTCORE_POLL_INTERVAL_MS` / `AGENTCORE_POLL_GIVE_UP_MS` | 否 | 轮询间隔（默认 1 秒）/ 轮询连续失败多久后放弃这一轮（默认 5 分钟） |
| `AWS_PROFILE` | 否 | 只在本机运行时使用 |

改完 `bots.json` 后要运行 `botmux restart`。

## 在哪里看

| 看什么 | 在哪里 |
|---|---|
| 每轮的 trace 和 token；每个会话、整个 agent 的 token 合计 | CloudWatch → GenAI Observability → Bedrock AgentCore → `botmux_claude_code` 或 `botmux_codex`。一轮对话对应一个 trace，会话 ID 是 `bmx-<botmux 会话 ID>` |
| 按用户统计的用量 | GenAI Observability → Coding Agent Insights |
| 运行时日志 | CloudWatch 日志组 `/aws/bedrock-agentcore/runtimes/<runtime 名>-*-DEFAULT`。Codex 的 stderr 以 `[codex]` 开头 |
| botmux 主机的安装日志 / botmux 日志 | 主机上的 `/var/log/cloud-init-output.log` / `~/.botmux/logs/`（provider 的诊断输出以 `[agentcore-runner]` 开头） |
| 镜像构建日志 | CodeBuild 项目 `BotmuxAgentCore-container-builder` |
| Agent Registry 里的技能 | **AWS Agent Registry** 控制台（控制台搜索框里搜 Agent Registry），区域选部署区域 |
| 每个会话的回收状态 | DynamoDB 表（部署输出 `LedgerTable`） |
| 回收任务的指标和告警 | CloudWatch 命名空间 `botmux-agentcore/Reaper`。这三个告警（孤儿实例、孤儿卷、删除失败）默认没有通知对象，要自己接 SNS |

AgentCore 的实例和卷是 **EC2 托管资源**，默认在 EC2 控制台和 `describe-instances` / `describe-volumes` 里看不到，但会一直计费。查看时加 `--include-managed-resources`，或者在 EC2 控制台的账户属性里打开托管资源可见性。

## 数据保存在哪里

| 位置 | 内容 | 保留多久 |
|---|---|---|
| 话题的工作区（EBS 卷或 microVM 会话存储） | agent 的对话记录、每轮的事件日志、附件、工作文件 | EC2：`/close` 后 7 天删除，**不归档**；microVM：闲置 14 天或 runtime 更新版本时清空 |
| CloudWatch Logs 运行时日志组 | trace 里有**完整的提示词、回复和工具输出** | KMS 加密，默认 30 天（`botmux:logRetentionDays`） |
| botmux 主机 `~/.botmux` | botmux 的会话数据库和日志 | 一直保留，直到主机被删 |
| 飞书 | 话题里的消息 | 按飞书的策略 |
| DynamoDB 回收记录表 | 只有会话状态，没有对话内容 | 删栈时保留 |
| 模型后端 | Bedrock 按数据保留设置；LiteLLM 按客户自己的配置 | — |

有合规要求时，重点看 CloudWatch 的保留期，以及工作区删除后对话无法恢复这两点。

## 测试

```bash
(cd containers && ../.venv/bin/python -m pytest -q tests)
(cd provider && npm test)
(cd reaper && npm test)
bash host/test/test-configure-bot.sh
```

provider 的测试和端到端测试要用 botmux 源码里的协议解析器，默认找同级目录 `../botmux`，也可以用 `BOTMUX_SRC` 指定。源码版本要和主机上的 botmux 一致（`v3.56.0`）：

```bash
mkdir -p /tmp/botmux-v3.56.0 && curl -fsSL https://codeload.github.com/deepcoldy/botmux/tar.gz/refs/tags/v3.56.0 \
  | tar -xz -C /tmp/botmux-v3.56.0
export BOTMUX_SRC=/tmp/botmux-v3.56.0/botmux-3.56.0/src
```

端到端测试会真正开一个 AgentCore 会话，会产生费用。它像 botmux 一样驱动 provider：

```bash
cd provider
AWS_REGION=<区域> AGENTCORE_RUNTIME_ARN=... AGENTCORE_CAPACITY_PROVIDER_ID=... AGENTCORE_LEDGER_TABLE=... \
E2E_SCENARIO=keycheck node test/e2e-agentcore.mjs
```

| `E2E_SCENARIO` | 验证什么 |
|---|---|
| 不设 | 两轮对话，第二轮记得第一轮的内容；上报了用量 |
| `steer` | 一轮进行中从终端插话（仅 Claude Code） |
| `tools` | 容器内的 `botmux send` / `history`，以及 Registry 的 MCP 工具 |
| `java` | 新建一个 Java 8 的 Maven 项目，`mvn test` 通过 |
| `keycheck` | 用自有模型后端（LiteLLM）时：这一轮能正常完成，agent 只看得到占位 key `botmux-model-proxy` |
| `persist` | 写一个文件后 `/close`，再"恢复会话"，文件和对话都还在 |

测 Codex 时把 `AGENTCORE_RUNTIME_ARN` 和 `AGENTCORE_CAPACITY_PROVIDER_ID` 换成 `CodexRuntimeArn` 和 `CodexCapacityProviderId`；测 microVM 时用 `MicrovmRuntimeArn`，不设 `AGENTCORE_CAPACITY_PROVIDER_ID`。测试结束时只 `/close`，卷 7 天后自动回收。

## 常见问题

| 现象 | 原因和处理 |
|---|---|
| 在飞书里发消息完全没反应 | 看 `botmux status` 和 `~/.botmux/logs/` 里有没有这个 AppID 的 `[ws]` 连接记录。改了 `bots.json` 后没有 `botmux restart`，新应用不会连上；发消息的人不在 `allowedUsers` 里也不会回应 |
| 报"无法启动 Remote Runner：找不到可执行文件「botmux-remote-runner」" | 这个 bot 还没接到 AgentCore，运行 `configure-bot.sh --agent claude`（或 `codex`） |
| 报"找不到可执行文件「…/botmux-agentcore-runner.mjs」"，日志里是 `EACCES` | 从 S3 同步下来的文件不带执行权限。运行 `update.sh` 或 `configure-bot.sh` 会自动补上 |
| 第一条消息很久没有输出 | 冷启动正常要 55–100 秒；超过 5 分钟会报超时，到 `~/.botmux/logs/` 里找 `[agentcore-runner]` 开头的行 |
| Codex 报 `data retention mode 'none' is not available for this model` | `codexModelRegion` 的 bedrock-mantle 数据保留模式是 `none`，见[选择模型后端](#选择模型后端)里的"Bedrock 数据保留" |
| Codex 报 `codex exited with code 1 … list_turns is not supported yet` | 这个 bot 接的是 Codex 的 microVM runtime，Codex 不能用 microVM。改回 EC2：`configure-bot.sh --agent codex`，然后在新话题里继续 |
| 用 LiteLLM 时报 401 / 403 | key 或请求头不对：确认 Identity 里存的是 LiteLLM virtual key，请求头和前缀与 LiteLLM 的要求一致（`Authorization: Bearer <key>`）。换 key 用 `update-api-key-credential-provider` |
| 用 LiteLLM 时报 502 `backend unreachable` | runtime 连不上 LiteLLM，检查网络（见[准备 LiteLLM](#第一步准备-litellm)） |
| 第一次失败的会话一直处于 active | provider 从没启动成功，botmux 关不掉它。修好之后在那个话题里发 `/close` |
| 报 `AccessDenied` 或凭证相关的错误 | 在 botmux 主机上 provider 用实例角色，不要在 bot 的 `env` 里设置 `AWS_PROFILE` 或密钥 |
| 主机上找不到 `botmux` 或 `configure-bot.sh` | 没有切换到 `ec2-user`（`sudo su - ec2-user`），或者首次启动的安装还没跑完 |

## 已知限制

- 支持 Claude Code 和 Codex；接入其他 CLI 见 [`docs/extending.md`](docs/extending.md)。
- Codex 不能用 microVM；不显示上下文占用，Web 终端里不能插话。
- 冷启动约 55–100 秒；空闲 30 分钟后再发消息，也要等这么久。
- agent 回复只能带文字和图片，不能发文件、语音和卡片；卡片上的停止按钮、零注入、担任编排者、`/adopt` 都不可用，见[技术设计 §5](docs/technical-design.md#5-和原生-botmux-的功能差异)。
- 卷被回收后，原来的对话和工作区都无法恢复。
- 自有模型后端（LiteLLM）还没有在 LiteLLM 上实测过。
