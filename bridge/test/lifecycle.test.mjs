// Item lifecycle: GET /agent/items/:id, the 120 s deadline, item-bound push, ageMs.
// Every scenario runs against the memory store and the Durable Object store (fake storage).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { lineSignature, createBridge, itemView, withQuote } from '../src/core.mjs';
import { memoryStore } from '../src/store-memory.mjs';
import { durableStore } from '../src/store-durable.mjs';
import { fakeStorage } from './fake-storage.mjs';

const env = {
  LINE_CHANNEL_SECRET: 'PLACEHOLDER_CHANNEL_SECRET',
  LINE_CHANNEL_ACCESS_TOKEN: 'PLACEHOLDER_ACCESS_TOKEN',
  AGENT_SHARED_SECRET: 'PLACEHOLDER_AGENT_SECRET',
  MOCK_MODE: '1',
};
const OWNER = 'U_OWNER';
const T0 = Date.parse('2026-12-25T10:00:00Z');
const SEC = 1000;
const DAY = 86_400_000;
const grp = (enabled) => ({ enabled, trigger: 'mention', features: ['chat'], note: '' });
const baseConfig = () => ({ ownerUserId: OWNER, groups: { C_ON: grp(true), C_TWO: grp(true) } });

const stores = {
  memory: (config) => memoryStore(config),
  durable: (config) => durableStore(fakeStorage(), { initialConfig: () => structuredClone(config) }),
};

let seq = 0;
const msg = ({ source = { type: 'group', groupId: 'C_ON', userId: 'U_M' }, text = '小幫手 hi', id, ts = T0, quoteToken } = {}) => {
  const n = ++seq;
  return {
    type: 'message', timestamp: ts, source, webhookEventId: id ?? `EV${n}`, replyToken: `RT${n}`,
    message: { id: `M${n}`, type: 'text', text, ...(quoteToken ? { quoteToken } : {}) },
  };
};
const joinEv = (groupId = 'C_NEW') => ({
  type: 'join', timestamp: T0, source: { type: 'group', groupId }, webhookEventId: `JN${++seq}`, replyToken: `RTJ${seq}`,
});
const text = (t) => ({ type: 'text', text: t });

