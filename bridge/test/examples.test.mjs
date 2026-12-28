// The example agents from the README, each as a real process against the Node bridge with a mock LINE API behind it.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { lineSignature } from '../src/core.mjs';
import { startNodeBridge } from '../src/node-server.mjs';

const env = {
  LINE_CHANNEL_SECRET: 'PLACEHOLDER_CHANNEL_SECRET',
  LINE_CHANNEL_ACCESS_TOKEN: 'PLACEHOLDER_ACCESS_TOKEN',
  AGENT_SHARED_SECRET: 'PLACEHOLDER_AGENT_SECRET',
  MOCK_MODE: '1',
};
const OWNER = 'U_OWNER';
const file = (rel) => fileURLToPath(new URL(rel, import.meta.url));
const PYTHON_AGENT = file('../agent/examples/minimal-agent.py');
const CLI_AGENT = file('../agent/examples/cli-agent.sh');
const PICKUP = file('../agent/pickup.mjs');
const has = (cmd, args) => spawnSync(cmd, args, { stdio: 'ignore' }).status === 0;
const noPython = has('python3', ['--version']) ? false : 'python3 is not installed';
const noSh = process.platform !== 'win32' && has('sh', ['-c', 'true']) ? false : 'sh is not available';

const lineReplies = [];
let lineServer, BRIDGE, tmp;
const bridges = [];
const children = [];

before(async () => {
  lineServer = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    if (req.url === '/v2/bot/message/reply') lineReplies.push(JSON.parse(body));
    res.setHeader('Content-Type', 'application/json');
    res.end('{}');
  });
  await new Promise((r) => lineServer.listen(0, '127.0.0.1', r));
  tmp = await mkdtemp(path.join(os.tmpdir(), 'bridge-examples-'));
});
after(() => {
  for (const c of children) c.kill();
  lineServer.close();
  for (const b of bridges) b.close();
});

// A bridge for each test: a killed agent leaves its last pull open, and that pull would lease the next test's item.
async function freshBridge() {
  const server = await startNodeBridge({ env, config: { ownerUserId: OWNER, groups: {} }, lineBase: `http://127.0.0.1:${lineServer.address().port}`, opts: { pullWaitMs: 2000 } });
  bridges.push(server);
  BRIDGE = `http://127.0.0.1:${server.address().port}`;
}

function start(cmd, args, vars = {}) {
  const child = spawn(cmd, args, {
    env: { ...process.env, BRIDGE_URL: BRIDGE, AGENT_SHARED_SECRET: env.AGENT_SHARED_SECRET, ...vars },
    stdio: 'ignore',
  });
  children.push(child);
  return child;
}

async function until(what, cond, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await cond();
    if (v) return v;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function deliver(event) {
  const body = JSON.stringify({ destination: 'U_BOT', events: [event] });
  const res = await fetch(`${BRIDGE}/webhook`, { method: 'POST', headers: { 'X-Line-Signature': await lineSignature(env.LINE_CHANNEL_SECRET, body) }, body });
  assert.equal(res.status, 200);
}
async function itemStatus(id) {
  const res = await fetch(`${BRIDGE}/agent/items/${id}`, { headers: { Authorization: `Bearer ${env.AGENT_SHARED_SECRET}` } });
  return res.status === 200 ? (await res.json()).item.status : null;
}
const message = (id, text) => ({
  type: 'message', timestamp: Date.now(), webhookEventId: id, replyToken: `RT-${id}`, source: { type: 'user', userId: OWNER },
  message: { id: `M-${id}`, type: 'text', quoteToken: 'q', text },
});
const join = (id) => ({ type: 'join', timestamp: Date.now(), webhookEventId: id, replyToken: `RT-${id}`, source: { type: 'group', groupId: `C_${id}` } });
const replyText = (id) => lineReplies.find((r) => r.replyToken === `RT-${id}`)?.messages[0].text;

test('minimal-agent.py replies with what ask_model() returns and acks a join', { skip: noPython }, async () => {
  await freshBridge();
  const agent = start('python3', [PYTHON_AGENT]);
  await deliver(message('PY1', '測試 python'));
  await until('the reply', async () => (await itemStatus('PY1')) === 'replied');
  assert.equal(replyText('PY1'), '(model placeholder) 測試 python');

  await deliver(join('PYJOIN'));
  await until('the join ack', async () => (await itemStatus('PYJOIN')) === 'acked');
  agent.kill();
});

test('cli-agent.sh under pickup.mjs replies with the output of ANSWER_CMD and acks a join', { skip: noSh }, async () => {
  await freshBridge();
  const agent = start(process.execPath, [PICKUP], {
    AGENT_WAKE_CMD: `sh '${CLI_AGENT}'`,
    ANSWER_CMD: 'sed "s/^/cli: /"',
    PULL_WAIT_MS: '2000',
    PICKUP_LOG: path.join(tmp, 'pickup.log.jsonl'),
  });
  await deliver(message('SH1', `it's "quoted" $HOME 測試`));
  await until('the reply', async () => (await itemStatus('SH1')) === 'replied');
  assert.equal(replyText('SH1'), `cli: it's "quoted" $HOME 測試`);

  await deliver(join('SHJOIN'));
  await until('the join ack', async () => (await itemStatus('SHJOIN')) === 'acked');
  agent.kill();
});

test('the README shows both example agents exactly as shipped', async () => {
  const readme = await readFile(file('../../README.md'), 'utf8');
  for (const example of [PYTHON_AGENT, CLI_AGENT]) {
    const source = (await readFile(example, 'utf8')).trim();
    assert.ok(readme.includes(source), `README.md is out of date with ${path.basename(example)}`);
  }
});
