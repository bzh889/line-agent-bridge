// Full chain against a mock LINE API:
// webhook -> signature -> filter -> queue -> agent pull -> reply payload to LINE.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { lineSignature, createBridge } from '../src/core.mjs';
import { startNodeBridge } from '../src/node-server.mjs';

const env = {
  LINE_CHANNEL_SECRET: 'PLACEHOLDER_CHANNEL_SECRET',
  LINE_CHANNEL_ACCESS_TOKEN: 'PLACEHOLDER_ACCESS_TOKEN',
  AGENT_SHARED_SECRET: 'PLACEHOLDER_AGENT_SECRET',
  MOCK_MODE: '1',
};
const OWNER = 'U_OWNER';
const config = {
  ownerUserId: OWNER,
  groups: {
    C_ENABLED: { enabled: true, trigger: 'mention', features: ['chat'], note: '' },
    C_DISABLED: { enabled: false, trigger: 'mention', features: ['chat'], note: '' },
  },
};

const lineCalls = [];
let lineServer, bridgeServer, BRIDGE;
let seq = 0;

before(async () => {
  lineServer = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const call = { method: req.method, path: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null };
    lineCalls.push(call);
    res.setHeader('Content-Type', 'application/json');
    if (req.url.endsWith('/members/count')) return res.end(JSON.stringify({ count: 5 }));
    if (req.url === '/v2/bot/message/reply' && call.body.replyToken.startsWith('EXPIRED')) {
      res.statusCode = 400;
      return res.end(JSON.stringify({ message: 'Invalid reply token' }));
    }
    res.end('{}');
  });
  await new Promise((r) => lineServer.listen(0, '127.0.0.1', r));
  bridgeServer = await startNodeBridge({
    env, config, lineBase: `http://127.0.0.1:${lineServer.address().port}`,
    opts: { leaseMs: 300, pullWaitMs: 2000, pushMonthlyLimit: 12 },
  });
  BRIDGE = `http://127.0.0.1:${bridgeServer.address().port}`;
});
after(() => { lineServer.close(); bridgeServer.close(); });

// ---- helpers -------------------------------------------------------------

function textEvent({ source, text = 'hi', mentionSelf = false, mentionOther = false, ageMs = 0, id, replyToken, quoteToken = 'q' }) {
  const mentionees = [];
  if (mentionSelf) mentionees.push({ index: 0, length: 7, type: 'user', userId: 'U_BOT', isSelf: true });
  if (mentionOther) mentionees.push({ index: 0, length: 5, type: 'user', userId: 'U_BOB', isSelf: false });
  return {
    type: 'message', mode: 'active', timestamp: Date.now() - ageMs, source,
    webhookEventId: id ?? `EV${++seq}`, deliveryContext: { isRedelivery: false },
    replyToken: replyToken ?? `RT${seq}`,
    message: { id: `M${seq}`, type: 'text', quoteToken, text, ...(mentionees.length ? { mention: { mentionees } } : {}) },
  };
}
const group = (groupId, userId = 'U_MEMBER') => ({ type: 'group', groupId, userId });
const user = (userId) => ({ type: 'user', userId });

