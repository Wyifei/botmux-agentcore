#!/bin/bash
# Exercises configure-bot.sh against a fake host: stubbed aws / botmux / id.
#   bash host/test/test-configure-bot.sh
set -euo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd)
fail() { echo "FAIL: $*" >&2; exit 1; }

setup() {
  T=$(mktemp -d)
  export HOME="$T/home" BOTMUX_AGENTCORE_DIR="$T/opt"
  mkdir -p "$HOME/.botmux" "$T/opt/provider/bin" "$T/stub"
  echo '#!/usr/bin/env node' > "$T/opt/provider/bin/botmux-agentcore-runner.mjs"
  mkdir -p "$T/opt/bin" && touch "$T/opt/bin/claude-remote" "$T/opt/bin/codex-remote"
  printf 'TRANSFER_BUCKET=b\nAWS_REGION=ap-northeast-1\n' > "$T/opt/env"
  cat > "$T/stub/aws" <<'S'
#!/bin/bash
echo '[{"OutputKey":"RuntimeArn","OutputValue":"arn:runtime/x"},{"OutputKey":"CapacityProviderId","OutputValue":"cp-1"},{"OutputKey":"LedgerTable","OutputValue":"ledger-1"},{"OutputKey":"CodexRuntimeArn","OutputValue":"arn:runtime/codex"},{"OutputKey":"CodexCapacityProviderId","OutputValue":"cp-codex"},{"OutputKey":"MicrovmRuntimeArn","OutputValue":"arn:runtime/mvm"}]'
S
  printf '#!/bin/bash\necho "$@" >> "%s/botmux.log"\n[ "$1" = status ] && echo "botmux-0  1  online"\nexit 0\n' "$T" > "$T/stub/botmux"
  printf '#!/bin/bash\necho ec2-user\n' > "$T/stub/id"
  chmod +x "$T/stub/"*
  export PATH="$T/stub:$PATH"
}

# 1. picks the remote-runner bot, keeps its secret and other bots, restarts
setup
cat > "$HOME/.botmux/bots.json" <<'J'
[{"larkAppId":"cli_a","larkAppSecret":"s1","cliId":"remote-runner","allowedUsers":["x"]},
 {"larkAppId":"cli_b","larkAppSecret":"s2","cliId":"claude-code"}]
J
bash "$HERE/configure-bot.sh" --agent claude --git-repo owner/repo > "$T/out" 2>&1 || { cat "$T/out"; fail "configure failed"; }
a=$(jq -c '.[0]' "$HOME/.botmux/bots.json")
jq -e '.larkAppSecret == "s1" and .backendType == "remote-runner" and (.cliPathOverride | endswith("/bin/claude-remote"))
  and .displayName == "Claude Code (AgentCore)"
  and .env.AGENTCORE_RUNTIME_ARN == "arn:runtime/x" and .env.AGENTCORE_CAPACITY_PROVIDER_ID == "cp-1"
  and .env.AGENTCORE_LEDGER_TABLE == "ledger-1" and .env.AWS_REGION == "ap-northeast-1"
  and .env.AGENTCORE_GIT_REPO == "owner/repo" and (.remoteRunner.requiredCapabilities | index("turn_recovery"))
  and .allowedUsers == ["x"]' <<<"$a" >/dev/null || fail "bot not configured: $a"
jq -e '.[1] == {"larkAppId":"cli_b","larkAppSecret":"s2","cliId":"claude-code"}' "$HOME/.botmux/bots.json" >/dev/null || fail "other bot changed"
[ "$(stat -f %Lp "$HOME/.botmux/bots.json" 2>/dev/null || stat -c %a "$HOME/.botmux/bots.json")" = 600 ] || fail "bots.json is not mode 600"
[ -x "$T/opt/provider/bin/botmux-agentcore-runner.mjs" ] && [ -x "$T/opt/bin/claude-remote" ] || fail "entries not executable"
grep -q restart "$T/botmux.log" || fail "botmux was not restarted"
ls "$HOME/.botmux/" | grep -q 'bots.json.bak-' || fail "no backup"
! grep -q s1 "$T/out" || fail "secret printed"

