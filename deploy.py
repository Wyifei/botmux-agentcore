#!/usr/bin/env python3
"""Interactive first-time setup and deploy (README "部署" steps 1-3).

  1. GitHub PATs in AgentCore Identity (created, updated or reused)
  2. infra/cdk/cdk.json context (every prompt has a default)
  3. npm ci, cdk bootstrap (if needed) and cdk deploy

    python3 deploy.py            ask for everything, defaults in [brackets]
    python3 deploy.py --yes      take every default; still asks for missing PATs
    python3 deploy.py --dry-run  show the cdk.json changes, write and deploy nothing

Standard library only. Needs Python >= 3.9, Node.js >= 20 (for CDK) and
AWS CLI v2 with credentials for the target account. Tokens are read without
echo and handed to the AWS CLI through a private temporary file, never on the
command line or in the shell history.
"""
from __future__ import annotations

import argparse
import getpass
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CDK_DIR = ROOT / "infra" / "cdk"
CDK_JSON = CDK_DIR / "cdk.json"
# name, cdk.json key, what it is for, and the fine-grained permissions that
# GitHub's token page is pre-filled with.
PATS = [
    ("botmux-github-pat", "githubPat", "读写 PAT（给 Gateway 的 GitHub 工具：建分支、提交、开 PR）",
     {"contents": "write", "pull_requests": "write", "issues": "write"}),
    ("botmux-github-readonly", "githubReadOnly", "只读 PAT（给容器里的 git clone / fetch / pull）",
     {"contents": "read"}),
]
GITHUB_NEW_TOKEN = "https://github.com/settings/personal-access-tokens/new"
# Changing these on a deployed stack replaces the capacity providers or the
# runtimes, which deletes every topic's instance and volume.
DESTRUCTIVE = ["namePrefix", "instanceTypes", "workspaceGiB", "instanceIdleSeconds"]
MICROVM_MAX_SECONDS = 8 * 3600

args = argparse.Namespace(yes=False, dry_run=False)


# ── terminal ────────────────────────────────────────────────────────────
def say(text: str = "") -> None:
    print(text, flush=True)


def step(title: str) -> None:
    say(f"\n━━ {title} {'━' * max(0, 60 - len(title))}")


def die(text: str) -> None:
    say(f"\n✗ {text}")
    sys.exit(1)


def read_line(prompt: str) -> str:
    try:
        return input(prompt)
    except EOFError:
        die("输入已结束")


def ask(label: str, default, parse=lambda v: v, check=None):
    shown = ",".join(default) if isinstance(default, list) else str(default if default is not None else "")
    while True:
        raw = "" if args.yes else read_line(f"  {label} [{shown}]: ").strip()
        value = default if raw == "" else parse(raw)
        problem = check(value) if check else None
        if not problem:
            if args.yes:
                say(f"  {label}: {shown}")
            return value
        if args.yes:
            die(f"{label}: {problem}")
        say(f"    ✗ {problem}")


def ask_bool(label: str, default: bool) -> bool:
    answer = ask(f"{label} (y/n)", "y" if default else "n",
                 check=lambda v: None if str(v).lower() in ("y", "n") else "请输入 y 或 n")
    return str(answer).lower() == "y"


def ask_int(label: str, default: int, low: int, high: int) -> int:
    def parse(v):
        try:
            return int(v)
        except ValueError:
            return None
    return ask(label, default, parse=parse,
               check=lambda v: None if isinstance(v, int) and low <= v <= high else f"请输入 {low}–{high} 之间的整数")


def ask_list(label: str, default: list, check=None) -> list:
    return ask(f"{label}（逗号分隔，留空用默认，输入 - 表示空）", default,
               parse=lambda v: [] if v == "-" else [s.strip() for s in v.split(",") if s.strip()], check=check)


def ask_secret(label: str) -> str:
    if not sys.stdin.isatty():
        die("读取 token 需要交互式终端")
    try:
        return getpass.getpass(f"  {label}（输入时不显示）: ").strip()
    except EOFError:
        die("输入已结束")


