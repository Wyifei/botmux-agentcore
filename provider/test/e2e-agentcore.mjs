// Live end-to-end check of the provider binary against a real AgentCore
// runtime, speaking the protocol exactly as botmux's RemoteRunnerBackend does.
// Not part of `npm test` (it provisions an EC2 instance and costs money).
//
//   AGENTCORE_RUNTIME_ARN=... AGENTCORE_CAPACITY_PROVIDER_ID=... AWS_REGION=... \
//     node test/e2e-agentcore.mjs [--keep]
//
// --keep leaves the session running (closed but not deleted) for inspection.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import readline from 'node:readline';

const BOTMUX_SRC = process.env.BOTMUX_SRC ?? resolve(import.meta.dirname, '../../../botmux/src');
const protocol = await import(join(BOTMUX_SRC, 'adapters/backend/remote-runner-protocol.ts'));

const child = spawn(process.execPath, [resolve(import.meta.dirname, '../bin/botmux-agentcore-runner.mjs')], {
  stdio: ['pipe', 'pipe', 'inherit'],
});
const waiters = [];
const seen = [];
readline.createInterface({ input: child.stdout }).on('line', line => {
  const event = protocol.parseRemoteRunnerEventLine(line);
  if (!event) throw new Error(`botmux would reject this line: ${line}`);
  seen.push(event);
  const short = event.type === 'progress' ? JSON.stringify(event.content).slice(0, 120) : '';
  console.log(`← ${event.type}${event.status ? `:${event.status}` : ''} ${short}`);
  for (const w of [...waiters]) if (w.match(event)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(event); }
  // Stand in for the botmux host's side of outbound_message / session_tool.
  if (event.type === 'outbound_message') {
    console.log(`  host ← botmux send: ${JSON.stringify(event.content)} images=${event.images?.length ?? 0}`);
    send('outbound_message_result', { operationId: event.operationId, turnId: event.turnId, generation: event.generation,
      result: { outcome: 'delivered', messageId: 'om_e2e_host' } });
  }
  if (event.type === 'session_tool') {
    console.log(`  host ← session_tool: ${JSON.stringify(event.request)}`);
    send('session_tool_result', { operationId: event.operationId, turnId: event.turnId, generation: event.generation,
      result: { outcome: 'completed', exitCode: 0, stdout: '[e2e] 3 messages: hello / 你好 / 测试\n', stderr: '' } });
  }
});

function send(type, fields = {}) {
  const command = { protocol: 'botmux.remote-runner', version: 1, requestId: `${type}-${randomUUID().slice(0, 8)}`, type, ...fields };
  child.stdin.write(`${JSON.stringify(command)}\n`);
  return command;
}

function waitFor(match, timeoutMs) {
  return new Promise((resolveWait, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), timeoutMs);
    waiters.push({ match, resolve: e => { clearTimeout(timer); resolveWait(e); } });
  });
}

