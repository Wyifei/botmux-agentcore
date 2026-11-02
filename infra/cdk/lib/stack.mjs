// botmux × AgentCore: everything the Claude Code remote runner needs.
//
//   network     VPC (2 AZ), 1 NAT, S3 gateway endpoint, egress-only SG
//   image       Claude Code container, built (arm64) by CodeBuild at deploy time
//   compute     capacity provider (Instances) + runtime
//   telemetry   KMS-encrypted log group for the CLI's native metrics (EMF)
//   lifecycle   DynamoDB reclaim ledger + scheduled reaper Lambda
//   access      managed policy / role for the botmux host (provider)
//   host        optional EC2 instance that runs botmux + the provider (SSM only)
//
// The capacity provider's compute configuration is create-only: changing it
// REPLACES the capacity provider, which deletes all of its sessions and their
// volumes. Treat those context values as fixed for a deployment.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  ArnFormat, CfnOutput, Duration, Fn, RemovalPolicy, Stack, Tags,
  aws_agentregistry as agentregistry,
  aws_bedrockagentcore as agentcore,
  aws_cloudwatch as cloudwatch,
  aws_dynamodb as dynamodb,
  aws_ec2 as ec2,
  aws_s3_assets as s3Assets,
  aws_events as events,
  aws_events_targets as targets,
  aws_iam as iam,
  aws_kms as kms,
  aws_lambda as lambda,
  aws_logs as logs,
  aws_s3 as s3,
  aws_s3_deployment as s3deploy,
  custom_resources as cr,
} from 'aws-cdk-lib';

// @aws/agentcore-cdk only exports a CommonJS entry.
const { ContainerBuildProject, ContainerImageBuilder, ContainerRepository } = createRequire(import.meta.url)('@aws/agentcore-cdk');

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

// Sessions are capped at 14 days, the AgentCore maximum.
const MAX_LIFETIME_SECONDS = 14 * 24 * 3600;
// microVM runtimes cap idle timeout and lifetime at 8 hours.
const MICROVM_MAX_SECONDS = 8 * 3600;
// Each session's EBS volume, mounted where the containers keep their state.
const WORKSPACE_VOLUME = 'workspace';
const WORKSPACE_MOUNT = '/mnt/workspace';
// The managed operator policy only passes instance roles with this name prefix.
const INSTANCE_ROLE_PREFIX = 'AmazonBedrockAgentCoreCapacityProviderDefaultInstanceRole-';

/**
 * Every fixed physical name, derived from one deployment prefix
 * (botmux:namePrefix), so a second deployment in the same account and region
 * can pick another prefix instead of colliding. The default 'botmux'
 * reproduces the names of existing deployments exactly; renaming would
 * replace the runtimes and capacity providers (deleting their sessions and
 * volumes), so a deployment keeps its prefix for life.
 */
export function resourceNames(prefix = 'botmux') {
  // Short and plain: it ends up in runtime names ([A-Za-z0-9_]), gateway
  // names, log groups, and an IAM role name capped at 64 characters.
  if (!/^[a-z][a-z0-9]{0,5}$/.test(prefix)) {
    throw new Error(`botmux:namePrefix must be 1-6 lowercase letters or digits, starting with a letter (got ${prefix})`);
  }
  const root = `${prefix}-agentcore`;
  return {
    tag: root,
    logRoot: `/${root}`,
    metricNamespace: root,
    registry: `${prefix}_registry`,
    gateway: `${prefix}-gateway`,
    // Existing deployments use the '-cdk' suffix; keep it for the default.
    instanceRole: INSTANCE_ROLE_PREFIX + (prefix === 'botmux' ? 'cdk' : prefix),
    ecrProject: prefix,
    host: `${prefix}-host`,
    runtime: { claude: `${prefix}_claude_code`, codex: `${prefix}_codex` },
  };
}

const BACKEND_KINDS = { claude: ['anthropic'], codex: ['openai-responses'] };

/**
 * Runtime env for an optional customer model backend:
 *   { url, kind, credentialProviderArn, credentialSecretArn, authHeader?, authPrefix? }
 * Unset (null) keeps Bedrock. The key's value is never part of the stack.
 */
function modelBackendEnv(backend) {
  if (!backend) return {};
  return {
    BOTMUX_MODEL_BACKEND_URL: backend.url,
    BOTMUX_MODEL_BACKEND_KIND: backend.kind,
    BOTMUX_MODEL_BACKEND_CREDENTIAL: backend.credentialProviderArn.split('/').pop(),
    ...(backend.authHeader ? { BOTMUX_MODEL_BACKEND_AUTH_HEADER: backend.authHeader } : {}),
    ...(backend.authPrefix !== undefined ? { BOTMUX_MODEL_BACKEND_AUTH_PREFIX: backend.authPrefix } : {}),
  };
}

