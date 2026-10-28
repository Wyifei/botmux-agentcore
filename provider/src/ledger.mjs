// Reclaim ledger: one record per AgentCore session.
//
// AgentCore has no API that lists the sessions of a capacity provider, and
// invoking a deleted runtimeSessionId silently provisions a fresh instance
// with an empty volume (spike S10). The ledger is therefore the authority the
// provider consults BEFORE invoking on resume, and the input of the reaper.
//
// Two backends with the same async interface:
//   - DynamoLedger (AGENTCORE_LEDGER_TABLE set): shared with the reaper Lambda.
//   - FileLedger (default): one JSON file per session, for local development.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { refreshingCredentials } from './credentials.mjs';

const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,200}$/;

function checkId(runtimeSessionId) {
  if (!SAFE_ID_RE.test(runtimeSessionId)) throw new Error(`unsafe session id: ${runtimeSessionId}`);
}

export function defaultLedgerDir(env = process.env) {
  return env.AGENTCORE_LEDGER_DIR || join(homedir(), '.botmux-agentcore', 'ledger');
}

export class FileLedger {
  constructor(dir, clock = () => Date.now()) {
    this.dir = dir;
    this.clock = clock;
  }

  path(runtimeSessionId) {
    checkId(runtimeSessionId);
    return join(this.dir, `${runtimeSessionId}.json`);
  }

  readSync(runtimeSessionId) {
    try {
      return JSON.parse(readFileSync(this.path(runtimeSessionId), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async get(runtimeSessionId) {
    return this.readSync(runtimeSessionId);
  }

  /** Merge `patch` into the record and persist it atomically. */
  async update(runtimeSessionId, patch) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const now = new Date(this.clock()).toISOString();
    const record = { runtimeSessionId, createdAt: now, ...this.readSync(runtimeSessionId), ...patch, updatedAt: now };
    const target = this.path(runtimeSessionId);
    const tmp = `${target}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, target);
    return record;
  }
}

export class DynamoLedger {
  /** `doc` is a DynamoDBDocumentClient (or a test double with `send`). */
  constructor({ doc, table, clock = () => Date.now(), commands }) {
    this.doc = doc;
    this.table = table;
    this.clock = clock;
    this.commands = commands;
  }

  async get(runtimeSessionId) {
    checkId(runtimeSessionId);
    const { GetCommand } = this.commands;
    const out = await this.doc.send(new GetCommand({
      TableName: this.table, Key: { runtimeSessionId }, ConsistentRead: true,
    }));
    return out.Item;
  }

  async update(runtimeSessionId, patch) {
    checkId(runtimeSessionId);
    const { UpdateCommand } = this.commands;
    const now = new Date(this.clock()).toISOString();
    const entries = Object.entries({ ...patch, updatedAt: now }).filter(([key]) => key !== 'runtimeSessionId');
    const names = { '#createdAt': 'createdAt' };
    const values = { ':now': now };
    const sets = ['#createdAt = if_not_exists(#createdAt, :now)'];
    entries.forEach(([key, value], i) => {
      names[`#k${i}`] = key;
      values[`:v${i}`] = value;
      sets.push(`#k${i} = :v${i}`);
    });
    const out = await this.doc.send(new UpdateCommand({
      TableName: this.table,
      Key: { runtimeSessionId },
      UpdateExpression: `SET ${sets.join(', ')}`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
      ReturnValues: 'ALL_NEW',
    }));
    return out.Attributes;
  }
}

/** The ledger selected by the environment. */
export async function ledgerFromEnv(env = process.env) {
  if (!env.AGENTCORE_LEDGER_TABLE) return new FileLedger(defaultLedgerDir(env));
  const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
  const lib = await import('@aws-sdk/lib-dynamodb');
  const doc = lib.DynamoDBDocumentClient.from(
    new DynamoDBClient({ region: env.AWS_REGION || env.AWS_DEFAULT_REGION, credentials: refreshingCredentials() }),
    { marshallOptions: { removeUndefinedValues: true } },
  );
  return new DynamoLedger({ doc, table: env.AGENTCORE_LEDGER_TABLE, commands: lib });
}
