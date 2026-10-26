// botmux.remote-runner v1 provider backed by Amazon Bedrock AgentCore Runtime.
//
// One provider process serves one botmux session. It translates protocol
// commands into container ops (docs/container-api.md) on the session's
// AgentCore runtime session, and container events back into protocol events.
// It holds no durable state of its own beyond the reclaim ledger: everything
// needed to resume lives in the backend state botmux persists.
import { ContainerOpError } from './agentcore-client.mjs';
import { defaultAttachmentsRoot, extractAttachments } from './attachments.mjs';

export const PROTOCOL = 'botmux.remote-runner';
export const VERSION = 1;
export const PROVIDER = 'agentcore';
export const CAPABILITIES = [
  'start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status',
  // The in-container `botmux` shim (send / history / quoted / bots / skill / schedule).
  'outbound_message', 'outbound_message_explicit_mention', 'session_tool', 'session_tool_schedule',
];

const ERROR_CODE_RE = /^[a-z][a-z0-9._-]{0,127}$/;
const MAX_MESSAGE = 2000;
const START_TURN_ATTEMPTS = 3;

/** AgentCore runtimeSessionId for a botmux session: stable, >= 33 chars. */
export function runtimeSessionIdFor(botmuxSessionId) {
  const base = `bmx-${botmuxSessionId}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 100);
  return base.length >= 33 ? base : base.padEnd(33, '0');
}

export function loadConfig(env = process.env) {
  return {
    runtimeArn: env.AGENTCORE_RUNTIME_ARN || '',
    qualifier: env.AGENTCORE_QUALIFIER || 'DEFAULT',
    capacityProviderId: env.AGENTCORE_CAPACITY_PROVIDER_ID || '',
    region: env.AWS_REGION || env.AWS_DEFAULT_REGION || '',
    pollIntervalMs: positiveInt(env.AGENTCORE_POLL_INTERVAL_MS, 1000),
    pollGiveUpMs: positiveInt(env.AGENTCORE_POLL_GIVE_UP_MS, 300_000),
    // Cloned into /mnt/workspace/project on the session's first hello.
    gitRepo: env.AGENTCORE_GIT_REPO || '',
    gitBranch: env.AGENTCORE_GIT_BRANCH || '',
  };
}

function positiveInt(raw, fallback) {
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function errorCode(raw, fallback = 'agentcore_error') {
  const code = String(raw ?? '').toLowerCase().replace(/[^a-z0-9._-]/g, '_');
  return ERROR_CODE_RE.test(code) ? code : fallback;
}

function message(raw) {
  const text = String(raw ?? '').trim() || 'unknown error';
  return text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE)}…` : text;
}

function oneLine(text, max) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** Container turn event → terminal progress text (botmux renders it as the live screen). */
export function progressText(event) {
  if (event.type === 'progress') return `${event.text}\n`;
  if (event.type === 'tool') return `⏺ ${event.name}(${oneLine(event.input, 120)})\n`;
  if (event.type === 'tool_result') {
    const first = String(event.output ?? '').split('\n').find(line => line.trim()) ?? '';
    return `  └ ${oneLine(first, 160)}${event.isError ? ' (error)' : ''}\n`;
  }
  return '';
}

export class Runner {
  constructor({
    client, ledger, config, emit,
    sleep = ms => new Promise(r => setTimeout(r, ms)),
    log = () => {},
    attachmentsRoot = defaultAttachmentsRoot(),
  }) {
    this.client = client;
    this.attachmentsRoot = attachmentsRoot;
    this.ledger = ledger;
    this.config = config;
    this.emitRaw = emit;
    this.sleep = sleep;
    this.log = log;
    this.state = undefined;
    this.tombstone = null;
    this.status = 'starting';
    this.activeTurn = null;
    this.model = undefined;
    this.reasoningEffort = undefined;
  }

  emit(event) {
    this.emitRaw({ protocol: PROTOCOL, version: VERSION, ...event });
  }

  fail(command, code, text, { status = 'failed', retryable = false, turnId } = {}) {
    this.emit({
      type: 'failure',
      ...(command?.requestId ? { requestId: command.requestId } : {}),
      ...(turnId ? { turnId } : {}),
      code: errorCode(code),
      message: message(text),
      status,
      retryable,
    });
  }

