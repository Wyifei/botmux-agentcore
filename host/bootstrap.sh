#!/bin/bash
# First-boot setup of the botmux host, run as root by the instance's user data.
#
# User data only writes /opt/botmux-agentcore/env and runs this script from the
# transfer bucket, so changing the setup here never changes user data (which
# would stop and start the instance on the next deploy).
set -euxo pipefail

OPT=/opt/botmux-agentcore
# shellcheck source=/dev/null
source "$OPT/env"   # TRANSFER_BUCKET, AWS_REGION, STACK_NAME, BOTMUX_VERSION

# The botmux release this project is tested with: the provider and the
# container's botmux command follow its remote-runner protocol and the prompt
# it gives the agent, and botmux changes both often. botmux:botmuxVersion in
# cdk.json overrides it (a release tag, or "latest").
TESTED_BOTMUX_VERSION=v3.56.0
BOTMUX_VERSION=${BOTMUX_VERSION:-$TESTED_BOTMUX_VERSION}

NODE_VERSION=v22.12.0
NODE_SHA256=8cfd5a8b9afae5a2e0bd86b0148ca31d2589c0ea669c2d0b11c132e35d90ed68

dnf install -y git tar xz jq
# CJK fonts for botmux's card screenshots; the package name varies, so never fatal.
dnf install -y google-noto-sans-cjk-ttc-fonts || dnf install -y google-noto-sans-cjk-fonts \
  || echo "WARN: no Noto CJK font package found; card screenshots may not render Chinese"

# Node for the provider, pinned and checksummed (botmux itself bundles its runtime).
curl -fsSL -o /tmp/node.tar.xz "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-linux-arm64.tar.xz"
echo "$NODE_SHA256  /tmp/node.tar.xz" | sha256sum -c -
tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1
rm /tmp/node.tar.xz

install -d -o ec2-user -g ec2-user "$OPT" "$OPT/bin"
chown ec2-user:ec2-user "$OPT/env"

# The host scripts and the provider, from the latest cdk deploy.
aws s3 cp --region "$AWS_REGION" "s3://$TRANSFER_BUCKET/host/update.sh" "$OPT/bin/update.sh"
chmod 755 "$OPT/bin/update.sh"
chown ec2-user:ec2-user "$OPT/bin/update.sh"
sudo -u ec2-user -i "$OPT/bin/update.sh"

# botmux: the official single-binary installer, as ec2-user.
sudo -u ec2-user -i bash -c "curl -fsSL https://raw.githubusercontent.com/deepcoldy/botmux/master/install.sh | BOTMUX_VERSION=$BOTMUX_VERSION sh"

# User services (botmux autostart) keep running without a login session.
loginctl enable-linger ec2-user

cat >> /home/ec2-user/.bashrc <<BASHRC
export AWS_REGION=$AWS_REGION
export PATH=$OPT/bin:\$PATH
BASHRC
