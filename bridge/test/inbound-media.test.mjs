// Inbound image/video/audio: the bridge downloads them from LINE, hosts them, and puts them in the
// pulled context; a quoted image rides on the item. Every scenario runs against the memory store and
// the Durable Object store (over a Map-backed fake storage). Only what the agent or LINE sees is asserted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { lineSignature, createBridge, lineApiClient } from '../src/core.mjs';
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
const T0 = Date.parse('2026-12-30T10:00:00Z');
const grp = (enabled) => ({ enabled, trigger: 'mention', features: ['chat'], note: '' });
const baseConfig = () => ({ ownerUserId: OWNER, groups: { C_ON: grp(true), C_OFF: grp(false) } });

const stores = {
  memory: (config) => memoryStore(config),
  'durable object': (config) => durableStore(fakeStorage(), { initialConfig: () => structuredClone(config) }),
};

// Files that start like their type; the tail is a varying pattern.
function file(head, size = 64) {
  const b = new Uint8Array(size);
  for (let i = 0; i < size; i++) b[i] = (i * 31 + 7) & 0xff;
  b.set(head);
  return b;
}
const JPEG = file([0xff, 0xd8, 0xff, 0xe0]);
const PNG = file([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MP4 = file([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
const MP3 = file([0x49, 0x44, 0x33, 0x04]);
const JUNK = file([0x00, 0x01, 0x02, 0x03]);

let seq = 0;
const ev = (source, ts, message) => {
  const n = ++seq;
  return { type: 'message', timestamp: ts, source, webhookEventId: `EV${n}`, replyToken: `RT${n}`, message };
};
const inGroup = (groupId = 'C_ON', userId = 'U_MEMBER') => ({ type: 'group', groupId, userId });
const media = (type, id, ts, source = inGroup(), extra = {}) => ev(source, ts, { id, type, ...extra });
const image = (id, ts, source) => media('image', id, ts, source);
const textMsg = (id, ts, text, extra = {}, source = inGroup()) => ev(source, ts, { id, type: 'text', text, ...extra });
const ask = (id, ts, extra) => textMsg(id, ts, '小幫手 hello', extra);
const bytesOf = (res) => new Uint8Array(res);
const ok = (bytes, headers = {}) => new Response(bytes, { status: 200, headers });
const unchunked = (bytes) => new Response(new ReadableStream({ start(c) { c.enqueue(bytes.subarray(0, 40)); c.enqueue(bytes.subarray(40)); c.close(); } }));

function setup(makeStore, { content, withContent = true, opts = {}, extraEnv = {}, config = baseConfig() } = {}) {
  const t = T0;
  const calls = [];
  const logs = [];
  const line = {
    reply: async () => ({ status: 200, body: {} }),
    push: async () => ({ status: 200, body: {} }),
    memberCount: async () => ({ status: 200, body: { count: 3 } }),
    loading: async () => ({ status: 200 }),
  };
  if (withContent) line.content = async (id, signal) => { calls.push(id); return content(id, signal); };
  const bridge = createBridge({
    store: makeStore(config), env: { ...env, ...extraEnv }, line, now: () => t, opts, log: (m) => logs.push(m),
  });
  const send = (path, init = {}) => bridge.fetch(new Request(`http://x${path}`, init));
  const agent = async (path) => (await send(path, { headers: { Authorization: `Bearer ${env.AGENT_SHARED_SECRET}` } })).json();
  return {
    calls, logs, send,
    deliver: async (...events) => {
      const body = JSON.stringify({ events });
      const sig = await lineSignature(env.LINE_CHANNEL_SECRET, body);
      const res = await send('/webhook', { method: 'POST', headers: { 'X-Line-Signature': sig }, body });
      assert.equal(res.status, 200);
      return (await res.json()).outcome;
    },
    pull: async () => (await agent('/agent/pull?wait=0')).items,
    get: async (url) => {
      const res = await send(new URL(url).pathname);
      return { status: res.status, type: res.headers.get('Content-Type'), bytes: bytesOf(await res.arrayBuffer()) };
    },
  };
}

// Deliver the given events, then a triggering text, and return the pulled item.
async function pulledAfter(s, ...events) {
  await s.deliver(...events, ask('M_ASK', T0 + 1000));
  const items = await s.pull();
  assert.equal(items.length, 1);
  return items[0];
}

for (const [name, makeStore] of Object.entries(stores)) {
  const t = (title, fn) => test(`${name}: ${title}`, () => fn(makeStore));
  const serve = (bytes) => () => ok(bytes);

  t('image: one download, entry in the next pulled context, bytes served, event itself dropped', async (mk) => {
    const s = setup(mk, { content: serve(JPEG) });
    const out = await s.deliver(image('M_IMG', T0 + 10));
    assert.deepEqual(s.calls, ['M_IMG']);
    assert.match(out[0].dropped, /message type image not handled/);
    assert.deepEqual(await s.pull(), []);

    const [item] = await (async () => { await s.deliver(ask('M_ASK', T0 + 1000)); return s.pull(); })();
    const [entry] = item.context;
    assert.deepEqual(entry, { userId: 'U_MEMBER', type: 'image', imageUrl: entry.imageUrl, at: T0 + 10, timestamp: T0 + 10, messageId: 'M_IMG' });
    assert.match(entry.imageUrl, /^http:\/\/x\/media\/[0-9a-f]{32}$/);
    const got = await s.get(entry.imageUrl);
    assert.equal(got.type, 'image/jpeg');
    assert.deepEqual(got.bytes, JPEG);
    assert.equal(s.calls.length, 1);
  });

  t('png is stored as image/png', async (mk) => {
    const s = setup(mk, { content: serve(PNG) });
    const item = await pulledAfter(s, image('M_IMG', T0 + 10));
    const got = await s.get(item.context[0].imageUrl);
    assert.equal(got.type, 'image/png');
    assert.deepEqual(got.bytes, PNG);
  });

  t('text entries around an image are unchanged and ordering follows timestamps', async (mk) => {
    const s = setup(mk, { content: serve(JPEG) });
    await s.deliver(
      textMsg('M_B', T0 + 30, 'after'),
      textMsg('M_A', T0 + 10, 'before'),
      image('M_IMG', T0 + 20),
    );
    const item = await pulledAfter(s);
    assert.deepEqual(item.context.map((e) => e.messageId), ['M_A', 'M_IMG', 'M_B']);
    assert.deepEqual(item.context[0], { userId: 'U_MEMBER', text: 'before', timestamp: T0 + 10, messageId: 'M_A' });
    assert.deepEqual(item.context[2], { userId: 'U_MEMBER', text: 'after', timestamp: T0 + 30, messageId: 'M_B' });
  });

  t('image and the triggering text in one batch, and image then a later text, both see the image', async (mk) => {
    const s = setup(mk, { content: serve(JPEG) });
    await s.deliver(image('M_IMG', T0 + 10), ask('M_ASK', T0 + 20));
    const [item] = await s.pull();
    assert.deepEqual(item.context.map((e) => [e.type, e.messageId]), [['image', 'M_IMG']]);

    const s2 = setup(mk, { content: serve(JPEG) });
    await s2.deliver(image('M_IMG', T0 + 10));
    await s2.deliver(ask('M_ASK', T0 + 20));
    const [item2] = await s2.pull();
    assert.deepEqual(item2.context.map((e) => [e.type, e.messageId]), [['image', 'M_IMG']]);
  });

  t('quoted image already in context: quotedImageUrl is its imageUrl, no second download', async (mk) => {
    const s = setup(mk, { content: serve(JPEG) });
    await s.deliver(image('M_IMG', T0 + 10));
    await s.deliver(textMsg('M_ASK', T0 + 20, '小幫手 what is this', { quotedMessageId: 'M_IMG' }));
    const [q] = await s.pull();
    assert.equal(q.quotedMessageId, 'M_IMG');
    assert.equal(q.quotedImageUrl, q.context[0].imageUrl);
    assert.deepEqual(s.calls, ['M_IMG']);
  });

  t('quoted image not in context: downloaded for the item, not added to context', async (mk) => {
    const s = setup(mk, { content: serve(JPEG) });
    await s.deliver(textMsg('M_ASK', T0 + 20, '小幫手 what is this', { quotedMessageId: 'M_OLD' }));
    const [q] = await s.pull();
    assert.deepEqual(s.calls, ['M_OLD']);
    assert.match(q.quotedImageUrl, /^http:\/\/x\/media\/[0-9a-f]{32}$/);
    assert.deepEqual((await s.get(q.quotedImageUrl)).bytes, JPEG);
    assert.deepEqual(q.context, []);
  });

  t('quoted id that answers 404 (a text message): item queued without the key', async (mk) => {
    const s = setup(mk, { content: () => new Response('not found', { status: 404 }) });
    await s.deliver(textMsg('M_ASK', T0 + 20, '小幫手 what is this', { quotedMessageId: 'M_TXT' }));
    const [q] = await s.pull();
    assert.equal(q.quotedMessageId, 'M_TXT');
    assert.ok(!('quotedImageUrl' in q));
    assert.equal(s.logs.length, 1);
  });

  t('quoted text or failed image in context: no quotedImageUrl, no download', async (mk) => {
    const s = setup(mk, { content: () => new Response('boom', { status: 500 }) });
    await s.deliver(textMsg('M_T', T0 + 5, 'plain'), image('M_BAD', T0 + 6));
    const callsBefore = s.calls.length;
    await s.deliver(textMsg('M_ASK', T0 + 20, '小幫手 q1', { quotedMessageId: 'M_T' }));
    const [q1] = await s.pull();
    assert.ok(!('quotedImageUrl' in q1));
    await s.send('/agent/ack', { method: 'POST', headers: { Authorization: `Bearer ${env.AGENT_SHARED_SECRET}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: q1.id }) });
    await s.deliver(textMsg('M_ASK2', T0 + 30, '小幫手 q2', { quotedMessageId: 'M_BAD' }));
    const [q2] = await s.pull();
    assert.ok(!('quotedImageUrl' in q2));
    assert.equal(s.calls.length, callsBefore);
  });

  t('items without a quote carry no quotedImageUrl and itemView never exposes it', async (mk) => {
    const s = setup(mk, { content: serve(JPEG) });
    await s.deliver(textMsg('M_ASK', T0 + 20, '小幫手 q', { quotedMessageId: 'M_OLD' }));
    const [q] = await s.pull();
    const view = (await (await s.send(`/agent/items/${q.id}`, { headers: { Authorization: `Bearer ${env.AGENT_SHARED_SECRET}` } })).json()).item;
    assert.ok(!('quotedImageUrl' in view) && !('quotedMessageId' in view));
    const s2 = setup(mk, { content: serve(JPEG) });
    const [plain] = [await pulledAfter(s2)];
    assert.ok(!('quotedImageUrl' in plain));
    assert.equal(plain.quotedMessageId, null);
  });

  const failures = {
    'status 500': () => new Response('x', { status: 500 }),
    'status 202 (still transcoding)': () => new Response(null, { status: 202 }),
    'throws': () => { throw new Error('network down'); },
    'times out': (id, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
  };
  for (const [label, content] of Object.entries(failures)) {
    t(`download ${label}: webhook 200, later text still triggers, entry is skipped download_failed`, async (mk) => {
      const s = setup(mk, { content, opts: { mediaDownloadTimeoutMs: 20 } });
      const out = await s.deliver(image('M_IMG', T0 + 10));
      assert.match(out[0].dropped, /not handled/);
      const item = await pulledAfter(s);
      assert.deepEqual(item.context, [{ userId: 'U_MEMBER', type: 'image', imageUrl: null, skipped: 'download_failed', at: T0 + 10, timestamp: T0 + 10, messageId: 'M_IMG' }]);
      assert.equal(s.logs.length, 1);
      assert.match(s.logs[0], /M_IMG/);
      assert.match(s.logs[0], /image/);
      assert.ok(!s.logs[0].includes(env.LINE_CHANNEL_ACCESS_TOKEN));
    });
  }

  t('a line client with no content at all: webhook 200, entry skipped download_failed, logged', async (mk) => {
    const s = setup(mk, { withContent: false });
    await s.deliver(image('M_IMG', T0 + 10));
    const item = await pulledAfter(s);
    assert.equal(item.context[0].imageUrl, null);
    assert.equal(item.context[0].skipped, 'download_failed');
    assert.equal(s.logs.length, 1);
  });

  t('video and audio: stored with mediaUrl and served with the sniffed type', async (mk) => {
    const s = setup(mk, { content: (id) => ok(id === 'M_VID' ? MP4 : MP3) });
    const item = await pulledAfter(s, media('video', 'M_VID', T0 + 10), media('audio', 'M_AUD', T0 + 20));
    const [vid, aud] = item.context;
    assert.deepEqual(vid, { userId: 'U_MEMBER', type: 'video', mediaUrl: vid.mediaUrl, at: T0 + 10, timestamp: T0 + 10, messageId: 'M_VID' });
    assert.deepEqual(aud, { userId: 'U_MEMBER', type: 'audio', mediaUrl: aud.mediaUrl, at: T0 + 20, timestamp: T0 + 20, messageId: 'M_AUD' });
    const v = await s.get(vid.mediaUrl);
    assert.equal(v.type, 'video/mp4');
    assert.deepEqual(v.bytes, MP4);
    const a = await s.get(aud.mediaUrl);
    assert.equal(a.type, 'audio/mpeg');
    assert.deepEqual(a.bytes, MP3);
  });

  t('audio in an mp4 container is served as audio/mp4', async (mk) => {
    const s = setup(mk, { content: serve(MP4) });
    const item = await pulledAfter(s, media('audio', 'M_AUD', T0 + 10));
    assert.equal((await s.get(item.context[0].mediaUrl)).type, 'audio/mp4');
  });

  const sizeCases = {
    'Content-Length above the cap': () => ok(JPEG, { 'Content-Length': '5000' }),
    'a body with no Content-Length': () => unchunked(file([0xff, 0xd8, 0xff], 200)),
  };
  for (const [label, content] of Object.entries(sizeCases)) {
    for (const [kind, urlField] of [['video', 'mediaUrl'], ['audio', 'mediaUrl'], ['image', 'imageUrl']]) {
      t(`${kind} over mediaMaxBytes via ${label}: ${urlField} null, skipped too_large`, async (mk) => {
        const s = setup(mk, { content, opts: { mediaMaxBytes: 100 } });
        const item = await pulledAfter(s, media(kind, 'M_BIG', T0 + 10));
        assert.deepEqual(item.context, [{ userId: 'U_MEMBER', type: kind, [urlField]: null, skipped: 'too_large', at: T0 + 10, timestamp: T0 + 10, messageId: 'M_BIG' }]);
        assert.equal(s.logs.length, 1);
      });
    }
  }

  t('bytes that are not that kind are never hosted: unsupported_type', async (mk) => {
    const s = setup(mk, { content: (id) => ok(id === 'M_IMG' ? JUNK : id === 'M_VID' ? JPEG : MP4) });
    const item = await pulledAfter(s, image('M_IMG', T0 + 10), media('video', 'M_VID', T0 + 20), media('audio', 'M_AUD', T0 + 30));
    assert.deepEqual(item.context.map((e) => [e.messageId, e.skipped]), [['M_IMG', 'unsupported_type'], ['M_VID', 'unsupported_type'], ['M_AUD', undefined]]);
    assert.equal(item.context[0].imageUrl, null);
    assert.equal(item.context[1].mediaUrl, null);
  });

  t('LINE redelivery of the same image: one download, one context entry', async (mk) => {
    const s = setup(mk, { content: serve(JPEG) });
    const first = image('M_IMG', T0 + 10);
    await s.deliver(first);
    await s.deliver({ ...first, webhookEventId: 'EV_REDELIVERED' });
    assert.equal(s.calls.length, 1);
    const item = await pulledAfter(s);
    assert.equal(item.context.length, 1);
  });

  t('disabled group, non-owner 1:1 and unknown group: no download at all', async (mk) => {
    const s = setup(mk, { content: serve(JPEG) });
    await s.deliver(
      image('M1', T0 + 1, inGroup('C_OFF')),
      image('M2', T0 + 2, { type: 'user', userId: 'U_STRANGER' }),
      image('M3', T0 + 3, inGroup('C_UNKNOWN')),
    );
    assert.deepEqual(s.calls, []);
  });

  t('owner 1:1 image is downloaded and buffered', async (mk) => {
    const s = setup(mk, { content: serve(JPEG) });
    const owner = { type: 'user', userId: OWNER };
    await s.deliver(image('M_IMG', T0 + 10, owner));
    await s.deliver(textMsg('M_ASK', T0 + 20, 'hello', {}, owner));
    const [item] = await s.pull();
    assert.deepEqual(item.context.map((e) => [e.type, e.userId]), [['image', OWNER]]);
  });

  t('PUBLIC_BASE_URL is used for hosted URLs, including a quoted image', async (mk) => {
    const s = setup(mk, { content: serve(JPEG), extraEnv: { PUBLIC_BASE_URL: 'https://bridge.example.com/' } });
    await s.deliver(image('M_IMG', T0 + 10));
    await s.deliver(textMsg('M_ASK', T0 + 20, '小幫手 q', { quotedMessageId: 'M_OLD' }));
    const [item] = await s.pull();
    assert.match(item.context[0].imageUrl, /^https:\/\/bridge\.example\.com\/media\/[0-9a-f]{32}$/);
    assert.match(item.quotedImageUrl, /^https:\/\/bridge\.example\.com\/media\/[0-9a-f]{32}$/);
  });

  t('external content provider: its URL is used, no download', async (mk) => {
    const s = setup(mk, { content: serve(JPEG) });
    const url = 'https://cdn.example.com/a.jpg';
    const item = await pulledAfter(s,
      media('image', 'M_EXT', T0 + 10, inGroup(), { contentProvider: { type: 'external', originalContentUrl: url, previewImageUrl: url } }),
      media('image', 'M_EXT2', T0 + 20, inGroup(), { contentProvider: { type: 'external' } }));
    assert.deepEqual(s.calls, []);
    assert.equal(item.context[0].imageUrl, url);
    assert.ok(!('skipped' in item.context[0]));
    assert.deepEqual([item.context[1].imageUrl, item.context[1].skipped], [null, 'download_failed']);
  });
}

test('real lineApiClient.content calls the data host with the bearer token', async () => {
  let seen;
  const server = createServer((req, res) => {
    seen = { method: req.method, url: req.url, auth: req.headers.authorization };
    res.writeHead(200, { 'Content-Type': 'image/jpeg' });
    res.end(Buffer.from(JPEG));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const line = lineApiClient('PLACEHOLDER_TOKEN', 'http://127.0.0.1:1', `http://127.0.0.1:${server.address().port}`);
    const res = await line.content('M12345', AbortSignal.timeout(2000));
    assert.equal(res.status, 200);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), JPEG);
    assert.deepEqual(seen, { method: 'GET', url: '/v2/bot/message/M12345/content', auth: 'Bearer PLACEHOLDER_TOKEN' });
  } finally {
    server.close();
  }
});