  get target() {
    const ps = this.state.providerState;
    return {
      runtimeArn: ps.runtimeArn,
      qualifier: ps.qualifier,
      runtimeSessionId: ps.runtimeSessionId,
      runtimeUserId: ps.runtimeSessionId,
      capacityProviderId: ps.capacityProviderId,
    };
  }

  get repository() {
    if (!this.config.gitRepo) return undefined;
    return { url: this.config.gitRepo, ...(this.config.gitBranch ? { branch: this.config.gitBranch } : {}) };
  }

  logRepository(hello) {
    const r = hello.repository;
    if (r && !['none', 'present', 'cloned'].includes(r.status)) this.log(`repository ${r.status}: ${r.error ?? ''}`);
  }

  /** Advance the compute generation when the container process changed. */
  observeBoot(bootId, { force = false } = {}) {
    const ps = this.state.providerState;
    if (!force && bootId === ps.bootId) return false;
    const generation = this.state.generation + 1;
    this.state = {
      ...this.state,
      generation,
      remoteSessionId: `${ps.runtimeSessionId}/g${generation}`,
      providerState: { ...ps, bootId },
    };
    return true;
  }

  async handle(command) {
    if (command?.protocol !== PROTOCOL || command?.version !== VERSION) {
      this.fail(command, 'protocol_mismatch', `expected ${PROTOCOL} v${VERSION}`);
      return;
    }
    try {
      switch (command.type) {
        case 'hello':
          this.emit({ type: 'hello', requestId: command.requestId, provider: PROVIDER, capabilities: CAPABILITIES });
          return;
        case 'start': return await this.start(command);
        case 'resume': return await this.resume(command);
        case 'turn': return this.turn(command);
        case 'cancel': return await this.cancel(command);
        case 'detach': return await this.detach(command);
        case 'reattach': return this.reattach(command);
        case 'outbound_message_result':
        case 'session_tool_result':
          return await this.forwardToolResult(command);
        case 'status':
          this.emit({ type: 'status', requestId: command.requestId, status: this.status,
            ...(this.state ? { state: this.state } : {}) });
          return;
        default:
          this.fail(command, 'unsupported_command', `unsupported command: ${String(command.type)}`);
      }
    } catch (error) {
      this.log(`command ${command.type} failed: ${error?.stack ?? error}`);
      const code = error instanceof ContainerOpError ? error.code : (error?.name || 'agentcore_error');
      this.fail(command, code, error?.message, { status: 'failed', retryable: !(error instanceof ContainerOpError) });
    }
  }

  takeLaunchOptions(command) {
    if (typeof command.model === 'string') this.model = command.model;
    if (typeof command.reasoningEffort === 'string') this.reasoningEffort = command.reasoningEffort;
  }

  async start(command) {
    const { runtimeArn, qualifier, capacityProviderId } = this.config;
    if (!runtimeArn || !capacityProviderId) {
      this.fail(command, 'config_missing', 'AGENTCORE_RUNTIME_ARN and AGENTCORE_CAPACITY_PROVIDER_ID must be set');
      return;
    }
    this.takeLaunchOptions(command);
    const runtimeSessionId = runtimeSessionIdFor(command.sessionId);
    await this.ledger.update(runtimeSessionId, {
      status: 'active', botmuxSessionId: command.sessionId, runtimeArn, qualifier, capacityProviderId,
      lastActivityAt: new Date().toISOString(), closedAt: null, deletedAt: null,
    });
    const target = { runtimeArn, qualifier, runtimeSessionId, runtimeUserId: runtimeSessionId };
    const hello = await this.client.invoke(target, {
      op: 'hello', botmuxSessionId: command.sessionId, expectExisting: false,
      ...(this.repository ? { repository: this.repository } : {}),
    });
    this.logRepository(hello);
    if (hello.workspace === 'lost') {
      // The volume already belongs to a different botmux session.
      this.fail(command, 'workspace_conflict', `AgentCore session ${runtimeSessionId} belongs to another botmux session`);
      return;
    }
    this.state = {
      version: VERSION,
      provider: PROVIDER,
      generation: 1,
      remoteSessionId: `${runtimeSessionId}/g1`,
      providerState: {
        runtimeArn, qualifier, capacityProviderId, runtimeSessionId,
        botmuxSessionId: command.sessionId,
        bootId: hello.bootId,
        usageTotals: { in: 0, out: 0, cacheRead: 0, cacheCreate: 0 },
      },
    };
    this.status = 'ready';
    this.emit({ type: 'ready', requestId: command.requestId, state: this.state });
  }

