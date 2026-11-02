#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { BotmuxAgentCoreStack } from '../lib/stack.mjs';

const app = new App();
const ctx = key => app.node.tryGetContext(`botmux:${key}`);
// Objects and lists in cdk.json; JSON strings when given with `cdk deploy -c botmux:x='{...}'`.
const ctxObject = key => { const v = ctx(key); return typeof v === 'string' ? JSON.parse(v) : (v ?? null); };

// A second deployment in the same account and region needs its own stack
// name and name prefix (see resourceNames in lib/stack.mjs).
new BotmuxAgentCoreStack(app, ctx('stackName') ?? 'BotmuxAgentCore', {
  env: { account: ctx('account'), region: ctx('region') },
  description: 'botmux remote runner on Amazon Bedrock AgentCore (Claude Code)',
  config: {
    microvmAgents: ctxObject('microvmAgents') ?? [],
    instanceTypes: ctx('instanceTypes'),
    workspaceGiB: ctx('workspaceGiB'),
    instanceIdleSeconds: ctx('instanceIdleSeconds'),
    sessionIdleSeconds: ctx('sessionIdleSeconds'),
    model: ctx('model'),
    retentionDays: ctx('retentionDays'),
    staleDays: ctx('staleDays'),
    logRetentionDays: ctx('logRetentionDays'),
    hostEnabled: ctx('hostEnabled') !== false,
    codexEnabled: ctx('codexEnabled') !== false,
    imageWithGradle: ctx('imageWithGradle') === true,
    namePrefix: ctx('namePrefix') ?? 'botmux',
    claudeModelBackend: ctxObject('claudeModelBackend'),
    codexModelBackend: ctxObject('codexModelBackend'),
    codexModel: ctx('codexModel') ?? 'openai.gpt-6.1-sol',
    codexModelRegion: ctx('codexModelRegion') ?? 'us-east-1',
    codexInstanceTypes: ctx('codexInstanceTypes') ?? ctx('instanceTypes'),
    codexWorkspaceGiB: ctx('codexWorkspaceGiB') ?? ctx('workspaceGiB'),
    codexInstanceIdleSeconds: ctx('codexInstanceIdleSeconds') ?? ctx('instanceIdleSeconds'),
    hostInstanceType: ctx('hostInstanceType') ?? 't4g.large',
    hostVolumeGiB: ctx('hostVolumeGiB') ?? 30,
    botmuxVersion: ctx('botmuxVersion') ?? '',
    githubTargetEnabled: ctx('githubTargetEnabled') === true,
    githubPatProviderArn: ctx('githubPatProviderArn'),
    githubPatSecretArn: ctx('githubPatSecretArn'),
    githubReadOnlyProviderArn: ctx('githubReadOnlyProviderArn'),
    githubReadOnlySecretArn: ctx('githubReadOnlySecretArn'),
  },
});
