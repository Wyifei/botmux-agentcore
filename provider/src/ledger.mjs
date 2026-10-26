// Local reclaim ledger: one JSON record per AgentCore session.
//
// AgentCore has no API that lists the sessions of a capacity provider, and
// invoking a deleted runtimeSessionId silently provisions a fresh instance
// with an empty volume (spike S10). The ledger is therefore the authority the
// provider consults BEFORE invoking on resume, and the input of the reaper.
// One file per session keeps concurrent provider processes from contending.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,200}$/;

export function defaultLedgerDir(env = process.env) {
  return env.AGENTCORE_LEDGER_DIR || join(homedir(), '.botmux-agentcore', 'ledger');
}

export class Ledger {
  constructor(dir, clock = () => Date.now()) {
    this.dir = dir;
    this.clock = clock;
  }

  path(runtimeSessionId) {
    if (!SAFE_ID_RE.test(runtimeSessionId)) throw new Error(`unsafe session id: ${runtimeSessionId}`);
    return join(this.dir, `${runtimeSessionId}.json`);
  }

  get(runtimeSessionId) {
    try {
      return JSON.parse(readFileSync(this.path(runtimeSessionId), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    }
  }

  /** Merge `patch` into the record and persist it atomically. */
  update(runtimeSessionId, patch) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const now = new Date(this.clock()).toISOString();
    const record = { runtimeSessionId, createdAt: now, ...this.get(runtimeSessionId), ...patch, updatedAt: now };
    const target = this.path(runtimeSessionId);
    const tmp = `${target}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, target);
    return record;
  }
}
