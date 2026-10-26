#!/usr/bin/env node
// botmux remote-runner provider entrypoint: JSONL commands on stdin, JSONL
// events on stdout, diagnostics on stderr (botmux only counts stderr bytes).
import readline from 'node:readline';
import { AgentCoreClient } from '../src/agentcore-client.mjs';
import { Ledger, defaultLedgerDir } from '../src/ledger.mjs';
import { Runner, loadConfig } from '../src/runner.mjs';

const config = loadConfig();
const runner = new Runner({
  client: new AgentCoreClient({ region: config.region }),
  ledger: new Ledger(defaultLedgerDir()),
  config,
  emit: event => process.stdout.write(`${JSON.stringify(event)}\n`),
  log: line => process.stderr.write(`[agentcore-runner] ${line}\n`),
});

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', line => {
  if (!line.trim()) return;
  let command;
  try {
    command = JSON.parse(line);
  } catch {
    runner.fail(undefined, 'invalid_json', 'invalid JSON command');
    return;
  }
  void runner.handle(command);
});
// botmux closed our stdin: the worker is gone. Remote work keeps running.
input.on('close', () => process.exit(0));
