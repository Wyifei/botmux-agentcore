#!/bin/bash
# Point a botmux bot at this deployment's AgentCore runtime. Run as ec2-user
# after `botmux setup`; safe to run again (for example after a deploy that
# replaced the runtime: the values are read from the stack every time).
#
#   configure-bot.sh --agent claude|codex [--compute ec2|microvm] [--app-id cli_xxx]
#                    [--git-repo owner/repo] [--git-branch main] [--no-restart]
#
# --agent (required) picks the CLI; --compute picks its EC2 runtime (default)
# or its microVM runtime (deployed with botmux:microvmAgents). One CLI can
# serve two bots, one per compute type: run this once per bot. Without --app-id it
# picks the bot whose cliId is remote-runner, or the only bot in bots.json.
# Fields the script does not own (larkAppSecret, allowedUsers, extra env such
# as AGENTCORE_GIT_REPO) are kept.
set -euo pipefail

OPT="${BOTMUX_AGENTCORE_DIR:-/opt/botmux-agentcore}"
BOTS="$HOME/.botmux/bots.json"
PROVIDER="$OPT/provider/bin/botmux-agentcore-runner.mjs"

# Per agent: the remote-runner entry (a wrapper around the shared provider),
# the bot's display name, and the stack outputs naming its runtime.
agent_config() {
  case "$1" in
    claude) WRAPPER=claude-remote DISPLAY_NAME="Claude Code (AgentCore)" OUT_RUNTIME=RuntimeArn OUT_CP=CapacityProviderId
            OUT_MICROVM=MicrovmRuntimeArn ;;
    codex)  WRAPPER=codex-remote  DISPLAY_NAME="Codex (AgentCore)"       OUT_RUNTIME=CodexRuntimeArn OUT_CP=CodexCapacityProviderId
            OUT_MICROVM=CodexMicrovmRuntimeArn ;;
    *) die "unknown agent: $1 (claude or codex)" ;;
  esac
  case "$2" in
    ec2) ;;
    # No capacity provider: the provider reads an unset AGENTCORE_CAPACITY_PROVIDER_ID as microVM.
    microvm) OUT_RUNTIME=$OUT_MICROVM OUT_CP="" DISPLAY_NAME="${DISPLAY_NAME%)} microVM)" ;;
    *) die "unknown compute type: $2 (ec2 or microvm)" ;;
  esac
}
CAPABILITIES='["start","resume","turn","cancel","detach","reattach","status",
  "outbound_message","outbound_message_explicit_mention","outbound_message_final",
  "session_tool","session_tool_schedule","session_tool_schedule_actor","turn_recovery"]'

die() { echo "configure-bot: $*" >&2; exit 1; }

AGENT="" COMPUTE=ec2 APP_ID="" GIT_REPO="" GIT_BRANCH="" RESTART=1
while [ $# -gt 0 ]; do
  case "$1" in
    --agent) AGENT="${2:?}"; shift 2 ;;
    --compute) COMPUTE="${2:?}"; shift 2 ;;
    --app-id) APP_ID="${2:?}"; shift 2 ;;
    --git-repo) GIT_REPO="${2:?}"; shift 2 ;;
    --git-branch) GIT_BRANCH="${2:?}"; shift 2 ;;
    --no-restart) RESTART=0; shift ;;
    -h|--help) sed -n '2,15p' "$0"; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

[ -n "$AGENT" ] || die "--agent is required: --agent claude (Claude Code) or --agent codex (Codex)"
[ "$(id -un)" = ec2-user ] || die "run as ec2-user: sudo su - ec2-user"
[ -f "$OPT/env" ] || die "$OPT/env is missing; was this host created by the BotmuxAgentCore stack?"
# shellcheck source=/dev/null
source "$OPT/env"
STACK_NAME="${STACK_NAME:-BotmuxAgentCore}"
[ -f "$BOTS" ] || die "$BOTS not found; run 'botmux setup' first"
agent_config "$AGENT" "$COMPUTE"
ENTRY="$OPT/bin/$WRAPPER"
[ -f "$PROVIDER" ] || die "provider not installed at $OPT/provider; run $OPT/bin/update.sh"
[ -f "$ENTRY" ] || die "$ENTRY not found; run $OPT/bin/update.sh"
chmod 755 "$PROVIDER" "$ENTRY"   # S3 does not keep file modes