# ── commands ────────────────────────────────────────────────────────────
def run(cmd: list[str], cwd: Path = ROOT, capture: bool = False, allow_fail: bool = False) -> subprocess.CompletedProcess:
    try:
        result = subprocess.run(cmd, cwd=cwd, text=True, capture_output=capture)
    except FileNotFoundError:
        die(f"找不到命令 {cmd[0]}")
    if result.returncode != 0 and not allow_fail:
        detail = f"：{(result.stderr or '').strip().splitlines()[-1:]}" if capture else ""
        die(f"{' '.join(cmd[:3])} 失败{detail}")
    return result


def aws(cmd: list[str], region: str | None = None):
    """(ok, parsed JSON or stderr)."""
    full = ["aws", *cmd, *(["--region", region] if region else []), "--output", "json"]
    result = run(full, capture=True, allow_fail=True)
    if result.returncode != 0:
        return False, (result.stderr or "").strip()
    return True, json.loads(result.stdout) if result.stdout.strip() else {}


def token_page(name: str, permissions: dict) -> str:
    """GitHub's fine-grained token page with name, description, expiry and permissions pre-filled."""
    query = {"name": name, "description": f"botmux AgentCore ({name})", "expires_in": "90", **permissions}
    return f"{GITHUB_NEW_TOKEN}?{urllib.parse.urlencode(query)}"


def github_login(token: str) -> str | None:
    """The token's GitHub user, or None if GitHub rejects it."""
    request = urllib.request.Request("https://api.github.com/user", headers={
        "Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json", "User-Agent": "botmux-deploy"})
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            return json.load(response).get("login") or "?"
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            return None
        die(f"验证 token 时 GitHub 返回 HTTP {e.code}")
    except urllib.error.URLError as e:
        die(f"连不上 api.github.com：{e.reason}")


def new_token(name: str, permissions: dict) -> str:
    """Send the user to a pre-filled token page, then read and verify the token."""
    url = token_page(name, permissions)
    say("    在 GitHub 生成这个 token：权限已预填好，只需选择仓库（Repository access），再点 Generate token。")
    say(f"    {url}")
    if sys.stdin.isatty() and ask_bool("    用浏览器打开这个链接", True):
        webbrowser.open(url)
    while True:
        token = ask_secret("    粘贴生成的 token")
        if not token:
            die(f"{name} 必须提供")
        login = github_login(token)
        if login:
            say(f"    token 有效（GitHub 用户 {login}）")
            return token
        say("    ✗ GitHub 拒绝了这个 token，请检查后重新粘贴")


# Per CLI: the API shape its own backend must speak, the path the CLI appends
# to the URL, and the default credential header (see stack.mjs BACKEND_KINDS).
BACKENDS = {
    "claude": {"label": "Claude Code", "kind": "anthropic", "hint": "不带 /v1，例如 https://llm.example.com",
               "header": "x-api-key", "prefix": ""},
    "codex": {"label": "Codex", "kind": "openai-responses", "hint": "带上 /v1 这类前缀，例如 https://llm.example.com/v1",
              "header": "Authorization", "prefix": "Bearer "},
}


