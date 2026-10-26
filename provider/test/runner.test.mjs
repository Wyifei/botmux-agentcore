import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { ContainerOpError } from '../src/agentcore-client.mjs';
import { FileLedger as Ledger } from '../src/ledger.mjs';
import { PROTOCOL, Runner, VERSION, runtimeSessionIdFor } from '../src/runner.mjs';

// Conformance oracle: botmux's own protocol parser and state normalizer.
const BOTMUX_SRC = process.env.BOTMUX_SRC ?? resolve(import.meta.dirname, '../../../botmux/src');
const protocol = await import(join(BOTMUX_SRC, 'adapters/backend/remote-runner-protocol.ts'));

const RUNTIME_ARN = 'arn:aws:bedrock-agentcore:ap-southeast-1:111122223333:runtime/test-abc';
const CONFIG = {
  runtimeArn: RUNTIME_ARN, qualifier: 'DEFAULT', capacityProviderId: 'cp-test',
  region: 'ap-southeast-1', pollIntervalMs: 1, pollGiveUpMs: 50,
};

const DEFAULT_SCRIPT = [
  { type: 'thread', threadId: 'thread-1' },
  { type: 'progress', text: 'working' },
  { type: 'tool', toolUseId: 't1', name: 'Bash', input: '{"command": "ls"}' },
  { type: 'tool_result', toolUseId: 't1', isError: false, output: 'a.txt\nb.txt' },
  { type: 'final', content: 'done', usage: { in: 100, out: 10, cacheReadTokens: 40, cacheCreateTokens: 50, model: 'm1' } },
];

/** In-memory stand-in for the AgentCore session + container service. */
class FakeAgentCore {
  constructor() {
    this.sessions = new Map();
    this.calls = [];
    this.stopped = [];
    this.deleted = [];
    this.script = DEFAULT_SCRIPT;
    this.failNextInvokes = 0;
    this.boots = 0;
  }

  session(id) {
    if (!this.sessions.has(id)) this.sessions.set(id, { bootId: `boot-${++this.boots}`, marker: null, turns: new Map() });
    return this.sessions.get(id);
  }

  async invoke(target, payload) {
    this.calls.push({ op: payload.op, session: target.runtimeSessionId, payload });
    if (this.failNextInvokes > 0) {
      this.failNextInvokes -= 1;
      throw new Error('socket hang up');
    }
    const s = this.session(target.runtimeSessionId);
    const ok = body => ({ ok: true, bootId: s.bootId, ...body });
    switch (payload.op) {
      case 'hello': {
        let workspace;
        if (s.marker) workspace = s.marker === payload.botmuxSessionId ? 'matched' : 'lost';
        else if (payload.expectExisting) workspace = 'lost';
        else { s.marker = payload.botmuxSessionId; workspace = 'created'; }
        return ok({ agentKind: 'fake', cliVersion: '0', workspace });
      }
      case 'start_turn': {
        if (s.turns.has(payload.turnId)) return ok({ accepted: true, duplicate: true });
        if ([...s.turns.values()].some(t => !t.cancelled && t.delivered < t.events.length)) {
          throw new ContainerOpError('busy', 'still running');
        }
        s.turns.set(payload.turnId, { events: this.script.map((e, i) => ({ seq: i + 1, ...e })), delivered: 0 });
        return ok({ accepted: true, duplicate: false });
      }
      case 'poll': {
        const turn = s.turns.get(payload.turnId);
        if (!turn) throw new ContainerOpError('unknown_turn', 'no such turn');
        // Deliver two events per poll to exercise paging.
        const events = turn.events.filter(e => e.seq > payload.sinceSeq).slice(0, 2);
        turn.delivered = Math.max(turn.delivered, ...events.map(e => e.seq), 0);
        return ok({ events, done: turn.delivered >= turn.events.length });
      }
      case 'tool_result': {
        this.toolResults = [...(this.toolResults ?? []), payload];
        return ok({ resolved: true });
      }
      case 'cancel_turn': {
        const turn = s.turns.get(payload.turnId);
        if (turn) turn.cancelled = true;
        return ok({ cancelled: !!turn });
      }
      default:
        throw new ContainerOpError('unsupported_op', payload.op);
    }
  }

