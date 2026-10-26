#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { BotmuxAgentCoreStack } from '../lib/stack.mjs';

const app = new App();
const ctx = key => app.node.tryGetContext(`botmux:${key}`);

new BotmuxAgentCoreStack(app, 'BotmuxAgentCore', {
  env: { account: ctx('account'), region: ctx('region') },
  description: 'botmux remote runner on Amazon Bedrock AgentCore (Claude Code)',
  config: {
    instanceTypes: ctx('instanceTypes'),
    workspaceGiB: ctx('workspaceGiB'),
    instanceIdleSeconds: ctx('instanceIdleSeconds'),
    sessionIdleSeconds: ctx('sessionIdleSeconds'),
    model: ctx('model'),
    retentionDays: ctx('retentionDays'),
    staleDays: ctx('staleDays'),
    evalSamplingPercent: ctx('evalSamplingPercent'),
    logRetentionDays: ctx('logRetentionDays'),
    githubTargetEnabled: ctx('githubTargetEnabled') === true,
    githubPatProviderArn: ctx('githubPatProviderArn'),
    githubPatSecretArn: ctx('githubPatSecretArn'),
    githubCloneProviderName: ctx('githubCloneProviderName'),
    githubCloneProviderArn: ctx('githubCloneProviderArn'),
    githubCloneSecretArn: ctx('githubCloneSecretArn'),
  },
});