def ask_model(agent: str, old: dict, region: str, name_prefix: str) -> dict:
    """Bedrock or the customer's own backend for one CLI; returns the cdk.json entries."""
    spec = BACKENDS[agent]
    model_key, backend_key = ("model", "claudeModelBackend") if agent == "claude" else ("codexModel", "codexModelBackend")
    old_backend = old.get(backend_key) or None
    say(f"  {spec['label']} 的模型来源：")
    use_own = ask("    bedrock 或 own（自有模型服务，URL + key）", "own" if old_backend else "bedrock",
                  check=lambda v: None if v in ("bedrock", "own") else "请输入 bedrock 或 own") == "own"
    if not use_own:
        default_model = old.get(model_key) if not old_backend else None
        entries = {backend_key: None}
        if agent == "claude":
            entries[model_key] = ask("    Bedrock 模型 ID", default_model or "global.anthropic.claude-sonnet-5-5")
        else:
            entries[model_key] = ask("    Bedrock 模型 ID", default_model or "openai.gpt-6.1-sol")
            entries["codexModelRegion"] = ask("    调用模型的区域（提示词和代码会发到这里）", old.get("codexModelRegion", "us-east-1"))
        return entries

    old_backend = old_backend or {}
    url = ask(f"    后端 URL（{spec['hint']}）", old_backend.get("url", ""),
              check=lambda v: None if re.match(r"^https?://\S+$", v or "") else "请输入 http(s):// 开头的地址")
    model = ask("    模型名（后端认识的名字）", old.get(model_key, "") if old_backend else "",
                check=lambda v: None if v else "模型名不能为空")
    header = ask("    key 放在哪个请求头", old_backend.get("authHeader", spec["header"]))
    prefix = ask("    请求头值的前缀（- 表示无）", old_backend.get("authPrefix", spec["prefix"]) or "-")
    prefix = "" if prefix == "-" else prefix

    # The key lives only in AgentCore Identity (which keeps it in a managed
    # Secrets Manager secret); cdk.json gets the ARNs, never the key.
    credential = f"{name_prefix}-{agent}-model-key"
    found, data = aws(["bedrock-agentcore-control", "get-api-key-credential-provider", "--name", credential], region)
    if found and ask_bool(f"    Identity 里已有 {credential}，沿用现有 key？", True):
        pass
    else:
        key = ask_secret("    后端的访问 key")
        if not key:
            die("key 不能为空")
        data = put_api_key(credential, key, region, "update" if found else "create")
        say(f"    已{'更新' if found else '创建'} Identity 凭证 {credential}")
    backend = {
        "url": url.rstrip("/"),
        "kind": spec["kind"],
        "credentialProviderArn": data["credentialProviderArn"],
        "credentialSecretArn": data["apiKeySecretArn"]["secretArn"],
    }
    if header != spec["header"]:
        backend["authHeader"] = header
    if prefix != spec["prefix"]:
        backend["authPrefix"] = prefix
    return {model_key: model, backend_key: backend}


def put_api_key(name: str, api_key: str, region: str, verb: str) -> dict:
    """Create or update an API key credential provider; the key goes through a 0600 temp file."""
    with tempfile.TemporaryDirectory(prefix="botmux-deploy-") as tmp:
        path = Path(tmp) / "input.json"
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump({"name": name, "apiKey": api_key}, f)
        ok, data = aws(["bedrock-agentcore-control", f"{verb}-api-key-credential-provider",
                        "--cli-input-json", f"file://{path}"], region)
    if not ok:
        die(f"{verb} {name} 失败：{data.splitlines()[-1] if data else ''}")
    return data


