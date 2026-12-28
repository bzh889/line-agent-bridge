// Image hosting: upload, public read, expiry, size and type limits, and the reply.mjs image push.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBridge, lineSignature, DEFAULTS } from '../src/core.mjs';
import { memoryStore } from '../src/store-memory.mjs';
import { durableStore } from '../src/store-durable.mjs';
import { startNodeBridge } from '../src/node-server.mjs';
import { fakeStorage } from './fake-storage.mjs';

const env = {
  LINE_CHANNEL_SECRET: 'PLACEHOLDER_CHANNEL_SECRET',
  LINE_CHANNEL_ACCESS_TOKEN: 'PLACEHOLDER_ACCESS_TOKEN',
  AGENT_SHARED_SECRET: 'PLACEHOLDER_AGENT_SECRET',
  MOCK_MODE: '1',
};
const T0 = Date.parse('2026-12-28T10:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const MB = 1024 * 1024;
const config = () => ({ ownerUserId: 'U_OWNER', groups: { C_ON: { enabled: true, trigger: 'mention', features: ['chat'], note: '' } } });

const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_HEAD = [0xff, 0xd8, 0xff, 0xe0];
// A file of `size` bytes that starts like the given type; the rest is a varying pattern.
function file(head, size = 64) {
  const b = Buffer.alloc(size);
  for (let i = 0; i < size; i++) b[i] = (i * 31 + (i >> 8)) & 0xff;
  Buffer.from(head).copy(b);
  return b;
}
const png = (size) => file(PNG_HEAD, size);
const jpeg = (size) => file(JPEG_HEAD, size);

const stores = {
  memory: () => ({ store: memoryStore(config()), keys: null }),
  durable: () => {
    const s = fakeStorage();
    return { store: durableStore(s, { initialConfig: config }), keys: async () => [...(await s.list({ prefix: 'img' })).keys()] };
  },
};

function setup(mk, { extraEnv = {}, opts } = {}) {
  let t = T0;
  const pushes = [];
  const line = {
    reply: async () => ({ status: 200, body: {} }),
    push: async (to, messages) => { pushes.push({ to, messages }); return { status: 200, body: {} }; },
    memberCount: async () => ({ status: 200, body: { count: 3 } }),
    loading: async () => ({ status: 200 }),
  };
  const { store, keys } = mk();
  const bridge = createBridge({ store, env: { ...env, ...extraEnv }, line, now: () => t, opts });
  const auth = { Authorization: `Bearer ${env.AGENT_SHARED_SECRET}`, 'Content-Type': 'application/json' };
  const post = async (path, body, headers = auth) => {
    const res = await bridge.fetch(new Request(`https://bridge.test${path}`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) }));
    return { status: res.status, body: await res.json() };
  };
  return {
    pushes, keys, post,
    advance: (ms) => { t += ms; },
    upload: (data, contentType = 'image/png', headers) => post('/agent/images', { contentType, dataBase64: data.toString('base64') }, headers),
    // No Authorization header: the image URL is public.
    fetchImage: (id, method = 'GET') => bridge.fetch(new Request(`https://bridge.test/img/${id}`, { method })),
    deliver: async (event) => {
      const body = JSON.stringify({ events: [event] });
      const res = await bridge.fetch(new Request('https://bridge.test/webhook', { method: 'POST', headers: { 'X-Line-Signature': await lineSignature(env.LINE_CHANNEL_SECRET, body) }, body }));
      assert.equal(res.status, 200);
    },
    item: async (id) => (await (await bridge.fetch(new Request(`https://bridge.test/agent/items/${id}`, { headers: auth }))).json()).item,
  };
}