# 2. running again keeps env added by hand and refreshes the stack values
jq '.[0].env.EXTRA = "keep" | .[0].env.AGENTCORE_RUNTIME_ARN = "stale"' "$HOME/.botmux/bots.json" > "$T/j" && cp "$T/j" "$HOME/.botmux/bots.json"
bash "$HERE/configure-bot.sh" --agent claude --no-restart > /dev/null
jq -e '.[0].env.EXTRA == "keep" and .[0].env.AGENTCORE_RUNTIME_ARN == "arn:runtime/x" and .[0].env.AGENTCORE_GIT_REPO == "owner/repo"' \
  "$HOME/.botmux/bots.json" >/dev/null || fail "rerun lost or did not refresh env"

# 3. two candidates and no --app-id: refuses without touching bots.json
setup
echo '[{"larkAppId":"cli_a","cliId":"claude-code"},{"larkAppId":"cli_b","cliId":"codex"}]' > "$HOME/.botmux/bots.json"
before=$(cat "$HOME/.botmux/bots.json")
if bash "$HERE/configure-bot.sh" --agent claude > "$T/out" 2>&1; then fail "should refuse an ambiguous choice"; fi
grep -q -- '--app-id' "$T/out" || fail "no hint to use --app-id"
[ "$before" = "$(cat "$HOME/.botmux/bots.json")" ] || fail "bots.json changed on refusal"

# 4. a single bot (whatever CLI setup chose) is picked
echo '[{"larkAppId":"cli_only","cliId":"claude-code"}]' > "$HOME/.botmux/bots.json"
bash "$HERE/configure-bot.sh" --agent claude --no-restart > /dev/null
jq -e '.[0].cliId == "remote-runner" and .[0].env.AGENTCORE_LEDGER_TABLE == "ledger-1"' "$HOME/.botmux/bots.json" >/dev/null || fail "single bot not configured"

# 5. --agent codex points the bot at the Codex runtime through codex-remote
echo '[{"larkAppId":"cli_c","cliId":"remote-runner","displayName":"old"}]' > "$HOME/.botmux/bots.json"
bash "$HERE/configure-bot.sh" --agent codex --no-restart > /dev/null
jq -e '.[0].displayName == "Codex (AgentCore)" and (.[0].cliPathOverride | endswith("/bin/codex-remote"))
  and .[0].env.AGENTCORE_RUNTIME_ARN == "arn:runtime/codex" and .[0].env.AGENTCORE_CAPACITY_PROVIDER_ID == "cp-codex"' \
  "$HOME/.botmux/bots.json" >/dev/null || fail "codex agent not configured"
if bash "$HERE/configure-bot.sh" --agent nope --no-restart > /dev/null 2>&1; then fail "unknown agent accepted"; fi
# 6. --agent is required: no silent default
before=$(cat "$HOME/.botmux/bots.json")
if bash "$HERE/configure-bot.sh" --no-restart > "$T/out" 2>&1; then fail "ran without --agent"; fi
grep -q -- '--agent is required' "$T/out" || fail "no hint that --agent is required"
[ "$before" = "$(cat "$HOME/.botmux/bots.json")" ] || fail "bots.json changed without --agent"

# 7. --compute microvm: the microVM runtime, no capacity provider (a stale one is removed)
echo '[{"larkAppId":"cli_m","cliId":"remote-runner","env":{"AGENTCORE_CAPACITY_PROVIDER_ID":"cp-1"}}]' > "$HOME/.botmux/bots.json"
bash "$HERE/configure-bot.sh" --agent claude --compute microvm --no-restart > /dev/null
jq -e '.[0].displayName == "Claude Code (AgentCore microVM)" and .[0].env.AGENTCORE_RUNTIME_ARN == "arn:runtime/mvm"
  and (.[0].env | has("AGENTCORE_CAPACITY_PROVIDER_ID") | not)' \
  "$HOME/.botmux/bots.json" >/dev/null || fail "microvm bot not configured"
# …and fails clearly when that runtime is not deployed
if bash "$HERE/configure-bot.sh" --agent codex --compute microvm --no-restart > "$T/out" 2>&1; then fail "codex microvm accepted without its runtime"; fi
grep -q 'CodexMicrovmRuntimeArn' "$T/out" || fail "no hint about the missing microVM runtime"
if bash "$HERE/configure-bot.sh" --agent claude --compute gpu --no-restart > /dev/null 2>&1; then fail "unknown compute accepted"; fi

echo "configure-bot.sh: all tests passed"