# ── main ────────────────────────────────────────────────────────────────
def main() -> None:
    parser = argparse.ArgumentParser(description="botmux × AgentCore 部署向导")
    parser.add_argument("--yes", action="store_true", help="全部采用默认值（缺少的 PAT 仍会询问）")
    parser.add_argument("--dry-run", action="store_true", help="只显示 cdk.json 的变化，不写入、不部署")
    args.__dict__.update(vars(parser.parse_args()))
    say("botmux × AgentCore 部署向导：方括号里是默认值，直接回车即采用。")

    step("0. 检查本机环境")
    if sys.version_info < (3, 9):
        die(f"需要 Python >= 3.9，当前是 {sys.version.split()[0]}")
    for tool in ("aws", "node", "npm", "npx"):
        if not shutil.which(tool):
            die(f"找不到 {tool}，请先安装（见 README「部署用的本机工具」）")
    node = run(["node", "--version"], capture=True).stdout.strip()
    if int(node.lstrip("v").split(".")[0]) < 20:
        die(f"需要 Node.js >= 20（CDK 用），当前是 {node}")
    aws_version = run(["aws", "--version"], capture=True, allow_fail=True)
    if "aws-cli/2." not in (aws_version.stdout + aws_version.stderr):
        die("需要 AWS CLI v2")
    ok, identity = aws(["sts", "get-caller-identity"])
    if not ok:
        die("AWS 凭证不可用。先配置好凭证（aws configure / aws sso login），再运行本脚本")
    say(f"  Python {sys.version.split()[0]} · Node {node} · {aws_version.stdout.split()[0]} · 当前身份 {identity['Arn']}")

    cdk_json = json.loads(CDK_JSON.read_text(encoding="utf-8"))
    old = {k.removeprefix("botmux:"): v for k, v in cdk_json["context"].items()}

    step("1. 部署目标")
    account = ask("AWS 账号", identity["Account"],
                  check=lambda v: None if re.fullmatch(r"\d{12}", v) else "账号是 12 位数字")
    if account != identity["Account"]:
        die(f"当前凭证属于账号 {identity['Account']}，与 {account} 不一致；请先切换凭证")
    region = ask("区域（需要有 AgentCore Runtime、Gateway、Identity、Registry）", old.get("region", "ap-northeast-1"),
                 check=lambda v: None if re.fullmatch(r"[a-z]{2}(-[a-z]+)+-\d", v) else "区域格式如 ap-northeast-1")
    stack_name = ask("CloudFormation 栈名", old.get("stackName", "BotmuxAgentCore"),
                     check=lambda v: None if re.fullmatch(r"[A-Za-z][A-Za-z0-9-]{0,127}", v) else "字母开头，只含字母、数字和 -")
    stack_exists, _ = aws(["cloudformation", "describe-stacks", "--stack-name", stack_name], region)
    say(f"  栈 {stack_name} 已存在：这次是更新部署" if stack_exists else f"  栈 {stack_name} 不存在：这次是首次部署")

    step("2. GitHub PAT（存进 AgentCore Identity）")
    pats = {}
    for name, key, what, permissions in PATS:
        say(f"  {name}：{what}")
        found, data = aws(["bedrock-agentcore-control", "get-api-key-credential-provider", "--name", name], region)
        if found and not ask_bool("    Identity 里已有，沿用现有 token？选 n 则换一个新 token", True):
            data = put_api_key(name, new_token(name, permissions), region, "update")
            say("    已更新 Identity 里的 token")
        elif not found:
            data = put_api_key(name, new_token(name, permissions), region, "create")
            say("    已在 Identity 里创建")
        pats[key] = {"providerArn": data["credentialProviderArn"], "secretArn": data["apiKeySecretArn"]["secretArn"]}

    step("3. 部署参数")
    config: dict = {}
    config["namePrefix"] = ask("资源名前缀（1–6 个小写字母或数字；部署后不要再改）", old.get("namePrefix", "botmux"),
                               check=lambda v: None if re.fullmatch(r"[a-z][a-z0-9]{0,5}", v) else "1–6 个小写字母或数字，字母开头")
    config.update(ask_model("claude", old, region, config["namePrefix"]))
    config["codexEnabled"] = ask_bool("同时部署 Codex", old.get("codexEnabled", True))
    if config["codexEnabled"]:
        config.update(ask_model("codex", old, region, config["namePrefix"]))
    choices = ["claude", "codex"] if config["codexEnabled"] else ["claude"]
    config["microvmAgents"] = ask_list(f"另外加 microVM runtime 的 CLI（可选 {'/'.join(choices)}）", old.get("microvmAgents", []),
                                       check=lambda v: None if all(a in choices for a in v) else f"只能填 {'、'.join(choices)}")
    config["hostEnabled"] = ask_bool("创建 botmux 主机（EC2，私有子网，SSM 登录）", old.get("hostEnabled", True))

    if ask_bool("修改高级参数（实例规格、卷大小、空闲时间、保留期等）", False):
        config["instanceTypes"] = ask_list("AgentCore 实例规格", old.get("instanceTypes", ["m7g.large"]),
                                           check=lambda v: None if v else "至少一种规格")
        config["workspaceGiB"] = ask_int("每个话题的卷大小（GiB）", old.get("workspaceGiB", 30), 8, 16384)
        config["instanceIdleSeconds"] = ask_int("实例空闲多久后停止（秒）", old.get("instanceIdleSeconds", 1800), 60, 1209600)
        idle_max = MICROVM_MAX_SECONDS if config["microvmAgents"] else 1209600
        config["sessionIdleSeconds"] = ask_int("会话空闲多久后结束（秒）", min(old.get("sessionIdleSeconds", 1800), idle_max), 60, idle_max)
        config["retentionDays"] = ask_int("/close 后卷保留几天", old.get("retentionDays", 7), 1, 365)
        config["staleDays"] = ask_int("未关闭会话多少天没消息后告警", old.get("staleDays", 14), 1, 365)
        config["logRetentionDays"] = ask_int("日志保留天数", old.get("logRetentionDays", 30), 1, 3653)
        config["imageWithGradle"] = ask_bool("镜像预装 Gradle 8（约 130 MB）", old.get("imageWithGradle", False))
        if config["hostEnabled"]:
            config["hostInstanceType"] = ask("botmux 主机规格", old.get("hostInstanceType", "t4g.large"))
            config["hostVolumeGiB"] = ask_int("botmux 主机根卷（GiB）", old.get("hostVolumeGiB", 30), 8, 1024)
            config["botmuxVersion"] = ask("botmux 版本（留空为最新版）", old.get("botmuxVersion", ""))

    context = dict(cdk_json["context"])
    context.update({
        "botmux:account": account,
        "botmux:region": region,
        "botmux:githubPatProviderArn": pats["githubPat"]["providerArn"],
        "botmux:githubPatSecretArn": pats["githubPat"]["secretArn"],
        "botmux:githubReadOnlyProviderArn": pats["githubReadOnly"]["providerArn"],
        "botmux:githubReadOnlySecretArn": pats["githubReadOnly"]["secretArn"],
        "botmux:githubTargetEnabled": True,
        **{f"botmux:{k}": v for k, v in config.items()},
    })
    if stack_name != "BotmuxAgentCore" or "stackName" in old:
        context["botmux:stackName"] = stack_name

    if stack_exists:
        risky = [k for k in DESTRUCTIVE if k in config and config[k] != old.get(k)]
        if risky:
            say(f"\n⚠️  栈已存在，你改了 {'、'.join(risky)}。")
            say("   这会替换 capacity provider 或 runtime，并删除所有话题的实例和卷，无法恢复。")
            if args.yes or read_line("   确认继续请输入 DELETE-VOLUMES：").strip() != "DELETE-VOLUMES":
                die("已取消，cdk.json 没有修改")

    step("4. 写入 infra/cdk/cdk.json")
    changed = [k for k in context if context[k] != cdk_json["context"].get(k)]
    if args.dry_run:
        for k in changed:
            say(f"  {k}: {json.dumps(cdk_json['context'].get(k))} → {json.dumps(context[k])}")
        say("  （--dry-run：没有写入，也不会部署）" if changed else "  没有变化（--dry-run）")
        return
    if changed:
        shutil.copyfile(CDK_JSON, CDK_JSON.with_name("cdk.json.bak"))
        CDK_JSON.write_text(json.dumps({**cdk_json, "context": context}, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        say(f"  已更新 {len(changed)} 项（原文件备份为 cdk.json.bak）：{'、'.join(k.removeprefix('botmux:') for k in changed)}")
    else:
        say("  没有变化")

    step("5. 安装依赖")
    for sub in ("provider", "reaper", "infra/cdk"):
        say(f"  npm ci（{sub}）")
        run(["npm", "ci", "--no-audit", "--no-fund", "--loglevel=error"], cwd=ROOT / sub)

    step("6. CDK bootstrap")
    if aws(["cloudformation", "describe-stacks", "--stack-name", "CDKToolkit"], region)[0]:
        say(f"  {account}/{region} 已经 bootstrap 过，跳过")
    else:
        run(["npx", "cdk", "bootstrap", f"aws://{account}/{region}"], cwd=CDK_DIR)

    step("7. 部署")
    say("  更新部署：CDK 会先列出权限变更，需要你确认。" if stack_exists
        else "  首次部署要创建 VPC、在 CodeBuild 里构建镜像、启动 botmux 主机，通常需要 20–40 分钟。")
    if not args.yes and not ask_bool(f"开始部署 {stack_name}", True):
        die("已取消。cdk.json 已写好，之后可以直接运行 npx cdk deploy")
    run(["npx", "cdk", "deploy", stack_name, "--outputs-file", "outputs.json"], cwd=CDK_DIR)

    outputs = json.loads((CDK_DIR / "outputs.json").read_text(encoding="utf-8")).get(stack_name, {})
    step("完成")
    say("  部署输出已写入 infra/cdk/outputs.json。下一步（README 部署第 4 步）：")
    if outputs.get("BotmuxHostConnect"):
        say(f"  1. 登录 botmux 主机：{outputs['BotmuxHostConnect']}")
        say("  2. sudo su - ec2-user，运行 botmux setup，用飞书扫码创建应用")
        say("  3. configure-bot.sh --agent claude（或 codex；microVM 加 --compute microvm）")
    else:
        say("  没有创建 botmux 主机：在本机运行 botmux，见 README「在本机运行 botmux」")
    say("  记得把 infra/cdk/cdk.json 和 cdk.context.json 提交进版本库")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        die("已中断")