for (const [name, mk] of Object.entries(stores)) {
  const t = (title, fn) => test(`${name}: ${title}`, () => fn(mk));

  t('uploaded image is served publicly with its bytes and content type', async (mk) => {
    const s = setup(mk);
    for (const [data, type] of [[png(300), 'image/png'], [jpeg(200), 'image/jpeg']]) {
      const up = await s.upload(data, type);
      assert.equal(up.status, 201);
      assert.match(up.body.id, /^[0-9a-f]{32}$/);
      assert.equal(up.body.url, `https://bridge.test/img/${up.body.id}`);
      assert.equal(up.body.expiresAt, T0 + 7 * DAY);
      const res = await s.fetchImage(up.body.id);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('Content-Type'), type);
      assert.equal(res.headers.get('Content-Length'), String(data.length));
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), data);
    }
  });

  t('HEAD returns the headers without a body', async (mk) => {
    const s = setup(mk);
    const up = await s.upload(png(300));
    const res = await s.fetchImage(up.body.id, 'HEAD');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Content-Type'), 'image/png');
    assert.equal((await res.arrayBuffer()).byteLength, 0);
  });

  t('url uses PUBLIC_BASE_URL when set', async (mk) => {
    const s = setup(mk, { extraEnv: { PUBLIC_BASE_URL: 'https://jarvis-line-bridge.bzh889.workers.dev/' } });
    const up = await s.upload(png());
    assert.equal(up.body.url, `https://jarvis-line-bridge.bzh889.workers.dev/img/${up.body.id}`);
  });

  t('upload needs the agent secret', async (mk) => {
    const s = setup(mk);
    assert.equal((await s.upload(png(), 'image/png', { 'Content-Type': 'application/json' })).status, 401);
    assert.equal((await s.upload(png(), 'image/png', { Authorization: 'Bearer wrong' })).status, 401);
  });

  t('image expires after 7 days', async (mk) => {
    const s = setup(mk);
    const { id } = (await s.upload(png())).body;
    s.advance(7 * DAY - 1);
    assert.equal((await s.fetchImage(id)).status, 200);
    s.advance(1);
    const gone = await s.fetchImage(id);
    assert.equal(gone.status, 404);
    assert.equal((await s.fetchImage(id, 'HEAD')).status, 404);
    assert.deepEqual(await gone.json(), { error: 'not found' });
  });

  t('an upload clears expired images and keeps live ones', async (mk) => {
    const s = setup(mk);
    const old = (await s.upload(png(2 * MB + 5))).body.id;
    s.advance(3 * DAY);
    const mid = (await s.upload(png())).body.id;
    s.advance(4 * DAY);
    const fresh = (await s.upload(jpeg(), 'image/jpeg')).body.id;
    assert.equal((await s.fetchImage(old)).status, 404);
    assert.equal((await s.fetchImage(mid)).status, 200);
    assert.equal((await s.fetchImage(fresh)).status, 200);
    if (s.keys) assert.deepEqual((await s.keys()).filter((k) => k.includes(old)), []);
  });

  t('5 MB is accepted and read back intact; one byte more is 413', async (mk) => {
    const s = setup(mk);
    const max = png(5 * MB);
    const up = await s.upload(max);
    assert.equal(up.status, 201);
    assert.deepEqual(Buffer.from(await (await s.fetchImage(up.body.id)).arrayBuffer()), max);
    const over = await s.upload(png(5 * MB + 1));
    assert.equal(over.status, 413);
    assert.match(over.body.error, /at most 5242880 bytes/);
  });

  t('an oversized body is refused from Content-Length alone', async (mk) => {
    const s = setup(mk);
    const res = await s.post('/agent/images', '{}', { Authorization: `Bearer ${env.AGENT_SHARED_SECRET}`, 'Content-Length': String(8 * MB) });
    assert.equal(res.status, 413);
  });

  t('only image/jpeg and image/png are accepted', async (mk) => {
    const s = setup(mk);
    for (const type of ['image/gif', 'image/webp', 'text/html', 'image/svg+xml', 'IMAGE/PNG', '', 'toString']) {
      assert.equal((await s.upload(png(), type)).status, 415, type);
    }
    assert.equal((await s.post('/agent/images', { dataBase64: png().toString('base64') })).status, 415);
    assert.equal((await s.post('/agent/images', { contentType: 7, dataBase64: 'AAAA' })).status, 415);
  });

  t('bytes that are not the declared type are 400', async (mk) => {
    const s = setup(mk);
    assert.equal((await s.upload(jpeg(), 'image/png')).status, 400);
    assert.equal((await s.upload(png(), 'image/jpeg')).status, 400);
    assert.equal((await s.upload(Buffer.from('<script>alert(1)</script>'), 'image/png')).status, 400);
    assert.equal((await s.upload(Buffer.from(PNG_HEAD.slice(0, 4)), 'image/png')).status, 400);
  });

  t('malformed uploads are 400', async (mk) => {
    const s = setup(mk);
    assert.equal((await s.post('/agent/images', { contentType: 'image/png', dataBase64: '***not base64***' })).status, 400);
    assert.equal((await s.post('/agent/images', { contentType: 'image/png', dataBase64: '' })).status, 400);
    assert.equal((await s.post('/agent/images', { contentType: 'image/png' })).status, 400);
    assert.equal((await s.post('/agent/images', { contentType: 'image/png', dataBase64: 12 })).status, 400);
    assert.equal((await s.post('/agent/images', 'not json')).status, 400);
    assert.equal((await s.post('/agent/images', 'null')).status, 415);
  });

  t('unknown and malformed ids are 404', async (mk) => {
    const s = setup(mk);
    const { id } = (await s.upload(png())).body;
    for (const bad of ['0'.repeat(32), 'nope', '', id.toUpperCase(), `${id}:0000`, `${id}/x`, id.slice(1)]) {
      assert.equal((await s.fetchImage(bad)).status, 404, bad);
    }
    assert.equal((await s.post(`/img/${id}`, {})).status, 404);
  });

  t('an image push with an item id is sent without a quote token and completes the item', async (mk) => {
    const s = setup(mk);
    await s.deliver({
      type: 'message', timestamp: T0, webhookEventId: 'EV1', replyToken: 'RT1',
      source: { type: 'group', groupId: 'C_ON', userId: 'U_M' },
      message: { id: 'M1', type: 'text', text: '小幫手 畫一張圖', quoteToken: 'QT1' },
    });
    const { url } = (await s.upload(png())).body;
    const image = { type: 'image', originalContentUrl: url, previewImageUrl: url };
    const res = await s.post('/agent/push', { groupId: 'C_ON', id: 'EV1', messages: [image] });
    assert.equal(res.status, 200);
    assert.deepEqual(s.pushes, [{ to: 'C_ON', messages: [image] }]);
    assert.equal((await s.item('EV1')).status, 'pushed');
    assert.equal((await s.post('/agent/push', { groupId: 'C_ON', id: 'EV1', messages: [image] })).status, 409);
  });
}