async function deliver(events, { signature } = {}) {
  const body = JSON.stringify({ destination: 'U_BOT', events });
  const sig = signature ?? (await lineSignature(env.LINE_CHANNEL_SECRET, body));
  const res = await fetch(`${BRIDGE}/webhook`, { method: 'POST', headers: { 'X-Line-Signature': sig, 'Content-Type': 'application/json' }, body });
  return { status: res.status, body: await res.json() };
}
const agentHeaders = { Authorization: `Bearer ${env.AGENT_SHARED_SECRET}`, 'Content-Type': 'application/json' };
async function agent(method, path, body, headers = agentHeaders) {
  const res = await fetch(`${BRIDGE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
}
const pull = (wait = 0) => agent('GET', `/agent/pull?wait=${wait}`);
async function drain() { for (const it of (await pull()).body.items) await agent('POST', '/agent/ack', { id: it.id }); }

// ---- signature -----------------------------------------------------------

test('webhook with wrong signature is rejected 401 and queues nothing', async () => {
  const r = await deliver([textEvent({ source: group('C_ENABLED'), mentionSelf: true })], { signature: 'AAAA' });
  assert.equal(r.status, 401);
  assert.equal((await pull()).body.items.length, 0);
});

test('webhook with missing signature is rejected 401', async () => {
  const body = JSON.stringify({ events: [] });
  const res = await fetch(`${BRIDGE}/webhook`, { method: 'POST', body });
  assert.equal(res.status, 401);
});

// ---- filtering -----------------------------------------------------------

test('enabled group + @Helper is queued', async () => {
  const r = await deliver([textEvent({ source: group('C_ENABLED'), text: '@Helper 明天天氣', mentionSelf: true })]);
  assert.equal(r.status, 200);
  assert.equal(r.body.outcome[0].queued, true);
  const items = (await pull()).body.items;
  assert.equal(items.length, 1);
  assert.equal(items[0].text, '@Helper 明天天氣');
  assert.equal(items[0].source.groupId, 'C_ENABLED');
  await agent('POST', '/agent/ack', { id: items[0].id });
});

const blocked = [
  ['enabled group without any mention', () => textEvent({ source: group('C_ENABLED'), text: '大家好' }), 'not addressed to the bot'],
  ['enabled group mentioning someone else', () => textEvent({ source: group('C_ENABLED'), text: '@Bob hi', mentionOther: true }), 'not addressed to the bot'],
  ['disabled group + @Helper', () => textEvent({ source: group('C_DISABLED'), mentionSelf: true }), 'group disabled'],
  ['unknown group + @Helper', () => textEvent({ source: group('C_UNKNOWN'), mentionSelf: true }), 'unknown group'],
  ['stranger 1:1', () => textEvent({ source: user('U_STRANGER'), text: '幫我轉帳' }), '1:1 from non-owner'],
  ['image message in enabled group', () => ({ ...textEvent({ source: group('C_ENABLED') }), message: { id: 'img', type: 'image' } }), 'message type image not handled'],
];
for (const [name, make, reason] of blocked) {
  test(`blocked: ${name}`, async () => {
    const r = await deliver([make()]);
    assert.equal(r.status, 200, 'LINE still gets 200');
    assert.equal(r.body.outcome[0].dropped, reason);
    assert.equal((await pull()).body.items.length, 0, 'nothing reaches the agent');
  });
}

test('owner 1:1 is queued and triggers the loading indicator', async () => {
  const before = lineCalls.length;
  const r = await deliver([textEvent({ source: user(OWNER), text: '提醒我八點開會' })]);
  assert.equal(r.body.outcome[0].queued, true);
  await new Promise((res) => setTimeout(res, 50));
  const loading = lineCalls.slice(before).find((c) => c.path === '/v2/bot/chat/loading/start');
  assert.deepEqual(loading.body, { chatId: OWNER, loadingSeconds: 60 });
  await drain();
});

test('LINE redelivery of the same webhookEventId is queued once', async () => {
  const ev = textEvent({ source: group('C_ENABLED'), mentionSelf: true, id: 'EV_DUP' });
  await deliver([ev]);
  const again = await deliver([{ ...ev, deliveryContext: { isRedelivery: true } }]);
  assert.equal(again.body.outcome[0].queued, false);
  assert.equal((await pull()).body.items.length, 1);
  await agent('POST', '/agent/ack', { id: 'EV_DUP' });
});

// ---- join flow + multi-group config ---------------------------------------

test('join registers the group enabled; messages are queued at once and the agent can still tune it', async () => {
  const join = { type: 'join', mode: 'active', timestamp: Date.now(), source: { type: 'group', groupId: 'C_NEW' }, webhookEventId: 'EV_JOIN', replyToken: 'RT_JOIN', deliveryContext: { isRedelivery: false } };
  await deliver([join]);
  const groups = (await agent('GET', '/agent/groups')).body;
  assert.equal(groups.C_NEW.enabled, true);
  const items = (await pull()).body.items;
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'join', 'the agent is told about the join');
  await agent('POST', '/agent/ack', { id: 'EV_JOIN' });

  const before = await deliver([textEvent({ source: group('C_NEW'), mentionSelf: true })]);
  assert.equal(before.body.outcome[0].queued, true);
  await agent('POST', '/agent/ack', { id: (await pull()).body.items[0].id });

  const put = await agent('PUT', '/agent/groups/C_NEW', { enabled: true, trigger: 'mention', features: ['query'], note: '範例群組', evil: 1 });
  assert.deepEqual(put.body.group, { enabled: true, trigger: 'mention', features: ['query'], note: '範例群組' });

  const afterEnable = await deliver([textEvent({ source: group('C_NEW'), mentionSelf: true })]);
  assert.equal(afterEnable.body.outcome[0].queued, true);
  const queued = (await pull()).body.items[0];
  assert.deepEqual(queued.group.features, ['query'], 'item carries the group feature scope');
  await agent('POST', '/agent/ack', { id: queued.id });
});

test('group with trigger "all" queues messages without a mention', async () => {
  await agent('PUT', '/agent/groups/C_ALL', { enabled: true, trigger: 'all' });
  const r = await deliver([textEvent({ source: group('C_ALL'), text: '沒有 @' })]);
  assert.equal(r.body.outcome[0].queued, true);
  await drain();
});

// ---- agent endpoints auth ---------------------------------------------------

for (const [name, headers] of [['no secret', {}], ['wrong secret', { Authorization: 'Bearer nope' }]]) {
  test(`agent endpoints reject ${name}`, async () => {
    for (const [m, p] of [['GET', '/agent/pull?wait=0'], ['POST', '/agent/reply'], ['POST', '/agent/ack'], ['GET', '/agent/groups'], ['PUT', '/agent/groups/C_X'], ['GET', '/agent/quota']]) {
      const r = await agent(m, p, m === 'GET' ? undefined : {}, headers);
      assert.equal(r.status, 401, `${m} ${p}`);
    }
  });
}

// ---- reply path ------------------------------------------------------------

test('reply inside the window calls LINE reply with the replyToken and counts it', async () => {
  await deliver([textEvent({ source: group('C_ENABLED'), mentionSelf: true, id: 'EV_R', replyToken: 'RT_FRESH' })]);
  const [item] = (await pull()).body.items;
  const before = lineCalls.length;
  const r = await agent('POST', '/agent/reply', { id: item.id, messages: [{ type: 'text', text: '明天晴' }] });
  assert.equal(r.status, 200);
  assert.equal(r.body.result.via, 'reply');
  const call = lineCalls.slice(before).find((c) => c.path === '/v2/bot/message/reply');
  assert.deepEqual(call.body, { replyToken: 'RT_FRESH', messages: [{ type: 'text', text: '明天晴', quoteToken: 'q' }] });
  assert.equal(call.auth, 'Bearer PLACEHOLDER_ACCESS_TOKEN');
  assert.equal(r.body.quota.reply, 1);
  assert.equal(r.body.quota.pushPoints, 0);

  const again = await agent('POST', '/agent/reply', { id: item.id, messages: [{ type: 'text', text: 'x' }] });
  assert.equal(again.status, 409, 'single answer per item');
});

test('expired window without allowPush: no LINE call, 502, item stays open', async () => {
  await deliver([textEvent({ source: group('C_ENABLED'), mentionSelf: true, id: 'EV_OLD', ageMs: 70_000 })]);
  await pull();
  const before = lineCalls.length;
  const r = await agent('POST', '/agent/reply', { id: 'EV_OLD', messages: [{ type: 'text', text: 'late' }] });
  assert.equal(r.status, 502);
  assert.equal(r.body.result.via, 'reply-expired');
  assert.equal(lineCalls.length, before);
});

test('expired window with allowPush: push to group costs member count', async () => {
  const before = lineCalls.length;
  const r = await agent('POST', '/agent/reply', { id: 'EV_OLD', allowPush: true, messages: [{ type: 'text', text: 'late' }] });
  assert.equal(r.status, 200);
  assert.equal(r.body.result.via, 'push');
  assert.equal(r.body.result.cost, 5);
  assert.equal(r.body.quota.pushPoints, 5);
  const push = lineCalls.slice(before).find((c) => c.path === '/v2/bot/message/push');
  assert.equal(push.body.to, 'C_ENABLED');
});

test('LINE rejecting the token falls back to push when allowed', async () => {
  await deliver([textEvent({ source: group('C_ENABLED'), mentionSelf: true, id: 'EV_BADTOK', replyToken: 'EXPIRED_x' })]);
  await pull();
  const r = await agent('POST', '/agent/reply', { id: 'EV_BADTOK', allowPush: true, messages: [{ type: 'text', text: 'y' }] });
  assert.equal(r.body.result.via, 'push');
  assert.equal(r.body.quota.pushPoints, 10);
});

test('push that would exceed the monthly limit is refused', async () => {
  await deliver([textEvent({ source: group('C_ENABLED'), mentionSelf: true, id: 'EV_OVER', ageMs: 70_000 })]);
  await pull();
  const before = lineCalls.filter((c) => c.path === '/v2/bot/message/push').length;
  const r = await agent('POST', '/agent/reply', { id: 'EV_OVER', allowPush: true, messages: [{ type: 'text', text: 'z' }] });
  assert.equal(r.status, 502);
  assert.match(r.body.result.push, /would exceed 12/);
  assert.equal(lineCalls.filter((c) => c.path === '/v2/bot/message/push').length, before);
  await agent('POST', '/agent/ack', { id: 'EV_OVER' });
});

test('agent cannot answer a join event (no posting into an unapproved group)', async () => {
  const join = { type: 'join', timestamp: Date.now(), source: { type: 'group', groupId: 'C_NEW2' }, webhookEventId: 'EV_JOIN2', replyToken: 'RT_JOIN2' };
  await deliver([join]);
  await pull();
  const before = lineCalls.length;
  const r = await agent('POST', '/agent/reply', { id: 'EV_JOIN2', allowPush: true, messages: [{ type: 'text', text: 'hi' }] });
  assert.equal(r.status, 403);
  assert.equal(lineCalls.length, before);
  await agent('POST', '/agent/ack', { id: 'EV_JOIN2' });
});

test('a group disabled after queueing cannot be answered', async () => {
  await agent('PUT', '/agent/groups/C_FLIP', { enabled: true });
  await deliver([textEvent({ source: group('C_FLIP'), mentionSelf: true, id: 'EV_FLIP' })]);
  await pull();
  await agent('PUT', '/agent/groups/C_FLIP', { enabled: false });
  const r = await agent('POST', '/agent/reply', { id: 'EV_FLIP', messages: [{ type: 'text', text: 'x' }] });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'group not enabled');
  await agent('POST', '/agent/ack', { id: 'EV_FLIP' });
});

test('malformed JSON from the agent gets 400 and the bridge stays up', async () => {
  const res = await fetch(`${BRIDGE}/agent/ack`, { method: 'POST', headers: agentHeaders, body: 'x' });
  assert.equal(res.status, 400);
  assert.equal((await agent('GET', '/agent/quota')).status, 200);
});

test('bridge refuses to serve when a secret is missing or a placeholder outside mock mode', async () => {
  const store = { getConfig: async () => config };
  const req = () => new Request('http://x/agent/groups', { headers: { Authorization: 'Bearer undefined' } });
  const missing = createBridge({ store, env: { LINE_CHANNEL_SECRET: 's', LINE_CHANNEL_ACCESS_TOKEN: 't' }, line: {} });
  assert.equal((await missing.fetch(req())).status, 500);
  const placeholder = createBridge({ store, env: { ...env, MOCK_MODE: undefined }, line: {} });
  assert.equal((await placeholder.fetch(req())).status, 500);
});

// ---- queue semantics -------------------------------------------------------

test('an unacknowledged lease is redelivered after leaseMs', async () => {
  await deliver([textEvent({ source: group('C_ENABLED'), mentionSelf: true, id: 'EV_LEASE' })]);
  assert.equal((await pull()).body.items[0].id, 'EV_LEASE');
  assert.equal((await pull()).body.items.length, 0, 'hidden while leased');
  await new Promise((r) => setTimeout(r, 350));
  assert.equal((await pull()).body.items[0].id, 'EV_LEASE', 'back after lease expiry');
  await agent('POST', '/agent/ack', { id: 'EV_LEASE' });
});

test('a waiting long-poll returns as soon as an event is queued', async () => {
  const pending = pull(2000);
  await new Promise((r) => setTimeout(r, 100));
  const t0 = Date.now();
  await deliver([textEvent({ source: group('C_ENABLED'), mentionSelf: true, id: 'EV_LP' })]);
  const r = await pending;
  const dt = Date.now() - t0;
  assert.equal(r.body.items[0].id, 'EV_LP');
  assert.ok(dt < 200, `long-poll returned ${dt}ms after webhook`);
  await agent('POST', '/agent/ack', { id: 'EV_LP' });
});
