#!/usr/bin/env node
// Agent answers one item:  node reply.mjs <itemId> "<text>" [--push] [--interim]
//   --push     allow paid push fallback when the replyToken window has passed
//   --interim  "working on it": send the reply but keep the item open, so the result can
//              follow with --push-to <to> "<text>" --item <itemId> and still quote the message
// Agent finishes without answering:  node reply.mjs <itemId> --ack "<note>"
// Agent speaks first:  node reply.mjs --push-to <groupId|userId> "<text>" [--item <itemId>]
//   --item  answer that item by push; the bridge refuses it once the item is done or expired
// Agent posts a picture:  node reply.mjs --push-image-to <groupId|userId> <file> [--preview <file>] [--item <itemId>]
//   Uploads the JPEG/PNG (at most 5 MB) to the bridge and pushes it as an image message.
//   LINE caps the preview image at 1 MB: a bigger file needs --preview <smaller JPEG/PNG>.
// Agent posts a video:  node reply.mjs --push-video-to <groupId|userId> <mp4 file> [--preview <jpg file>] [--item <itemId>]
//   Uploads the MP4 (at most 20 MB) and pushes it as a video message. LINE needs a preview image:
//   without --preview (a JPEG or PNG of at most 1 MB) a built-in placeholder picture is used.
// Agent posts a sound:  node reply.mjs --push-audio-to <groupId|userId> <m4a file> --duration <ms> [--item <itemId>]
//   Uploads the M4A or MP3 (at most 20 MB) and pushes it as an audio message. LINE shows --duration as the length.
const BRIDGE_URL = process.env.BRIDGE_URL ?? 'http://127.0.0.1:8787';
const SECRET = process.env.AGENT_SHARED_SECRET ?? 'PLACEHOLDER_AGENT_SECRET';
if (!process.env.BRIDGE_URL) console.error(`reply: BRIDGE_URL is not set, using ${BRIDGE_URL}. Set it to your Worker URL.`);
if (!process.env.AGENT_SHARED_SECRET) console.error('reply: AGENT_SHARED_SECRET is not set, using a placeholder that only a MOCK_MODE=1 bridge accepts.');
const [id, ...rest] = process.argv.slice(2);
if (!id) {
  console.error('usage: reply.mjs <itemId> "<text>" [--push] [--interim] | <itemId> --ack "<note>" | --push-to <groupId|userId> "<text>" [--item <itemId>] | --push-image-to <groupId|userId> <file> [--preview <file>] [--item <itemId>] | --push-video-to <groupId|userId> <mp4 file> [--preview <jpg file>] [--item <itemId>] | --push-audio-to <groupId|userId> <m4a file> --duration <ms> [--item <itemId>]');
  process.exit(2);
}