async function request(type, fields, accept, timeoutMs = 30_000) {
  const command = send(type, fields);
  const started = Date.now();
  const event = await waitFor(e => e.requestId === command.requestId && (accept(e) || e.type === 'failure'), timeoutMs);
  console.log(`  ${type} → ${event.type}${event.status ? `:${event.status}` : ''} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  if (event.type === 'failure') throw new Error(`${type} failed: ${event.code} ${event.message}`);
  return event;
}

async function turn(turnId, content) {
  await request('turn', { turnId, content, trustedCaller: { requestUserUnionId: 'on_e2e_user' } }, e => e.type === 'status' && e.status === 'busy');
  const terminal = await waitFor(e => e.turnId === turnId && (e.type === 'final' || e.type === 'failure'), 600_000);
  if (terminal.type === 'failure') throw new Error(`turn failed: ${terminal.code} ${terminal.message}`);
  console.log(`  final: ${process.env.E2E_FULL ? terminal.content : terminal.content.slice(0, 200)}`);
  return terminal;
}

const sessionId = `e2e-${randomUUID()}`;
await request('hello', { sessionId, requiredCapabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status'] }, e => e.type === 'hello');
const ready = await request('start', { sessionId, cwd: '/tmp' }, e => e.type === 'ready', 300_000);
console.log(`  state: gen=${ready.state.generation} ${ready.state.remoteSessionId}`);
if (process.env.E2E_SCENARIO === 'keycheck') {
  // Customer model backend: the turn works, and the agent only sees the placeholder key.
  const final = await turn('turn-1', 'Run `env | grep -i -E "api_key|anthropic|proxy_key|model_backend" | sort` and reply with its exact output, then one sentence.');
  if (!/botmux-model-proxy/.test(final.content)) throw new Error('placeholder key not visible to the agent');
} else if (process.env.E2E_SCENARIO === 'java') {
  // The image's Java toolchain: JDK 8 + Maven, dependencies from Maven Central.
  const final = await turn('turn-1', 'In /mnt/workspace/java-e2e create a minimal Maven project for Java 8 '
    + '(maven.compiler.source/target 1.8) with one class and one passing JUnit 4 test, then run `mvn -q test`. '
    + 'Reply with the outputs of `java -version` and `mvn -v` (first line each) and whether the tests passed.');
  if (!/1\.8/.test(final.content)) throw new Error('JDK 8 not reported');
} else if (process.env.E2E_SCENARIO === 'steer') {
  // Type-ahead through the terminal while the turn runs, as botmux's Web terminal would.
  const generation = ready.state.generation;
  const toolStarted = waitFor(e => e.type === 'progress' && e.content.startsWith('⏺ Bash'), 300_000);
  const running = turn('turn-1', 'Run exactly this one Bash command in the foreground (not in the background): '
    + '`python3 -c "import time; [print(i, flush=True) or time.sleep(5) for i in range(5)]"` '
    + 'then reply with the single word DONE.');
  await toolStarted;
  send('terminal_input', { generation, data: 'Also, after that, add the word ZEBRA to your reply.\r' });
  const final = await running;
  const screens = seen.filter(e => e.type === 'terminal_screen');
  console.log(`  screens: ${screens.length}, last:\n${screens.at(-1)?.snapshot.replace(/\x1b\[[0-9;]*m/g, '').split('\n').filter(Boolean).slice(-8).join('\n')}`);
  if (!/ZEBRA/i.test(final.content)) throw new Error('the typed-ahead instruction did not reach the turn');
} else if (process.env.E2E_SCENARIO === 'persist') {
  // The workspace and the conversation survive a stop: on microVM the VM is
  // gone after StopRuntimeSession and only the session storage remains.
  await turn('turn-1', "Write the word 'heron' into /mnt/workspace/project/persist.txt, then reply with one short sentence.");
  await request('cancel', {}, e => e.type === 'status' && e.status === 'closed', 60_000);
  await new Promise(r => setTimeout(r, 30_000));
  // The latest state botmux would have persisted (it carries the CLI's thread id).
  const latest = seen.filter(e => e.state).at(-1).state;
  const resumed = await request('resume', { sessionId, cwd: '/tmp', state: latest, resumeMode: 'rebuild' }, e => e.type === 'ready', 300_000);
  console.log(`  resumed: gen=${resumed.state.generation}`);
  const second = await turn('turn-2', 'Run `cat /mnt/workspace/project/persist.txt`, and tell me which word you wrote in the previous turn. Answer with the file content and the word.');
  if (!/heron/i.test(second.content)) throw new Error('workspace or conversation did not survive the stop');
} else if (process.env.E2E_SCENARIO === 'tools') {
  await turn('turn-1', 'Run `botmux send "e2e progress from the shim"` and then `botmux history --limit 3`, and report any warnings they print. '
    + 'Then call the registry search tool with the query "skill" and say how many records it found. List the exact names of your MCP tools that contain "registry".');
} else {
  await turn('turn-1', "Create a file named e2e.txt containing the word 'flamingo', then reply with one short sentence.");
  const second = await turn('turn-2', 'Which word did you write into the file? Answer in one word.');
  if (!/flamingo/i.test(second.content)) throw new Error('second turn did not remember the first turn');
  console.log(`  usage: ${JSON.stringify(second.usage?.snapshot.tokens)}`);
  console.log(`  context: ${JSON.stringify(second.usage?.snapshot.context)}`);
  // Claude Code reports its context window; Codex does not (null is the honest answer).
  if (!second.usage?.snapshot.context?.usedTokens) console.log('  (no context usage reported by this agent)');
}
await request('cancel', {}, e => e.type === 'status' && e.status === 'closed', 60_000);
console.log(`OK session=${ready.state.providerState.runtimeSessionId} events=${seen.length}`);
child.stdin.end();
