#!/bin/bash
# Install what the latest `cdk deploy` published to the transfer bucket: the
# provider (with its npm dependencies) and these host scripts. Run as ec2-user.
#
#   /opt/botmux-agentcore/bin/update.sh && botmux restart
set -euo pipefail

OPT=/opt/botmux-agentcore
# shellcheck source=/dev/null
source "$OPT/env"
export PATH=/usr/local/bin:$PATH

aws s3 sync --region "$AWS_REGION" --delete "s3://$TRANSFER_BUCKET/host/" "$OPT/bin/"
aws s3 sync --region "$AWS_REGION" --delete "s3://$TRANSFER_BUCKET/provider/" "$OPT/provider/" --exclude 'node_modules/*'
# S3 does not keep file modes; botmux executes the provider entry directly.
chmod 755 "$OPT"/bin/*.sh "$OPT"/provider/bin/*.mjs
(cd "$OPT/provider" && npm ci --omit=dev --no-audit --no-fund)
echo "provider and host scripts updated; run 'botmux restart' to use them"
