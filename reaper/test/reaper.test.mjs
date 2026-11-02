import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reap } from '../src/reaper.mjs';

const NOW = Date.parse('2026-11-10T00:00:00Z');
const days = n => new Date(NOW - n * 24 * 3600 * 1000).toISOString();
const CONFIG = { retentionDays: 7, staleDays: 14, capacityProviderIds: ['cp-1'] };

function harness(records, { instances = [], volumes = [], deleteError } = {}) {
  const rows = new Map(records.map(r => [r.runtimeSessionId, { capacityProviderId: 'cp-1', ...r }]));
  const deleted = [];
  const ledger = {
    async *scan() { yield* [...rows.values()].map(r => ({ ...r })); },
    async claimForDeletion(id, closedAt) {
      const r = rows.get(id);
      if (r.status !== 'closed' || r.closedAt !== closedAt) return false;
      r.status = 'deleting';
      return true;
    },
    async releaseClaim(id) { rows.get(id).status = 'closed'; },
    async markDeleted(id, reason) { Object.assign(rows.get(id), { status: 'deleted', deletedReason: reason }); },
  };
  const agentcore = {
    async deleteSession(target) {
      if (deleteError) throw deleteError;
      deleted.push(target);
    },
  };
  const ec2 = { managedInstances: async () => instances, managedVolumes: async () => volumes };
  const lines = [];
  return { rows, deleted, lines, run: () => reap({ ledger, agentcore, ec2, config: CONFIG, now: NOW, log: l => lines.push(l) }) };
}

const sessionTag = id => [{ Key: 'bedrock-agentcore:runtime-session-id', Value: id }, { Key: 'bedrock-agentcore:capacity-provider-id', Value: 'cp-1' }];

test('deletes only sessions closed for longer than the retention period', async () => {
  const h = harness([
    { runtimeSessionId: 'old', status: 'closed', closedAt: days(8) },
    { runtimeSessionId: 'recent', status: 'closed', closedAt: days(2) },
    { runtimeSessionId: 'live', status: 'active', lastActivityAt: days(1) },
  ]);
  const summary = await h.run();
  assert.deepEqual(summary.deleted, ['old']);
  assert.deepEqual(h.deleted, [{ capacityProviderId: 'cp-1', runtimeSessionId: 'old' }]);
  assert.equal(h.rows.get('old').status, 'deleted');
  assert.equal(h.rows.get('recent').status, 'closed');
});

test('a session re-activated by 恢复会话 after the scan is not deleted', async () => {
  const h = harness([{ runtimeSessionId: 'old', status: 'closed', closedAt: days(8) }]);
  // reap() yields at its first await (the ledger scan); the provider's
  // resume marks the record active before the reaper's conditional claim.
  const running = h.run();
  h.rows.get('old').status = 'active';
  const summary = await running;
  assert.deepEqual(summary.deleted, []);
  assert.deepEqual(h.deleted, []);
  assert.equal(h.rows.get('old').status, 'active');
});

test('an already missing AgentCore session is still marked deleted', async () => {
  const err = Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' });
  const h = harness([{ runtimeSessionId: 'old', status: 'closed', closedAt: days(9) }], { deleteError: err });
  const summary = await h.run();
  assert.deepEqual(summary.deleted, ['old']);
  assert.equal(h.rows.get('old').status, 'deleted');
});

test('a failed delete releases the claim so the next run retries', async () => {
  const h = harness([{ runtimeSessionId: 'old', status: 'closed', closedAt: days(9) }], { deleteError: new Error('throttled') });
  const summary = await h.run();
  assert.equal(summary.deleteFailed.length, 1);
  assert.equal(h.rows.get('old').status, 'closed');
});

test('reports stale active sessions and orphaned managed resources, and emits EMF metrics', async () => {
  const h = harness([
    { runtimeSessionId: 'stale', status: 'active', lastActivityAt: days(20) },
    { runtimeSessionId: 'gone', status: 'deleted' },
    { runtimeSessionId: 'live', status: 'active', lastActivityAt: days(1) },
  ], {
    instances: [
      { InstanceId: 'i-live', State: { Name: 'running' }, Tags: sessionTag('live') },
      { InstanceId: 'i-unknown', State: { Name: 'running' }, Tags: sessionTag('never-recorded') },
    ],
    volumes: [
      { VolumeId: 'vol-gone', Size: 30, State: 'available', Tags: sessionTag('gone') },
      { VolumeId: 'vol-live', Size: 30, State: 'in-use', Tags: sessionTag('live') },
    ],
  });
  const summary = await h.run();
  assert.deepEqual(summary.staleActive.map(s => s.runtimeSessionId), ['stale']);
  assert.deepEqual(summary.orphanInstances.map(o => o.instanceId), ['i-unknown']);
  assert.deepEqual(summary.orphanVolumes.map(o => o.volumeId), ['vol-gone']);
  const emf = JSON.parse(h.lines.at(-1));
  assert.equal(emf._aws.CloudWatchMetrics[0].Namespace, 'botmux-agentcore/Reaper');
  assert.equal(emf.OrphanInstances, 1);
  assert.equal(emf.OrphanVolumes, 1);
  assert.equal(emf.StaleActiveSessions, 1);
});

test('a closed microVM session past retention is only marked deleted (no capacity provider to delete from)', async () => {
  const h = harness([{ runtimeSessionId: 'mvm', status: 'closed', closedAt: days(8), capacityProviderId: '' }]);
  const summary = await h.run();
  assert.deepEqual(summary.deleted, ['mvm']);
  assert.deepEqual(h.deleted, []);
  assert.equal(h.rows.get('mvm').status, 'deleted');
});
