// Group context buffer, proactive push, task CRUD. Every scenario runs against the
// memory store and the real Durable Object store (over a Map-backed fake storage).
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { lineSignature, createBridge } from '../src/core.mjs';
import { memoryStore } from '../src/store-memory.mjs';

register('data:text/javascript,' + encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  if (spec === 'cloudflare:workers') return { url: 'stub:cloudflare-workers', shortCircuit: true };
  return next(spec, ctx);
}
export async function load(url, ctx, next) {
  if (url === 'stub:cloudflare-workers') {
    return { format: 'module', shortCircuit: true,
      source: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }' };
  }
  return next(url, ctx);
}`));
const { BridgeQueue } = await import('../src/worker.mjs');

function fakeStorage() {
  const m = new Map();
  return {
    async get(k) { return m.has(k) ? structuredClone(m.get(k)) : undefined; },
    async put(a, v) {
      if (typeof a === 'string') m.set(a, structuredClone(v));
      else for (const [k, x] of Object.entries(a)) m.set(k, structuredClone(x));
    },
    async delete(k) { for (const x of Array.isArray(k) ? k : [k]) m.delete(x); },
    async list({ prefix = '', start, end, reverse = false, limit } = {}) {
      let keys = [...m.keys()].filter((k) => k.startsWith(prefix) && (start === undefined || k >= start) && (end === undefined || k < end)).sort();
      if (reverse) keys.reverse();
      if (limit !== undefined) keys = keys.slice(0, limit);
      return new Map(keys.map((k) => [k, structuredClone(m.get(k))]));
    },
  };
}

const env = {
  LINE_CHANNEL_SECRET: 'PLACEHOLDER_CHANNEL_SECRET',
  LINE_CHANNEL_ACCESS_TOKEN: 'PLACEHOLDER_ACCESS_TOKEN',
  AGENT_SHARED_SECRET: 'PLACEHOLDER_AGENT_SECRET',
  MOCK_MODE: '1',
};
const OWNER = 'U_OWNER';
const T0 = Date.parse('2026-12-25T10:00:00Z');
const grp = (enabled) => ({ enabled, trigger: 'mention', features: ['chat'], note: '' });
const baseConfig = () => ({ ownerUserId: OWNER, groups: { C_ON: grp(true), C_OFF: grp(false), C_TWO: grp(true) } });

const stores = {
  memory: (config) => memoryStore(config),
  'durable object': (config) => new BridgeQueue({ storage: fakeStorage() }, { ...env, INITIAL_CONFIG: JSON.stringify(config) }).store(),
};

let seq = 0;
const msg = ({ source, text = 'hi', ts = T0, id }) => {
  const n = ++seq;
  return {
    type: 'message', timestamp: ts, source, webhookEventId: `EV${n}`, replyToken: `RT${n}`,
    message: { id: id ?? `M${n}`, type: 'text', text },
  };
};
const inGroup = (groupId, userId = 'U_MEMBER') => ({ type: 'group', groupId, userId });
const trigger = (groupId, ts, extra = {}) => msg({ source: inGroup(groupId), text: '小幫手 hello', ts, ...extra });

function setup(makeStore, { config = baseConfig(), opts = {}, members = 10, push } = {}) {
  let t = T0;
  const pushes = [];
  const line = {
    reply: async () => ({ status: 200, body: {} }),
    loading: async () => ({ status: 200 }),
    memberCount: async () => (members === null ? { status: 500, body: null } : { status: 200, body: { count: members } }),
    push: async (to, messages) => { pushes.push({ to, messages }); return push ? push() : { status: 200, body: {} }; },
  };
  const bridge = createBridge({ store: makeStore(config), env, line, now: () => t, opts });
  const call = async (method, path, body, auth = true) => {
    const headers = { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${env.AGENT_SHARED_SECRET}` } : {}) };
    const res = await bridge.fetch(new Request(`http://x${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined }));
    return { status: res.status, body: await res.json() };
  };
  return {
    pushes, call,
    advance: (ms) => { t += ms; },
    deliver: async (...events) => {
      const body = JSON.stringify({ events });
      const sig = await lineSignature(env.LINE_CHANNEL_SECRET, body);
      const res = await bridge.fetch(new Request('http://x/webhook', { method: 'POST', headers: { 'X-Line-Signature': sig }, body }));
      return (await res.json()).outcome;
    },
    pull: async () => (await call('GET', '/agent/pull?wait=0')).body.items,
    ack: (id) => call('POST', '/agent/ack', { id }),
  };
}

for (const [name, makeStore] of Object.entries(stores)) {
  const t = (title, fn) => test(`${name}: ${title}`, () => fn(makeStore));

  t('non-trigger messages are dropped but show up in the next triggered item context', async (mk) => {
    const s = setup(mk);
    const out = await s.deliver(msg({ source: inGroup('C_ON'), text: '大家午安', ts: T0 + 1, id: 'M_A' }));
    assert.equal(out[0].dropped, 'not addressed to the bot');
    assert.deepEqual(await s.pull(), []);
    await s.deliver(trigger('C_ON', T0 + 2));
    const [item] = await s.pull();
    assert.deepEqual(item.context, [{ userId: 'U_MEMBER', text: '大家午安', timestamp: T0 + 1, messageId: 'M_A' }]);
  });

  t('triggered item: context ordering, exclusions, cap, intact fields', async (mk) => {
    const s = setup(mk);
    const events = [];
    for (let i = 1; i <= 60; i++) events.push(msg({ source: inGroup('C_ON', `U${i}`), text: `m${i}`, ts: T0 + i, id: `M_${i}` }));
    await s.deliver(...events);
    await s.deliver(trigger('C_ON', T0 + 100, { id: 'M_TRIG', replyToken: 'RT_TRIG' }));
    await s.deliver(msg({ source: inGroup('C_ON'), text: 'later', ts: T0 + 200, id: 'M_LATER' }));
    const [item] = await s.pull();
    assert.equal(item.context.length, 50);
    assert.deepEqual(item.context.map((e) => e.text), Array.from({ length: 50 }, (_, i) => `m${i + 11}`));
    assert.deepEqual(item.context[0], { userId: 'U11', text: 'm11', timestamp: T0 + 11, messageId: 'M_11' });
    assert.ok(!item.context.some((e) => e.messageId === 'M_TRIG' || e.messageId === 'M_LATER'));
    assert.equal(item.messageId, 'M_TRIG');
    assert.deepEqual(item.tasks, []);
    assert.equal(item.kind, 'message');
    assert.deepEqual(item.source, { type: 'group', groupId: 'C_ON', userId: 'U_MEMBER' });
    assert.equal(item.text, '小幫手 hello');
    assert.equal(item.lineTimestamp, T0 + 100);
    assert.equal(item.receivedAt, T0);
    assert.equal(item.group.enabled, true);
    assert.equal(item.triggeredBy, 'keyword');
    assert.equal(item.replyDeadline, T0 + 100 + 50_000);
    assert.ok(item.id && item.replyToken);
  });

  t('disabled, unknown and non-owner sources are not buffered; owner 1:1 is', async (mk) => {
    const s = setup(mk);
    await s.deliver(
      msg({ source: inGroup('C_OFF'), text: 'off', ts: T0 + 1 }),
      msg({ source: inGroup('C_NEW'), text: 'new', ts: T0 + 2 }),
      msg({ source: { type: 'user', userId: 'U_STRANGER' }, text: 'dm', ts: T0 + 3 }),
      msg({ source: { type: 'user', userId: OWNER }, text: 'owner note', ts: T0 + 4, id: 'M_O' }),
    );
    await s.call('PUT', '/agent/groups/C_OFF', { enabled: true });
    await s.deliver(trigger('C_OFF', T0 + 10));
    const [grpItem] = await s.pull();
    assert.deepEqual(grpItem.context, []);
    await s.ack(grpItem.id);
    await s.deliver(msg({ source: { type: 'user', userId: OWNER }, text: '提醒我', ts: T0 + 11 }));
    const [dm] = await s.pull();
    assert.deepEqual(dm.context, [{ userId: OWNER, text: 'owner note', timestamp: T0 + 4, messageId: 'M_O' }]);
  });

  t('buffer cap and redelivery', async (mk) => {
    const s = setup(mk, { opts: { contextAttach: 500 } });
    const events = [];
    for (let i = 1; i <= 205; i++) events.push(msg({ source: inGroup('C_ON'), text: `m${i}`, ts: T0 + i, id: `M_${i}` }));
    await s.deliver(...events);
    await s.deliver(events[204]); // redelivered
    await s.deliver(trigger('C_ON', T0 + 1000));
    const [item] = await s.pull();
    // the buffer holds 200 including the trigger itself, which is excluded on attach
    assert.equal(item.context.length, 199);
    assert.equal(item.context[0].text, 'm7');
    assert.equal(item.context[198].text, 'm205');
  });

  t('push: group and owner delivery, quota', async (mk) => {
    const s = setup(mk, { members: 7 });
    const g = await s.call('POST', '/agent/push', { groupId: 'C_ON', messages: [{ type: 'text', text: 'yo' }] });
    assert.equal(g.status, 200);
    assert.deepEqual(g.body.result, { via: 'push', cost: 7, status: 200, warn: false });
    assert.equal(g.body.quota.pushPoints, 7);
    const o = await s.call('POST', '/agent/push', { userId: OWNER, messages: [{ type: 'text', text: 'yo' }] });
    assert.equal(o.status, 200);
    assert.equal(o.body.result.cost, 1);
    assert.equal(o.body.quota.pushPoints, 8);
    assert.deepEqual(s.pushes.map((p) => p.to), ['C_ON', OWNER]);
  });

  t('push: limit, concurrency, auth and validation', async (mk) => {
    const s = setup(mk, { members: 101 });
    const m = [{ type: 'text', text: 'x' }];
    const [a, b] = await Promise.all([
      s.call('POST', '/agent/push', { groupId: 'C_ON', messages: m }),
      s.call('POST', '/agent/push', { groupId: 'C_TWO', messages: m }),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [200, 429]);
    assert.equal(s.pushes.length, 1);
    const over = [a, b].find((r) => r.status === 429);
    assert.match(over.body.result.push, /^skipped: would exceed 200 \(used 101, cost 101\)/);
    assert.equal(over.body.quota.pushPoints, 101);
    const blocked = await s.call('POST', '/agent/push', { groupId: 'C_ON', messages: m });
    assert.equal(blocked.status, 429);
    assert.equal(s.pushes.length, 1);

    assert.equal((await s.call('POST', '/agent/push', { groupId: 'C_OFF', messages: m })).status, 403);
    assert.equal((await s.call('POST', '/agent/push', { groupId: 'C_NEW', messages: m })).status, 403);
    assert.equal((await s.call('POST', '/agent/push', { userId: 'U_STRANGER', messages: m })).status, 403);
    assert.equal((await s.call('POST', '/agent/push', { groupId: 'C_ON', userId: OWNER, messages: m })).status, 400);
    assert.equal((await s.call('POST', '/agent/push', { messages: m })).status, 400);
    assert.equal((await s.call('POST', '/agent/push', { groupId: 'C_ON', messages: [] })).status, 400);
    assert.equal((await s.call('POST', '/agent/push', { groupId: 'C_ON', messages: Array(6).fill(m[0]) })).status, 400);
    assert.equal((await s.call('POST', '/agent/push', { groupId: 'C_ON', messages: m }, false)).status, 401);
    assert.equal(s.pushes.length, 1);
  });

  t('push: LINE failure and unavailable member count give 502', async (mk) => {
    const s = setup(mk, { push: () => ({ status: 500, body: 'boom' }) });
    const r = await s.call('POST', '/agent/push', { groupId: 'C_ON', messages: [{ type: 'text', text: 'x' }] });
    assert.equal(r.status, 502);
    assert.equal(r.body.result.push, 'failed 500');
    assert.equal(r.body.quota.pushPoints, 0);

    const u = setup(mk, { members: null });
    const r2 = await u.call('POST', '/agent/push', { groupId: 'C_ON', messages: [{ type: 'text', text: 'x' }] });
    assert.equal(r2.status, 502);
    assert.equal(r2.body.result.push, 'skipped: member count unavailable');
    assert.equal(u.pushes.length, 0);
  });

  t('tasks: create, list, update, close, scoping, errors', async (mk) => {
    const s = setup(mk);
    const a = await s.call('POST', '/agent/tasks', { groupId: 'C_ON', title: '訂便當' });
    assert.equal(a.status, 201);
    assert.match(a.body.taskId, /^T[0-9a-f]{8}$/);
    assert.equal(a.body.task.status, 'open');
    assert.equal(a.body.task.note, '');
    s.advance(10);
    const b = await s.call('POST', '/agent/tasks', { groupId: 'C_ON', title: '收錢', status: 'waiting', note: '等小明' });
    s.advance(10);
    await s.call('POST', '/agent/tasks', { groupId: 'C_TWO', title: '別組' });

    let list = (await s.call('GET', '/agent/tasks?groupId=C_ON')).body.tasks;
    assert.deepEqual(list.map((x) => x.title), ['訂便當', '收錢']);
    assert.equal((await s.call('GET', '/agent/tasks')).body.tasks.length, 3);

    s.advance(10);
    const u = await s.call('PUT', `/agent/tasks/${b.body.taskId}`, { status: 'in_progress', note: '小明已回' });
    assert.equal(u.status, 200);
    assert.equal(u.body.task.updatedAt, T0 + 30);
    assert.equal(u.body.task.createdAt, T0 + 10);

    await s.deliver(trigger('C_ON', T0 + 5));
    const [item] = await s.pull();
    assert.deepEqual(item.tasks.map((x) => x.title), ['訂便當', '收錢']);
    assert.equal(item.tasks[1].note, '小明已回');
    await s.ack(item.id);

    for (const st of ['done', 'cancelled']) {
      await s.call('PUT', `/agent/tasks/${a.body.taskId}`, { status: st });
      list = (await s.call('GET', '/agent/tasks?groupId=C_ON')).body.tasks;
      assert.deepEqual(list.map((x) => x.title), ['收錢']);
    }
    await s.call('PUT', `/agent/tasks/${a.body.taskId}`, { status: 'open' });
    assert.equal((await s.call('GET', '/agent/tasks?groupId=C_ON')).body.tasks.length, 2);

    assert.equal((await s.call('POST', '/agent/tasks', { groupId: '', title: 'x' })).status, 400);
    assert.equal((await s.call('POST', '/agent/tasks', { groupId: 'C_ON', title: 5 })).status, 400);
    assert.equal((await s.call('POST', '/agent/tasks', { groupId: 'C_ON', title: 'x', status: 'nope' })).status, 400);
    assert.equal((await s.call('PUT', '/agent/tasks/Tnone', { note: 'x' })).status, 404);
    assert.equal((await s.call('PUT', `/agent/tasks/${a.body.taskId}`, { status: 'bogus' })).status, 400);
    assert.equal((await s.call('PUT', `/agent/tasks/${a.body.taskId}`, {})).status, 400);
    assert.equal((await s.call('GET', '/agent/tasks', undefined, false)).status, 401);
  });

  t('join items get neither context nor tasks', async (mk) => {
    const s = setup(mk);
    await s.deliver({ type: 'join', timestamp: T0, source: inGroup('C_ON'), webhookEventId: 'EVJ', replyToken: 'RTJ' });
    const [item] = await s.pull();
    assert.equal(item.kind, 'join');
    assert.ok(!('context' in item) && !('tasks' in item));
  });
}
