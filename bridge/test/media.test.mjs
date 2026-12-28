// Media hosting: POST /agent/media and GET /media/:id for image, video, and audio files,
// Range reads, the image routes staying as they were, and the reply.mjs video and audio pushes.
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

// A file of `size` bytes that starts like the given type; the rest is a varying pattern.
function file(head, size = 64) {
  const b = Buffer.alloc(size);
  for (let i = 0; i < size; i++) b[i] = (i * 31 + (i >> 8)) & 0xff;
  Buffer.from(head).copy(b);
  return b;
}
const png = (size) => file([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], size);
const jpeg = (size) => file([0xff, 0xd8, 0xff, 0xe0], size);
const mp4 = (size) => file([0, 0, 0, 0x20, ...Buffer.from('ftypisom')], size);
const m4a = (size) => file([0, 0, 0, 0x20, ...Buffer.from('ftypM4A ')], size);
const mp3Tagged = (size) => file(Buffer.from('ID3\x04'), size);
const mp3Bare = (size) => file([0xff, 0xfb, 0x90, 0x00], size);

const ACCEPTED = [
  ['image/jpeg', jpeg], ['image/png', png], ['video/mp4', mp4],
  ['audio/mp4', m4a], ['audio/x-m4a', m4a], ['audio/mpeg', mp3Tagged], ['audio/mpeg', mp3Bare],
];