  async resume(command) {
    const state = command.state;
    const ps = state?.providerState;
    if (state?.provider !== PROVIDER || !ps?.runtimeSessionId || !ps.runtimeArn || !ps.capacityProviderId) {
      this.fail(command, 'state_invalid', 'resume state was not produced by the agentcore provider');
      return;
    }
    this.takeLaunchOptions(command);
    const rebuild = command.resumeMode === 'rebuild';
    const record = await this.ledger.get(ps.runtimeSessionId);
    if (record?.status === 'deleted') {
      // Checked BEFORE invoking: a deleted id would silently provision a new,
      // empty instance (spike S10).
      return this.remoteGone(command, state, 'workspace_expired', rebuild,
        '远端工作区已过期并被清理（会话关闭超过保留期）。');
    }
    this.state = state;
    // Mark active before invoking so the reaper does not reclaim the volume
    // while this resume is attaching it.
    await this.ledger.update(ps.runtimeSessionId, {
      status: 'active', lastActivityAt: new Date().toISOString(), closedAt: null,
    });
    let hello;
    try {
      hello = await this.client.invoke(this.target, {
        op: 'hello', botmuxSessionId: ps.botmuxSessionId, expectExisting: true,
        ...(this.repository ? { repository: this.repository } : {}),
      });
    } catch (error) {
      if (error?.name !== 'ResourceNotFoundException') throw error;
      // The runtime (or its endpoint) no longer exists: nothing remote is left.
      await this.ledger.update(ps.runtimeSessionId, { status: 'deleted', deletedAt: new Date().toISOString(), deletedReason: 'runtime_gone' });
      return this.remoteGone(command, state, 'runtime_gone', rebuild, '远端运行环境已不存在（runtime 已删除）。');
    }
    this.logRepository(hello);
    if (hello.workspace !== 'matched') {
      // A fresh empty volume was provisioned for a session we believed alive:
      // never adopt it as the old conversation, and release it right away.
      await this.client.deleteSession(this.target).catch(error => this.log(`delete after lost workspace failed: ${error}`));
      await this.ledger.update(ps.runtimeSessionId, { status: 'deleted', deletedAt: new Date().toISOString(), deletedReason: 'workspace_lost' });
      return this.remoteGone(command, state, 'workspace_lost', rebuild, '远端工作区已丢失，无法恢复原会话。');
    }
    this.observeBoot(hello.bootId, { force: rebuild });
    this.status = 'ready';
    this.emit({ type: 'ready', requestId: command.requestId, state: this.state });
  }

  /**
   * The session's remote resources provably no longer exist.
   *
   * rebuild ("恢复会话"): fail — the user asked for the old conversation.
   * reattach (daemon/worker restart, or the close path): report ready in
   * tombstone mode so botmux can still close the session — cancelling
   * nothing is trivially proven — while every turn fails with guidance.
   */
  remoteGone(command, state, code, rebuild, reason) {
    if (rebuild) {
      this.fail(command, code, `${reason}请在话题里发送新消息开启新会话。`);
      return;
    }
    this.state = state;
    this.tombstone = { code, message: `${reason}请先发送 /close 关闭本话题的会话，再发送新消息开启新会话。` };
    this.status = 'ready';
    this.emit({ type: 'ready', requestId: command.requestId, state: this.state });
  }

  turn(command) {
    if (this.tombstone) {
      this.fail(command, this.tombstone.code, this.tombstone.message, { turnId: command.turnId });
      return;
    }
    if (this.activeTurn) {
      this.fail(command, 'turn_active', `turn ${this.activeTurn.turnId} is still running`,
        { turnId: command.turnId, retryable: true });
      return;
    }
    if (this.status !== 'ready' || !this.state) {
      this.fail(command, 'not_ready', `provider is ${this.status}`, { turnId: command.turnId, retryable: true });
      return;
    }
    this.status = 'busy';
    const turn = { turnId: command.turnId, aborted: false };
    this.activeTurn = turn;
    this.emit({ type: 'status', requestId: command.requestId, status: 'busy', state: this.state });
    turn.done = this.runTurn(command, turn).catch(error => {
      this.log(`turn ${command.turnId} crashed: ${error?.stack ?? error}`);
      if (!turn.aborted) this.fail(null, 'provider_error', error?.message, { turnId: command.turnId, status: 'ambiguous' });
    }).finally(async () => {
      if (this.activeTurn === turn) this.activeTurn = null;
      if (this.status === 'busy') this.status = 'ready';
      await this.ledger.update(this.target.runtimeSessionId, { lastActivityAt: new Date().toISOString() })
        .catch(error => this.log(`ledger touch failed: ${error}`));
    });
  }

