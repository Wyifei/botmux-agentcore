import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoLedger } from '../src/ledger.mjs';

/** Evaluates the UpdateExpression the ledger builds against an in-memory map. */
class FakeDoc {
  constructor() { this.items = new Map(); }

  async send(command) {
    const input = command.input;
    const key = input.Key.runtimeSessionId;
    if (command instanceof GetCommand) return { Item: this.items.get(key) };
    if (command instanceof UpdateCommand) {
      const item = { runtimeSessionId: key, ...this.items.get(key) };
      for (const clause of input.UpdateExpression.replace(/^SET /, '').split(/, (?=#)/)) {
        const [lhs, rhs] = clause.split(' = ');
        const name = input.ExpressionAttributeNames[lhs];
        const ifNotExists = rhs.match(/^if_not_exists\((#\w+), (:\w+)\)$/);
        item[name] = ifNotExists
          ? (item[input.ExpressionAttributeNames[ifNotExists[1]]] ?? input.ExpressionAttributeValues[ifNotExists[2]])
          : input.ExpressionAttributeValues[rhs];
      }
      this.items.set(key, item);
      return { Attributes: item };
    }
    throw new Error('unexpected command');
  }
}

const commands = { GetCommand, UpdateCommand };

test('DynamoLedger merges patches and keeps the first createdAt', async () => {
  let now = Date.parse('2026-10-26T00:00:00Z');
  const ledger = new DynamoLedger({ doc: new FakeDoc(), table: 't', clock: () => now, commands });
  await ledger.update('bmx-1', { status: 'active', botmuxSessionId: 's1' });
  now += 60_000;
  await ledger.update('bmx-1', { status: 'closed', closedAt: '2026-10-26T00:01:00.000Z' });
  const record = await ledger.get('bmx-1');
  assert.equal(record.status, 'closed');
  assert.equal(record.botmuxSessionId, 's1');
  assert.equal(record.createdAt, '2026-10-26T00:00:00.000Z');
  assert.equal(record.updatedAt, '2026-10-26T00:01:00.000Z');
  assert.equal(await ledger.get('missing'), undefined);
});

test('DynamoLedger rejects ids that are not AgentCore session ids', async () => {
  const ledger = new DynamoLedger({ doc: new FakeDoc(), table: 't', commands });
  await assert.rejects(() => ledger.get('../x'), /unsafe session id/);
});