# This deployment's resources, read from the stack (never stale).
outputs=$(aws cloudformation describe-stacks --region "$AWS_REGION" --stack-name "$STACK_NAME" \
  --query 'Stacks[0].Outputs' --output json) || die "cannot read the outputs of stack $STACK_NAME"
output() { jq -r --arg k "$1" '.[] | select(.OutputKey == $k) | .OutputValue' <<<"$outputs"; }
RUNTIME_ARN=$(output "$OUT_RUNTIME")
CAPACITY_PROVIDER_ID=""
[ -z "$OUT_CP" ] || CAPACITY_PROVIDER_ID=$(output "$OUT_CP")
LEDGER_TABLE=$(output LedgerTable)
[ -n "$RUNTIME_ARN" ] && { [ -z "$OUT_CP" ] || [ -n "$CAPACITY_PROVIDER_ID" ]; } && [ -n "$LEDGER_TABLE" ] \
  || die "stack $STACK_NAME has no $OUT_RUNTIME${OUT_CP:+ / $OUT_CP} / LedgerTable output (is the $AGENT $COMPUTE runtime deployed?)"

if [ -z "$APP_ID" ]; then
  candidates=$(jq -r '[.[] | select(.cliId == "remote-runner") | .larkAppId] | .[]' "$BOTS")
  [ -n "$candidates" ] || candidates=$(jq -r 'if length == 1 then .[0].larkAppId else empty end' "$BOTS")
  count=$(grep -c . <<<"$candidates" || true)
  if [ "$count" -ne 1 ]; then
    echo "bots in $BOTS:" >&2
    jq -r '.[] | "  \(.larkAppId)  cliId=\(.cliId // "-")"' "$BOTS" >&2
    die "cannot tell which bot to configure; pass --app-id <larkAppId>"
  fi
  APP_ID="$candidates"
fi
jq -e --arg app "$APP_ID" 'any(.[]; .larkAppId == $app)' "$BOTS" >/dev/null || die "no bot $APP_ID in $BOTS"

backup="$BOTS.bak-$(date +%Y%m%d-%H%M%S)"
cp -p "$BOTS" "$backup"
tmp=$(mktemp)
jq --arg app "$APP_ID" --arg provider "$ENTRY" --arg display "$DISPLAY_NAME" --argjson caps "$CAPABILITIES" \
   --arg arn "$RUNTIME_ARN" --arg cp "$CAPACITY_PROVIDER_ID" --arg table "$LEDGER_TABLE" \
   --arg region "$AWS_REGION" --arg repo "$GIT_REPO" --arg branch "$GIT_BRANCH" '
  map(if .larkAppId != $app then . else
    . + {
      cliId: "remote-runner",
      backendType: "remote-runner",
      displayName: $display,
      cliPathOverride: $provider,
      remoteRunner: ((.remoteRunner // {}) + {
        expectedProvider: "agentcore",
        handshakeTimeoutMs: (.remoteRunner.handshakeTimeoutMs // 300000),
        requiredCapabilities: $caps
      })
    }
    | .env = ((.env // {} | del(.AGENTCORE_CAPACITY_PROVIDER_ID)) + {
        AGENTCORE_RUNTIME_ARN: $arn,
        AGENTCORE_LEDGER_TABLE: $table,
        AWS_REGION: $region
      }
      + (if $cp != "" then {AGENTCORE_CAPACITY_PROVIDER_ID: $cp} else {} end)
      + (if $repo != "" then {AGENTCORE_GIT_REPO: $repo} else {} end)
      + (if $branch != "" then {AGENTCORE_GIT_BRANCH: $branch} else {} end))
  end)' "$BOTS" > "$tmp"
install -m 600 "$tmp" "$BOTS"
rm -f "$tmp"

echo "configured $APP_ID (backup: $backup):"
jq --arg app "$APP_ID" '.[] | select(.larkAppId == $app) | del(.larkAppSecret)' "$BOTS"

if [ "$RESTART" -eq 1 ]; then
  if botmux status 2>/dev/null | grep -q online; then botmux restart; else botmux start; fi
  echo "botmux is running with the new configuration; send the bot a message in Lark."
else
  echo "run 'botmux restart' to apply."
fi