  async runTurn(command, turn) {
    const caller = command.trustedCaller ?? {};
    const { content, attachments, skipped } = extractAttachments(command.content, {
      turnId: command.turnId, root: this.attachmentsRoot,
    });
    if (skipped.length) this.log(`turn ${command.turnId}: ${skipped.length} attachment(s) not shipped: ${skipped.join(', ')}`);
    const startPayload = {
      op: 'start_turn',
      turnId: command.turnId,
      prompt: content,
      ...(attachments.length ? { attachments } : {}),
      ...(this.state.agentThreadId ? { resumeThreadId: this.state.agentThreadId } : {}),
      ...(this.model ? { model: this.model } : {}),
      ...(this.reasoningEffort ? { reasoningEffort: this.reasoningEffort } : {}),
      caller: {
        ...(caller.requestUserUnionId ? { unionId: caller.requestUserUnionId } : {}),
        ...(caller.requestUserOpenId ? { openId: caller.requestUserOpenId } : {}),
        ...(caller.botOwner?.email ? { email: caller.botOwner.email } : {}),
      },
    };
    // start_turn is idempotent per turnId, so transport failures are retried.
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this.client.invoke(this.target, startPayload);
        break;
      } catch (error) {
        if (turn.aborted) return;
        if (error instanceof ContainerOpError) {
          const retryable = error.code === 'busy';
          this.fail(null, retryable ? 'remote_busy' : error.code, error.message, { turnId: command.turnId, retryable });
          return;
        }
        if (attempt >= START_TURN_ATTEMPTS) {
          this.fail(null, 'start_turn_unavailable', error?.message, { turnId: command.turnId, status: 'ambiguous' });
          return;
        }
        await this.sleep(2000 * attempt);
      }
    }
    await this.pollTurn(command.turnId, turn);
  }

  async pollTurn(turnId, turn) {
    let since = 0;
    let failingSince = null;
    for (;;) {
      if (turn.aborted) return;
      let body;
      try {
        body = await this.client.invoke(this.target, { op: 'poll', turnId, sinceSeq: since });
        failingSince = null;
      } catch (error) {
        if (turn.aborted) return;
        if (error instanceof ContainerOpError) {
          this.fail(null, error.code, error.message, { turnId, status: 'ambiguous' });
          return;
        }
        failingSince ??= Date.now();
        if (Date.now() - failingSince > this.config.pollGiveUpMs) {
          this.fail(null, 'poll_unavailable', error?.message, { turnId, status: 'ambiguous' });
          return;
        }
        await this.sleep(Math.min(10_000, this.config.pollIntervalMs * 4));
        continue;
      }
      if (turn.aborted) return;
      if (this.observeBoot(body.bootId)) this.emit({ type: 'lineage_changed', state: this.state });
      for (const event of body.events ?? []) {
        since = event.seq;
        if (this.applyTurnEvent(turnId, event)) return;
      }
      if (body.done) {
        this.fail(null, 'no_terminal_event', 'the turn ended without a final or failure event', { turnId, status: 'ambiguous' });
        return;
      }
      await this.sleep(this.config.pollIntervalMs);
    }
  }

  /** Returns true once the turn reached its terminal event. */
  applyTurnEvent(turnId, event) {
    if (event.type === 'thread') {
      if (typeof event.threadId === 'string' && event.threadId !== this.state.agentThreadId) {
        this.state = { ...this.state, agentThreadId: event.threadId };
        this.emit({ type: 'lineage_changed', state: this.state });
      }
      return false;
    }
    if (event.type === 'final') {
      const usage = this.accumulateUsage(event.usage);
      this.status = 'ready';
      this.emit({ type: 'final', turnId, content: String(event.content ?? ''), state: this.state, ...(usage ? { usage } : {}) });
      return true;
    }
    if (event.type === 'failure') {
      const status = ['failed', 'ambiguous', 'cancelled'].includes(event.status) ? event.status : 'failed';
      this.status = 'ready';
      this.fail(null, event.code, event.message, { turnId, status, retryable: event.retryable === true });
      return true;
    }
    if (event.type === 'outbound' && event.message) {
      this.emit({
        type: 'outbound_message', operationId: event.operationId, turnId, generation: this.state.generation,
        ...event.message,
      });
      return false;
    }
    if (event.type === 'session_tool' && event.request) {
      this.emit({
        type: 'session_tool', operationId: event.operationId, turnId, generation: this.state.generation,
        request: event.request,
      });
      return false;
    }
    const text = progressText(event);
    if (text) this.emit({ type: 'progress', turnId, content: text });
    return false;
  }

  accumulateUsage(turnUsage) {
    if (!turnUsage || !Number.isSafeInteger(turnUsage.in) || !Number.isSafeInteger(turnUsage.out)) return undefined;
    const ps = this.state.providerState;
    const before = ps.usageTotals ?? { in: 0, out: 0, cacheRead: 0, cacheCreate: 0 };
    const totals = {
      in: before.in + turnUsage.in,
      out: before.out + turnUsage.out,
      cacheRead: before.cacheRead + (turnUsage.cacheReadTokens ?? 0),
      cacheCreate: before.cacheCreate + (turnUsage.cacheCreateTokens ?? 0),
    };
    this.state = { ...this.state, providerState: { ...ps, usageTotals: totals } };
    return {
      generation: this.state.generation,
      snapshot: {
        context: null,
        tokens: { in: totals.in, out: totals.out, cacheReadTokens: totals.cacheRead, cacheCreateTokens: totals.cacheCreate },
        turnTokens: { in: turnUsage.in, out: turnUsage.out },
        ...(turnUsage.model ? { model: turnUsage.model } : {}),
        ...(this.reasoningEffort ? { reasoningEffort: this.reasoningEffort } : {}),
      },
    };
  }

  /** botmux's answer to a shim request: hand it to the waiting `botmux` command. */
  async forwardToolResult(command) {
    if (!this.state) return;
    try {
      await this.client.invoke(this.target, {
        op: 'tool_result', turnId: command.turnId, operationId: command.operationId, result: command.result,
      });
    } catch (error) {
      // The shim times out and reports `unknown`; the turn itself continues.
      this.log(`tool_result ${command.operationId} not delivered: ${error?.message ?? error}`);
    }
  }

  async cancel(command) {
    if (!this.state || this.tombstone) {
      this.status = 'closed';
      this.emit({ type: 'status', requestId: command.requestId, status: 'closed' });
      return;
    }
    const turn = this.activeTurn;
    if (turn) {
      turn.aborted = true;
      await this.client.invoke(this.target, { op: 'cancel_turn', turnId: turn.turnId })
        .catch(error => this.log(`cancel_turn failed: ${error}`));
      this.fail(null, 'cancelled', 'turn cancelled because the session was closed', { turnId: turn.turnId, status: 'cancelled' });
    }
    // Stop only: the EBS volume is kept for "恢复会话"; the reaper deletes it
    // after the retention period (PLAN.md D10). The instance itself stops at
    // the capacity provider's idleInstanceTimeout (D10a).
    await this.client.stopSession(this.target).catch(error => {
      // Nothing running in the session is the state we want.
      if (error?.name !== 'ResourceNotFoundException') throw error;
    });
    await this.ledger.update(this.target.runtimeSessionId, { status: 'closed', closedAt: new Date().toISOString() });
    this.status = 'closed';
    this.emit({ type: 'status', requestId: command.requestId, status: 'closed', state: this.state });
  }

  async detach(command) {
    // Daemon shutdown: let the active turn converge (the host bounds the wait),
    // and never cancel remote work.
    if (this.activeTurn) await this.activeTurn.done;
    this.status = 'detached';
    this.emit({ type: 'status', requestId: command.requestId, status: 'detached', ...(this.state ? { state: this.state } : {}) });
  }

  reattach(command) {
    if (this.status !== 'detached') {
      this.fail(command, 'not_detached', `provider is ${this.status}`);
      return;
    }
    this.status = 'ready';
    this.emit({ type: 'status', requestId: command.requestId, status: 'ready', state: this.state });
  }
}
