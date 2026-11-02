# botmux × Amazon Bedrock AgentCore

让 botmux 的每个飞书话题在 **Amazon Bedrock AgentCore Runtime（Instances 计算类型）** 上各自运行一个编码 CLI：**Claude Code** 或 **Codex**。每个话题有一台独立的 EC2 实例和一块持久的 EBS 工作区，每一轮对话的 trace 和 token 用量都能在 CloudWatch 里看到。

- **模型**：默认通过 Bedrock 调用。Claude Code 用 Anthropic 模型；Codex 用 Bedrock 上的 OpenAI 模型。也可以改接客户自己的模型后端（见[使用自己的模型后端](#使用自己的模型后端可选)）。
- **botmux**：跑在 AWS 上的一台 EC2 里，也可以继续跑在本机。

| 文档 | 内容 |
|---|---|
| 本文 | 架构、使用方式、运行参数、前置条件、部署 |
| [`docs/technical-design.md`](docs/technical-design.md) | 实现细节：Remote Runner provider、Claude Code 和 Codex 容器、模型代理、可观测性，以及和原生 botmux 的功能差异 |
| [`docs/extending.md`](docs/extending.md) | 再接入其他 CLI（比如 OpenCode）：哪些能复用，哪些要改；Codex 是怎么接进来的 |
| [`PLAN.md`](PLAN.md) | 设计决策、进度和待办 |
| [`docs/spike-results.md`](docs/spike-results.md) | 阶段 0 对 AgentCore 行为的实测 |

## 架构

```
飞书 ⇄ botmux（AWS 上的 EC2，私有子网）⇄ provider（同一台机器上的 Node 进程）
                                              │ InvokeAgentRuntime（每个话题一个会话）
                                              ▼
              AgentCore Runtime（Instances）：每个话题一台 EC2 + 一块 EBS 卷（/mnt/workspace）
                └─ 容器：Claude Code（botmux_claude_code）或 Codex（botmux_codex）
                     ├─ 模型：Bedrock；或经容器内的代理接客户自己的后端
                     ├─ AgentCore Gateway ─▶ GitHub MCP（建分支、提交、开 PR）、Agent Registry MCP
                     ├─ git：只读 GitHub 凭证（clone、fetch、pull）
                     └─ botmux 命令：发进度和图片、查历史、定时任务（经 provider 回到 botmux）
```

| 组件 | 作用 |
|---|---|
| botmux 主机 | 一台 EC2，运行 botmux daemon 和 provider。没有公网 IP，不开入站端口，用 SSM Session Manager 登录 |
| provider | botmux 的 `remote-runner` 后端。botmux 为每个会话启动一个 provider 进程，由它把对话转给 AgentCore |
| AgentCore Runtime | 每种 CLI 一个 runtime：`botmux_claude_code` 和 `botmux_codex`，各有自己的 capacity provider。每个话题一个会话，即一台 EC2 实例和一块 EBS 卷，卷上保存代码、对话记录和技能 |
| Gateway | 给 Claude 提供 GitHub 和 Registry 两组 MCP 工具。有写权限的 GitHub token 只放在 Gateway 里，不进容器 |
| Agent Registry | 存放审批过的技能。已审批的技能每轮自动装进 Claude Code 和 Codex；agent 也能通过 Gateway 上的 Registry 工具搜索和读取这些技能 |
| 回收记录表 + 回收 Lambda | 记录每个会话的状态，会话关闭满 7 天后删除它的实例和卷 |

## 能做什么

- **在飞书话题里和 Claude Code 对话**：每轮一张实时更新的卡片，显示进度、工具调用和结果、本轮和累计的 token 用量，以及上下文窗口用了多少。
- **处理代码仓库**：
  - 新话题可以自动 clone 指定的 GitHub 仓库；
  - Claude 能运行 `git clone/fetch/pull`，也能通过 GitHub MCP 工具建分支、推送提交、开 PR；
  - 示例技能 [`github-pr-via-gateway`](examples/skills/github-pr-via-gateway/SKILL.md) 教它怎么做这些。
- **开发环境**：镜像里预装了 JDK 8、Maven 3.9，以及 git、ripgrep、jq、curl、wget、zip/unzip、make。Gradle 8 默认不装，因为它要占约 130 MB，而用 Gradle 的项目一般自带 `./gradlew`；需要时把 `botmux:imageWithGradle` 设为 `true`。Maven 本地仓库（`/mnt/workspace/.m2`）和 Gradle 缓存（`/mnt/workspace/.gradle`）放在话题的卷上，实例重启后不用重新下载依赖。没有 C 编译器、数据库客户端、Node.js 和 Docker；需要的话可以加进 Dockerfile（见技术设计 §3.1），或者让 agent 装到 `/mnt/workspace/tools`，装在系统目录里的软件在实例重启后会丢失。
- **Web 终端**：实时查看这一轮的画面；一轮进行中可以插话，也可以停止当前这一步。
- **botmux 命令**：Claude 可以发进度消息和图片（最多 4 张）、@人、读群聊历史、管理定时任务，也可以发带图的最终回复。
- **重启不丢结果**：botmux 或 provider 重启时，正在执行的那一轮会被接回来，结果照常回到话题里。

**Codex 和 Claude Code 的区别**：上面这些 Codex 都支持，只有三项不同：
- 卡片上不显示上下文占用，因为 Codex 不提供这个数据；
- Web 终端里不能插话，只能用 Ctrl+C / Esc 停止当前这一步；
- trace 里的工具调用 span 由驱动根据 Codex 的事件生成，而不是由 OpenInference 插桩生成。

一个飞书 bot 只对应一种 CLI。两种都要用，就建两个 bot。

和原生 botmux（CLI 和 botmux 跑在同一台机器上）相比，有些功能用不了，比如零注入、担任编排者、语音总结、卡片上的停止按钮、`/adopt`。完整对照见 [技术设计 §5](docs/technical-design.md#5-和原生-botmux-的功能差异)。

## 使用方式

### 在飞书里

| 操作 | 说明 |
|---|---|
| 在话题里发第一条消息 | 新建远端会话。因为要开一台 EC2，**第一条消息大约要等 55–100 秒**才开始有输出 |
| 接着发消息 | 多轮对话，Claude 记得之前的内容 |
| 发图片或文件 | 附件随这一轮一起传到远端，Claude 可以直接打开，合计不超过 20 MiB |
| `/close` | 关闭会话：停掉正在执行的一轮和远端会话。卷保留 7 天，期间可以"恢复会话" |
| 点"恢复会话" | 接上原来的对话和工作区。如果卷已经被回收，会提示你开新会话 |

Claude 的工作目录是 `/mnt/workspace/project`。配置了 `AGENTCORE_GIT_REPO` 时，这个目录就是该仓库的 checkout。需要别的仓库时，让 Claude 把它 clone 到 `/mnt/workspace` 下，地址用 `https://github.com/...` 的形式。

### Web 终端

点卡片上的终端链接即可打开。在 AWS 上运行时，要先做端口转发，见[部署第 6 步](#6-访问-dashboard-和-web-终端)。终端里看到的是 provider 渲染出来的画面，不是真终端：

| 操作 | 效果 |
|---|---|
| 输入文字后回车 | 插话：这段话排进正在进行的这一轮，Claude 读到后接着干，最后仍以这一轮的回复收尾。卡片上会出现"↳ 用户插话：…" |
| Ctrl+C 或 Esc | 停止当前这一步：这一轮以"已取消"结束，会话不关闭 |
| 一轮结束后输入 | 不起作用，要在飞书话题里发消息开始下一轮 |

## 运行参数和生命周期

| 时间 / 参数 | 值 | 说明 |
|---|---|---|
| 新话题冷启动 | 约 55–100 秒 | 开 EC2、挂卷 |
| 会话空闲超时 | 30 分钟（`sessionIdleSeconds`） | 30 分钟没有新消息，AgentCore 结束会话、停掉容器 |
| 实例空闲超时 | 30 分钟（`instanceIdleSeconds`） | 实例停掉，不再产生计算费用；**卷保留**，继续按 EBS 计费 |
| 空闲后再发消息 | 约 55–100 秒，和冷启动一样 | 新开一台实例，挂回同一块卷，接上原来的对话 |
| 一轮进行中 | 不会因空闲被回收 | 容器在一轮进行中会报告自己忙碌 |
| `/close` 之后卷的保留期 | 7 天（`retentionDays`） | 7 天内可以恢复；满 7 天后，回收 Lambda 删除实例和卷，之后无法恢复 |
| 回收 Lambda | 每小时运行一次 | 删除过期的卷；发现孤儿实例、孤儿卷或删除失败时告警 |
| 长期没有消息、也没关闭的会话 | 14 天（`staleDays`）后告警 | 只告警，不删除，卷会一直保留 |
| 实例规格 / 卷大小 | `m7g.large` / 30 GiB 加密 gp3 | 每个话题一份 |

**空闲停机之后，上下文从哪里恢复**：对话记录不在实例上，而是在话题自己的卷上：`/mnt/workspace/.claude` 下是 Claude Code 的对话记录，`/mnt/workspace/project` 下是代码。botmux 保存了这个话题对应的远端会话 ID 和 Claude 会话 ID。你再发消息时，AgentCore 新开一台实例并挂回同一块卷，Claude Code 从卷上读回对话记录，接着往下聊。

**恢复不了的内容**：
- 进程和内存里的状态，比如后台进程、启动过的服务、环境变量；
- `/mnt/workspace` 以外的文件，比如 `/tmp` 里的文件、装到系统目录里的软件包。

另外，Bedrock 的提示词缓存只保留几分钟，所以空闲后的第一轮要把整段对话重新算一遍，这一轮的输入 token 和费用会比平常高。

## 前置条件

### AWS

| 要求 | 说明 |
|---|---|
| AWS 账号和部署权限 | 部署时会创建 IAM 角色、VPC、EC2、ECR、CodeBuild、Lambda、DynamoDB、KMS、S3 和 AgentCore 资源，建议用有管理员权限的身份部署 |
| 区域 | 区域里要同时有 AgentCore Runtime（含 Instances 计算类型）、Gateway、Identity 和 Agent Registry。默认是东京 `ap-northeast-1`，新加坡没有 Agent Registry |
| Bedrock 模型权限 | Claude Code：模型 `global.anthropic.claude-sonnet-5-5`（`botmux:model`）在部署区域可用，且账号已开通。Codex：OpenAI 模型 `openai.gpt-6.1-sol`（`botmux:codexModel`）在 `botmux:codexModelRegion` 可用 |
| Codex 的模型区域 | Codex 通过 Bedrock 的 OpenAI 兼容接口（`bedrock-mantle`）调用模型。截至 2026-11-01，东京的这个接口还没有 GPT 系列模型，所以默认用 **us-east-1**：**提示词和代码会发到 us-east-1 处理**。有数据驻留要求时，要改 `botmux:codexModelRegion`，或者改用自己的模型后端 |
| CloudWatch Transaction Search | 在 CloudWatch 控制台的 Application Signals → Transaction Search 里启用。启用后，trace 会写进 CloudWatch Logs，GenAI Observability 才能显示 trace。每个账号和区域只需设置一次 |
| CDK bootstrap | 目标账号和区域执行过 `cdk bootstrap`（见部署第 3 步） |

### 其他账号

| 要求 | 说明 |
|---|---|
| GitHub | 两份 fine-grained PAT：一份读写（Contents、Pull requests、Issues，只勾选需要的仓库），一份只读 |
| 飞书 | 能创建企业自建应用的账号。`botmux setup` 会引导你创建应用并配置权限 |

### 部署用的本机工具

| 工具 | 版本 | 用途 |
|---|---|---|
| Node.js 和 npm | ≥ 20 | 运行 CDK 和 provider |
| AWS CLI | v2 | 部署凭证、创建 Identity 凭证、上传文件 |
| [Session Manager 插件](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html) | 最新版 | 登录 botmux 主机、端口转发 |
| git | 任意 | 获取本仓库 |
| Python | ≥ 3.11 | 可选：发布技能、跑容器测试。在仓库根目录建一个虚拟环境：`python3 -m venv .venv && .venv/bin/pip install boto3` |

**不需要 Docker**：容器镜像在部署时由 CodeBuild 构建。

**也不需要单独安装 AWS CDK**：它是 `infra/cdk` 的开发依赖，`npm ci` 时会一并装上。

**部署完成后，下面这些不用手工处理**：
- botmux 主机由 `cdk deploy` 创建；
- provider 代码由 `cdk deploy` 从本仓库自动发布到中转桶；
- 主机首次启动时，user data 会自动装好 botmux、Node 和 provider。

需要人工完成的只有：
- 创建两份 GitHub PAT、修改 `cdk.json`（部署第 1–2 步）；
- 登录主机，运行 `botmux setup`，用飞书扫码创建应用（部署第 4 步）。

## 部署

整个系统是一个 CDK 栈 `BotmuxAgentCore`。

### 1. 在 AgentCore Identity 里创建两份 GitHub PAT

| 名称 | 权限 | 给谁用 |
|---|---|---|
| `botmux-github-pat` | 读写 | Gateway（GitHub MCP） |
| `botmux-github-readonly` | 只读 | 容器里的 git |

在自己的终端里执行。用 `read -s` 输入 token，它不会出现在命令历史里：

```bash
read -s GH_PAT && aws bedrock-agentcore-control create-api-key-credential-provider \
  --name botmux-github-pat --api-key "$GH_PAT" --region ap-northeast-1 && unset GH_PAT
read -s GH_PAT && aws bedrock-agentcore-control create-api-key-credential-provider \
  --name botmux-github-readonly --api-key "$GH_PAT" --region ap-northeast-1 && unset GH_PAT
```

把返回结果里的 `credentialProviderArn` 和 `apiKeySecretArn` 填进下一步的 `cdk.json`。以后要换 token，把命令里的 `create-` 换成 `update-` 即可，不用重新部署。

### 2. 修改 `infra/cdk/cdk.json` 的 `context`

仓库里的 `cdk.json` 填的是示例账号的值。在新环境里，至少要改这几项：
- `botmux:account`；
- 四个 GitHub PAT 的 ARN，换成第 1 步返回的值。

`cdk.context.json` 里是 CDK 查询结果的缓存，比如可用区和 botmux 主机的 AMI。缓存按账号和区域分开记录，首次部署时会自动加上你账号的条目，不用手工改，但要把它提交进版本库（见第 5 步的说明）。

| 键 | 含义 | 默认值 |
|---|---|---|
| `botmux:account` / `botmux:region` | 部署目标 | `ap-northeast-1` |
| `botmux:namePrefix` | 所有固定资源名的前缀（runtime、capacity provider、Gateway、Registry、日志组、ECR 仓库、实例角色），1–6 个小写字母或数字。**部署之后不要再改**：改了会替换 runtime 和 capacity provider，删除所有会话和卷 | `botmux` |
| `botmux:instanceTypes` | AgentCore 实例规格 | `["m7g.large"]` |
| `botmux:workspaceGiB` | 每个话题的卷大小 | `30` |
| `botmux:instanceIdleSeconds` | 实例空闲多久后停止 | `1800` |
| `botmux:sessionIdleSeconds` | 会话空闲多久后结束 | `1800` |
| `botmux:model` | 默认模型 | `global.anthropic.claude-sonnet-5-5` |
| `botmux:retentionDays` | `/close` 后卷的保留天数 | `7` |
| `botmux:staleDays` | 未关闭的会话多少天没消息后告警 | `14` |
| `botmux:logRetentionDays` | 日志保留天数 | `30` |
| `botmux:githubPatProviderArn` / `botmux:githubPatSecretArn` | 读写 PAT | |
| `botmux:githubReadOnlyProviderArn` / `botmux:githubReadOnlySecretArn` | 只读 PAT | |
| `botmux:githubTargetEnabled` | 是否创建 Gateway 的 GitHub 目标 | `true` |
| `botmux:codexEnabled` | 是否部署 Codex 的 runtime | `true` |
| `botmux:codexModel` / `botmux:codexModelRegion` | Codex 的默认模型和调用区域 | `openai.gpt-6.1-sol` / `us-east-1` |
| `botmux:imageWithGradle` | 镜像里是否预装 Gradle 8（约 130 MB） | `false` |
| `botmux:microvmAgents` | 哪些 CLI 再加一个 microVM runtime，例如 `["claude"]`。见[用 microVM 跑短任务](#用-microvm-跑短任务可选) | `[]` |
| `botmux:claudeModelBackend` / `botmux:codexModelBackend` | 客户自己的模型后端，`null` 表示用 Bedrock。见[使用自己的模型后端](#使用自己的模型后端可选) | `null` |
| `botmux:hostEnabled` | 是否创建 botmux 主机 | `true` |
| `botmux:hostInstanceType` / `botmux:hostVolumeGiB` | botmux 主机的规格和根卷大小 | `t4g.large` / `30` |
| `botmux:botmuxVersion` | 主机上安装的 botmux 版本，留空表示最新版 | `""` |

- **`githubTargetEnabled`**：Gateway 创建 GitHub 目标时，会立刻用 PAT 列出 GitHub 的工具；如果 PAT 还是占位值，创建会失败。这种情况下可以先设为 `false` 部署，换成真实 token 后再改回 `true`。
- **同一个账号和区域里部署第二套**：换一个 `botmux:namePrefix`，并用 `-c botmux:stackName=<另一个栈名>` 指定另一个栈名（默认是 `BotmuxAgentCore`），例如 `npx cdk deploy -c botmux:namePrefix=team2 -c botmux:stackName=BotmuxAgentCoreTeam2`。`namePrefix` 保持 `botmux` 时，所有资源名都和之前完全一样。
- ⚠️ **`instanceTypes`、`workspaceGiB`、`instanceIdleSeconds` 只能在创建时设置。** 修改其中任何一个都会替换 capacity provider，并**删除所有话题的实例和卷**。

### 3. 部署

```bash
(cd provider && npm ci) && (cd reaper && npm ci) && (cd infra/cdk && npm ci)
cd infra/cdk
npx cdk bootstrap aws://<account>/<region>       # 每个账号和区域只需要做一次
npx cdk deploy BotmuxAgentCore --outputs-file outputs.json
```

首次部署要创建 VPC、构建镜像、启动 botmux 主机，耗时较长。部署输出里有后面要用的值：

| 输出 | 用途 |
|---|---|
| `BotmuxHostConnect` | 登录 botmux 主机的命令 |
| `BotmuxHostInstanceId` | botmux 主机的实例 ID |
| `HostTransferBucketName` | 往主机上传文件用的 S3 桶 |
| `RuntimeArn`、`CapacityProviderId`、`LedgerTable` | bot 配置里的环境变量。主机上的配置片段已经填好了这三个值 |
| `GatewayUrl`、`RegistryId`、`ProviderRoleArn` | 排查问题和发布技能时用 |

### 4. 登录 botmux 主机，完成 botmux 初始配置

```bash
# 本机：登录主机（命令就是部署输出里的 BotmuxHostConnect）
aws ssm start-session --region ap-northeast-1 --target <BotmuxHostInstanceId>

# 主机上：SSM 默认以 ssm-user 登录，而 botmux 装在 ec2-user 下
sudo su - ec2-user

# 检查首次启动的安装日志，末尾不应该有报错
sudo tail -n 30 /var/log/cloud-init-output.log
botmux --version
ls /opt/botmux-agentcore/bin           # bootstrap.sh  claude-remote  codex-remote  configure-bot.sh  update.sh
```

主机首次启动时，已经自动装好了这些：
- botmux：官方单文件安装版，在 `~/.botmux/bin/botmux`；
- Node 22：provider 需要；
- provider：在 `/opt/botmux-agentcore/provider`，依赖已装好；
- 主机脚本：在 `/opt/botmux-agentcore/bin`，已加入 `ec2-user` 的 PATH。

接着在主机上完成 botmux 的初始配置，共三步：

**第 1 步：创建飞书应用。**

```bash
botmux setup
```

`botmux setup` 会生成 `~/.botmux/bots.json`。终端里会显示二维码，用飞书扫码；也可以选择手动填写凭证。选择 CLI 时建议选 `remote-runner`；选别的也可以，第 2 步会改过来。

**第 2 步：把这个 bot 接到 AgentCore。**

```bash
configure-bot.sh --agent claude                         # 这个 bot 接 Claude Code
configure-bot.sh --agent codex                          # 或者：这个 bot 接 Codex
configure-bot.sh --agent claude --git-repo owner/repo   # 同时设置新话题自动 clone 的仓库
```

`botmux setup` 只生成飞书应用的基本配置，它不知道 provider 在哪，也不知道要连哪个 AgentCore runtime。这一步由脚本 `configure-bot.sh` 完成：
- **选 bot**：自动选中 `cliId` 为 `remote-runner` 的 bot，或者 `bots.json` 里唯一的 bot。有多个候选时，脚本会列出来，请用 `--app-id cli_xxx` 指定。
- **读部署信息**：从这次部署的 CloudFormation 栈读出 runtime ARN、capacity provider ID（microVM 没有）和回收记录表，不需要手工填写。
- **选 CLI**（必填，没有默认值）：`--agent claude` 或 `--agent codex`，决定连哪个 runtime。`bots.json` 和 botmux 日志里显示的启动命令分别是 `claude-remote` 和 `codex-remote`。
- **改配置**：先备份 `bots.json`，再写入 `backendType`、`cliPathOverride`、`remoteRunner`、`env`。飞书凭证、`allowedUsers`、你自己加的 env 变量都会保留。
- **重启**：最后启动或重启 botmux。

脚本可以重复运行，比如以后某次部署替换了 runtime，再运行一次就会更新成新的值。
- `--app-id cli_xxx`：指定要配置的 bot；
- `--compute microvm`：接这个 CLI 的 microVM runtime，默认 `ec2`（见[用 microVM 跑短任务](#用-microvm-跑短任务可选)）；
- `--git-repo owner/repo` / `--git-branch`：新话题自动 clone 的仓库和分支；
- `--no-restart`：只改配置，不重启 botmux。

**两种 CLI 都要用时，建两个飞书 bot**，各接一种。第一个 bot 按上面的步骤配好之后，再加第二个：

```bash
# 新建第二个飞书应用（owner 用完整邮箱、手机号或 on_xxx）
botmux setup add --create-app --allowed-users <owner> --app-name botmux-codex
botmux setup list                                        # 查新 bot 的 larkAppId
configure-bot.sh --agent codex --app-id <新 bot 的 larkAppId>
```

配第二个 bot 时**一定要加 `--app-id`**。否则脚本会自动选中第一个已经配好的 remote-runner bot，把它改成接 Codex。

**第 3 步：设为开机自启。**

```bash
botmux autostart enable
botmux status
```

然后在飞书里给 bot 发一条消息。第一条要等 EC2 冷启动，大约 55–100 秒后才开始有输出。

主机上的 provider 直接用实例角色访问 AgentCore，**不需要配置 AWS 密钥**。

### 5. 更新 provider、上传文件（按需）

**provider 和主机脚本不需要手工上传**：每次执行 `cdk deploy`，CDK 都会把**你执行部署时这份本地代码**里的 `provider/` 和 `host/` 目录，自动同步到中转桶的 `provider/` 和 `host/` 下。本地没有提交的改动也会一起同步。主机首次启动时从中转桶安装。

**上传文件（可选）**：只有你想把自己的文件带到主机上时才需要，比如自己构建的 botmux、一份现成的 `bots.json`。SSM 会话不支持 scp，文件要经过中转桶传。桶里 `uploads/` 下的文件 7 天后自动删除。

```bash
# 本机：上传文件，比如自己构建的 botmux，或者一份现成的 bots.json
aws s3 cp ./my-file s3://<HostTransferBucketName>/uploads/my-file

# 主机上：下载
aws s3 cp s3://$(grep TRANSFER_BUCKET /opt/botmux-agentcore/env | cut -d= -f2)/uploads/my-file ~/
```

**更新 provider 和主机脚本**：主机只在首次启动时自动安装，**之后不会自动更新**。以后修改代码、重新部署后，要在主机上运行：

```bash
update.sh && botmux restart
```

> 主机的根卷上保存着 botmux 的全部状态，也就是 `~/.botmux` 下的配置和会话数据库。为了防止它被误替换：
> - 主机开启了终止保护；
> - 系统镜像（AMI）固定在 `infra/cdk/cdk.context.json` 里，部署时不会换成新镜像。首次部署后，把这个文件提交进版本库，之后也不要删除里面的 AMI 条目。如果换了一台机器部署时缺少这个文件，CDK 会查到最新的 AMI，从而替换 botmux 主机。

> **删除整个栈时**：要先关闭 botmux 主机的终止保护（`aws ec2 modify-instance-attribute --instance-id <BotmuxHostInstanceId> --no-disable-api-termination`），否则 `cdk destroy` 会失败。回收记录表和 KMS 密钥设置为删除栈时保留，需要的话要手动删除。

### 6. 访问 Dashboard 和 Web 终端

主机没有入站端口，要用 SSM 端口转发访问：

```bash
# Dashboard（端口以 botmux dashboard 打印的为准，默认 7891）
aws ssm start-session --region ap-northeast-1 --target <BotmuxHostInstanceId> \
  --document-name AWS-StartPortForwardingSession --parameters portNumber=7891,localPortNumber=7891
```

然后在浏览器打开 `http://localhost:7891/?t=<token>`。token 在主机上运行 `botmux dashboard` 获取。

Web 终端也一样：转发卡片链接里的端口，再把链接里的主机地址换成 `localhost`。

### 7. 发布技能（可选）

```bash
.venv/bin/python infra/registry/publish_skill.py examples/skills/github-pr-via-gateway/SKILL.md
```

Registry ID 默认从 `infra/cdk/outputs.json` 读取。同名技能已经存在时，脚本会原地更新并重新审批，不会产生重复记录。

### 使用自己的模型后端（可选）

默认情况下，两种 CLI 都用 runtime 的 IAM 角色调用 Bedrock。如果要改用客户自己的模型服务（一个 URL 加一个访问 key），按下面三步配置：

1. **把 key 存进 AgentCore Identity**。和 GitHub PAT 的做法一样，在自己的终端里用 `read -s` 输入：

   ```bash
   read -s LLM_KEY && aws bedrock-agentcore-control create-api-key-credential-provider \
     --name customer-llm-key --api-key "$LLM_KEY" --region ap-northeast-1 && unset LLM_KEY
   ```

2. **在 `cdk.json` 里填后端信息**，每种 CLI 单独配置：

   ```json
   "botmux:claudeModelBackend": {
     "url": "https://llm.example.com",
     "kind": "anthropic",
     "credentialProviderArn": "<上一步返回的 credentialProviderArn>",
     "credentialSecretArn": "<上一步返回的 apiKeySecretArn>"
   },
   "botmux:codexModelBackend": {
     "url": "https://llm.example.com/v1",
     "kind": "openai-responses",
     "credentialProviderArn": "...",
     "credentialSecretArn": "..."
   }
   ```

   | 字段 | 说明 |
   |---|---|
   | `kind` | Claude Code 只支持 `anthropic`（Anthropic Messages 兼容），Codex 只支持 `openai-responses`（OpenAI Responses 兼容）。填错时部署会直接报错 |
   | `url` | 后端地址，CLI 请求的路径会接在它后面：Claude Code 请求 `/v1/messages`，所以 `url` 不带 `/v1`；Codex 请求 `/responses`，所以 `url` 要带上 `/v1` 这类前缀 |
   | `authHeader` / `authPrefix`（可选） | key 放在哪个请求头。默认 `anthropic` 用 `x-api-key`，`openai-responses` 用 `Authorization: Bearer <key>` |

   同时把 `botmux:model` / `botmux:codexModel` 改成后端认识的模型名。

3. **重新部署**：`cdk deploy`。

**key 是怎么保护的**：
- key 只存在 AgentCore Identity 里，不出现在 `cdk.json`、CloudFormation 模板或 runtime 的环境变量中。
- 容器服务在每轮用到时才从 Identity 取 key，只保存在服务进程的内存里，最多缓存 5 分钟。
- CLI 连的是容器内的本地代理 `http://127.0.0.1:8765`，手里只有一个占位 key；代理转发请求时才换成真实 key。
- 代理只替换凭证请求头，请求体、路径和其他请求头（包括 `anthropic-beta` 这类 beta 头）都原样转发，流式响应也原样回传，所以 CLI 升级不会因为代理而出错。

**做不到的**：模型在容器里运行的命令也能访问这个本地代理。它们拿不到 key，但可以用这个后端调用模型，所以要在后端那边设置限额。如果后端在公网上，最好再通过 VPC（PrivateLink 或对等连接）限制访问来源。

**改了后端配置，只有新会话会生效**。容器的环境变量和 Codex 的配置在会话启动时就确定了，已经在运行的话题会继续用旧的配置，直到 `/close` 后开新话题。同理，删掉某个后端的 Identity 凭证后，仍在用这个后端的旧会话会因为取不到 key 而失败，也要 `/close`。

**验证一个会话是不是走了自己的后端**：在新话题里让 agent 运行下面的命令。不要问模型"你通过什么访问模型"：它只能根据模型名去猜，而走自己的后端时模型名可能和 Bedrock 的完全一样。

| CLI | 命令 | 走自己的后端时会看到 |
|---|---|---|
| Claude Code | `env \| grep -E "ANTHROPIC_BASE_URL\|ANTHROPIC_API_KEY\|CLAUDE_CODE_USE_BEDROCK\|BOTMUX_MODEL_BACKEND"` | `ANTHROPIC_BASE_URL=http://127.0.0.1:8765`、`ANTHROPIC_API_KEY=botmux-model-proxy`（占位 key）、`CLAUDE_CODE_USE_BEDROCK=0`、`BOTMUX_MODEL_BACKEND_URL=<你的后端>` |
| Codex | `grep -E '^model\|base_url\|env_key' $CODEX_HOME/config.toml; env \| grep BOTMUX_MODEL` | `model_provider = "botmux-backend"`、`base_url = "http://127.0.0.1:8765"`、`BOTMUX_MODEL_BACKEND_URL=<你的后端>`、`BOTMUX_MODEL_PROXY_KEY=botmux-model-proxy` |

两种情况下 agent 看到的都只是占位 key `botmux-model-proxy`，真实 key 只在容器服务进程的内存里。

**已验证**：2026-11-02 用一个同时提供 Anthropic Messages 和 OpenAI Responses 接口的外部网关实测过，Claude Code 和 Codex 都能正常对话、执行命令、上报用量。真实 key 没有出现在 runtime 环境变量、CloudFormation 模板和 `cdk.out` 中，agent 运行的命令也只能看到占位 key（端到端测试的 `keycheck` 场景）。

### 用 microVM 跑短任务（可选）

默认每个话题一台 EC2 加一块 EBS 卷。AgentCore Runtime 也可以用 serverless 的 microVM 运行同一个镜像：启动快，按实际用量计费，短任务更便宜。两种可以同时用：同一种 CLI 配两个 bot，一个走 EC2，一个走 microVM。

1. 在 `cdk.json` 里设置 `"botmux:microvmAgents": ["claude"]`（Codex 也要的话写 `["claude", "codex"]`），然后 `cdk deploy`。这只会**新增** runtime `botmux_claude_code_mvm`（和 `botmux_codex_mvm`），现有的 EC2 runtime、会话和卷都不受影响。
2. 新建一个飞书 bot，接到 microVM runtime：

   ```bash
   botmux setup add --create-app --allowed-users <owner> --app-name botmux-claude-mvm
   configure-bot.sh --agent claude --compute microvm --app-id <新 bot 的 larkAppId>
   ```

| | EC2（默认） | microVM |
|---|---|---|
| 工作区 | EBS 卷，`botmux:workspaceGiB`（默认 30 GiB） | 托管的会话存储，**每个会话最多 1 GB**（预览功能） |
| 会话的最长时间 | 14 天 | 8 小时；`sessionIdleSeconds` 也不能超过 8 小时 |
| 冷启动 | 约 55–100 秒 | 快得多，需要实测 |
| 闲置的工作区 | `/close` 满 7 天后由回收 Lambda 删除 | 闲置 14 天后自动清除；回收 Lambda 只更新回收记录 |
| 部署新版本 | 卷不受影响 | **runtime 每次更新版本（比如镜像重建），所有会话的工作区都会被重置**，旧话题只能开新会话 |

适合仓库小、任务短、对等待时间敏感的场景。大仓库、Java 项目（Maven 本地仓库很容易超过 1 GB）和需要长期保留工作区的话题，继续用 EC2。

### 在本机运行 botmux（不用 botmux 主机）

1. 把 `botmux:hostEnabled` 设为 `false` 后部署。
2. 在 `provider/` 目录下运行 `npm ci`。
3. 在本机按 [`examples/bots.json.example`](examples/bots.json.example) 配置 bot，`cliPathOverride` 指向本仓库 `provider/bin/botmux-agentcore-runner.mjs` 的绝对路径。

provider 会使用本机的默认 AWS 凭证。如果要用最小权限，可以配置一个 assume 部署输出 `ProviderRoleArn` 的 profile，再在 bot 的 `env` 里设置 `AWS_PROFILE`。

## bot 配置参考

AgentCore bot 在 `~/.botmux/bots.json` 里的关键字段如下。在 botmux 主机上，`configure-bot.sh` 会写好这些字段；在本机运行时要手工配置：

- `cliId` 和 `backendType` 都是 `remote-runner`，`cliPathOverride` 指向 provider 入口。
- `remoteRunner.expectedProvider` 设为 `agentcore`。
- `remoteRunner.handshakeTimeoutMs` 设为 `300000`，因为第一条消息要等冷启动。
- `remoteRunner.requiredCapabilities`：botmux 默认只启用七项基础能力，**下面这些能力要列出来才会生效**：

| 能力 | 不列会怎样 |
|---|---|
| `session_tool_schedule` | Claude 不能管理定时任务 |
| `session_tool_schedule_actor` | 由 bot 发起的那一轮（比如编排 bot 派来的活）不能替 owner 管理定时任务。除了列出这一项，还要在接收方 bot 上配置 `botActorOwnerBindings`，见 botmux 文档 |
| `outbound_message_final` | 不能发带图的最终回复 |
| `turn_recovery` | 重启时不会接回正在执行的那一轮 |

终端画面、插话和上下文占用不用列，provider 声明了就会生效。

`env` 里的变量：

| 变量 | 必填 | 值 |
|---|---|---|
| `AGENTCORE_RUNTIME_ARN` | 是 | 部署输出 `RuntimeArn` |
| `AGENTCORE_CAPACITY_PROVIDER_ID` | 是 | 部署输出 `CapacityProviderId` |
| `AGENTCORE_LEDGER_TABLE` | 是 | 部署输出 `LedgerTable` |
| `AWS_REGION` | 是 | 部署所在的区域 |
| `AGENTCORE_GIT_REPO` | 否 | 新话题自动 clone 的仓库，写成 `owner/name` 或 `https://github.com/owner/name` |
| `AGENTCORE_GIT_BRANCH` | 否 | clone 的分支 |
| `AGENTCORE_POLL_INTERVAL_MS` | 否 | 轮询间隔，默认 1 秒 |
| `AGENTCORE_POLL_GIVE_UP_MS` | 否 | 轮询连续失败多久后放弃这一轮，默认 5 分钟 |
| `AWS_PROFILE` | 否 | 只在本机运行时使用，见上文 |

改完 `bots.json` 后要运行 `botmux restart`。

## 在哪里看

| 看什么 | 在哪里 |
|---|---|
| 每轮的 trace 和 token；每个会话、整个 agent 的 token 合计 | CloudWatch → GenAI Observability → Bedrock AgentCore → `botmux_claude_code` 或 `botmux_codex`。一轮对话对应一个 trace，会话 ID 是 `bmx-<botmux 会话 ID>` |
| Agent Registry 里的技能 | 独立的 **AWS Agent Registry** 控制台（控制台搜索框里搜 Agent Registry），区域选部署区域。Bedrock AgentCore 控制台里的 Registry 页面只显示旧的预览版命名空间 |
| 按用户统计的用量和费用 | GenAI Observability → Coding Agent Insights |
| 运行时日志 | CloudWatch 日志组 `/aws/bedrock-agentcore/runtimes/botmux_claude_code-*-DEFAULT` 和 `.../botmux_codex-*-DEFAULT`。Codex 的 stderr 以 `[codex]` 开头 |
| botmux 主机的安装日志 / botmux 日志 | 主机上的 `/var/log/cloud-init-output.log` / `~/.botmux/logs/` |
| 镜像构建日志 | CodeBuild 项目 `BotmuxAgentCore-container-builder` |
| 每个会话的回收状态 | DynamoDB 表（部署输出 `LedgerTable`） |
| 回收任务的指标和告警 | CloudWatch 命名空间 `botmux-agentcore/Reaper` |

- AgentCore 自带的 `Invocations` 指标数的是 HTTP 请求数。provider 每秒轮询一次，这些轮询也会被算进去，所以它不等于对话轮数。
- AgentCore 的实例和卷是 **EC2 托管资源**，默认在 EC2 控制台和 `describe-instances` / `describe-volumes` 里都看不到，但会一直计费。要查看它们，可以在命令里加 `--include-managed-resources`，或者在 EC2 控制台的账户属性里打开托管资源可见性。这些资源都带有 `bedrock-agentcore:runtime-session-id` 标签。

## 测试

```bash
(cd containers && ../.venv/bin/python -m pytest -q tests)
(cd provider && npm test)          # 用 botmux 自带的协议解析器逐行校验输出
(cd reaper && npm test)
```

端到端测试会真正开一台 EC2，会产生费用。它像 botmux 一样驱动 provider，需要把 botmux 源码放在同级目录 `../botmux`，或者用 `BOTMUX_SRC` 指定位置：

```bash
cd provider
AWS_REGION=ap-northeast-1 \
AGENTCORE_RUNTIME_ARN=... AGENTCORE_CAPACITY_PROVIDER_ID=... AGENTCORE_LEDGER_TABLE=... \
E2E_SCENARIO=steer E2E_FULL=1 node test/e2e-agentcore.mjs
```

| `E2E_SCENARIO` | 验证什么 |
|---|---|
| 不设 | 两轮对话，第二轮记得第一轮的内容；上报了上下文占用 |
| `steer` | 一轮进行中从终端插话，插话的要求出现在回复里 |
| `tools` | 容器内的 `botmux send` / `history`，以及 Registry 的 MCP 工具 |
| `repo` | 需要设置 `AGENTCORE_GIT_REPO`：仓库已 clone、技能已安装、GitHub MCP 工具可用 |
| `git` | `git clone` 成功，`git push` 被拒绝 |
| `java` | 新建一个 Java 8 的 Maven 项目（带 JUnit 测试），`mvn test` 通过 |
| `keycheck` | 配置了自己的模型后端时：这一轮能正常完成，agent 运行的命令只能看到占位 key `botmux-model-proxy` |

测 Codex 时，把 `AGENTCORE_RUNTIME_ARN` 和 `AGENTCORE_CAPACITY_PROVIDER_ID` 换成部署输出 `CodexRuntimeArn` 和 `CodexCapacityProviderId`。`steer` 场景只适用于 Claude Code。

测试结束时只执行 `/close`，不会删除会话，所以每次运行都会留下一块卷，7 天后自动回收。

## 常见问题

| 现象 | 原因和处理 |
|---|---|
| 飞书里报"无法启动 Remote Runner：找不到可执行文件「botmux-remote-runner」" | 这个 bot 只有 `"cliId": "remote-runner"`，缺少 `cliPathOverride` 等配置。运行 `configure-bot.sh --agent claude`（或 `codex`），见部署第 4 步的第 2 步 |
| 飞书里报"找不到可执行文件「/opt/botmux-agentcore/provider/bin/botmux-agentcore-runner.mjs」"，日志里是 `EACCES` | provider 入口文件没有执行权限（从 S3 同步下来的文件不带执行权限）。运行 `update.sh` 或 `configure-bot.sh --agent ...` 会自动补上；手工修复用 `chmod +x` 这个文件 |
| 第一次失败的会话一直处于 active | 那个会话的 provider 从没启动成功，botmux 关不掉它。修好之后在那个话题里发 `/close` |
| 第一条消息很久没有输出 | 正常情况是冷启动 55–100 秒。超过 5 分钟（`handshakeTimeoutMs`）会报超时，到 `~/.botmux/logs/` 下的 daemon 日志里找 `[agentcore-runner]` 开头的行（provider 的诊断输出） |
| 报 `AccessDenied` 或凭证相关的错误 | 在 botmux 主机上，provider 用的是实例角色，不要在 bot 的 `env` 里设置 `AWS_PROFILE` 或密钥。在本机运行时，检查本机的 AWS 凭证是否过期 |
| 主机上找不到 `botmux` 或 `configure-bot.sh` 命令 | 没有切换到 `ec2-user`（`sudo su - ec2-user`），或者首次启动的安装还没跑完（看 `/var/log/cloud-init-output.log`） |

## 已知限制

- 支持 Claude Code 和 Codex。接入其他 CLI 的方法见 [`docs/extending.md`](docs/extending.md)。
- Codex 默认在 us-east-1 调用模型（见前置条件）；不显示上下文占用，Web 终端里不能插话。
- 冷启动约 55–100 秒；空闲 30 分钟后再发消息，也要等这么久。
- Web 终端是渲染出来的画面，没有完整的 TUI；卡片上的停止按钮不可用。
- 零注入、担任编排者、语音总结、发文件、`/adopt` 都不可用，见 [技术设计 §5](docs/technical-design.md#5-和原生-botmux-的功能差异)。
- 卷被回收后，原来的对话和工作区都无法恢复。
