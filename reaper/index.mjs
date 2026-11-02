// Lambda entrypoint, invoked on a schedule by EventBridge (see infra/cdk).
import { agentcoreSessions, dynamoLedger, managedEc2 } from './src/adapters.mjs';
import { reap } from './src/reaper.mjs';

function config(env = process.env) {
  const capacityProviderIds = (env.CAPACITY_PROVIDER_IDS ?? '').split(',').map(s => s.trim()).filter(Boolean);
  // CAPACITY_PROVIDER_IDS is empty when every agent runs on microVMs.
  if (!env.LEDGER_TABLE) {
    throw new Error('LEDGER_TABLE must be set');
  }
  return {
    table: env.LEDGER_TABLE,
    region: env.AWS_REGION,
    capacityProviderIds,
    retentionDays: Number(env.RETENTION_DAYS ?? 7),
    staleDays: Number(env.STALE_DAYS ?? 14),
    // The stack's alarms watch this namespace (per deployment name prefix).
    metricNamespace: env.METRIC_NAMESPACE || 'botmux-agentcore/Reaper',
  };
}

export async function handler() {
  const c = config();
  const summary = await reap({
    ledger: dynamoLedger(c),
    agentcore: agentcoreSessions(c),
    ec2: managedEc2(c),
    config: c,
  });
  return {
    deleted: summary.deleted.length,
    deleteFailed: summary.deleteFailed.length,
    staleActive: summary.staleActive.length,
    orphanInstances: summary.orphanInstances.length,
    orphanVolumes: summary.orphanVolumes.length,
  };
}