export function validateModelBackend(agent, backend) {
  if (!backend) return;
  for (const key of ['url', 'kind', 'credentialProviderArn', 'credentialSecretArn']) {
    if (!backend[key]) throw new Error(`botmux:${agent}ModelBackend.${key} is required`);
  }
  if (!/^https?:\/\//.test(backend.url)) throw new Error(`botmux:${agent}ModelBackend.url must be an http(s) URL`);
  if (!BACKEND_KINDS[agent].includes(backend.kind)) {
    throw new Error(`botmux:${agent}ModelBackend.kind must be ${BACKEND_KINDS[agent].join(' or ')} for ${agent}`);
  }
}

/**
 * botmux:microvmAgents lists the agents that also get a microVM runtime next
 * to their EC2 (instances) one, from the same image. A bot picks one of the
 * two by its runtime ARN, so one CLI can serve an EC2 bot and a microVM bot.
 * microVM: serverless, faster starts, billed by use, managed session storage
 * (1 GB per session, preview) - for short tasks on small repositories.
 */
export const MICROVM_AGENTS = ['claude', 'codex'];
export function validateMicrovmAgents(agents, { codexEnabled, sessionIdleSeconds }) {
  if (!Array.isArray(agents)) throw new Error('botmux:microvmAgents must be a list, e.g. ["claude"]');
  for (const agent of agents) {
    if (!MICROVM_AGENTS.includes(agent)) {
      throw new Error(`botmux:microvmAgents entries must be ${MICROVM_AGENTS.join(' or ')} (got ${agent})`);
    }
    if (agent === 'codex' && !codexEnabled) throw new Error('botmux:microvmAgents lists codex but botmux:codexEnabled is false');
  }
  if (agents.length && sessionIdleSeconds > MICROVM_MAX_SECONDS) {
    throw new Error(`botmux:sessionIdleSeconds must be at most ${MICROVM_MAX_SECONDS} with microVM runtimes`);
  }
}

export class BotmuxAgentCoreStack extends Stack {
  constructor(scope, id, props) {
    super(scope, id, props);
    const config = props.config;
    const names = resourceNames(config.namePrefix);
    validateModelBackend('claude', config.claudeModelBackend);
    validateModelBackend('codex', config.codexModelBackend);
    validateMicrovmAgents(config.microvmAgents, config);
    Tags.of(this).add('project', names.tag);

    // ── network ──────────────────────────────────────────────────────────
    const vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.43.0.0/16'),
      maxAzs: 2,
      natGateways: 1,
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 22 },
      ],
      gatewayEndpoints: { S3: { service: ec2.GatewayVpcEndpointAwsService.S3 } },
    });
    const securityGroup = new ec2.SecurityGroup(this, 'RuntimeSg', {
      vpc, allowAllOutbound: true, description: 'botmux agentcore runtime: egress only',
    });
    const privateSubnets = vpc.selectSubnets({ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }).subnetIds;

    // ── images: built per agent in agentRuntime() ─────────────────────────
    const imageBuildProject = ContainerBuildProject.getOrCreate(this);
    // Optional toolchain parts shared by every agent image.
    const imageBuildArgs = config.imageWithGradle ? { WITH_GRADLE: 'true' } : undefined;

    // ── telemetry ────────────────────────────────────────────────────────
    const logKey = new kms.Key(this, 'LogKey', {
      description: 'botmux agentcore: CLI metrics and runtime log groups',
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    logKey.addToResourcePolicy(new iam.PolicyStatement({
      principals: [new iam.ServicePrincipal(`logs.${this.region}.amazonaws.com`)],
      actions: ['kms:Encrypt*', 'kms:Decrypt*', 'kms:ReEncrypt*', 'kms:GenerateDataKey*', 'kms:Describe*'],
      resources: ['*'],
      conditions: {
        ArnLike: {
          'kms:EncryptionContext:aws:logs:arn': [
            `arn:aws:logs:${this.region}:${this.account}:log-group:${names.logRoot}/*`,
            `arn:aws:logs:${this.region}:${this.account}:log-group:/aws/bedrock-agentcore/runtimes/${names.runtime.claude}-*`,
            `arn:aws:logs:${this.region}:${this.account}:log-group:/aws/bedrock-agentcore/runtimes/${names.runtime.codex}-*`,
            ...config.microvmAgents.map(agent =>
              `arn:aws:logs:${this.region}:${this.account}:log-group:/aws/bedrock-agentcore/runtimes/${names.runtime[agent]}_mvm-*`),
          ],
        },
      },
    }));
    const retention = config.logRetentionDays;

    // ── IAM: capacity provider ───────────────────────────────────────────
    const agentcorePrincipal = conditions => new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', { conditions });
    const operatorRole = new iam.Role(this, 'CapacityProviderOperatorRole', {
      assumedBy: agentcorePrincipal({ StringEquals: { 'aws:SourceAccount': this.account } }),
      description: 'AgentCore manages EC2 for the botmux capacity provider',
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('BedrockAgentCoreRuntimeInstancesOperatorRolePolicy')],
    });
    // IAM names are case-insensitive and capped at 64 characters.
    const instanceRoleName = names.instanceRole;
    const instanceRole = new iam.Role(this, 'InstanceRole', {
      roleName: instanceRoleName,
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('BedrockAgentCoreRuntimeInstancesInstanceRolePolicy')],
    });
    const instanceProfile = new iam.CfnInstanceProfile(this, 'InstanceProfile', {
      instanceProfileName: instanceRoleName,
      roles: [instanceRole.roleName],
    });

    // ── IAM: runtime execution role ──────────────────────────────────────
    const runtimeLogGroups = this.formatArn({
      service: 'logs', resource: 'log-group', resourceName: '/aws/bedrock-agentcore/runtimes/*',
      arnFormat: ArnFormat.COLON_RESOURCE_NAME,
    });
    const executionRole = new iam.Role(this, 'RuntimeExecutionRole', {
      assumedBy: agentcorePrincipal({
        StringEquals: { 'aws:SourceAccount': this.account },
        ArnLike: { 'aws:SourceArn': `arn:aws:bedrock-agentcore:${this.region}:${this.account}:*` },
      }),
      description: 'botmux Claude Code runtime execution role',
    });
    executionRole.addToPolicy(new iam.PolicyStatement({ actions: ['ecr:GetAuthorizationToken'], resources: ['*'] }));
    executionRole.addToPolicy(new iam.PolicyStatement({
      sid: 'RuntimeLogs',
      actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents', 'logs:DescribeLogStreams'],
      resources: [runtimeLogGroups, `${runtimeLogGroups}:log-stream:*`],
    }));
    executionRole.addToPolicy(new iam.PolicyStatement({
      sid: 'LogsDescribeAndSpanDestination',
      // Resource-level permissions are not supported for these actions.
      actions: ['logs:DescribeLogGroups', 'logs:PutResourcePolicy', 'logs:DescribeResourcePolicies'],
      resources: ['*'],
    }));
    executionRole.addToPolicy(new iam.PolicyStatement({
      sid: 'Tracing',
      actions: ['xray:PutTraceSegments', 'xray:PutTelemetryRecords', 'xray:GetSamplingRules', 'xray:GetSamplingTargets'],
      resources: ['*'],
    }));
    executionRole.addToPolicy(new iam.PolicyStatement({
      sid: 'Metrics', actions: ['cloudwatch:PutMetricData'], resources: ['*'],
    }));
    executionRole.addToPolicy(new iam.PolicyStatement({
      sid: 'Bedrock',
      actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
      resources: [
        'arn:aws:bedrock:*::foundation-model/*',
        `arn:aws:bedrock:*:${this.account}:inference-profile/*`,
        'arn:aws:bedrock:*::inference-profile/*',
      ],
    }));
    executionRole.addToPolicy(new iam.PolicyStatement({
      sid: 'WorkloadIdentity',
      actions: ['bedrock-agentcore:GetWorkloadAccessToken', 'bedrock-agentcore:GetWorkloadAccessTokenForJWT', 'bedrock-agentcore:GetWorkloadAccessTokenForUserId'],
      resources: [
        `arn:aws:bedrock-agentcore:${this.region}:${this.account}:workload-identity-directory/default`,
        `arn:aws:bedrock-agentcore:${this.region}:${this.account}:workload-identity-directory/default/workload-identity/*`,
      ],
    }));

    // ── tools: Registry + Gateway (GitHub MCP, Registry MCP) ─────────────
    // One IAM-authorized Gateway is the only MCP server the agent talks to.
    //   github   → GitHub's hosted MCP; the PAT lives in AgentCore Identity and
    //              is injected by the Gateway, so it never enters the container.
    //   registry → this account's AWS Agent Registry (approved skills / MCPs).
    const registry = new agentregistry.CfnRegistry(this, 'Registry', {
      name: names.registry,
      description: 'Skills and MCP servers approved for botmux coding agents',
      authorizerType: 'AWS_IAM',
    });
    const gatewayRole = new iam.Role(this, 'GatewayRole', {
      assumedBy: agentcorePrincipal({ StringEquals: { 'aws:SourceAccount': this.account } }),
      description: 'botmux gateway: outbound credentials for GitHub and Registry targets',
    });
    gatewayRole.addToPolicy(new iam.PolicyStatement({
      sid: 'OutboundApiKey',
      actions: ['bedrock-agentcore:GetWorkloadAccessToken', 'bedrock-agentcore:GetResourceApiKey'],
      resources: [
        `arn:aws:bedrock-agentcore:${this.region}:${this.account}:workload-identity-directory/default`,
        `arn:aws:bedrock-agentcore:${this.region}:${this.account}:workload-identity-directory/default/workload-identity/*`,
        `arn:aws:bedrock-agentcore:${this.region}:${this.account}:token-vault/default`,
        config.githubPatProviderArn,
      ],
    }));
    gatewayRole.addToPolicy(new iam.PolicyStatement({
      sid: 'OutboundApiKeySecret', actions: ['secretsmanager:GetSecretValue'], resources: [config.githubPatSecretArn],
    }));
    gatewayRole.addToPolicy(new iam.PolicyStatement({
      sid: 'RegistryMcp',
      actions: [
        'agent-registry:InvokeRegistryMcp', 'agent-registry:SearchDiscoverableRegistryRecords',
        'agent-registry:ListDiscoverableRegistryRecords', 'agent-registry:BatchGetDiscoverableRegistryRecord',
      ],
      resources: [registry.attrRegistryArn],
    }));
    const gateway = new agentcore.CfnGateway(this, 'Gateway', {
      name: names.gateway,
      description: 'MCP tools for botmux coding agents',
      protocolType: 'MCP',
      authorizerType: 'AWS_IAM',
      roleArn: gatewayRole.roleArn,
    });
    gateway.node.addDependency(gatewayRole);
    // The Gateway lists the target's tools when it is created, so the GitHub
    // target can only be deployed once a real PAT is in AgentCore Identity.
    const githubTarget = config.githubTargetEnabled && new agentcore.CfnGatewayTarget(this, 'GithubTarget', {
      gatewayIdentifier: gateway.attrGatewayIdentifier,
      name: 'github',
      description: "GitHub's hosted MCP server (repos, issues, pull requests)",
      targetConfiguration: { mcp: { mcpServer: { endpoint: 'https://api.githubcopilot.com/mcp/' } } },
      credentialProviderConfigurations: [{
        credentialProviderType: 'API_KEY',
        credentialProvider: {
          apiKeyCredentialProvider: {
            providerArn: config.githubPatProviderArn,
            credentialLocation: 'HEADER',
            credentialParameterName: 'Authorization',
            credentialPrefix: 'Bearer', // the Gateway adds the separating space
          },
        },
      }],
    });
    const registryTarget = new agentcore.CfnGatewayTarget(this, 'RegistryTarget', {
      gatewayIdentifier: gateway.attrGatewayIdentifier,
      name: 'registry',
      description: 'AWS Agent Registry: search approved skills and MCP servers',
      targetConfiguration: {
        mcp: { mcpServer: { endpoint: `https://agent-registry.${this.region}.api.aws/registry/${registry.attrRegistryId}/mcp` } },
      },
      credentialProviderConfigurations: [{
        credentialProviderType: 'GATEWAY_IAM_ROLE',
        credentialProvider: { iamCredentialProvider: { service: 'agent-registry', region: this.region } },
      }],
    });

    executionRole.addToPolicy(new iam.PolicyStatement({
      // The service installs approved SKILL records into Claude Code before each turn.
      sid: 'RegistrySkillSync',
      // BatchGetDiscoverableRegistryRecord has no IAM action of its own: each
      // requested record is authorized against GetDiscoverableRegistryRecord.
      actions: ['agent-registry:ListDiscoverableRegistryRecords', 'agent-registry:GetDiscoverableRegistryRecord'],
      resources: [registry.attrRegistryArn, `${registry.attrRegistryArn}/record/*`],
    }));
    executionRole.addToPolicy(new iam.PolicyStatement({
      sid: 'InvokeGateway', actions: ['bedrock-agentcore:InvokeGateway'], resources: [gateway.attrGatewayArn],
    }));
    executionRole.addToPolicy(new iam.PolicyStatement({
      // A separate read-only GitHub PAT for git (initial clone and the git
      // credential helper), fetched with the workload access token the runtime
      // mints per invocation (provider passes runtimeUserId). The CLI can read
      // whatever git gets, so the Gateway's read-write PAT is never granted here.
      sid: 'GitCloneToken',
      actions: ['bedrock-agentcore:GetResourceApiKey'],
      resources: [
        `arn:aws:bedrock-agentcore:${this.region}:${this.account}:token-vault/default`,
        `arn:aws:bedrock-agentcore:${this.region}:${this.account}:workload-identity-directory/default`,
        `arn:aws:bedrock-agentcore:${this.region}:${this.account}:workload-identity-directory/default/workload-identity/*`,
        config.githubReadOnlyProviderArn,
      ],
    }));
    executionRole.addToPolicy(new iam.PolicyStatement({
      sid: 'GitCloneTokenSecret', actions: ['secretsmanager:GetSecretValue'], resources: [config.githubReadOnlySecretArn],
    }));
    // Optional: a customer's own model backend per agent (url + API key in
    // AgentCore Identity). Only the container service fetches the key; the
    // CLI reaches the backend through the in-container proxy.
    const backends = [config.claudeModelBackend, config.codexEnabled ? config.codexModelBackend : null].filter(Boolean);
    if (backends.length) {
      executionRole.addToPolicy(new iam.PolicyStatement({
        sid: 'ModelBackendKey',
        actions: ['bedrock-agentcore:GetResourceApiKey'],
        resources: [
          `arn:aws:bedrock-agentcore:${this.region}:${this.account}:token-vault/default`,
          `arn:aws:bedrock-agentcore:${this.region}:${this.account}:workload-identity-directory/default`,
          `arn:aws:bedrock-agentcore:${this.region}:${this.account}:workload-identity-directory/default/workload-identity/*`,
          ...backends.map(backend => backend.credentialProviderArn),
        ],
      }));
      executionRole.addToPolicy(new iam.PolicyStatement({
        sid: 'ModelBackendKeySecret', actions: ['secretsmanager:GetSecretValue'],
        resources: backends.map(backend => backend.credentialSecretArn),
      }));
    }

    // ── compute: one image, capacity provider and runtime per agent ─────
    const shared = {
      config, names, imageBuildProject, imageBuildArgs, executionRole, operatorRole, instanceProfile,
      privateSubnets, securityGroup, logKey, retention,
      // The role's policies must exist before AgentCore validates image access.
      dependsOn: [executionRole, registryTarget, ...(githubTarget ? [githubTarget] : [])],
      // Same Gateway, Registry and Identity for every agent.
      env: {
        UNIFIED_TRACES_DESTINATION_ENABLED: 'true',
        BOTMUX_GATEWAY_URL: gateway.attrGatewayUrl,
        BOTMUX_REGISTRY_ID: registry.attrRegistryId,
        BOTMUX_GIT_CLONE_PROVIDER: config.githubReadOnlyProviderArn.split('/').pop(),
      },
    };
    // The construct ids are those of the first deployments: they are the
    // CloudFormation logical ids, and changing them would replace resources.
    const { capacityProvider, runtime, microvmRuntime } = this.agentRuntime(shared, {
      ids: { source: 'ClaudeCodeImageSource', repo: 'ClaudeCodeImageRepo', image: 'ClaudeCodeImage',
        metrics: 'CliMetricsLogs', capacityProvider: 'CapacityProvider', runtime: 'Runtime', logGroup: '' },
      runtimeName: names.runtime.claude,
      containerDir: 'claude-code', otherAgentDirs: ['codex'],
      microvm: config.microvmAgents.includes('claude') ? { runtimeId: 'MicrovmRuntime', logGroup: 'Microvm' } : null,
      cpDescription: 'botmux Claude Code sessions (one EC2 instance per Lark topic)',
      runtimeDescription: 'botmux remote runner: Claude Code via the Claude Agent SDK',
      compute: { instanceTypes: config.instanceTypes, workspaceGiB: config.workspaceGiB,
        instanceIdleSeconds: config.instanceIdleSeconds },
      env: { BOTMUX_CLAUDE_MODEL: config.model, ...modelBackendEnv(config.claudeModelBackend) },
    });

    // Codex (optional): same container service, provider protocol, Gateway,
    // Registry, Identity and execution role; only the driver and model differ.
    // It calls OpenAI models through Bedrock's OpenAI-compatible endpoint
    // (bedrock-mantle) in codexModelRegion, which may differ from the stack's.
    let codex = null;
    if (config.codexEnabled) {
      executionRole.addToPolicy(new iam.PolicyStatement({
        // bedrock-mantle checks its own actions, not bedrock:InvokeModel.
        sid: 'BedrockMantle',
        actions: ['bedrock-mantle:CreateInference', 'bedrock-mantle:GetProject', 'bedrock-mantle:ListProjects', 'bedrock-mantle:ListTagsForResources'],
        resources: ['*'],
      }));
      codex = this.agentRuntime(shared, {
        ids: { source: 'CodexImageSource', repo: 'CodexImageRepo', image: 'CodexImage',
          metrics: 'CodexMetricsLogs', capacityProvider: 'CodexCapacityProvider', runtime: 'CodexRuntime', logGroup: 'Codex' },
        runtimeName: names.runtime.codex,
        containerDir: 'codex', otherAgentDirs: ['claude-code'],
        microvm: config.microvmAgents.includes('codex') ? { runtimeId: 'CodexMicrovmRuntime', logGroup: 'CodexMicrovm' } : null,
        cpDescription: 'botmux Codex sessions (one EC2 instance per Lark topic)',
        runtimeDescription: 'botmux remote runner: Codex CLI (codex exec --json)',
        compute: { instanceTypes: config.codexInstanceTypes, workspaceGiB: config.codexWorkspaceGiB,
          instanceIdleSeconds: config.codexInstanceIdleSeconds },
        env: {
          BOTMUX_CODEX_MODEL: config.codexModel,
          BOTMUX_CODEX_MODEL_REGION: config.codexModelRegion,
          ...modelBackendEnv(config.codexModelBackend),
        },
      });
    }
    const capacityProviders = [capacityProvider, ...(codex ? [codex.capacityProvider] : [])];
    const runtimes = [runtime, microvmRuntime, codex?.runtime, codex?.microvmRuntime].filter(Boolean);

    // ── lifecycle: ledger + reaper ───────────────────────────────────────
    const ledger = new dynamodb.Table(this, 'Ledger', {
      partitionKey: { name: 'runtimeSessionId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      // Losing the ledger would make deleted sessions look resumable (S10).
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const reaper = new lambda.Function(this, 'Reaper', {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(`${REPO_ROOT}reaper`, { exclude: ['test', '*.md'] }),
      timeout: Duration.minutes(5),
      memorySize: 256,
      logGroup: new logs.LogGroup(this, 'ReaperLogs', { retention, removalPolicy: RemovalPolicy.DESTROY }),
      environment: {
        LEDGER_TABLE: ledger.tableName,
        CAPACITY_PROVIDER_IDS: Fn.join(',', capacityProviders.map(cp => cp.attrCapacityProviderId)),
        RETENTION_DAYS: String(config.retentionDays),
        STALE_DAYS: String(config.staleDays),
        METRIC_NAMESPACE: `${names.metricNamespace}/Reaper`,
      },
      description: 'Reclaims AgentCore sessions closed beyond retention; reports orphans',
    });
    ledger.grantReadWriteData(reaper);
    const capacityProviderResources = capacityProviders.flatMap(cp => [cp.attrArn, `${cp.attrArn}/*`]);
    reaper.addToRolePolicy(new iam.PolicyStatement({
      actions: ['bedrock-agentcore:DeleteCapacityProviderSession'], resources: capacityProviderResources,
    }));
    reaper.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ec2:DescribeInstances', 'ec2:DescribeVolumes'], resources: ['*'],
    }));
    new events.Rule(this, 'ReaperSchedule', {
      schedule: events.Schedule.rate(Duration.hours(1)),
      targets: [new targets.LambdaFunction(reaper)],
    });
    for (const metricName of ['OrphanInstances', 'OrphanVolumes', 'DeleteFailures']) {
      new cloudwatch.Alarm(this, `Reaper${metricName}Alarm`, {
        metric: new cloudwatch.Metric({ namespace: `${names.metricNamespace}/Reaper`, metricName, statistic: 'Maximum', period: Duration.hours(1) }),
        threshold: 0,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: `botmux agentcore reaper reported ${metricName}`,
      });
    }

    // ── access for the botmux host (provider) ────────────────────────────
    const runtimeArn = runtime.attrAgentRuntimeArn;
    const providerPolicy = new iam.ManagedPolicy(this, 'ProviderPolicy', {
      description: 'What a botmux host running botmux-agentcore-runner needs',
      statements: [
        new iam.PolicyStatement({
          // InvokeAgentRuntime authorizes against the endpoint sub-resource.
          // ...ForUser: the provider passes runtimeUserId so the runtime mints a
          // workload access token (needed for the Identity clone token).
          actions: ['bedrock-agentcore:InvokeAgentRuntime', 'bedrock-agentcore:InvokeAgentRuntimeForUser', 'bedrock-agentcore:StopRuntimeSession'],
          resources: runtimes.flatMap(r => [r.attrAgentRuntimeArn, `${r.attrAgentRuntimeArn}/runtime-endpoint/*`]),
        }),
        new iam.PolicyStatement({
          actions: ['bedrock-agentcore:DeleteCapacityProviderSession'], resources: capacityProviderResources,
        }),
        new iam.PolicyStatement({
          actions: ['dynamodb:GetItem', 'dynamodb:UpdateItem'], resources: [ledger.tableArn],
        }),
      ],
    });
    const providerRole = new iam.Role(this, 'ProviderRole', {
      assumedBy: new iam.AccountRootPrincipal(),
      description: 'Assume from the botmux host (AWS profile role_arn) to run botmux-agentcore-runner',
      managedPolicies: [providerPolicy],
      maxSessionDuration: Duration.hours(12),
    });

    new CfnOutput(this, 'RuntimeArn', { value: runtimeArn });
    new CfnOutput(this, 'CapacityProviderId', { value: capacityProvider.attrCapacityProviderId });
    // microVM runtimes have no capacity provider: their bots leave
    // AGENTCORE_CAPACITY_PROVIDER_ID unset (configure-bot.sh --compute microvm).
    if (microvmRuntime) new CfnOutput(this, 'MicrovmRuntimeArn', { value: microvmRuntime.attrAgentRuntimeArn });
    new CfnOutput(this, 'LedgerTable', { value: ledger.tableName });
    new CfnOutput(this, 'ProviderRoleArn', { value: providerRole.roleArn });
    new CfnOutput(this, 'GatewayUrl', { value: gateway.attrGatewayUrl });
    new CfnOutput(this, 'RegistryId', { value: registry.attrRegistryId });
    if (codex) {
      new CfnOutput(this, 'CodexRuntimeArn', { value: codex.runtime.attrAgentRuntimeArn });
      new CfnOutput(this, 'CodexCapacityProviderId', { value: codex.capacityProvider.attrCapacityProviderId });
      if (codex.microvmRuntime) new CfnOutput(this, 'CodexMicrovmRuntimeArn', { value: codex.microvmRuntime.attrAgentRuntimeArn });
    }

    if (config.hostEnabled) this.botmuxHost({ vpc, config, names, providerPolicy });
  }

  /**
   * One agent: its image (built by CodeBuild), metrics log group, capacity
   * provider and runtime, plus the runtime log group's retention and key;
   * with `agent.microvm`, also a microVM runtime from the same image.
   * `shared` holds what every agent uses; `agent` the per-agent differences,
   * including the construct ids that keep existing logical ids stable.
   */
  agentRuntime(shared, agent) {
    const { config, names, imageBuildProject, imageBuildArgs, executionRole, operatorRole, instanceProfile,
      privateSubnets, securityGroup, logKey, retention } = shared;
    const { ids, compute } = agent;

    // Only the build context goes up (S3); CodeBuild builds and pushes the
    // image, so deploys do not depend on the deploying machine's Docker or
    // network. The image tag is the context's hash: a code change rolls the
    // runtime. The build Lambda waits at most 14 minutes for CodeBuild. The
    // context leaves out the other agents' directories, so a change to one
    // agent does not rebuild (and roll) another.
    const source = new s3Assets.Asset(this, ids.source, {
      path: `${REPO_ROOT}containers`,
      exclude: ['tests', '**/__pycache__', '**/.pytest_cache', ...agent.otherAgentDirs],
    });
    const repo = new ContainerRepository(this, ids.repo, { projectName: names.ecrProject, name: agent.containerDir });
    imageBuildProject.grantPushTo(repo.repository);
    source.grantRead(imageBuildProject.role);
    const image = new ContainerImageBuilder(this, ids.image, {
      buildProject: imageBuildProject,
      sourceAsset: { asset: source },
      repository: repo,
      dockerfile: `${agent.containerDir}/Dockerfile`,
      buildArgs: imageBuildArgs,
    });
    repo.repository.grantPull(executionRole);
    repo.encryptionKey.grantDecrypt(executionRole);

    const metrics = new logs.LogGroup(this, ids.metrics, {
      logGroupName: `${names.logRoot}/${agent.containerDir}/emf`,
      encryptionKey: logKey, retention, removalPolicy: RemovalPolicy.DESTROY,
    });
    metrics.grantWrite(executionRole);

    const capacityProvider = new agentcore.CfnCapacityProvider(this, ids.capacityProvider, {
      name: `${agent.runtimeName}_cp`,
      description: agent.cpDescription,
      permissionsConfiguration: { capacityProviderOperatorRoleArn: operatorRole.roleArn },
      computeConfiguration: {
        ec2Configuration: {
          launchTemplateSource: {
            launchParameters: {
              operatingSystem: 'LINUX_ARM64',
              instanceRequirements: { allowedInstanceTypes: compute.instanceTypes },
              instanceProfileArn: instanceProfile.attrArn,
              propagatedTags: { project: names.tag },
            },
          },
          vpcConfiguration: { subnets: privateSubnets, securityGroups: [securityGroup.securityGroupId] },
          // idleInstanceTimeout is what actually stops the EC2 instance:
          // StopRuntimeSession only restarts the container (spike S8).
          lifecycleConfiguration: { idleInstanceTimeout: compute.instanceIdleSeconds, maxLifetime: MAX_LIFETIME_SECONDS },
          volumes: [{ ebsConfiguration: { name: WORKSPACE_VOLUME, sizeGiB: compute.workspaceGiB, volumeType: 'gp3', encrypted: true } }],
        },
      },
    });
    capacityProvider.node.addDependency(operatorRole);

    const runtime = new agentcore.CfnRuntime(this, ids.runtime, {
      agentRuntimeName: agent.runtimeName,
      description: agent.runtimeDescription,
      roleArn: executionRole.roleArn,
      agentRuntimeArtifact: { containerConfiguration: { containerUri: image.containerUri } },
      capacityProviderConfiguration: { capacityProviderArn: capacityProvider.attrArn },
      lifecycleConfiguration: { idleRuntimeSessionTimeout: config.sessionIdleSeconds, maxLifetime: MAX_LIFETIME_SECONDS },
      filesystemConfigurations: [{ capacityProviderVolume: { volumeName: WORKSPACE_VOLUME, mountPath: WORKSPACE_MOUNT } }],
      environmentVariables: {
        ...shared.env,
        BOTMUX_METRICS_LOG_GROUP: metrics.logGroupName,
        ...agent.env,
      },
    });
    for (const dependency of shared.dependsOn) runtime.node.addDependency(dependency);
    this.pinRuntimeLogGroup(ids.logGroup, runtime, logKey, retention);

    let microvmRuntime = null;
    if (agent.microvm) {
      microvmRuntime = new agentcore.CfnRuntime(this, agent.microvm.runtimeId, {
        agentRuntimeName: `${agent.runtimeName}_mvm`,
        description: `${agent.runtimeDescription} (microVM)`,
        roleArn: executionRole.roleArn,
        agentRuntimeArtifact: { containerConfiguration: { containerUri: image.containerUri } },
        // The new microVM platform: snapshot-based cold starts, memory billed by use.
        platformVersion: 'V2',
        networkConfiguration: {
          networkMode: 'VPC',
          networkModeConfig: { subnets: privateSubnets, securityGroups: [securityGroup.securityGroupId] },
        },
        lifecycleConfiguration: { idleRuntimeSessionTimeout: config.sessionIdleSeconds, maxLifetime: MICROVM_MAX_SECONDS },
        // Managed session storage survives stop/resume: 1 GB per session,
        // cleared after 14 idle days, and reset when the runtime version changes.
        filesystemConfigurations: [{ sessionStorage: { mountPath: WORKSPACE_MOUNT } }],
        environmentVariables: {
          ...shared.env,
          BOTMUX_METRICS_LOG_GROUP: metrics.logGroupName,
          ...agent.env,
        },
      });
      for (const dependency of shared.dependsOn) microvmRuntime.node.addDependency(dependency);
      this.pinRuntimeLogGroup(agent.microvm.logGroup, microvmRuntime, logKey, retention);
    }
    return { runtime, capacityProvider, microvmRuntime };
  }

  /**
   * The runtime's own log group holds full prompts, responses and tool output
   * (unified spans). AgentCore may or may not have created it yet, so
   * create-if-missing, then pin retention and the KMS key. `prefix` keeps the
   * construct ids (and so the logical ids) of the original Claude Code runtime
   * unchanged ('' for it).
   */
  pinRuntimeLogGroup(prefix, runtime, logKey, retention) {
    const runtimeLogGroupName = `/aws/bedrock-agentcore/runtimes/${runtime.attrAgentRuntimeId}-DEFAULT`;
    const runtimeLogGroupArn = `arn:aws:logs:${this.region}:${this.account}:log-group:${runtimeLogGroupName}`;
    const logCall = (action, parameters, extra = {}) => ({
      service: 'CloudWatchLogs', action, parameters,
      physicalResourceId: cr.PhysicalResourceId.of(`${runtimeLogGroupName}:${action}`),
      ...extra,
    });
    const ensureRuntimeLogGroup = new cr.AwsCustomResource(this, `${prefix}RuntimeLogGroup`, {
      onCreate: logCall('createLogGroup', { logGroupName: runtimeLogGroupName }, { ignoreErrorCodesMatching: 'ResourceAlreadyExistsException' }),
      policy: cr.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({ actions: ['logs:CreateLogGroup'], resources: [runtimeLogGroupArn, `${runtimeLogGroupArn}:*`] }),
      ]),
      installLatestAwsSdk: false,
    });
    const runtimeLogSettings = new cr.AwsCustomResource(this, `${prefix}RuntimeLogGroupSettings`, {
      onCreate: logCall('putRetentionPolicy', { logGroupName: runtimeLogGroupName, retentionInDays: retention }),
      onUpdate: logCall('putRetentionPolicy', { logGroupName: runtimeLogGroupName, retentionInDays: retention }),
      policy: cr.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({ actions: ['logs:PutRetentionPolicy'], resources: [runtimeLogGroupArn, `${runtimeLogGroupArn}:*`] }),
      ]),
      installLatestAwsSdk: false,
    });
    runtimeLogSettings.node.addDependency(ensureRuntimeLogGroup);
    const runtimeLogKey = new cr.AwsCustomResource(this, `${prefix}RuntimeLogGroupKey`, {
      onCreate: logCall('associateKmsKey', { logGroupName: runtimeLogGroupName, kmsKeyId: logKey.keyArn }),
      policy: cr.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({ actions: ['logs:AssociateKmsKey'], resources: [runtimeLogGroupArn, `${runtimeLogGroupArn}:*`] }),
        // AssociateKmsKey validates the key with the caller's credentials.
        new iam.PolicyStatement({ actions: ['kms:DescribeKey'], resources: [logKey.keyArn] }),
      ]),
      installLatestAwsSdk: false,
    });
    runtimeLogKey.node.addDependency(ensureRuntimeLogGroup);
  }

  /**
   * An EC2 instance that runs botmux and the provider, so the whole chain is
   * Lark ⇄ botmux (EC2) ⇄ provider ⇄ AgentCore.
   *
   * - Private subnet, no public IP, no inbound rules: botmux reaches Lark over
   *   an outbound long connection; people reach the host with SSM Session
   *   Manager (shell, and port forwarding for the dashboard / Web terminal).
   * - The instance role carries the provider policy, so no AWS keys live on it.
   * - cdk deploy publishes the provider (provider/) and the host scripts
   *   (host/: bootstrap, update, configure-bot) from this checkout to the
   *   transfer bucket; first boot installs them, bin/update.sh pulls newer
   *   ones later. uploads/ is for files people bring over.
   * - The host keeps botmux's state (bots.json, sessions) on its root volume,
   *   so it must never be replaced by accident: the AMI is pinned in
   *   cdk.context.json and API termination is disabled.
   */
  botmuxHost({ vpc, config, names, providerPolicy }) {
    const transfer = new s3.Bucket(this, 'HostTransferBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      lifecycleRules: [{ prefix: 'uploads/', expiration: Duration.days(7) }],
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    const providerCode = new s3deploy.BucketDeployment(this, 'HostProviderCode', {
      sources: [s3deploy.Source.asset(`${REPO_ROOT}provider`, { exclude: ['node_modules', 'test'] })],
      destinationBucket: transfer,
      destinationKeyPrefix: 'provider/',
    });

    const role = new iam.Role(this, 'HostRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: 'botmux host: SSM access, run the AgentCore provider',
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'), providerPolicy],
    });
    transfer.grantRead(role);

    const sg = new ec2.SecurityGroup(this, 'HostSg', {
      vpc, allowAllOutbound: true, description: 'botmux host: egress only (Lark long connection, AgentCore)',
    });

    const hostScripts = new s3deploy.BucketDeployment(this, 'HostScripts', {
      sources: [s3deploy.Source.asset(`${REPO_ROOT}host`, { exclude: ['test'] })],
      destinationBucket: transfer,
      destinationKeyPrefix: 'host/',
    });
    // configure-bot.sh reads RuntimeArn etc. from the stack on every run.
    role.addToPolicy(new iam.PolicyStatement({ actions: ['cloudformation:DescribeStacks'], resources: [this.stackId] }));

    // User data stays minimal and stable: it only records where things are and
    // runs host/bootstrap.sh from the bucket. Changing user data stops and
    // starts the instance on the next deploy; changing bootstrap.sh does not.
    const opt = '/opt/botmux-agentcore';
    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      'set -euxo pipefail',
      `mkdir -p ${opt}`,
      `cat > ${opt}/env <<'ENV'`,
      `TRANSFER_BUCKET=${transfer.bucketName}`,
      `AWS_REGION=${this.region}`,
      `STACK_NAME=${this.stackName}`,
      `BOTMUX_VERSION=${config.botmuxVersion}`,
      'ENV',
      `aws s3 cp --region ${this.region} s3://${transfer.bucketName}/host/bootstrap.sh /tmp/bootstrap.sh`,
      'bash /tmp/bootstrap.sh',
    );

    const instance = new ec2.Instance(this, 'BotmuxHost', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      instanceType: new ec2.InstanceType(config.hostInstanceType),
      // Pinned (cdk.context.json): a newer AMI must not replace the host.
      machineImage: ec2.MachineImage.latestAmazonLinux2023({ cpuType: ec2.AmazonLinuxCpuType.ARM_64, cachedInContext: true }),
      role,
      securityGroup: sg,
      userData,
      requireImdsv2: true,
      disableApiTermination: true,
      blockDevices: [{ deviceName: '/dev/xvda', volume: ec2.BlockDeviceVolume.ebs(config.hostVolumeGiB, { volumeType: ec2.EbsDeviceVolumeType.GP3, encrypted: true }) }],
    });
    Tags.of(instance).add('Name', names.host);
    // User data installs the provider and host scripts from the bucket on first boot.
    instance.node.addDependency(providerCode, hostScripts);

    new CfnOutput(this, 'BotmuxHostInstanceId', { value: instance.instanceId });
    new CfnOutput(this, 'HostTransferBucketName', { value: transfer.bucketName });
    new CfnOutput(this, 'BotmuxHostConnect', {
      value: `aws ssm start-session --region ${this.region} --target ${instance.instanceId}`,
    });
  }
}