const stores = {
  memory: () => memoryStore(config()),
  durable: () => durableStore(fakeStorage(), { initialConfig: config }),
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
  const bridge = createBridge({ store: mk(), env: { ...env, ...extraEnv }, line, now: () => t, opts });
  const auth = { Authorization: `Bearer ${env.AGENT_SHARED_SECRET}`, 'Content-Type': 'application/json' };
  const post = async (path, body, headers = auth) => {
    const res = await bridge.fetch(new Request(`https://bridge.test${path}`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) }));
    return { status: res.status, body: await res.json() };
  };
  return {
    pushes, post,
    advance: (ms) => { t += ms; },
    upload: (data, contentType, { path = '/agent/media', headers } = {}) => post(path, { contentType, dataBase64: data.toString('base64') }, headers),
    // No Authorization header: the media URL is public.
    get: (path, { method = 'GET', range } = {}) => bridge.fetch(new Request(`https://bridge.test${path}`, { method, headers: range ? { Range: range } : {} })),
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

  t('every accepted type uploads to /agent/media and is served publicly from /media/:id', async (mk) => {
    const s = setup(mk);
    for (const [type, make] of ACCEPTED) {
      const data = make(300);
      const up = await s.upload(data, type);
      assert.equal(up.status, 201, type);
      assert.match(up.body.id, /^[0-9a-f]{32}$/);
      assert.equal(up.body.url, `https://bridge.test/media/${up.body.id}`);
      assert.equal(up.body.expiresAt, T0 + 7 * DAY);
      const res = await s.get(`/media/${up.body.id}`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('Content-Type'), type);
      assert.equal(res.headers.get('Content-Length'), String(data.length));
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), data);
    }
  });

  t('media url uses PUBLIC_BASE_URL when set', async (mk) => {
    const s = setup(mk, { extraEnv: { PUBLIC_BASE_URL: 'https://jarvis-line-bridge.bzh889.workers.dev/' } });
    const up = await s.upload(mp4(), 'video/mp4');
    assert.equal(up.body.url, `https://jarvis-line-bridge.bzh889.workers.dev/media/${up.body.id}`);
  });

  t('media upload needs the agent secret; reading does not', async (mk) => {
    const s = setup(mk);
    assert.equal((await s.upload(mp4(), 'video/mp4', { headers: { 'Content-Type': 'application/json' } })).status, 401);
    assert.equal((await s.upload(mp4(), 'video/mp4', { headers: { Authorization: 'Bearer wrong' } })).status, 401);
    const { id } = (await s.upload(mp4(), 'video/mp4')).body;
    assert.equal((await s.get(`/media/${id}`)).status, 200);
  });

  t('20 MB is accepted and read back intact; one byte more is 413', async (mk) => {
    const s = setup(mk);
    const max = mp4(20 * MB);
    const up = await s.upload(max, 'video/mp4');
    assert.equal(up.status, 201);
    assert.ok(Buffer.from(await (await s.get(`/media/${up.body.id}`)).arrayBuffer()).equals(max));
    const over = await s.upload(mp4(20 * MB + 1), 'video/mp4');
    assert.equal(over.status, 413);
    assert.match(over.body.error, /at most 20971520 bytes/);
  });

  t('an oversized media body is refused from Content-Length alone', async (mk) => {
    const s = setup(mk);
    const res = await s.post('/agent/media', '{}', { Authorization: `Bearer ${env.AGENT_SHARED_SECRET}`, 'Content-Length': String(30 * MB) });
    assert.equal(res.status, 413);
  });

  t('other content types are 415', async (mk) => {
    const s = setup(mk);
    for (const type of ['application/pdf', 'video/quicktime', 'audio/wav', 'image/gif', 'text/html', 'VIDEO/MP4', '', 'toString']) {
      assert.equal((await s.upload(mp4(), type)).status, 415, type);
    }
    assert.equal((await s.post('/agent/media', { dataBase64: mp4().toString('base64') })).status, 415);
    assert.equal((await s.post('/agent/media', { contentType: 7, dataBase64: 'AAAA' })).status, 415);
  });

  t('bytes that are not the declared media type are 400', async (mk) => {
    const s = setup(mk);
    assert.equal((await s.upload(jpeg(), 'video/mp4')).status, 400);
    assert.equal((await s.upload(mp4(), 'audio/mpeg')).status, 400);
    assert.equal((await s.upload(jpeg(), 'audio/mpeg')).status, 400); // JPEG also starts with 0xff
    assert.equal((await s.upload(mp3Tagged(), 'audio/mp4')).status, 400);
    assert.equal((await s.upload(mp4(), 'image/png')).status, 400);
    assert.equal((await s.upload(Buffer.from('<script>alert(1)</script>'), 'video/mp4')).status, 400);
    assert.equal((await s.upload(Buffer.from([0, 0, 0, 0x20, 0x66, 0x74]), 'video/mp4')).status, 400);
  });

  t('malformed media uploads are 400', async (mk) => {
    const s = setup(mk);
    assert.equal((await s.post('/agent/media', { contentType: 'video/mp4', dataBase64: '***not base64***' })).status, 400);
    assert.equal((await s.post('/agent/media', { contentType: 'video/mp4', dataBase64: '' })).status, 400);
    assert.equal((await s.post('/agent/media', { contentType: 'video/mp4' })).status, 400);
    assert.equal((await s.post('/agent/media', 'not json')).status, 400);
  });

  t('media expires after 7 days; unknown ids and other methods are 404', async (mk) => {
    const s = setup(mk);
    const { id } = (await s.upload(m4a(), 'audio/mp4')).body;
    for (const bad of ['0'.repeat(32), 'nope', '', id.toUpperCase(), `${id}/x`]) assert.equal((await s.get(`/media/${bad}`)).status, 404, bad);
    assert.equal((await s.post(`/media/${id}`, {})).status, 404);
    s.advance(7 * DAY - 1);
    assert.equal((await s.get(`/media/${id}`)).status, 200);
    s.advance(1);
    assert.equal((await s.get(`/media/${id}`)).status, 404);
    assert.equal((await s.get(`/media/${id}`, { method: 'HEAD' })).status, 404);
  });

  t('/agent/images keeps its own rules: images only, 5 MB, urls under /img/', async (mk) => {
    const s = setup(mk);
    const images = { path: '/agent/images' };
    for (const [type, make] of ACCEPTED.filter(([type]) => !type.startsWith('image/'))) {
      assert.equal((await s.upload(make(), type, images)).status, 415, type);
    }
    const over = await s.upload(png(5 * MB + 1), 'image/png', images);
    assert.equal(over.status, 413);
    assert.match(over.body.error, /^image must be at most 5242880 bytes/);
    assert.equal((await s.upload(png(5 * MB + 1), 'image/png')).status, 201); // the media route takes the same file
    const up = await s.upload(png(), 'image/png', images);
    assert.equal(up.body.url, `https://bridge.test/img/${up.body.id}`);
  });

  t('a hosted file is readable from /img/ and /media/ alike, whichever route took it', async (mk) => {
    const s = setup(mk);
    const data = png(500);
    const viaImages = (await s.upload(data, 'image/png', { path: '/agent/images' })).body.id;
    const viaMedia = (await s.upload(data, 'image/png')).body.id;
    for (const path of [`/img/${viaImages}`, `/media/${viaImages}`, `/img/${viaMedia}`, `/media/${viaMedia}`]) {
      const res = await s.get(path);
      assert.equal(res.status, 200, path);
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), data, path);
    }
  });

  t('Range reads return 206 with the requested bytes', async (mk) => {
    const s = setup(mk);
    const data = mp4(2 * MB + 1000); // spans chunk boundaries in the durable store
    const { id } = (await s.upload(data, 'video/mp4')).body;
    const whole = await s.get(`/media/${id}`);
    assert.equal(whole.headers.get('Accept-Ranges'), 'bytes');
    assert.equal(whole.headers.get('Content-Range'), null);
    const size = data.length;
    const cases = [
      ['bytes=0-1', 0, 1],
      [`bytes=${MB - 2}-${MB + 2}`, MB - 2, MB + 2],
      [`bytes=${size - 10}-`, size - 10, size - 1],
      ['bytes=-100', size - 100, size - 1],
      [`bytes=100-${size + 999}`, 100, size - 1],
      [`bytes=-${size + 5}`, 0, size - 1],
    ];
    for (const [range, start, end] of cases) {
      const res = await s.get(`/media/${id}`, { range });
      assert.equal(res.status, 206, range);
      assert.equal(res.headers.get('Content-Range'), `bytes ${start}-${end}/${size}`, range);
      assert.equal(res.headers.get('Content-Length'), String(end - start + 1), range);
      assert.equal(res.headers.get('Content-Type'), 'video/mp4');
      assert.ok(Buffer.from(await res.arrayBuffer()).equals(data.subarray(start, end + 1)), range);
    }
    const head = await s.get(`/media/${id}`, { method: 'HEAD', range: 'bytes=0-9' });
    assert.equal(head.status, 206);
    assert.equal(head.headers.get('Content-Length'), '10');
    assert.equal((await head.arrayBuffer()).byteLength, 0);
  });

  t('a Range past the end is 416; a Range this does not parse serves the whole file', async (mk) => {
    const s = setup(mk);
    const data = mp4(1000);
    const { id } = (await s.upload(data, 'video/mp4')).body;
    for (const range of ['bytes=1000-', 'bytes=5000-6000', 'bytes=-0']) {
      const res = await s.get(`/media/${id}`, { range });
      assert.equal(res.status, 416, range);
      assert.equal(res.headers.get('Content-Range'), 'bytes */1000', range);
    }
    for (const range of ['bytes=0-1,5-6', 'items=0-1', 'bytes=9-2', 'bytes=-', 'bytes=a-b']) {
      const res = await s.get(`/media/${id}`, { range });
      assert.equal(res.status, 200, range);
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), data, range);
    }
  });

  t('a video push with an item id is sent without a quote token and completes the item', async (mk) => {
    const s = setup(mk);
    await s.deliver({
      type: 'message', timestamp: T0, webhookEventId: 'EV1', replyToken: 'RT1',
      source: { type: 'group', groupId: 'C_ON', userId: 'U_M' },
      message: { id: 'M1', type: 'text', text: '小幫手 剪一段影片', quoteToken: 'QT1' },
    });
    const video = { type: 'video', originalContentUrl: (await s.upload(mp4(), 'video/mp4')).body.url, previewImageUrl: (await s.upload(jpeg(), 'image/jpeg')).body.url };
    assert.equal((await s.post('/agent/push', { groupId: 'C_ON', id: 'EV1', messages: [video] })).status, 200);
    assert.deepEqual(s.pushes, [{ to: 'C_ON', messages: [video] }]);
    assert.equal((await s.item('EV1')).status, 'pushed');
  });
}