test('default limits: 5 MB and 7 days', () => {
  assert.equal(DEFAULTS.imageMaxBytes, 5 * MB);
  assert.equal(DEFAULTS.imageTtlMs, 7 * DAY);
});

// ---- reply.mjs --push-image-to against the real Node bridge and a mock LINE API ----

async function withBridge(fn) {
  const lineCalls = [];
  const line = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      lineCalls.push({ path: req.url, body: body ? JSON.parse(body) : null });
      res.setHeader('Content-Type', 'application/json');
      res.end(req.url.endsWith('/members/count') ? '{"count":3}' : '{}');
    });
  });
  await new Promise((r) => line.listen(0, '127.0.0.1', r));
  const server = await startNodeBridge({ env, config: config(), lineBase: `http://127.0.0.1:${line.address().port}` });
  const bridgeUrl = `http://127.0.0.1:${server.address().port}`;
  const dir = await mkdtemp(join(tmpdir(), 'bridge-img-'));
  const cli = async (...args) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../agent/reply.mjs', import.meta.url)), ...args], {
      env: { ...process.env, BRIDGE_URL: bridgeUrl, AGENT_SHARED_SECRET: env.AGENT_SHARED_SECRET },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    const code = await new Promise((r) => child.on('close', r));
    return { code, out };
  };
  const save = async (name, data) => { const p = join(dir, name); await writeFile(p, data); return p; };
  const pushed = () => lineCalls.filter((c) => c.path === '/v2/bot/message/push').map((c) => c.body);
  try {
    await fn({ cli, save, pushed, bridgeUrl });
  } finally {
    await rm(dir, { recursive: true, force: true });
    await new Promise((r) => server.close(r));
    await new Promise((r) => line.close(r));
  }
}

const download = async (url) => {
  const res = await fetch(url);
  return { status: res.status, type: res.headers.get('Content-Type'), data: Buffer.from(await res.arrayBuffer()) };
};