function setup(makeStore, { wrap = (x) => x, reply } = {}) {
  let t = T0;
  const calls = []; // every LINE reply/push
  const line = {
    reply: async (token, messages) => { calls.push({ kind: 'reply', token, messages }); return reply ? reply() : { status: 200, body: {} }; },
    push: async (to, messages) => { calls.push({ kind: 'push', to, messages }); return { status: 200, body: {} }; },
    memberCount: async () => ({ status: 200, body: { count: 3 } }),
    loading: async () => ({ status: 200 }),
  };
  const bridge = createBridge({ store: wrap(makeStore(baseConfig())), env, line, now: () => t });
  const call = async (method, path, body, auth = true) => {
    const headers = { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${env.AGENT_SHARED_SECRET}` } : {}) };
    const res = await bridge.fetch(new Request(`http://x${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined }));
    return { status: res.status, body: await res.json() };
  };
  return {
    calls, call,
    now: () => t,
    advance: (ms) => { t += ms; },
    deliver: async (...events) => {
      const body = JSON.stringify({ events });
      const sig = await lineSignature(env.LINE_CHANNEL_SECRET, body);
      const res = await bridge.fetch(new Request('http://x/webhook', { method: 'POST', headers: { 'X-Line-Signature': sig }, body }));
      return (await res.json()).outcome;
    },
    pull: async () => (await call('GET', '/agent/pull?wait=0')).body.items,
    get: async (id) => call('GET', `/agent/items/${id}`),
    reply: (id, extra = {}) => call('POST', '/agent/reply', { id, messages: [text('a')], ...extra }),
    ack: (id) => call('POST', '/agent/ack', { id }),
    push: (id, to = { groupId: 'C_ON' }) => call('POST', '/agent/push', { ...to, ...(id ? { id } : {}), messages: [text('p')] }),
  };
}

// Webhook-time clock is T0, so lineTimestamp (T0) is "now" for the reply window.
async function queued(s, ev = msg()) {
  await s.deliver(ev);
  return ev.webhookEventId;
}

for (const [name, mk] of Object.entries(stores)) {
  const t = (title, fn) => test(`${name}: ${title}`, () => fn(mk));

  t('GET walks queued -> leased -> replied', async (mk) => {
    const s = setup(mk);
    const id = await queued(s);
    let g = await s.get(id);
    assert.deepEqual(g.body.item, {
      id, kind: 'message', status: 'queued', via: null, createdAt: T0, deadline: T0 + 120 * SEC,
      completedAt: null, leaseUntil: null, result: null,
    });
    await s.pull();
    g = await s.get(id);
    assert.equal(g.body.item.status, 'leased');
    assert.equal(g.body.item.leaseUntil, T0 + 40 * SEC);
    s.advance(3 * SEC);
    assert.equal((await s.reply(id)).status, 200);
    g = await s.get(id);
    assert.equal(g.body.item.status, 'replied');
    assert.equal(g.body.item.via, 'reply');
    assert.equal(g.body.item.createdAt, T0);
    assert.equal(g.body.item.completedAt, T0 + 3 * SEC);
    assert.equal(g.body.item.leaseUntil, null);
    assert.deepEqual(g.body.item.result, { via: 'reply', status: 200 });
  });

  t('GET never exposes text, replyToken, quoteToken, source or context', async (mk) => {
    const s = setup(mk);
    const id = await queued(s, msg({ quoteToken: 'QT_SECRET' }));
    const { item } = (await s.get(id)).body;
    for (const k of ['text', 'replyToken', 'quoteToken', 'source', 'context', 'group']) assert.ok(!(k in item), k);
    assert.ok(!JSON.stringify(item).includes('QT_SECRET'));
  });

  t('reply quotes the original message on the reply token and on the allowPush fallback', async (mk) => {
    const s = setup(mk);
    const a = await queued(s, msg({ quoteToken: 'QT_A' }));
    assert.equal((await s.reply(a)).status, 200);
    assert.deepEqual(s.calls[0].messages, [{ type: 'text', text: 'a', quoteToken: 'QT_A' }]);

    const b = await queued(s, msg({ quoteToken: 'QT_B' }));
    s.advance(60 * SEC);
    assert.equal((await s.reply(b, { allowPush: true })).status, 200);
    assert.equal(s.calls[1].kind, 'push');
    assert.deepEqual(s.calls[1].messages, [{ type: 'text', text: 'a', quoteToken: 'QT_B' }]);
  });

  t('push with id quotes that item; push without id does not', async (mk) => {
    const s = setup(mk);
    const a = await queued(s, msg({ quoteToken: 'QT_A' }));
    assert.equal((await s.push(a)).status, 200);
    assert.deepEqual(s.calls[0].messages, [{ type: 'text', text: 'p', quoteToken: 'QT_A' }]);
    assert.equal((await s.push(null)).status, 200);
    assert.deepEqual(s.calls[1].messages, [{ type: 'text', text: 'p' }]);
  });

  t('an item without quoteToken sends no quoteToken key on reply or push', async (mk) => {
    const s = setup(mk);
    const a = await queued(s);
    assert.equal((await s.reply(a)).status, 200);
    const b = await queued(s);
    assert.equal((await s.push(b)).status, 200);
    assert.deepEqual(s.calls.map((c) => c.messages), [[{ type: 'text', text: 'a' }], [{ type: 'text', text: 'p' }]]);
    for (const c of s.calls) assert.ok(!('quoteToken' in c.messages[0]));
  });

  t('pushed via reply+allowPush after the reply window, and via item-bound push', async (mk) => {
    const s = setup(mk);
    const a = await queued(s);
    s.advance(60 * SEC);
    const r = await s.reply(a, { allowPush: true });
    assert.equal(r.status, 200);
    const ga = (await s.get(a)).body.item;
    assert.equal([ga.status, ga.via, ga.completedAt].join(), ['pushed', 'push', T0 + 60 * SEC].join());

    const b = await queued(s, msg({ ts: T0 + 60 * SEC }));
    const p = await s.push(b);
    assert.equal(p.status, 200);
    const gb = (await s.get(b)).body.item;
    assert.equal(gb.status, 'pushed');
    assert.equal(gb.via, 'push');
    assert.equal(gb.result.cost, 3);
    assert.deepEqual(s.calls.map((c) => c.kind), ['push', 'push']);
  });

  t('acked, unknown id 404, no bearer 401', async (mk) => {
    const s = setup(mk);
    const id = await queued(s);
    assert.equal((await s.ack(id)).status, 200);
    const g = (await s.get(id)).body.item;
    assert.equal(g.status, 'acked');
    assert.equal(g.via, null);
    const u = await s.call('GET', '/agent/items/nope');
    assert.equal(u.status, 404);
    assert.deepEqual(u.body, { error: 'unknown item' });
    assert.equal((await s.call('GET', `/agent/items/${id}`, undefined, false)).status, 401);
  });

  t('a lapsed lease reports queued', async (mk) => {
    const s = setup(mk);
    const id = await queued(s);
    await s.pull();
    s.advance(41 * SEC);
    const g = (await s.get(id)).body.item;
    assert.equal(g.status, 'queued');
    assert.equal(g.leaseUntil, null);
  });

  t('a done record is still returned after 8 days', async (mk) => {
    const s = setup(mk);
    const id = await queued(s);
    await s.reply(id);
    s.advance(8 * DAY);
    const g = await s.get(id);
    assert.equal(g.status, 200);
    assert.equal(g.body.item.status, 'replied');
    assert.equal(g.body.item.completedAt, T0);
  });

  t('deadline: accepted at 119.999 s; at 120 s every answer is refused with zero LINE calls', async (mk) => {
    const s = setup(mk);
    const early = await queued(s);
    s.advance(120 * SEC - 1);
    assert.equal((await s.reply(early, { allowPush: true })).status, 200);
    assert.equal(s.calls.length, 1);

    s.calls.length = 0;
    const late = await queued(s, msg({ ts: s.now() }));
    s.advance(120 * SEC);
    const r = await s.reply(late);
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'item expired');
    assert.deepEqual(r.body.result, { via: 'expired' });
    assert.equal((await s.ack(late)).status, 409);
    assert.equal((await s.reply(late, { allowPush: true })).status, 409);
    const p = await s.push(late);
    assert.equal(p.status, 409);
    assert.equal(p.body.error, 'item expired');
    assert.equal(s.calls.length, 0);
    const g = (await s.get(late)).body.item;
    assert.equal(g.status, 'expired');
    assert.equal(g.via, null);
    assert.equal(g.completedAt, s.now());
    assert.deepEqual(g.result, { via: 'expired' });
  });

  t('expiry by GET alone, with no pull and no LINE call', async (mk) => {
    const s = setup(mk);
    const id = await queued(s);
    s.advance(121 * SEC);
    assert.equal((await s.get(id)).body.item.status, 'expired');
    assert.equal(s.calls.length, 0);
    assert.deepEqual(await s.pull(), []);
  });

  t('expiry by reply alone', async (mk) => {
    const s = setup(mk);
    const id = await queued(s);
    s.advance(125 * SEC);
    assert.equal((await s.reply(id)).status, 409);
    assert.equal((await s.get(id)).body.item.status, 'expired');
  });

  t('the pull sweep expires overdue items and never leases them', async (mk) => {
    const s = setup(mk);
    const old = await queued(s);
    await s.pull(); // leased, never answered
    s.advance(100 * SEC);
    const fresh = await queued(s, msg({ ts: s.now() }));
    s.advance(25 * SEC); // old is 125 s old, fresh 25 s
    const items = await s.pull();
    assert.deepEqual(items.map((i) => i.id), [fresh]);
    assert.equal((await s.get(old)).body.item.status, 'expired');
    assert.equal(s.calls.length, 0);
  });

  t('a lapsed lease picked up after a long wait past the deadline is dropped, not returned', async (mk) => {
    // lease() is wrapped so the clock moves past the deadline between the sweep and the lease.
    let jump = 0;
    let s;
    const wrap = (store) => ({ ...store, lease: async (...a) => { s.advance(jump); jump = 0; return store.lease(...a); } });
    s = setup(mk, { wrap });
    const id = await queued(s);
    await s.pull();
    s.advance(100 * SEC); // lease lapsed (40 s), not yet overdue
    jump = 25 * SEC;
    assert.deepEqual(await s.pull(), []);
    assert.equal((await s.get(id)).body.item.status, 'expired');
  });

  t('a reply in flight when the deadline passes ends as replied, with one LINE call', async (mk) => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const s = setup(mk, { reply: () => gate.then(() => ({ status: 200, body: {} })) });
    const id = await queued(s);
    s.advance(49 * SEC); // inside the reply window; the send itself then hangs past the deadline
    const inflight = s.reply(id);
    while (s.calls.length === 0) await new Promise((r) => setImmediate(r)); // wait for the send to start
    s.advance(76 * SEC); // 125 s after arrival: past the deadline
    assert.deepEqual(await s.pull(), []); // sweep skips the in-flight item; it is not handed out either
    assert.equal((await s.get(id)).body.item.status, 'leased'); // not expired while the send runs
    release();
    assert.equal((await inflight).status, 200);
    const g = (await s.get(id)).body.item;
    assert.equal(g.status, 'replied');
    assert.equal(g.completedAt, T0 + 125 * SEC);
    assert.equal(s.calls.length, 1);
  });

  t('a join item never expires', async (mk) => {
    const s = setup(mk);
    await s.deliver(joinEv());
    s.advance(DAY);
    const [it] = await s.pull();
    assert.equal(it.kind, 'join');
    assert.equal(it.deadline, null);
    assert.equal((await s.get(it.id)).body.item.status, 'leased');
  });

  t('legacy item without a deadline never expires', async (mk) => {
    const store = mk(baseConfig());
    const s = setup(() => store);
    await store.enqueue({ id: 'OLD', kind: 'message', source: { type: 'group', groupId: 'C_ON', userId: 'U' }, text: 'x', replyToken: 'R', lineTimestamp: T0, receivedAt: T0 });
    s.advance(DAY);
    assert.equal((await s.get('OLD')).body.item.status, 'queued');
  });

  t('item-bound push to the wrong destination is 400; plain push is unchanged', async (mk) => {
    const s = setup(mk);
    const id = await queued(s);
    assert.equal((await s.push(id, { groupId: 'C_TWO' })).status, 400);
    assert.equal((await s.push(id, { userId: OWNER })).status, 400);
    assert.equal(s.calls.length, 0);
    assert.equal((await s.get(id)).body.item.status, 'queued');
    const plain = await s.push(undefined, { groupId: 'C_TWO' });
    assert.equal(plain.status, 200);
    assert.equal(plain.body.result.via, 'push');
    assert.equal((await s.push('nope')).status, 404);
    assert.equal((await s.push(id)).status, 200);
    assert.equal((await s.push(id)).status, 409); // already answered
    assert.equal((await s.push(id)).body.error, 'already answered');
  });

  t('item-bound push refuses a join item', async (mk) => {
    const s = setup(mk);
    await s.deliver(joinEv('C_ON'));
    const [it] = await s.pull();
    assert.equal((await s.push(it.id, { groupId: 'C_ON' })).status, 403);
  });

  t('busy lock: busy inside 90 s, queued after; the 120 s expiry does not change that', async (mk) => {
    const s = setup(mk);
    const first = await queued(s);
    s.advance(60 * SEC);
    const busy = await s.deliver(msg({ ts: s.now() }));
    assert.equal(busy[0].busy, true);
    s.advance(31 * SEC); // 91 s after the first: outside busyWindowMs, first still not expired
    const next = msg({ ts: s.now() });
    assert.equal((await s.deliver(next))[0].queued, true);
    assert.equal((await s.get(first)).body.item.status, 'queued');
    s.advance(30 * SEC); // first is 121 s old; next is 30 s old
    assert.equal((await s.get(first)).body.item.status, 'expired');
    assert.equal((await s.deliver(msg({ ts: s.now() })))[0].busy, true); // the live item `next` holds the lock
    s.advance(61 * SEC); // next is 91 s old
    assert.equal((await s.deliver(msg({ ts: s.now() })))[0].queued, true);
  });

  t('pull returns ageMs and deadline', async (mk) => {
    const s = setup(mk);
    const id = await queued(s);
    s.advance(7 * SEC);
    const [it] = await s.pull();
    assert.equal(it.id, id);
    assert.equal(it.ageMs, 7 * SEC);
    assert.equal(it.deadline, T0 + 120 * SEC);
    assert.ok(!('doneAt' in it) && !('status' in it) && !('result' in it) && !('leaseUntil' in it));
  });

  t('parity: dedupe, FIFO lease, quota at smoke level', async (mk) => {
    const s = setup(mk);
    const a = msg({ ts: T0 });
    assert.equal((await s.deliver(a))[0].queued, true);
    assert.equal((await s.deliver(a))[0].queued, false);
    // second message must wait for the busy lock, so seed FIFO with a join
    await s.deliver(joinEv('C_J1'));
    s.advance(1000);
    await s.deliver(joinEv('C_J2'));
    const items = await s.pull();
    assert.deepEqual(items.map((i) => i.kind), ['message', 'join', 'join']);
    assert.deepEqual(items.map((i) => i.receivedAt), [T0, T0, T0 + 1000]);
    await s.reply(a.webhookEventId);
    const q = await s.call('GET', '/agent/quota');
    assert.equal(q.body.reply, 1);
  });

  t('interim reply keeps the item open; the result push quotes it and closes it', async (mk) => {
    const s = setup(mk);
    const id = await queued(s, msg({ quoteToken: 'QT_I' }));
    await s.pull();
    const r = await s.reply(id, { interim: true });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.result, { via: 'reply', status: 200, interim: true });
    assert.deepEqual(s.calls[0].messages, [{ type: 'text', text: 'a', quoteToken: 'QT_I' }]);
    let g = (await s.get(id)).body.item;
    assert.equal([g.status, g.via, g.completedAt, g.result].join(), ['replied_interim', null, null, null].join());

    s.advance(10 * 60 * SEC); // slow work, far past the lease and the 120 s deadline
    assert.deepEqual(await s.pull(), [], 'an interim item is not delivered again');
    assert.equal((await s.get(id)).body.item.status, 'replied_interim');
    const p = await s.push(id);
    assert.equal(p.status, 200);
    assert.deepEqual(s.calls[1], { kind: 'push', to: 'C_ON', messages: [{ type: 'text', text: 'p', quoteToken: 'QT_I' }] });
    g = (await s.get(id)).body.item;
    assert.equal([g.status, g.via, g.completedAt].join(), ['pushed', 'push', T0 + 10 * 60 * SEC].join());
    const again = await s.push(id);
    assert.equal(again.status, 409);
    assert.equal(again.body.error, 'already answered');
    assert.equal(s.calls.length, 2);
  });

  t('interim reply is refused for a done or expired item, and only one is sent', async (mk) => {
    const s = setup(mk);
    const done = await queued(s);
    assert.equal((await s.reply(done)).status, 200);
    const d = await s.reply(done, { interim: true });
    assert.equal([d.status, d.body.error].join(), '409,already answered');

    const late = await queued(s);
    s.advance(121 * SEC);
    const e = await s.reply(late, { interim: true });
    assert.equal([e.status, e.body.error].join(), '409,item expired');

    const id = await queued(s, msg({ ts: s.now() }));
    assert.equal((await s.reply(id, { interim: true })).status, 200);
    const twice = await s.reply(id, { interim: true });
    assert.equal([twice.status, twice.body.error].join(), '409,interim reply already sent');
    assert.equal(s.calls.length, 2);
    assert.equal((await s.reply(id, { interim: 'yes' })).status, 400);
  });

  t('after an interim reply the used reply token is not sent again; allowPush or ack closes the item', async (mk) => {
    const s = setup(mk);
    const a = await queued(s, msg({ quoteToken: 'QT_A' }));
    assert.equal((await s.reply(a, { interim: true })).status, 200);
    const plain = await s.reply(a);
    assert.equal(plain.status, 502);
    assert.equal(plain.body.result.via, 'reply-used');
    assert.equal((await s.get(a)).body.item.status, 'replied_interim');
    const viaPush = await s.reply(a, { allowPush: true });
    assert.equal(viaPush.status, 200);
    assert.deepEqual(s.calls.map((c) => c.kind), ['reply', 'push']);
    assert.equal(s.calls[1].messages[0].quoteToken, 'QT_A');
    assert.equal((await s.get(a)).body.item.status, 'pushed');

    const b = await queued(s);
    assert.equal((await s.reply(b, { interim: true })).status, 200);
    assert.equal((await s.ack(b)).status, 200);
    assert.equal((await s.get(b)).body.item.status, 'acked');
    assert.equal((await s.push(b)).status, 409);
  });

  t('an interim reply that LINE rejects leaves the item as it was', async (mk) => {
    const s = setup(mk, { reply: () => ({ status: 400, body: { message: 'bad' } }) });
    const id = await queued(s);
    await s.pull();
    assert.equal((await s.reply(id, { interim: true })).status, 502);
    assert.equal((await s.get(id)).body.item.status, 'leased');
    s.advance(121 * SEC);
    assert.equal((await s.get(id)).body.item.status, 'expired');
  });

  t('an ack that lands while the interim reply is sending keeps the item closed', async (mk) => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const s = setup(mk, { reply: () => gate.then(() => ({ status: 200, body: {} })) });
    const id = await queued(s);
    const sending = s.reply(id, { interim: true });
    while (!s.calls.length) await new Promise((r) => setImmediate(r));
    assert.equal((await s.ack(id)).status, 200);
    release();
    assert.equal((await sending).status, 200);
    assert.equal((await s.get(id)).body.item.status, 'acked');
    assert.equal((await s.push(id)).status, 409);
    assert.equal(s.calls.length, 1);
  });

  t('interim reply frees the busy lock and is recorded in context', async (mk) => {
    const s = setup(mk);
    const id = await queued(s);
    assert.equal((await s.deliver(msg()))[0].busy, true);
    assert.equal((await s.reply(id, { interim: true })).status, 200);
    const next = msg();
    assert.equal((await s.deliver(next))[0].queued, true);
    const [it] = await s.pull();
    assert.equal(it.id, next.webhookEventId);
    assert.ok(it.context.some((c) => c.userId === 'bot' && c.text === 'a'));
  });
}