test('default media limit is 20 MB', () => {
  assert.equal(DEFAULTS.mediaMaxBytes, 20 * MB);
});

// reply.mjs as a real process against the Node bridge over HTTP, with a mock LINE API behind it.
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
  const dir = await mkdtemp(join(tmpdir(), 'bridge-media-'));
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
  const deliver = async (id) => {
    const body = JSON.stringify({ events: [{
      type: 'message', timestamp: Date.now(), webhookEventId: id, replyToken: `RT_${id}`,
      source: { type: 'group', groupId: 'C_ON', userId: 'U_M' },
      message: { id: `M_${id}`, type: 'text', text: '小幫手 給我檔案', quoteToken: `QT_${id}` },
    }] });
    await fetch(`${bridgeUrl}/webhook`, { method: 'POST', headers: { 'X-Line-Signature': await lineSignature(env.LINE_CHANNEL_SECRET, body) }, body });
  };
  const status = async (id) => (await (await fetch(`${bridgeUrl}/agent/items/${id}`, { headers: { Authorization: `Bearer ${env.AGENT_SHARED_SECRET}` } })).json()).item.status;
  try {
    await fn({ cli, save, pushed, deliver, status, bridgeUrl });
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

test('reply.mjs --push-video-to without --preview pushes the video with the built-in placeholder preview', async () => {
  await withBridge(async ({ cli, save, pushed, bridgeUrl }) => {
    const data = mp4(6 * MB); // over the image limit: the CLI must use the media route
    const r = await cli('--push-video-to', 'C_ON', await save('a.mp4', data));
    assert.equal(r.code, 0, r.out);
    const [push] = pushed();
    assert.equal(push.to, 'C_ON');
    assert.equal(push.messages.length, 1);
    const [m] = push.messages;
    assert.deepEqual(Object.keys(m).sort(), ['originalContentUrl', 'previewImageUrl', 'type']);
    assert.equal(m.type, 'video');
    assert.ok(m.originalContentUrl.startsWith(`${bridgeUrl}/media/`));
    const video = await download(m.originalContentUrl);
    assert.equal(video.type, 'video/mp4');
    assert.ok(video.data.equals(data));
    const preview = await download(m.previewImageUrl);
    assert.equal(preview.status, 200);
    assert.equal(preview.type, 'image/jpeg');
    // A complete JPEG (start and end markers) within LINE's 1 MB preview limit.
    assert.deepEqual([...preview.data.subarray(0, 3)], [0xff, 0xd8, 0xff]);
    assert.deepEqual([...preview.data.subarray(-2)], [0xff, 0xd9]);
    assert.ok(preview.data.length > 100 && preview.data.length <= MB);
  });
});

test('reply.mjs --push-video-to --preview --item uploads that preview and answers the item', async () => {
  await withBridge(async ({ cli, save, pushed, deliver, status }) => {
    await deliver('EV1');
    const data = mp4(3000);
    const thumb = jpeg(700);
    const args = ['--push-video-to', 'C_ON', '--item', 'EV1', await save('a.mp4', data), '--preview', await save('t.jpg', thumb)];
    const r = await cli(...args);
    assert.equal(r.code, 0, r.out);
    const [m] = pushed()[0].messages;
    assert.equal(m.quoteToken, undefined);
    assert.deepEqual(await download(m.originalContentUrl), { status: 200, type: 'video/mp4', data });
    assert.deepEqual(await download(m.previewImageUrl), { status: 200, type: 'image/jpeg', data: thumb });
    assert.equal(await status('EV1'), 'pushed');
    const again = await cli(...args);
    assert.equal(again.code, 1);
    assert.match(again.out, /^409 /);
    assert.equal(pushed().length, 1);
  });
});

test('reply.mjs --push-audio-to pushes an audio message with the duration; --item answers the item', async () => {
  await withBridge(async ({ cli, save, pushed, deliver, status, bridgeUrl }) => {
    await deliver('EV1');
    const data = m4a(5000);
    const r = await cli('--push-audio-to', 'C_ON', await save('a.m4a', data), '--duration', '61500', '--item', 'EV1');
    assert.equal(r.code, 0, r.out);
    const [m] = pushed()[0].messages;
    assert.deepEqual(Object.keys(m).sort(), ['duration', 'originalContentUrl', 'type']);
    assert.equal(m.type, 'audio');
    assert.equal(m.duration, 61500);
    assert.ok(m.originalContentUrl.startsWith(`${bridgeUrl}/media/`));
    assert.deepEqual(await download(m.originalContentUrl), { status: 200, type: 'audio/mp4', data });
    assert.equal(await status('EV1'), 'pushed');

    const mp3 = mp3Tagged(4000);
    const second = await cli('--push-audio-to', 'C_ON', '--duration', '1000', await save('b.mp3', mp3));
    assert.equal(second.code, 0, second.out);
    assert.deepEqual(await download(pushed()[1].messages[0].originalContentUrl), { status: 200, type: 'audio/mpeg', data: mp3 });
  });
});

test('reply.mjs video and audio pushes refuse bad input before pushing', async () => {
  await withBridge(async ({ cli, save, pushed }) => {
    const video = await save('ok.mp4', mp4(100));
    const audio = await save('ok.m4a', m4a(100));
    const text = await save('a.txt', Buffer.from('hello, not media'));

    const notVideo = await cli('--push-video-to', 'C_ON', text);
    assert.equal(notVideo.code, 2);
    assert.match(notVideo.out, /not an MP4 file/);
    const notAudio = await cli('--push-audio-to', 'C_ON', await save('a.jpg', jpeg(100)), '--duration', '1000');
    assert.equal(notAudio.code, 2);
    assert.match(notAudio.out, /not an M4A or MP3 file/);
    const badPreview = await cli('--push-video-to', 'C_ON', video, '--preview', text);
    assert.equal(badPreview.code, 2);
    assert.match(badPreview.out, /not a JPEG or PNG file/);
    const bigPreview = await cli('--push-video-to', 'C_ON', video, '--preview', await save('big.jpg', jpeg(MB + 1)));
    assert.equal(bigPreview.code, 2);
    assert.match(bigPreview.out, /at most 1048576/);
    const missing = await cli('--push-video-to', 'C_ON', '/nonexistent/a.mp4');
    assert.equal(missing.code, 2);
    assert.match(missing.out, /ENOENT/);

    const usageErrors = [
      ['--push-video-to'], ['--push-video-to', 'C_ON'], ['--push-video-to', 'C_ON', video, video],
      ['--push-video-to', 'C_ON', video, '--item'], ['--push-video-to', 'C_ON', video, '--preview'],
      ['--push-video-to', 'C_ON', video, '--duration', '1000'],
      ['--push-audio-to'], ['--push-audio-to', 'C_ON', audio], ['--push-audio-to', 'C_ON', '--duration', '1000'],
      ['--push-audio-to', 'C_ON', audio, '--duration'], ['--push-audio-to', 'C_ON', audio, '--duration', '0'],
      ['--push-audio-to', 'C_ON', audio, '--duration', '-5'], ['--push-audio-to', 'C_ON', audio, '--duration', '1.5'],
      ['--push-audio-to', 'C_ON', audio, '--duration', 'abc'], ['--push-audio-to', 'C_ON', audio, '--duration', '1000', '--preview', 'x.jpg'],
    ];
    for (const args of usageErrors) {
      const r = await cli(...args);
      assert.equal(r.code, 2, args.join(' '));
      assert.match(r.out, /^usage: /, args.join(' '));
    }

    const over = await cli('--push-video-to', 'C_ON', await save('huge.mp4', mp4(20 * MB + 1)));
    assert.equal(over.code, 1);
    assert.match(over.out, /^413 /);
    const disabled = await cli('--push-audio-to', 'C_NOPE', audio, '--duration', '1000');
    assert.equal(disabled.code, 1);
    assert.match(disabled.out, /^403 /);
    assert.deepEqual(pushed(), []);
  });
});