const headers = { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' };
let res;
if (id === '--push-video-to' || id === '--push-audio-to') {
  const video = id === '--push-video-to';
  const usage = () => {
    console.error(video
      ? 'usage: reply.mjs --push-video-to <groupId|userId> <mp4 file> [--preview <jpg file>] [--item <itemId>]'
      : 'usage: reply.mjs --push-audio-to <groupId|userId> <m4a file> --duration <ms> [--item <itemId>]');
    process.exit(2);
  };
  const [to, ...more] = rest;
  const valued = ['--item', video ? '--preview' : '--duration'];
  const opts = {};
  const files = [];
  for (let i = 0; i < more.length; i++) {
    if (valued.includes(more[i])) {
      if (!more[i + 1]) usage();
      opts[more[i]] = more[++i];
    } else files.push(more[i]);
  }
  if (!to || to.startsWith('--') || files.length !== 1 || files[0].startsWith('--')) usage();
  const duration = Number(opts['--duration']);
  if (!video && !(Number.isInteger(duration) && duration > 0)) usage();

  const { readFile } = await import('node:fs/promises');
  const PREVIEW_MAX = 1024 * 1024;
  // A 320x180 dark frame with a play triangle (JPEG), for a video sent without --preview.
  const PLACEHOLDER_PREVIEW = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAC0AUADASIAAhEBAxEB/8QAGgABAQADAQEAAAAAAAAAAAAAAAcCBQYEA//EAC4QAQACAQMDAgYBAwUAAAAAAAABAgMEBREhMUEGEhMyNVF0smEiQlIUNIGR8P/EABQBAQAAAAAAAAAAAAAAAAAAAAD/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwDiQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAZY6Xy5K48dLXveYrWtY5mZntEQxe7Yvr+3flYv3hS989L7fvNrZslbYdVMcfGx+eInj3R2nx/PSI5BJhuN79Obhs+S9suK2TTRP9OopHNZjpxz/j3iOvnty04AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAPdsX1/bvysX7ws6MbF9f278rF+8LODHJSmXHbHkpW9LxNbVtHMTE94mHJ756H0mrrbNtU10uomefZaZ+FPWefvNe/jp0448uuARPcNBq9t1M6bXYbYssRFuJmJ5ifMTHSXmW3W6LS6/Tzg1mCmbHP8AbeOeJ445j7T1nrHVwu/ehs2D4uq2i3xcUc2/088++sdOlZ/u8/aenmQcYMslL4slseSlqXpM1tW0cTEx3iYYgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA92xfX9u/KxfvCzoxsX1/bvysX7ws4AAAANbvGxaDecXs1eLjJHHtzU4jJWI8c8dus9J6dU73z0nuG02tkx1tqtLEc/Gx1+XpMz7q8zMccT17duvhVmu3Xe9v2jH7tbqK1vMc1xV63t344j/AImOZ6fyCNjZb9uOn3Pc8up02jppqXvM8xz7r9utuvHPTnpHnrz3a0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHu2L6/t35WL94WdGNi+v7d+Vi/eFnAAAfHVanBo9Nk1OqyVx4ccc2tbx/wC+zm989baPQWtg2+tdZn4+eto+FXmJ8x83HTpH378uB3TddZu2pnPrc1rzzM1pzPtpz4rHjtH/AF1B1e+eu5tW2DZaWpPP+4yRHiZ+Ws/fp1n7z08uKz582oy2zajLfLkt3ve02mfHeWAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD3bF9f278rF+8LOiu05sen3fRZ81vbjxail72454iLRMy6PfPXGr1drYdqi2l08xx77RHxZ6Tz94r38denPPgHX736j2/Z8d65ctcmpiP6dPSebTPTjn/AB7xPXx25T3fPVG4bzW2HJauHSzPPwcfniZ490958fx0ieGmyXvlyWyZL2ve8za1rTzMzPeZliAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/2Q==';
  const isMp4 = (d) => d.subarray(4, 8).toString('latin1') === 'ftyp';
  const isMp3 = (d) => d.subarray(0, 3).toString('latin1') === 'ID3' || (d[0] === 0xff && (d[1] & 0xe0) === 0xe0);
  const isJpeg = (d) => d[0] === 0xff && d[1] === 0xd8;
  const isPng = (d) => d.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  // Checked in order; JPEG comes before MP3 because both start with 0xff.
  const KINDS = {
    video: { what: 'an MP4 file', types: [[isMp4, 'video/mp4']] },
    audio: { what: 'an M4A or MP3 file', types: [[isMp4, 'audio/mp4'], [isMp3, 'audio/mpeg']] },
    preview: { what: 'a JPEG or PNG file', types: [[isJpeg, 'image/jpeg'], [isPng, 'image/png']] },
  };
  const load = async (path, kind) => {
    const data = await readFile(path).catch((err) => { console.error(`${path}: ${err.code ?? err.message}`); process.exit(2); });
    const contentType = KINDS[kind].types.find(([is]) => is(data))?.[1];
    if (!contentType) { console.error(`${path}: not ${KINDS[kind].what}`); process.exit(2); }
    return { data, contentType };
  };
  const upload = async ({ data, contentType }) => {
    const r = await fetch(`${BRIDGE_URL}/agent/media`, { method: 'POST', headers, body: JSON.stringify({ contentType, dataBase64: data.toString('base64') }) });
    const text = await r.text();
    if (!r.ok) { console.log(r.status, text); process.exit(1); }
    return JSON.parse(text).url;
  };

  const original = await load(files[0], video ? 'video' : 'audio');
  let message;
  if (video) {
    const preview = opts['--preview']
      ? await load(opts['--preview'], 'preview')
      : { data: Buffer.from(PLACEHOLDER_PREVIEW, 'base64'), contentType: 'image/jpeg' };
    if (preview.data.length > PREVIEW_MAX) {
      console.error(`${opts['--preview']}: ${preview.data.length} bytes; LINE allows at most ${PREVIEW_MAX} for the preview image. Use a smaller --preview file.`);
      process.exit(2);
    }
    message = { type: 'video', originalContentUrl: await upload(original), previewImageUrl: await upload(preview) };
  } else {
    message = { type: 'audio', originalContentUrl: await upload(original), duration };
  }
  res = await fetch(`${BRIDGE_URL}/agent/push`, {
    method: 'POST', headers,
    body: JSON.stringify({ [to.startsWith('U') ? 'userId' : 'groupId']: to, id: opts['--item'], messages: [message] }),
  });
} else if (id === '--push-image-to') {
  const usage = () => { console.error('usage: reply.mjs --push-image-to <groupId|userId> <file> [--preview <file>] [--item <itemId>]'); process.exit(2); };
  const [to, ...more] = rest;
  const opts = {};
  const files = [];
  for (let i = 0; i < more.length; i++) {
    if (more[i] === '--item' || more[i] === '--preview') {
      if (!more[i + 1]) usage();
      opts[more[i]] = more[++i];
    } else files.push(more[i]);
  }
  if (!to || to.startsWith('--') || files.length !== 1) usage();

  const { readFile } = await import('node:fs/promises');
  const PREVIEW_MAX = 1_000_000; // LINE: preview image at most 1 MB
  const load = async (path) => {
    const data = await readFile(path).catch((err) => { console.error(`${path}: ${err.code ?? err.message}`); process.exit(2); });
    const contentType = data[0] === 0xff && data[1] === 0xd8 ? 'image/jpeg'
      : data.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) ? 'image/png' : null;
    if (!contentType) { console.error(`${path}: not a JPEG or PNG file`); process.exit(2); }
    return { path, data, contentType };
  };
  const upload = async ({ data, contentType }) => {
    const r = await fetch(`${BRIDGE_URL}/agent/images`, { method: 'POST', headers, body: JSON.stringify({ contentType, dataBase64: data.toString('base64') }) });
    const text = await r.text();
    if (!r.ok) { console.log(r.status, text); process.exit(1); }
    return JSON.parse(text).url;
  };

  const original = await load(files[0]);
  const preview = opts['--preview'] ? await load(opts['--preview']) : original;
  if (preview.data.length > PREVIEW_MAX) {
    console.error(`${preview.path}: ${preview.data.length} bytes; LINE allows at most ${PREVIEW_MAX} for the preview image. ${opts['--preview'] ? 'Use a smaller --preview file.' : 'Pass --preview <smaller JPEG/PNG>, or shrink the image.'}`);
    process.exit(2);
  }
  const originalContentUrl = await upload(original);
  const previewImageUrl = preview === original ? originalContentUrl : await upload(preview);
  res = await fetch(`${BRIDGE_URL}/agent/push`, {
    method: 'POST', headers,
    body: JSON.stringify({ [to.startsWith('U') ? 'userId' : 'groupId']: to, id: opts['--item'], messages: [{ type: 'image', originalContentUrl, previewImageUrl }] }),
  });
} else if (id === '--push-to') {
  const [to, ...more] = rest;
  const at = more.indexOf('--item');
  const itemId = at === -1 ? undefined : more[at + 1];
  const words = at === -1 ? more : more.filter((_, i) => i !== at && i !== at + 1);
  if (!to || !words.length || (at !== -1 && !itemId)) { console.error('usage: reply.mjs --push-to <groupId|userId> "<text>" [--item <itemId>]'); process.exit(2); }
  res = await fetch(`${BRIDGE_URL}/agent/push`, {
    method: 'POST', headers,
    body: JSON.stringify({ [to.startsWith('U') ? 'userId' : 'groupId']: to, id: itemId, messages: [{ type: 'text', text: words.join(' ') }] }),
  });
} else if (rest[0] === '--ack') {
  res = await fetch(`${BRIDGE_URL}/agent/ack`, { method: 'POST', headers, body: JSON.stringify({ id, note: rest[1] ?? '' }) });
} else {
  const flags = ['--push', '--interim'];
  const allowPush = rest.includes('--push');
  const interim = rest.includes('--interim');
  const text = rest.filter((a) => !flags.includes(a)).join(' ');
  res = await fetch(`${BRIDGE_URL}/agent/reply`, {
    method: 'POST', headers, body: JSON.stringify({ id, allowPush, interim, messages: [{ type: 'text', text }] }),
  });
}
console.log(res.status, await res.text());
process.exit(res.ok ? 0 : 1);