test('reply.mjs --push-image-to uploads the file and pushes it as an image message', async () => {
  await withBridge(async ({ cli, save, pushed, bridgeUrl }) => {
    const data = jpeg(4000);
    const r = await cli('--push-image-to', 'C_ON', await save('a.jpg', data));
    assert.equal(r.code, 0, r.out);
    const [push] = pushed();
    assert.equal(push.to, 'C_ON');
    assert.equal(push.messages.length, 1);
    const [m] = push.messages;
    assert.deepEqual(Object.keys(m).sort(), ['originalContentUrl', 'previewImageUrl', 'type']);
    assert.equal(m.type, 'image');
    assert.equal(m.previewImageUrl, m.originalContentUrl);
    assert.ok(m.originalContentUrl.startsWith(`${bridgeUrl}/img/`));
    assert.deepEqual(await download(m.originalContentUrl), { status: 200, type: 'image/jpeg', data });
  });
});

test('reply.mjs --push-image-to --item answers that item; --preview uploads a separate preview', async () => {
  await withBridge(async ({ cli, save, pushed, bridgeUrl }) => {
    const body = JSON.stringify({ events: [{
      type: 'message', timestamp: Date.now(), webhookEventId: 'EV1', replyToken: 'RT1',
      source: { type: 'group', groupId: 'C_ON', userId: 'U_M' },
      message: { id: 'M1', type: 'text', text: '小幫手 畫一張圖', quoteToken: 'QT1' },
    }] });
    await fetch(`${bridgeUrl}/webhook`, { method: 'POST', headers: { 'X-Line-Signature': await lineSignature(env.LINE_CHANNEL_SECRET, body) }, body });
    const big = png(MB + 1);
    const small = jpeg(500);
    const args = ['--push-image-to', 'C_ON', '--item', 'EV1', await save('big.png', big), '--preview', await save('small.jpg', small)];
    const r = await cli(...args);
    assert.equal(r.code, 0, r.out);
    const [m] = pushed()[0].messages;
    assert.equal(m.quoteToken, undefined);
    assert.deepEqual(await download(m.originalContentUrl), { status: 200, type: 'image/png', data: big });
    assert.deepEqual(await download(m.previewImageUrl), { status: 200, type: 'image/jpeg', data: small });
    const item = await (await fetch(`${bridgeUrl}/agent/items/EV1`, { headers: { Authorization: `Bearer ${env.AGENT_SHARED_SECRET}` } })).json();
    assert.equal(item.item.status, 'pushed');
    // The item is done: a second image answer is refused and nothing more reaches LINE.
    const again = await cli(...args);
    assert.equal(again.code, 1);
    assert.match(again.out, /^409 /);
    assert.equal(pushed().length, 1);
  });
});

test('reply.mjs --push-image-to refuses bad input before pushing', async () => {
  await withBridge(async ({ cli, save, pushed }) => {
    const over1mb = await cli('--push-image-to', 'C_ON', await save('big.png', png(MB + 1)));
    assert.equal(over1mb.code, 2);
    assert.match(over1mb.out, /--preview/);
    const notImage = await cli('--push-image-to', 'C_ON', await save('a.txt', Buffer.from('hello')));
    assert.equal(notImage.code, 2);
    assert.match(notImage.out, /not a JPEG or PNG/);
    const over5mb = await cli('--push-image-to', 'C_ON', await save('huge.png', png(5 * MB + 1)), '--preview', await save('s.png', png(100)));
    assert.equal(over5mb.code, 1);
    assert.match(over5mb.out, /^413 /);
    const missing = await cli('--push-image-to', 'C_ON', '/nonexistent/a.png');
    assert.equal(missing.code, 2);
    assert.match(missing.out, /ENOENT/);
    for (const args of [['--push-image-to'], ['--push-image-to', 'C_ON'], ['--push-image-to', 'C_ON', 'a.png', 'b.png'], ['--push-image-to', 'C_ON', 'a.png', '--item']]) {
      assert.equal((await cli(...args)).code, 2, args.join(' '));
    }
    const disabled = await cli('--push-image-to', 'C_NOPE', await save('ok.png', png(100)));
    assert.equal(disabled.code, 1);
    assert.match(disabled.out, /^403 /);
    assert.deepEqual(pushed(), []);
  });
});
