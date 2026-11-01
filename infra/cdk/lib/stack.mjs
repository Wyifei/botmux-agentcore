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
  ArnFormat, CfnOutput, Duration, RemovalPolicy, Stack, Tags,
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

export const RUNTIME_NAME = 'botmux_claude_code';

export class BotmuxAgentCoreStack extends Stack {
  constructor(scope, id, props) {
    super(scope, id, props);
    const c = props.config;
    Tags.of(this).add('project', 'botmux-agentcore');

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

    // ── image ────────────────────────────────────────────────────────────
    // Only the build context goes up (S3); CodeBuild builds and pushes the
    // image, so deploys do not depend on the deploying machine's Docker or
    // network. The image tag is the context's hash: a code change rolls the
    // runtime. The build Lambda waits at most 14 minutes for CodeBuild.
    const imageSource = new s3Assets.Asset(this, 'ClaudeCodeImageSource', {
      path: `${REPO_ROOT}containers`,
      exclude: ['tests', '**/__pycache__', '**/.pytest_cache'],
    });
    const imageRepo = new ContainerRepository(this, 'ClaudeCodeImageRepo', { projectName: 'botmux', name: 'claude-code' });
    const imageBuildProject = ContainerBuildProject.getOrCreate(this);
    imageBuildProject.grantPushTo(imageRepo.repository);
    imageSource.grantRead(imageBuildProject.role);
    const image = new ContainerImageBuilder(this, 'ClaudeCodeImage', {
      buildProject: imageBuildProject,
      sourceAsset: { asset: imageSource },
      repository: imageRepo,
      dockerfile: 'claude-code/Dockerfile',
    });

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
            `arn:aws:logs:${this.region}:${this.account}:log-group:/botmux-agentcore/*`,
            `arn:aws:logs:${this.region}:${this.account}:log-group:/aws/bedrock-agentcore/runtimes/${RUNTIME_NAME}-*`,
          ],
        },
      },
    }));
    const retention = c.logRetentionDays;
    const metricsLogGroup = new logs.LogGroup(this, 'CliMetricsLogs', {
      logGroupName: '/botmux-agentcore/claude-code/emf',
      encryptionKey: logKey, retention, removalPolicy: RemovalPolicy.DESTROY,
    });

    // ── IAM: capacity provider ───────────────────────────────────────────
    const agentcorePrincipal = conditions => new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', { conditions });
    const operatorRole = new iam.Role(this, 'CapacityProviderOperatorRole', {
      assumedBy: agentcorePrincipal({ StringEquals: { 'aws:SourceAccount': this.account } }),
      description: 'AgentCore manages EC2 for the botmux capacity provider',
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('BedrockAgentCoreRuntimeInstancesOperatorRolePolicy')],
    });
    // The AWS managed operator policy only passes roles with this name prefix.
    // IAM names are case-insensitive and capped at 64 characters.
    const instanceRoleName = 'AmazonBedrockAgentCoreCapacityProviderDefaultInstanceRole-cdk';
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
    imageRepo.repository.grantPull(executionRole);
    imageRepo.encryptionKey.grantDecrypt(executionRole);
    executionRole.addToPolicy(new iam.PolicyStatement({ actions: ['ecr:GetAuthorizationToken'], resources: ['*'] }));
    executionRole.addToPolicy(new iam.PolicyStatement({
      sid: 'RuntimeLogs',
      actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents', 'logs:DescribeLogStreams'],
      resources: [runtimeLogGroups, `${runtimeLogGroups}:log-stream:*`],
    }));
    metricsLogGroup.grantWrite(executionRole);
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
      name: 'botmux_registry',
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
        c.githubPatProviderArn,
      ],
    }));
    gatewayRole.addToPolicy(new iam.PolicyStatement({
      sid: 'OutboundApiKeySecret', actions: ['secretsmanager:GetSecretValue'], resources: [c.githubPatSecretArn],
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
      name: 'botmux-gateway',
      description: 'MCP tools for botmux coding agents',
      protocolType: 'MCP',
      authorizerType: 'AWS_IAM',
      roleArn: gatewayRole.roleArn,
    });
    gateway.node.addDependency(gatewayRole);
    // The Gateway lists the target's tools when it is created, so the GitHub
    // target can only be deployed once a real PAT is in AgentCore Identity.
    const githubTarget = c.githubTargetEnabled && new agentcore.CfnGatewayTarget(this, 'GithubTarget', {
      gatewayIdentifier: gateway.attrGatewayIdentifier,
      name: 'github',
      description: "GitHub's hosted MCP server (repos, issues, pull requests)",
      targetConfiguration: { mcp: { mcpServer: { endpoint: 'https://api.githubcopilot.com/mcp/' } } },
      credentialProviderConfigurations: [{
        credentialProviderType: 'API_KEY',
        credentialProvider: {
          apiKeyCredentialProvider: {
            providerArn: c.githubPatProviderArn,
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
        c.githubReadOnlyProviderArn,
      ],
    }));
    executionRole.addToPolicy(new iam.PolicyStatement({
      sid: 'GitCloneTokenSecret', actions: ['secretsmanager:GetSecretValue'], resources: [c.githubReadOnlySecretArn],
    }));

    // ── compute ──────────────────────────────────────────────────────────
    const capacityProvider = new agentcore.CfnCapacityProvider(this, 'CapacityProvider', {
      name: `${RUNTIME_NAME}_cp`,
      description: 'botmux Claude Code sessions (one EC2 instance per Lark topic)',
      permissionsConfiguration: { capacityProviderOperatorRoleArn: operatorRole.roleArn },
      computeConfiguration: {
        ec2Configuration: {
          launchTemplateSource: {
            launchParameters: {
              operatingSystem: 'LINUX_ARM64',
              instanceRequirements: { allowedInstanceTypes: c.instanceTypes },
              instanceProfileArn: instanceProfile.attrArn,
              propagatedTags: { project: 'botmux-agentcore' },
            },
          },
          vpcConfiguration: { subnets: privateSubnets, securityGroups: [securityGroup.securityGroupId] },
          // idleInstanceTimeout is what actually stops the EC2 instance:
          // StopRuntimeSession only restarts the container (spike S8).
          lifecycleConfiguration: { idleInstanceTimeout: c.instanceIdleSeconds, maxLifetime: 1209600 },
          volumes: [{ ebsConfiguration: { name: 'workspace', sizeGiB: c.workspaceGiB, volumeType: 'gp3', encrypted: true } }],
        },
      },
    });
    capacityProvider.node.addDependency(operatorRole);

    const runtime = new agentcore.CfnRuntime(this, 'Runtime', {
      agentRuntimeName: RUNTIME_NAME,
      description: 'botmux remote runner: Claude Code via the Claude Agent SDK',
      roleArn: executionRole.roleArn,
      agentRuntimeArtifact: { containerConfiguration: { containerUri: image.containerUri } },
      capacityProviderConfiguration: { capacityProviderArn: capacityProvider.attrArn },
      lifecycleConfiguration: { idleRuntimeSessionTimeout: c.sessionIdleSeconds, maxLifetime: 1209600 },
      filesystemConfigurations: [{ capacityProviderVolume: { volumeName: 'workspace', mountPath: '/mnt/workspace' } }],
      environmentVariables: {
        UNIFIED_TRACES_DESTINATION_ENABLED: 'true',
        BOTMUX_CLAUDE_MODEL: c.model,
        BOTMUX_METRICS_LOG_GROUP: metricsLogGroup.logGroupName,
        BOTMUX_GATEWAY_URL: gateway.attrGatewayUrl,
        BOTMUX_REGISTRY_ID: registry.attrRegistryId,
        BOTMUX_GIT_CLONE_PROVIDER: c.githubReadOnlyProviderArn.split('/').pop(),
      },
    });
    // The role's policies must exist before AgentCore validates image access.
    runtime.node.addDependency(executionRole);
    runtime.node.addDependency(registryTarget);
    if (githubTarget) runtime.node.addDependency(githubTarget);

    // The runtime's own log group holds full prompts, responses and tool
    // output (unified spans). AgentCore may or may not have created it yet, so
    // create-if-missing, then pin retention and the KMS key.
    const runtimeLogGroupName = `/aws/bedrock-agentcore/runtimes/${runtime.attrAgentRuntimeId}-DEFAULT`;
    const runtimeLogGroupArn = `arn:aws:logs:${this.region}:${this.account}:log-group:${runtimeLogGroupName}`;
    const logCall = (action, parameters, extra = {}) => ({
      service: 'CloudWatchLogs', action, parameters,
      physicalResourceId: cr.PhysicalResourceId.of(`${runtimeLogGroupName}:${action}`),
      ...extra,
    });
    const ensureRuntimeLogGroup = new cr.AwsCustomResource(this, 'RuntimeLogGroup', {
      onCreate: logCall('createLogGroup', { logGroupName: runtimeLogGroupName }, { ignoreErrorCodesMatching: 'ResourceAlreadyExistsException' }),
      policy: cr.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({ actions: ['logs:CreateLogGroup'], resources: [runtimeLogGroupArn, `${runtimeLogGroupArn}:*`] }),
      ]),
      installLatestAwsSdk: false,
    });
    const runtimeLogSettings = new cr.AwsCustomResource(this, 'RuntimeLogGroupSettings', {
      onCreate: logCall('putRetentionPolicy', { logGroupName: runtimeLogGroupName, retentionInDays: retention }),
      onUpdate: logCall('putRetentionPolicy', { logGroupName: runtimeLogGroupName, retentionInDays: retention }),
      policy: cr.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({ actions: ['logs:PutRetentionPolicy'], resources: [runtimeLogGroupArn, `${runtimeLogGroupArn}:*`] }),
      ]),
      installLatestAwsSdk: false,
    });
    runtimeLogSettings.node.addDependency(ensureRuntimeLogGroup);
    const runtimeLogKey = new cr.AwsCustomResource(this, 'RuntimeLogGroupKey', {
      onCreate: logCall('associateKmsKey', { logGroupName: runtimeLogGroupName, kmsKeyId: logKey.keyArn }),
      policy: cr.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({ actions: ['logs:AssociateKmsKey'], resources: [runtimeLogGroupArn, `${runtimeLogGroupArn}:*`] }),
        // AssociateKmsKey validates the key with the caller's credentials.
        new iam.PolicyStatement({ actions: ['kms:DescribeKey'], resources: [logKey.keyArn] }),
      ]),
      installLatestAwsSdk: false,
    });
    runtimeLogKey.node.addDependency(ensureRuntimeLogGroup);

    // ── lifecycle: ledger + reaper ───────────────────────────────────────
    const ledger = new dynamodb.Table(this, 'Ledger', {
      partitionKey: { name: 'runtimeSessionId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      // Losing the ledger would make deleted sessions look resumable (S10).
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const capacityProviderArn = capacityProvider.attrArn;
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
        CAPACITY_PROVIDER_IDS: capacityProvider.attrCapacityProviderId,
        RETENTION_DAYS: String(c.retentionDays),
        STALE_DAYS: String(c.staleDays),
      },
      description: 'Reclaims AgentCore sessions closed beyond retention; reports orphans',
    });
    ledger.grantReadWriteData(reaper);
    reaper.addToRolePolicy(new iam.PolicyStatement({
      actions: ['bedrock-agentcore:DeleteCapacityProviderSession'], resources: [capacityProviderArn, `${capacityProviderArn}/*`],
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
        metric: new cloudwatch.Metric({ namespace: 'botmux-agentcore/Reaper', metricName, statistic: 'Maximum', period: Duration.hours(1) }),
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
          resources: [runtimeArn, `${runtimeArn}/runtime-endpoint/*`],
        }),
        new iam.PolicyStatement({
          actions: ['bedrock-agentcore:DeleteCapacityProviderSession'], resources: [capacityProviderArn, `${capacityProviderArn}/*`],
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
    new CfnOutput(this, 'LedgerTable', { value: ledger.tableName });
    new CfnOutput(this, 'ProviderRoleArn', { value: providerRole.roleArn });
    new CfnOutput(this, 'GatewayUrl', { value: gateway.attrGatewayUrl });
    new CfnOutput(this, 'RegistryId', { value: registry.attrRegistryId });

    if (c.hostEnabled) this.botmuxHost({ vpc, c, providerPolicy, runtimeArn, capacityProvider, ledger });
  }

  /**
   * An EC2 instance that runs botmux and the provider, so the whole chain is
   * Lark ⇄ botmux (EC2) ⇄ provider ⇄ AgentCore.
   *
   * - Private subnet, no public IP, no inbound rules: botmux reaches Lark over
   *   an outbound long connection; people reach the host with SSM Session
   *   Manager (shell, and port forwarding for the dashboard / Web terminal).
   * - The instance role carries the provider policy, so no AWS keys live on it.
   * - The provider is published to the transfer bucket (provider/) and
   *   installed by user data; /opt/botmux-agentcore/update-provider.sh pulls a
   *   newer one after a deploy. uploads/ is for files people bring over.
   * - The host keeps botmux's state (bots.json, sessions) on its root volume,
   *   so it must never be replaced by accident: the AMI is pinned in
   *   cdk.context.json and API termination is disabled.
   */
  botmuxHost({ vpc, c, providerPolicy, runtimeArn, capacityProvider, ledger }) {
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

    const home = '/home/ec2-user';
    const opt = '/opt/botmux-agentcore';
    const node = 'v22.12.0';
    const nodeSha256 = '8cfd5a8b9afae5a2e0bd86b0148ca31d2589c0ea669c2d0b11c132e35d90ed68';
    const bucket = transfer.bucketName;
    const remoteRunnerBot = JSON.stringify({
      cliId: 'remote-runner',
      backendType: 'remote-runner',
      displayName: 'Claude Code (AgentCore)',
      cliPathOverride: `${opt}/provider/bin/botmux-agentcore-runner.mjs`,
      remoteRunner: {
        expectedProvider: 'agentcore',
        handshakeTimeoutMs: 300000,
        requiredCapabilities: [
          'start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status',
          'outbound_message', 'outbound_message_explicit_mention', 'outbound_message_final',
          'session_tool', 'session_tool_schedule', 'session_tool_schedule_actor', 'turn_recovery',
        ],
      },
      env: {
        AGENTCORE_RUNTIME_ARN: runtimeArn,
        AGENTCORE_CAPACITY_PROVIDER_ID: capacityProvider.attrCapacityProviderId,
        AGENTCORE_LEDGER_TABLE: ledger.tableName,
        AWS_REGION: this.region,
      },
    }, null, 2);
    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      'set -euxo pipefail',
      'dnf install -y git tar xz jq',
      // Node for the provider, pinned and checksummed (botmux itself bundles its runtime).
      `curl -fsSL -o /tmp/node.tar.xz https://nodejs.org/dist/${node}/node-${node}-linux-arm64.tar.xz`,
      `echo "${nodeSha256}  /tmp/node.tar.xz" | sha256sum -c -`,
      'tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 && rm /tmp/node.tar.xz',
      `install -d -o ec2-user -g ec2-user ${opt}`,
      `cat > ${opt}/update-provider.sh <<'SCRIPT'`,
      '#!/bin/bash',
      '# Pull the provider published by the latest cdk deploy and install its dependencies.',
      'set -euo pipefail',
      'export PATH=/usr/local/bin:$PATH',
      `aws s3 sync --region ${this.region} --delete s3://${bucket}/provider/ ${opt}/provider/ --exclude 'node_modules/*'`,
      `cd ${opt}/provider && npm ci --omit=dev --no-audit --no-fund`,
      'SCRIPT',
      `chmod 755 ${opt}/update-provider.sh && chown ec2-user:ec2-user ${opt}/update-provider.sh`,
      `sudo -u ec2-user ${opt}/update-provider.sh`,
      // The remote-runner bot entry to merge into ~/.botmux/bots.json after `botmux setup`.
      `cat > ${opt}/bots.agentcore.json <<'JSON'`,
      remoteRunnerBot,
      'JSON',
      `chown ec2-user:ec2-user ${opt}/bots.agentcore.json`,
      `cat > ${opt}/env <<'ENV'`,
      `TRANSFER_BUCKET=${bucket}`,
      `AWS_REGION=${this.region}`,
      'ENV',
      // botmux: the official single-binary installer, as ec2-user.
      `sudo -u ec2-user -i bash -c 'curl -fsSL https://raw.githubusercontent.com/deepcoldy/botmux/master/install.sh | ${c.botmuxVersion ? `BOTMUX_VERSION=${c.botmuxVersion} ` : ''}sh'`,
      // User services (botmux autostart) keep running without a login session.
      'loginctl enable-linger ec2-user',
      `echo 'export AWS_REGION=${this.region}' >> ${home}/.bashrc`,
    );

    const instance = new ec2.Instance(this, 'BotmuxHost', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      instanceType: new ec2.InstanceType(c.hostInstanceType),
      // Pinned (cdk.context.json): a newer AMI must not replace the host.
      machineImage: ec2.MachineImage.latestAmazonLinux2023({ cpuType: ec2.AmazonLinuxCpuType.ARM_64, cachedInContext: true }),
      role,
      securityGroup: sg,
      userData,
      requireImdsv2: true,
      disableApiTermination: true,
      blockDevices: [{ deviceName: '/dev/xvda', volume: ec2.BlockDeviceVolume.ebs(c.hostVolumeGiB, { volumeType: ec2.EbsDeviceVolumeType.GP3, encrypted: true }) }],
    });
    Tags.of(instance).add('Name', 'botmux-host');
    // User data installs the provider from the bucket on first boot.
    instance.node.addDependency(providerCode);

    new CfnOutput(this, 'BotmuxHostInstanceId', { value: instance.instanceId });
    new CfnOutput(this, 'HostTransferBucketName', { value: bucket });
    new CfnOutput(this, 'BotmuxHostConnect', {
      value: `aws ssm start-session --region ${this.region} --target ${instance.instanceId}`,
    });
  }
}