  async stopSession(target) {
    this.stopped.push(target.runtimeSessionId);
    this.session(target.runtimeSessionId).bootId = `boot-${++this.boots}`;
  }

  async deleteSession(target) {
    this.deleted.push(target.runtimeSessionId);
    this.sessions.delete(target.runtimeSessionId);
  }
}

function harness({ fake = new FakeAgentCore(), ledgerDir, attachmentsRoot = '/nonexistent' } = {}) {
  const events = [];
  const ledger = new Ledger(ledgerDir ?? mkdtempSync(join(tmpdir(), 'ledger-')));
  let durable;
  const runner = new Runner({
    client: fake, ledger, config: CONFIG, sleep: async () => {}, attachmentsRoot,
    emit: event => {
      // Every line must parse under botmux's real protocol parser…
      const line = JSON.stringify(event);
      const parsed = protocol.parseRemoteRunnerEventLine(line);
      assert.ok(parsed, `botmux rejected provider event: ${line}`);
      // …and every state must pass the host's monotonicity rules (applyState).
      if (event.state) {
        const state = protocol.normalizeRemoteRunnerBackendState(event.state);
        assert.ok(state, `invalid backend state: ${JSON.stringify(event.state)}`);
        if (durable) {
          assert.ok(state.generation >= durable.generation, 'generation moved backwards');
          if (state.generation === durable.generation) {
            assert.equal(state.remoteSessionId, durable.remoteSessionId, 'remoteSessionId changed without a new generation');
          }
        }
        durable = state;
      }
      events.push(event);
    },
  });
  const cmd = (type, fields = {}) => runner.handle({ protocol: PROTOCOL, version: VERSION, requestId: `${type}-${events.length}`, type, ...fields });
  const settle = async () => { while (runner.activeTurn) await runner.activeTurn.done; };
  return { runner, fake, ledger, events, cmd, settle, of: type => events.filter(e => e.type === type) };
}

