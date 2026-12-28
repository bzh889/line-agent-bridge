// echo-agent.mjs as a real process against the Node bridge over HTTP, with a mock LINE API behind it.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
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
const config = { ownerUserId: OWNER, groups: { C_ON: { enabled: true, trigger: 'mention', features: ['chat'], note: '' } } };
const ECHO = fileURLToPath(new URL('../agent/echo-agent.mjs', import.meta.url));

const lineReplies = [];
let lineServer, bridgeServer, BRIDGE;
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
  bridgeServer = await startNodeBridge({ env, config, lineBase: `http://127.0.0.1:${lineServer.address().port}`, opts: { pullWaitMs: 2000 } });
  BRIDGE = `http://127.0.0.1:${bridgeServer.address().port}`;
});
after(() => {
  for (const c of children) c.kill();
  lineServer.close();
  bridgeServer.close();
});

function startEcho(args = [], vars = {}) {
  const { BRIDGE_URL, AGENT_SHARED_SECRET, ...rest } = process.env;
  const child = spawn(process.execPath, [ECHO, ...args], {
    env: { ...rest, BRIDGE_URL: BRIDGE, AGENT_SHARED_SECRET: env.AGENT_SHARED_SECRET, ...vars },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  const out = { stdout: '', stderr: '' };
  child.stdout.on('data', (d) => { out.stdout += d; });
  child.stderr.on('data', (d) => { out.stderr += d; });
  const exited = new Promise((r) => child.on('exit', (code) => r({ code, ...out })));
  return { child, out, exited };
}

async function until(what, cond, ms = 8000) {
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
const message = (id, source, text) => ({
  type: 'message', timestamp: Date.now(), webhookEventId: id, replyToken: `RT-${id}`, source,
  message: { id: `M-${id}`, type: 'text', quoteToken: 'q', text },
});

test('echo-agent replies "echo: <text>" to a message and acks join and leave', async () => {
  const echo = startEcho();
  await until('the agent to connect', () => echo.out.stdout.includes('waiting for LINE messages'));

  await deliver(message('ECHO1', { type: 'user', userId: OWNER }, '測試 123'));
  await until('the owner reply', async () => (await itemStatus('ECHO1')) === 'replied');
  const direct = lineReplies.find((r) => r.replyToken === 'RT-ECHO1');
  assert.equal(direct.messages.length, 1);
  assert.equal(direct.messages[0].type, 'text');
  assert.equal(direct.messages[0].text, 'echo: 測試 123');

  await deliver(message('ECHO2', { type: 'group', groupId: 'C_ON', userId: 'U_MEMBER' }, '小幫手 測試 456'));
  await until('the group reply', async () => (await itemStatus('ECHO2')) === 'replied');
  assert.equal(lineReplies.find((r) => r.replyToken === 'RT-ECHO2').messages[0].text, 'echo: 小幫手 測試 456');

  await deliver({ type: 'join', timestamp: Date.now(), webhookEventId: 'ECHO-JOIN', replyToken: 'RT-JOIN', source: { type: 'group', groupId: 'C_NEW' } });
  await deliver({ type: 'leave', timestamp: Date.now(), webhookEventId: 'ECHO-LEAVE', source: { type: 'group', groupId: 'C_NEW' } });
  await until('the join ack', async () => (await itemStatus('ECHO-JOIN')) === 'acked');
  await until('the leave ack', async () => (await itemStatus('ECHO-LEAVE')) === 'acked');
  assert.ok(!lineReplies.some((r) => r.replyToken === 'RT-JOIN'), 'a join is acked, never replied to');

  assert.ok(!echo.out.stdout.includes('測試'), 'message text stays out of the log');
  assert.equal(echo.out.stderr, '');
  echo.child.kill();
  await echo.exited;
});

test('echo-agent --check exits 0 once the bridge accepts the secret', async () => {
  const r = await startEcho(['--check']).exited;
  assert.equal(r.code, 0);
  assert.match(r.stdout, /connected to http/);
});

test('echo-agent refuses to start without its settings and says which one', async () => {
  const cases = [
    [{ BRIDGE_URL: '' }, /BRIDGE_URL is not set/],
    [{ BRIDGE_URL: 'REPLACE_WITH_YOUR_WORKER_URL' }, /BRIDGE_URL is not set/],
    [{ AGENT_SHARED_SECRET: '' }, /AGENT_SHARED_SECRET is not set/],
    [{ AGENT_SHARED_SECRET: 'REPLACE_WITH_YOUR_SHARED_SECRET' }, /AGENT_SHARED_SECRET is not set/],
    [{ BRIDGE_URL: `${BRIDGE}/webhook` }, /without a path.*\/webhook/],
    [{ BRIDGE_URL: 'ftp://example.invalid' }, /must start with https:\/\//],
  ];
  for (const [vars, expected] of cases) {
    const r = await startEcho(['--check'], vars).exited;
    assert.equal(r.code, 2, JSON.stringify(vars));
    assert.match(r.stderr, expected);
  }
});

test('echo-agent explains a wrong secret and an unreachable bridge, then exits 1', async () => {
  const wrong = await startEcho([], { AGENT_SHARED_SECRET: 'not-the-secret' }).exited;
  assert.equal(wrong.code, 1);
  assert.match(wrong.stderr, /HTTP 401/);
  assert.match(wrong.stderr, /AGENT_SHARED_SECRET does not match/);
  assert.ok(!wrong.stderr.includes('not-the-secret'), 'the secret is never printed');

  const down = await startEcho([], { BRIDGE_URL: 'http://127.0.0.1:9' }).exited;
  assert.equal(down.code, 1);
  assert.match(down.stderr, /Cannot reach the bridge/);
});

test('echo-agent names the missing Worker secrets when the bridge is not configured', async () => {
  const bare = await startNodeBridge({ env: { ...env, LINE_CHANNEL_ACCESS_TOKEN: undefined }, config });
  try {
    const r = await startEcho([], { BRIDGE_URL: `http://127.0.0.1:${bare.address().port}` }).exited;
    assert.equal(r.code, 1);
    assert.match(r.stderr, /bridge not configured: LINE_CHANNEL_ACCESS_TOKEN/);
    assert.match(r.stderr, /wrangler secret put/);
  } finally {
    bare.close();
  }
});
