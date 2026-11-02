// botmux.remote-runner v1 provider backed by Amazon Bedrock AgentCore Runtime.
//
// One provider process serves one botmux session. It translates protocol
// commands into container ops (docs/container-api.md) on the session's
// AgentCore runtime session, and container events back into protocol events.
// It holds no durable state of its own beyond the reclaim ledger: everything
// needed to resume lives in the backend state botmux persists.
import { ContainerOpError } from './agentcore-client.mjs';
import { defaultAttachmentsRoot, extractAttachments } from './attachments.mjs';
import { Screen, parseInput } from './screen.mjs';

export const PROTOCOL = 'botmux.remote-runner';
export const VERSION = 1;
export const PROVIDER = 'agentcore';
export const CAPABILITIES = [
  'start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status',
  // The in-container `botmux` shim (send / history / quoted / bots / skill / schedule).
  'outbound_message', 'outbound_message_explicit_mention', 'outbound_message_final',
  'session_tool', 'session_tool_schedule', 'session_tool_schedule_actor',
  // A rendered screen of the turn; input is type-ahead into the running turn.
  'terminal_screen', 'terminal_input', 'terminal_resize',
  'turn_recovery',
];

const ERROR_CODE_RE = /^[a-z][a-z0-9._-]{0,127}$/;
const MAX_MESSAGE = 2000;
const START_TURN_ATTEMPTS = 3;
const SCREEN_MIN_INTERVAL_MS = 500;
// The running turn's last forwarded event seq is persisted (lineage_changed)
// this often, so a recovered turn replays at most this much progress.
const RECOVERY_PERSIST_MS = 30_000;
const RECOVERY_PERSIST_EVENTS = 50;
const OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{1,160}$/;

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

/**
 * What chat may see of an error. Container errors (ContainerOpError) are
 * already sanitized by the container; anything else (AWS SDK, network) can
 * carry ARNs, account ids or endpoints, so only its class name goes out and
 * the details stay in the provider log.
 */