test('hello advertises the base capabilities', async () => {
  const h = harness();
  await h.cmd('hello', { sessionId: 's1', requiredCapabilities: [] });
  assert.deepEqual(h.events[0].capabilities.slice(0, 7), ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status']);
  for (const capability of ['outbound_message', 'session_tool', 'session_tool_schedule']) {
    assert.ok(h.events[0].capabilities.includes(capability));
  }
  assert.equal(h.events[0].provider, 'agentcore');
});

test('runtimeSessionIdFor is stable and at least 33 characters', () => {
  assert.equal(runtimeSessionIdFor('ab'), runtimeSessionIdFor('ab'));
  assert.ok(runtimeSessionIdFor('ab').length >= 33);
  assert.match(runtimeSessionIdFor('x/y z'), /^[A-Za-z0-9_-]+$/);
});

test('start provisions, records the ledger and reports generation 1', async () => {
  const h = harness();
  await h.cmd('start', { sessionId: 'sess-1', cwd: '/tmp' });
  const [ready] = h.of('ready');
  const rsid = runtimeSessionIdFor('sess-1');
  assert.equal(ready.state.generation, 1);
  assert.equal(ready.state.remoteSessionId, `${rsid}/g1`);
  assert.equal((await h.ledger.get(rsid)).status, 'active');
  assert.equal(h.fake.calls[0].payload.expectExisting, false);
});

test('turn acks busy, streams progress, records the thread and reports cumulative usage', async () => {
  const h = harness();
  await h.cmd('start', { sessionId: 'sess-1', cwd: '/tmp', reasoningEffort: 'high' });
  await h.cmd('turn', { turnId: 'turn-1', content: 'hi', trustedCaller: { requestUserUnionId: 'on_u1' } });
  await h.settle();
  h.fake.script = DEFAULT_SCRIPT.map(e => (e.type === 'final' ? { ...e, content: 'again' } : e));
  await h.cmd('turn', { turnId: 'turn-2', content: 'again' });
  await h.settle();

  assert.equal(h.events.find(e => e.type === 'status').status, 'busy');
  const progress = h.of('progress').map(e => e.content).join('');
  assert.match(progress, /working/);
  assert.match(progress, /⏺ Bash\(\{"command": "ls"\}\)/);
  assert.match(progress, /└ a\.txt/);
  const finals = h.of('final');
  assert.equal(finals.length, 2);
  assert.equal(finals[0].state.agentThreadId, 'thread-1');
  assert.deepEqual(finals[1].usage.snapshot.tokens, { in: 200, out: 20, cacheReadTokens: 80, cacheCreateTokens: 100 });
  assert.deepEqual(finals[1].usage.snapshot.turnTokens, { in: 100, out: 10 });
  assert.equal(finals[1].usage.snapshot.reasoningEffort, 'high');

  const starts = h.fake.calls.filter(c => c.op === 'start_turn').map(c => c.payload);
  assert.equal(starts[0].resumeThreadId, undefined);
  assert.deepEqual(starts[0].caller, { unionId: 'on_u1' });
  assert.equal(starts[1].resumeThreadId, 'thread-1');
});

test('a second turn while one is active is rejected with the original request id', async () => {
  const h = harness();
  await h.cmd('start', { sessionId: 'sess-1', cwd: '/tmp' });
  await h.cmd('turn', { turnId: 'turn-1', content: 'hi' });
  await h.cmd('turn', { turnId: 'turn-2', content: 'again' });
  const failure = h.of('failure').find(e => e.turnId === 'turn-2');
  assert.equal(failure.code, 'turn_active');
  assert.ok(failure.requestId);
  await h.settle();
});

test('transport errors on start_turn are retried because start_turn is idempotent', async () => {
  const h = harness();
  await h.cmd('start', { sessionId: 'sess-1', cwd: '/tmp' });
  h.fake.failNextInvokes = 2;
  await h.cmd('turn', { turnId: 'turn-1', content: 'hi' });
  await h.settle();
  assert.equal(h.of('final').length, 1);
});

test('cancel stops (does not delete) the session and marks the ledger closed', async () => {
  const h = harness();
  await h.cmd('start', { sessionId: 'sess-1', cwd: '/tmp' });
  await h.cmd('cancel');
  const rsid = runtimeSessionIdFor('sess-1');
  assert.deepEqual(h.fake.stopped, [rsid]);
  assert.deepEqual(h.fake.deleted, []);
  assert.equal((await h.ledger.get(rsid)).status, 'closed');
  assert.equal(h.events.at(-1).status, 'closed');
});

test('rebuild after close reuses the AgentCore session, advances generation and keeps the thread', async () => {
  const fake = new FakeAgentCore();
  const ledgerDir = mkdtempSync(join(tmpdir(), 'ledger-'));
  const first = harness({ fake, ledgerDir });
  await first.cmd('start', { sessionId: 'sess-1', cwd: '/tmp' });
  await first.cmd('turn', { turnId: 'turn-1', content: 'hi' });
  await first.settle();
  await first.cmd('cancel');
  const persisted = first.events.at(-1).state;

  const second = harness({ fake, ledgerDir });
  await second.cmd('resume', { sessionId: 'sess-1', cwd: '/tmp', state: persisted, resumeMode: 'rebuild' });
  const [ready] = second.of('ready');
  assert.equal(ready.state.generation, persisted.generation + 1);
  assert.equal(ready.state.providerState.runtimeSessionId, persisted.providerState.runtimeSessionId);
  assert.equal(ready.state.agentThreadId, 'thread-1');
  assert.equal((await second.ledger.get(persisted.providerState.runtimeSessionId)).status, 'active');
});

test('reattach keeps the generation while the container is the same and advances it after a reboot', async () => {
  const fake = new FakeAgentCore();
  const ledgerDir = mkdtempSync(join(tmpdir(), 'ledger-'));
  const first = harness({ fake, ledgerDir });
  await first.cmd('start', { sessionId: 'sess-1', cwd: '/tmp' });
  const state = first.of('ready')[0].state;

  const same = harness({ fake, ledgerDir });
  await same.cmd('resume', { sessionId: 'sess-1', cwd: '/tmp', state });
  assert.equal(same.of('ready')[0].state.generation, 1);

  await fake.stopSession({ runtimeSessionId: state.providerState.runtimeSessionId });
  const rebooted = harness({ fake, ledgerDir });
  await rebooted.cmd('resume', { sessionId: 'sess-1', cwd: '/tmp', state });
  assert.equal(rebooted.of('ready')[0].state.generation, 2);
});

test('resume of a reaped session fails before invoking AgentCore', async () => {
  const fake = new FakeAgentCore();
  const ledgerDir = mkdtempSync(join(tmpdir(), 'ledger-'));
  const first = harness({ fake, ledgerDir });
  await first.cmd('start', { sessionId: 'sess-1', cwd: '/tmp' });
  const state = first.of('ready')[0].state;
  await first.ledger.update(state.providerState.runtimeSessionId, { status: 'deleted' });

  const callsBefore = fake.calls.length;
  const second = harness({ fake, ledgerDir });
  await second.cmd('resume', { sessionId: 'sess-1', cwd: '/tmp', state, resumeMode: 'rebuild' });
  assert.equal(second.events[0].type, 'failure');
  assert.equal(second.events[0].code, 'workspace_expired');
  assert.equal(fake.calls.length, callsBefore, 'must not provision a new instance');
});

test('resume onto an empty volume fails, deletes the stray session and marks the ledger', async () => {
  const fake = new FakeAgentCore();
  const ledgerDir = mkdtempSync(join(tmpdir(), 'ledger-'));
  const first = harness({ fake, ledgerDir });
  await first.cmd('start', { sessionId: 'sess-1', cwd: '/tmp' });
  const state = first.of('ready')[0].state;
  const rsid = state.providerState.runtimeSessionId;
  await fake.deleteSession({ runtimeSessionId: rsid }); // deleted outside botmux
  fake.deleted = [];

  const second = harness({ fake, ledgerDir });
  await second.cmd('resume', { sessionId: 'sess-1', cwd: '/tmp', state, resumeMode: 'rebuild' });
  assert.equal(second.events[0].code, 'workspace_lost');
  assert.deepEqual(fake.deleted, [rsid]);
  assert.equal((await second.ledger.get(rsid)).status, 'deleted');
});

test('reattach to a deleted runtime reports ready as a tombstone so /close can succeed', async () => {
  const fake = new FakeAgentCore();
  const ledgerDir = mkdtempSync(join(tmpdir(), 'ledger-'));
  const first = harness({ fake, ledgerDir });
  await first.cmd('start', { sessionId: 'sess-1', cwd: '/tmp' });
  const state = first.of('ready')[0].state;
  const rsid = state.providerState.runtimeSessionId;
  fake.invoke = async () => {
    throw Object.assign(new Error("No endpoint or agent found with qualifier 'DEFAULT'"), { name: 'ResourceNotFoundException' });
  };
  fake.stopSession = async () => { throw new Error('must not stop a tombstoned session'); };

  const second = harness({ fake, ledgerDir });
  await second.cmd('resume', { sessionId: 'sess-1', cwd: '/tmp', state, resumeMode: 'reattach' });
  assert.equal(second.events[0].type, 'ready');
  assert.deepEqual(second.events[0].state, state, 'tombstone must not change the durable state');
  assert.equal((await second.ledger.get(rsid)).status, 'deleted');

  await second.cmd('turn', { turnId: 'turn-1', content: 'hi' });
  const failure = second.of('failure')[0];
  assert.equal(failure.code, 'runtime_gone');
  assert.equal(failure.turnId, 'turn-1');
  assert.match(failure.message, /\/close/);

  await second.cmd('cancel', {});
  assert.equal(second.of('status').at(-1).status, 'closed');
});

test('rebuild of a deleted runtime still fails', async () => {
  const fake = new FakeAgentCore();
  const first = harness({ fake });
  await first.cmd('start', { sessionId: 'sess-1', cwd: '/tmp' });
  const state = first.of('ready')[0].state;
  fake.invoke = async () => { throw Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' }); };
  const second = harness({ fake });
  await second.cmd('resume', { sessionId: 'sess-1', cwd: '/tmp', state, resumeMode: 'rebuild' });
  assert.equal(second.events[0].type, 'failure');
  assert.equal(second.events[0].code, 'runtime_gone');
});

test('reattach of a reaped session is a tombstone and never invokes AgentCore', async () => {
  const fake = new FakeAgentCore();
  const ledgerDir = mkdtempSync(join(tmpdir(), 'ledger-'));
  const first = harness({ fake, ledgerDir });
  await first.cmd('start', { sessionId: 'sess-1', cwd: '/tmp' });
  const state = first.of('ready')[0].state;
  await first.ledger.update(state.providerState.runtimeSessionId, { status: 'deleted' });
  const callsBefore = fake.calls.length;
  const second = harness({ fake, ledgerDir });
  await second.cmd('resume', { sessionId: 'sess-1', cwd: '/tmp', state, resumeMode: 'reattach' });
  await second.cmd('cancel', {});
  assert.equal(second.events[0].type, 'ready');
  assert.equal(second.of('status').at(-1).status, 'closed');
  assert.equal(fake.calls.length, callsBefore);
  assert.deepEqual(fake.stopped, []);
});

test('an instance replaced mid-turn advances the generation before the terminal event', async () => {
  const h = harness();
  await h.cmd('start', { sessionId: 'sess-1', cwd: '/tmp' });
  h.fake.script = [
    { type: 'progress', text: 'a' },
    { type: 'progress', text: 'b' },
    { type: 'failure', code: 'instance_restarted', message: 'replaced', status: 'ambiguous', retryable: false },
  ];
  const original = h.fake.invoke.bind(h.fake);
  let polls = 0;
  h.fake.invoke = async (target, payload) => {
    if (payload.op === 'poll' && ++polls === 2) h.fake.session(target.runtimeSessionId).bootId = 'boot-new';
    return original(target, payload);
  };
  await h.cmd('turn', { turnId: 'turn-1', content: 'hi' });
  await h.settle();
  const lineage = h.of('lineage_changed').at(-1);
  assert.equal(lineage.state.generation, 2);
  const failure = h.of('failure').at(-1);
  assert.equal(failure.code, 'instance_restarted');
  assert.equal(failure.status, 'ambiguous');
  assert.ok(h.events.indexOf(lineage) < h.events.indexOf(failure));
});

test('poll outage beyond the give-up window ends the turn as ambiguous', async () => {
  const h = harness();
  await h.cmd('start', { sessionId: 'sess-1', cwd: '/tmp' });
  const original = h.fake.invoke.bind(h.fake);
  h.fake.invoke = async (target, payload) => {
    if (payload.op === 'poll') {
      await new Promise(r => setTimeout(r, 20));
      throw new Error('ECONNRESET');
    }
    return original(target, payload);
  };
  await h.cmd('turn', { turnId: 'turn-1', content: 'hi' });
  await h.settle();
  const failure = h.of('failure').at(-1);
  assert.equal(failure.code, 'poll_unavailable');
  assert.equal(failure.status, 'ambiguous');
});

test('detach waits for the active turn and never cancels remote work', async () => {
  const h = harness();
  await h.cmd('start', { sessionId: 'sess-1', cwd: '/tmp' });
  await h.cmd('turn', { turnId: 'turn-1', content: 'hi' });
  await h.cmd('detach');
  assert.equal(h.of('final').length, 1);
  assert.equal(h.events.at(-1).status, 'detached');
  assert.equal(h.fake.calls.filter(c => c.op === 'cancel_turn').length, 0);
  await h.cmd('reattach');
  assert.equal(h.events.at(-1).status, 'ready');
});

test('missing configuration fails start with a correlated failure', async () => {
  const events = [];
  const runner = new Runner({ client: new FakeAgentCore(), ledger: new Ledger(mkdtempSync(join(tmpdir(), 'l-'))),
    config: { ...CONFIG, runtimeArn: '' }, emit: e => events.push(e) });
  await runner.handle({ protocol: PROTOCOL, version: VERSION, requestId: 'r1', type: 'start', sessionId: 's', cwd: '/' });
  assert.equal(events[0].code, 'config_missing');
  assert.equal(events[0].requestId, 'r1');
  assert.ok(protocol.parseRemoteRunnerEventLine(JSON.stringify(events[0])));
});

test('turn content attachments are uploaded with start_turn and their paths rewritten', async () => {
  const root = mkdtempSync(join(tmpdir(), 'att-root-'));
  const { mkdirSync, writeFileSync } = await import('node:fs');
  mkdirSync(join(root, 'app', 'om_9'), { recursive: true });
  writeFileSync(join(root, 'app', 'om_9', 'a.png'), 'png');
  const h = harness({ attachmentsRoot: root });
  await h.cmd('start', { sessionId: 'sess-1', cwd: '/tmp' });
  await h.cmd('turn', { turnId: 'om_9', content: `<attachments><image n="1" path="${join(root, 'app', 'om_9', 'a.png')}" /></attachments>看这张图` });
  await h.settle();
  const start = h.fake.calls.find(c => c.op === 'start_turn').payload;
  assert.deepEqual(start.attachments.map(a => a.name), ['01-a.png']);
  assert.match(start.prompt, /path="\/mnt\/workspace\/\.botmux\/attachments\/om_9\/01-a\.png"/);
});

test('hello carries the configured repository and every invoke carries runtimeUserId', async () => {
  const fake = new FakeAgentCore();
  const seen = [];
  const original = fake.invoke.bind(fake);
  fake.invoke = async (target, payload) => { seen.push({ target, payload }); return original(target, payload); };
  const events = [];
  const runner = new Runner({
    client: fake, ledger: new Ledger(mkdtempSync(join(tmpdir(), 'l-'))), sleep: async () => {},
    config: { ...CONFIG, gitRepo: 'acme/app', gitBranch: 'main' }, emit: e => events.push(e),
  });
  await runner.handle({ protocol: PROTOCOL, version: VERSION, requestId: 'r1', type: 'start', sessionId: 's1', cwd: '/' });
  await runner.handle({ protocol: PROTOCOL, version: VERSION, requestId: 'r2', type: 'turn', turnId: 't1', content: 'hi' });
  while (runner.activeTurn) await runner.activeTurn.done;
  assert.deepEqual(seen[0].payload.repository, { url: 'acme/app', branch: 'main' });
  assert.ok(seen.every(c => c.target.runtimeUserId === runtimeSessionIdFor('s1')));
});

test('shim requests become protocol events and botmux results flow back to the container', async () => {
  const h = harness();
  await h.cmd('start', { sessionId: 'sess-1', cwd: '/tmp' });
  h.fake.script = [
    { type: 'outbound', operationId: 'outbound-1', message: { content: '进度', responseKind: 'progress', mention: 'none',
      images: [{ name: '1-a.png', mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' }] } },
    { type: 'session_tool', operationId: 'session_tool-1', request: { tool: 'history', limit: 5 } },
    { type: 'final', content: 'done' },
  ];
  await h.cmd('turn', { turnId: 'turn-1', content: 'hi' });
  await h.settle();
  const outbound = h.of('outbound_message')[0];
  assert.equal(outbound.operationId, 'outbound-1');
  assert.equal(outbound.generation, 1);
  assert.equal(outbound.images[0].name, '1-a.png');
  assert.deepEqual(h.of('session_tool')[0].request, { tool: 'history', limit: 5 });

  await h.cmd('outbound_message_result', { operationId: 'outbound-1', turnId: 'turn-1', generation: 1,
    result: { outcome: 'delivered', messageId: 'om_x' } });
  await h.cmd('session_tool_result', { operationId: 'session_tool-1', turnId: 'turn-1', generation: 1,
    result: { outcome: 'completed', exitCode: 0, stdout: 'x', stderr: '' } });
  assert.deepEqual(h.fake.toolResults.map(r => [r.operationId, r.result.outcome]),
    [['outbound-1', 'delivered'], ['session_tool-1', 'completed']]);
});
