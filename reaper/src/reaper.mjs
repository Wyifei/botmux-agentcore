// Reaper: reclaims AgentCore sessions that botmux no longer needs.
//
// Rules (docs/technical-design.md §4):
//   1. closed for longer than RETENTION_DAYS → DeleteCapacityProviderSession
//      (frees the EBS volume kept for "恢复会话"), ledger → deleted.
//   2. active but idle for longer than STALE_DAYS → warn only.
//   3. managed instances / volumes of our capacity providers that the ledger
//      does not know (or already marked deleted) → warn only (orphans).
//
// AgentCore volumes are EC2 *managed* resources: they are hidden from the EC2
// console and from DescribeInstances/DescribeVolumes unless
// IncludeManagedResources is set, so they are easy to forget and keep billing.
const DAY_MS = 24 * 60 * 60 * 1000;
const SESSION_TAG = 'bedrock-agentcore:runtime-session-id';
const CP_TAG = 'bedrock-agentcore:capacity-provider-id';

function olderThan(iso, ms, now) {
  const t = Date.parse(iso ?? '');
  return Number.isFinite(t) && now - t > ms;
}

function tag(resource, key) {
  return resource.Tags?.find(t => t.Key === key)?.Value;
}

/**
 * @param deps.ledger    { scan(): AsyncIterable<record>, claimForDeletion(id, closedAt): Promise<boolean>, releaseClaim(id): Promise<void>, markDeleted(id, reason): Promise<void> }
 * @param deps.agentcore { deleteSession({ capacityProviderId, runtimeSessionId }): Promise<void> }
 * @param deps.ec2       { managedInstances(cpIds): Promise<Instance[]>, managedVolumes(cpIds): Promise<Volume[]> }
 */
export async function reap({ ledger, agentcore, ec2, config, now = Date.now(), log = console.log }) {
  const retentionMs = config.retentionDays * DAY_MS;
  const staleMs = config.staleDays * DAY_MS;
  const summary = { deleted: [], deleteFailed: [], staleActive: [], orphanInstances: [], orphanVolumes: [] };
  const known = new Map();

  for await (const record of ledger.scan()) {
    known.set(record.runtimeSessionId, record);
    if (record.status === 'closed' && olderThan(record.closedAt, retentionMs, now)) {
      // Claim first (conditional on the record still being closed with the
      // same closedAt) so a concurrent "恢复会话" that re-activated the
      // session wins and keeps its volume.
      if (!(await ledger.claimForDeletion(record.runtimeSessionId, record.closedAt))) continue;
      try {
        // microVM sessions have no capacity provider: their session storage
        // expires on its own, so only the ledger changes.
        if (record.capacityProviderId) {
          await agentcore.deleteSession({ capacityProviderId: record.capacityProviderId, runtimeSessionId: record.runtimeSessionId });
        }
      } catch (error) {
        if (error?.name !== 'ResourceNotFoundException') {
          summary.deleteFailed.push({ runtimeSessionId: record.runtimeSessionId, error: String(error?.message ?? error) });
          await ledger.releaseClaim(record.runtimeSessionId);
          continue;
        }
      }
      await ledger.markDeleted(record.runtimeSessionId, 'retention');
      summary.deleted.push(record.runtimeSessionId);
    } else if (record.status === 'active' && olderThan(record.lastActivityAt, staleMs, now)) {
      summary.staleActive.push({ runtimeSessionId: record.runtimeSessionId, lastActivityAt: record.lastActivityAt });
    }
  }

  const live = id => {
    const record = known.get(id);
    return record && record.status !== 'deleted';
  };
  const cpIds = config.capacityProviderIds;
  for (const instance of cpIds.length ? await ec2.managedInstances(cpIds) : []) {
    const id = tag(instance, SESSION_TAG);
    if (!id || !live(id)) {
      summary.orphanInstances.push({ instanceId: instance.InstanceId, state: instance.State?.Name, runtimeSessionId: id, capacityProviderId: tag(instance, CP_TAG) });
    }
  }
  for (const volume of cpIds.length ? await ec2.managedVolumes(cpIds) : []) {
    const id = tag(volume, SESSION_TAG);
    if (!id || !live(id)) {
      summary.orphanVolumes.push({ volumeId: volume.VolumeId, sizeGiB: volume.Size, state: volume.State, runtimeSessionId: id, capacityProviderId: tag(volume, CP_TAG) });
    }
  }

  // One EMF line: CloudWatch turns these into metrics for alarms.
  log(JSON.stringify({
    _aws: {
      Timestamp: now,
      CloudWatchMetrics: [{
        Namespace: config.metricNamespace ?? 'botmux-agentcore/Reaper',
        Dimensions: [[]],
        Metrics: ['DeletedSessions', 'DeleteFailures', 'StaleActiveSessions', 'OrphanInstances', 'OrphanVolumes'].map(Name => ({ Name, Unit: 'Count' })),
      }],
    },
    DeletedSessions: summary.deleted.length,
    DeleteFailures: summary.deleteFailed.length,
    StaleActiveSessions: summary.staleActive.length,
    OrphanInstances: summary.orphanInstances.length,
    OrphanVolumes: summary.orphanVolumes.length,
    detail: summary,
  }));
  return summary;
}