function publicMessage(error, what) {
  if (error instanceof ContainerOpError) return error.message;
  return `${what} (${error?.name || 'Error'}); see the botmux provider log`;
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

/**
 * The part of a turn's trustedCaller that botmux accepts back in
 * `recoveredTurn`. botOwner is never echoed: it is host-attested per turn.
 */
function recoverableCaller(caller) {
  const { requestUserOpenId, requestLarkAppId, senderType } = caller ?? {};
  if (typeof requestUserOpenId !== 'string' || !requestUserOpenId || typeof requestLarkAppId !== 'string'
      || !requestLarkAppId || !['user', 'bot'].includes(senderType)) return undefined;
  return { requestUserOpenId, requestLarkAppId, senderType };
}

/** The CLI's own context-window numbers (`/context`), or null; never estimated. */
function contextUsage(raw) {
  if (!raw || !Number.isSafeInteger(raw.usedTokens) || raw.usedTokens < 0) return null;
  const windowOk = Number.isSafeInteger(raw.windowTokens) && raw.windowTokens > 0;
  const percentOk = typeof raw.percentUsed === 'number' && raw.percentUsed >= 0 && raw.percentUsed <= 100;
  return {
    usedTokens: raw.usedTokens,
    ...(windowOk ? { windowTokens: raw.windowTokens } : {}),
    ...(percentOk ? { percentUsed: raw.percentUsed } : {}),
  };
}

export class Runner {
  constructor({
    client, ledger, config, emit,
    sleep = ms => new Promise(r => setTimeout(r, ms)),
    log = () => {},
    attachmentsRoot = defaultAttachmentsRoot(),
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
  }) {
    this.now = now;
    this.setTimer = setTimer;
    this.hostRequired = new Set();
    this.screen = new Screen();
    this.screenSequence = 0;
    this.screenTimer = null;
    this.lastScreenAt = 0;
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

  /** Free the session's compute and storage: delete it (instances) or stop it (microVM, storage expires on its own). */
  releaseRemote() {
    return this.target.capacityProviderId ? this.client.deleteSession(this.target) : this.client.stopSession(this.target);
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
          // Some events are legal only when the host required the capability
          // too (final outbound, schedule tools and their Actor).
          this.hostRequired = new Set(Array.isArray(command.requiredCapabilities) ? command.requiredCapabilities : []);
          this.emit({ type: 'hello', requestId: command.requestId, provider: PROVIDER, capabilities: CAPABILITIES });
          return;
        case 'terminal_input': return await this.terminalInput(command);
        case 'terminal_resize': return this.terminalResize(command);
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
      this.fail(command, code, publicMessage(error, `${command.type} failed`),
        { status: 'failed', retryable: !(error instanceof ContainerOpError) });
    }
  }

  takeLaunchOptions(command) {
    if (typeof command.model === 'string') this.model = command.model;
    if (typeof command.reasoningEffort === 'string') this.reasoningEffort = command.reasoningEffort;
  }

  async start(command) {
    // capacityProviderId is empty for a microVM runtime (no capacity provider).
    const { runtimeArn, qualifier, capacityProviderId } = this.config;
    if (!runtimeArn) {
      this.fail(command, 'config_missing', 'AGENTCORE_RUNTIME_ARN must be set');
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
    if (state?.provider !== PROVIDER || !ps?.runtimeSessionId || !ps.runtimeArn) {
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
      await this.releaseRemote().catch(error => this.log(`release after lost workspace failed: ${error}`));
      await this.ledger.update(ps.runtimeSessionId, { status: 'deleted', deletedAt: new Date().toISOString(), deletedReason: 'workspace_lost' });
      return this.remoteGone(command, state, 'workspace_lost', rebuild, '远端工作区已丢失，无法恢复原会话。');
    }
    this.observeBoot(hello.bootId, { force: rebuild });
    const pending = this.state.providerState.activeTurn;
    if (pending && rebuild) this.setActiveTurnRecord(null); // rebuild: the old turn was cancelled
    if (pending && !rebuild) return this.recoverTurn(command, pending);
    this.status = 'ready';
    this.emit({ type: 'ready', requestId: command.requestId, state: this.state });
  }

  /**
   * turn_recovery: the provider (or botmux) went away while a turn was
   * running. The container kept going and its event log holds the rest, so
   * report the turn as recovered and resume polling after the last event
   * already forwarded. A turn the container lost (it restarted meanwhile)
   * comes back from poll as an `instance_restarted` failure; one that never
   * reached the container as `unknown_turn`.
   */
  recoverTurn(command, record) {
    const recoveredTurn = {
      turnId: record.turnId,
      generation: this.state.generation,
      ...(record.dispatchAttempt !== undefined ? { dispatchAttempt: record.dispatchAttempt } : {}),
      ...(record.startedAtMs !== undefined ? { startedAtMs: record.startedAtMs } : {}),
      ...(record.trustedCaller ? { trustedCaller: record.trustedCaller } : {}),
    };
    this.status = 'busy';
    this.screen.writeLine(`↳ 已重新连接，继续接收本轮输出（${record.turnId}）`);
    this.emit({ type: 'ready', requestId: command.requestId, state: this.state, recoveredTurn });
    this.trackTurn({ turnId: record.turnId, aborted: false, trustedCaller: record.trustedCaller },
      turn => this.pollTurn(record.turnId, turn, record.lastSeq ?? 0));
  }

  /** The running turn as persisted in providerState (botmux stores it durably). */
  setActiveTurnRecord(record) {
    const { activeTurn: _previous, ...rest } = this.state.providerState;
    this.state = { ...this.state, providerState: record ? { ...rest, activeTurn: record } : rest };
  }

  /** Persist how far the turn's events were forwarded, at a bounded rate. */
  noteForwarded(turn, seq) {
    turn.lastSeq = seq;
    const record = this.state.providerState.activeTurn;
    if (!record || record.turnId !== turn.turnId) return;
    turn.unpersisted = (turn.unpersisted ?? 0) + 1;
    if (turn.unpersisted < RECOVERY_PERSIST_EVENTS && this.now() - (turn.persistedAt ?? 0) < RECOVERY_PERSIST_MS) return;
    turn.unpersisted = 0;
    turn.persistedAt = this.now();
    this.setActiveTurnRecord({ ...record, lastSeq: seq });
    this.emit({ type: 'lineage_changed', state: this.state });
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
    const trustedCaller = command.trustedCaller ?? {};
    this.emit({ type: 'status', requestId: command.requestId, status: 'busy', state: this.state });
    // Persisted so a restarted provider can pick the turn up (turn_recovery).
    this.setActiveTurnRecord({
      turnId: command.turnId,
      ...(Number.isSafeInteger(command.dispatchAttempt) ? { dispatchAttempt: command.dispatchAttempt } : {}),
      startedAtMs: this.now(),
      ...(recoverableCaller(trustedCaller) ? { trustedCaller: recoverableCaller(trustedCaller) } : {}),
      lastSeq: 0,
    });
    this.emit({ type: 'lineage_changed', state: this.state });
    this.screen.writeLine('');
    this.screen.writeLine(`› ${oneLine(command.content, 300)}`);
    this.trackTurn({ turnId: command.turnId, aborted: false, trustedCaller }, turn => this.runTurn(command, turn));
  }

  /** Run a turn's remote side (`body`) as the provider's one active turn. */
  trackTurn(turn, body) {
    this.activeTurn = turn;
    this.screen.setHint('输入文字后回车：插话给正在进行的这一轮；Ctrl+C / Esc：停止当前这一步');
    this.renderScreen();
    turn.done = body(turn).catch(error => {
      this.log(`turn ${turn.turnId} crashed: ${error?.stack ?? error}`);
      if (!turn.aborted) {
        this.fail(null, 'provider_error', publicMessage(error, 'the provider failed during the turn'),
          { turnId: turn.turnId, status: 'ambiguous' });
      }
    }).finally(async () => {
      if (this.activeTurn === turn) this.activeTurn = null;
      if (this.status === 'busy') this.status = 'ready';
      if (this.state?.providerState.activeTurn?.turnId === turn.turnId) {
        this.setActiveTurnRecord(null);
        this.emit({ type: 'lineage_changed', state: this.state });
      }
      this.screen.setHint('本轮已结束，请在飞书话题里发消息继续');
      this.renderScreen();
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
        this.log(`turn ${command.turnId}: start_turn attempt ${attempt} failed: ${error?.stack ?? error}`);
        if (attempt >= START_TURN_ATTEMPTS) {
          this.fail(null, 'start_turn_unavailable', publicMessage(error, 'AgentCore did not accept the turn'),
            { turnId: command.turnId, status: 'ambiguous' });
          return;
        }
        await this.sleep(2000 * attempt);
      }
    }
    await this.pollTurn(command.turnId, turn);
  }

  async pollTurn(turnId, turn, since = 0) {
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
        if (failingSince === null) this.log(`turn ${turnId}: poll failing: ${error?.stack ?? error}`);
        failingSince ??= Date.now();
        if (Date.now() - failingSince > this.config.pollGiveUpMs) {
          this.fail(null, 'poll_unavailable', publicMessage(error, 'AgentCore stopped answering polls'),
            { turnId, status: 'ambiguous' });
          return;
        }
        await this.sleep(Math.min(10_000, this.config.pollIntervalMs * 4));
        continue;
      }
      if (turn.aborted) return;
      if (this.observeBoot(body.bootId)) this.emit({ type: 'lineage_changed', state: this.state });
      for (const event of body.events ?? []) {
        since = event.seq;
        if (this.applyTurnEvent(turnId, event, turn)) return;
        this.noteForwarded(turn, since);
      }
      if (body.done) {
        this.fail(null, 'no_terminal_event', 'the turn ended without a final or failure event', { turnId, status: 'ambiguous' });
        return;
      }
      await this.sleep(this.config.pollIntervalMs);
    }
  }

  /** Returns true once the turn reached its terminal event. */
  applyTurnEvent(turnId, event, turn = {}) {
    if (event.type === 'thread') {
      if (typeof event.threadId === 'string' && event.threadId !== this.state.agentThreadId) {
        this.state = { ...this.state, agentThreadId: event.threadId };
        this.emit({ type: 'lineage_changed', state: this.state });
      }
      return false;
    }
    if (event.type === 'final') {
      const usage = this.accumulateUsage(event.usage);
      const content = String(event.content ?? '');
      this.status = 'ready';
      // The final event carries the state botmux persists: the turn is over.
      if (this.state.providerState.activeTurn?.turnId === turnId) this.setActiveTurnRecord(null);
      this.screen.writeLine(`✔ ${oneLine(content, 2000) || '本轮完成'}`);
      this.emit({ type: 'final', turnId, content, state: this.state, ...(usage ? { usage } : {}) });
      return true;
    }
    if (event.type === 'failure') {
      const status = ['failed', 'ambiguous', 'cancelled'].includes(event.status) ? event.status : 'failed';
      this.status = 'ready';
      this.screen.writeLine(`✗ ${status === 'cancelled' ? '已停止' : '失败'}：${oneLine(event.message, 300)}`);
      this.fail(null, event.code, event.message, { turnId, status, retryable: event.retryable === true });
      return true;
    }
    if (event.type === 'outbound' && event.message) {
      const rejection = this.outboundRejection(event.message, turn);
      if (rejection) {
        void this.forwardToolResult({ turnId, operationId: event.operationId, result: rejection });
        return false;
      }
      if (event.message.responseKind === 'final') turn.finalOutbound = true;
      this.emit({
        type: 'outbound_message', operationId: event.operationId, turnId, generation: this.state.generation,
        ...event.message,
      });
      return false;
    }
    if (event.type === 'session_tool' && event.request) {
      const schedule = typeof event.request.tool === 'string' && event.request.tool.startsWith('schedule.');
      if (schedule && !this.hostRequired.has('session_tool_schedule')) {
        void this.forwardToolResult({ turnId, operationId: event.operationId, result: {
          outcome: 'rejected', code: 'schedule_not_enabled',
          message: 'This bot does not enable schedule tools (remoteRunner.requiredCapabilities).' } });
        return false;
      }
      const controllerOpenId = schedule ? this.scheduleActor(turn.trustedCaller) : undefined;
      this.emit({
        type: 'session_tool', operationId: event.operationId, turnId, generation: this.state.generation,
        request: event.request, ...(controllerOpenId ? { controllerOpenId } : {}),
      });
      return false;
    }
    const text = progressText(event);
    if (text) {
      this.screen.write(text);
      this.renderScreen();
      this.emit({ type: 'progress', turnId, content: text });
    }
    return false;
  }

  /** A local answer for an outbound message botmux must not see, if any. */
  outboundRejection(message, turn) {
    if (message.responseKind !== 'final') return undefined;
    if (!this.hostRequired.has('outbound_message_final')) {
      return { outcome: 'rejected', code: 'final_not_enabled',
        message: 'This bot does not enable final messages; reply normally instead (no --final).' };
    }
    if (turn.finalOutbound) {
      return { outcome: 'rejected', code: 'final_already_sent', message: 'A final message was already sent this turn.' };
    }
    return undefined;
  }

  /**
   * session_tool_schedule_actor: a bot-authored turn manages schedules on
   * behalf of the bot's configured human owner, which botmux attested in this
   * turn's trustedCaller.botOwner. Never taken from the prompt or the model;
   * botmux re-checks that the owner may act here.
   */
  scheduleActor(caller) {
    if (!this.hostRequired.has('session_tool_schedule_actor') || caller?.senderType !== 'bot') return undefined;
    const openId = caller.botOwner?.openId;
    return typeof openId === 'string' && OPEN_ID_RE.test(openId) ? openId : undefined;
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
        context: contextUsage(turnUsage.context),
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
      this.setActiveTurnRecord(null);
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

  // ── terminal: rendered screen, type-ahead and stop ─────────────────────
  renderScreen() {
    if (!this.state || this.status === 'closed') return;
    const wait = this.lastScreenAt + SCREEN_MIN_INTERVAL_MS - this.now();
    if (wait > 0) {
      this.screenTimer ??= this.setTimer(() => {
        this.screenTimer = null;
        this.renderScreen();
      }, wait);
      return;
    }
    this.lastScreenAt = this.now();
    this.screenSequence += 1;
    this.emit({
      type: 'terminal_screen', generation: this.state.generation, sequence: this.screenSequence,
      cols: this.screen.cols, rows: this.screen.rows, snapshot: this.screen.render(),
    });
  }

  ackTerminal(command) {
    this.emit({ type: 'status', requestId: command.requestId, status: this.status, ...(this.state ? { state: this.state } : {}) });
  }

  terminalResize(command) {
    const { cols, rows } = command;
    if (this.state && command.generation === this.state.generation && Number.isSafeInteger(cols)
        && Number.isSafeInteger(rows) && cols >= 1 && cols <= 1000 && rows >= 1 && rows <= 1000) {
      this.screen.resize(cols, rows);
      this.lastScreenAt = 0;
      this.renderScreen();
    }
    this.ackTerminal(command);
  }

  /**
   * Keystrokes from botmux's Web terminal. Enter sends the edited line into
   * the running turn (type-ahead); Ctrl+C / Esc stops the current step. A turn
   * can only be started from the chat, so input between turns is ignored.
   */
  async terminalInput(command) {
    if (!this.state || command.generation !== this.state.generation || typeof command.data !== 'string') {
      this.ackTerminal(command);
      return;
    }
    for (const action of parseInput(command.data)) {
      if (action.type === 'text') this.screen.type(action.text);
      else if (action.type === 'backspace') this.screen.backspace();
      else if (action.type === 'submit') await this.submitTypeAhead();
      else if (action.type === 'stop') await this.stopCurrentStep();
    }
    this.renderScreen();
    this.ackTerminal(command);
  }

  async submitTypeAhead() {
    const text = this.screen.takeInput().trim();
    if (!text) return;
    const turn = this.activeTurn;
    if (!turn || turn.aborted || this.tombstone) {
      this.screen.writeLine('↳ 当前没有进行中的一轮，请在飞书话题里发消息');
      return;
    }
    try {
      await this.client.invoke(this.target, { op: 'inject_input', turnId: turn.turnId, text });
    } catch (error) {
      this.log(`inject_input failed: ${error?.stack ?? error}`);
      this.screen.writeLine(`✗ 插话没有送达：${oneLine(publicMessage(error, 'inject_input failed'), 200)}`);
    }
  }

  async stopCurrentStep() {
    const turn = this.activeTurn;
    if (!turn || turn.aborted || this.tombstone) return;
    try {
      const body = await this.client.invoke(this.target, { op: 'interrupt_turn', turnId: turn.turnId });
      this.screen.writeLine(body?.interrupted ? '↳ 正在停止当前这一步…' : '↳ 这一轮已经在结束，无法停止');
    } catch (error) {
      this.log(`interrupt_turn failed: ${error?.stack ?? error}`);
      this.screen.writeLine(`✗ 停止失败：${oneLine(publicMessage(error, 'interrupt_turn failed'), 200)}`);
    }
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