// reply.mjs against a stub bridge: returns what the CLI posted.
async function runReplyCli(args) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { seen.push({ path: req.url, body: JSON.parse(body) }); res.end('{}'); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../agent/reply.mjs', import.meta.url)), ...args], {
    env: { ...process.env, BRIDGE_URL: `http://127.0.0.1:${server.address().port}`, AGENT_SHARED_SECRET: env.AGENT_SHARED_SECRET },
    stdio: 'ignore',
  });
  const code = await new Promise((r) => child.on('exit', r));
  await new Promise((r) => server.close(r));
  return { code, seen };
}

test('reply.mjs --interim posts interim:true and keeps it out of the text', async () => {
  const text = { type: 'text', text: '收到，處理中' };
  let r = await runReplyCli(['I1', '收到，處理中', '--interim']);
  assert.equal(r.code, 0);
  assert.deepEqual(r.seen, [{ path: '/agent/reply', body: { id: 'I1', allowPush: false, interim: true, messages: [text] } }]);
  r = await runReplyCli(['I1', '收到，處理中']);
  assert.deepEqual(r.seen, [{ path: '/agent/reply', body: { id: 'I1', allowPush: false, interim: false, messages: [text] } }]);
});

test('itemView: unknown done via falls back to acked; legacy item has null deadline', () => {
  const v = itemView({ id: 'X', kind: 'message', status: 'done', receivedAt: 1, result: { via: 'weird' }, doneAt: 5 }, 10);
  assert.equal(v.status, 'acked');
  assert.equal(v.deadline, null);
  assert.equal(v.completedAt, 5);
});

test('withQuote quotes only the first message, only for quotable types, never mutating', () => {
  const input = [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }];
  const frozen = structuredClone(input);
  assert.deepEqual(withQuote(input, 'QT'), [{ type: 'text', text: 'a', quoteToken: 'QT' }, { type: 'text', text: 'b' }]);
  assert.deepEqual(input, frozen);
  for (const type of ['textV2', 'sticker']) assert.equal(withQuote([{ type }], 'QT')[0].quoteToken, 'QT', type);
  for (const type of ['image', 'flex', 'template']) {
    const m = [{ type }, { type: 'text', text: 'b' }];
    assert.deepEqual(withQuote(m, 'QT'), m, type);
  }
  const own = [{ type: 'text', text: 'a', quoteToken: 'MINE' }];
  assert.equal(withQuote(own, 'QT')[0].quoteToken, 'MINE');
  for (const tok of [null, undefined, '']) assert.ok(!('quoteToken' in withQuote(input, tok)[0]), String(tok));
});
