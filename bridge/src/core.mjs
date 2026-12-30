// LINE bridge core. Web-standard Request/Response + WebCrypto only,
// so the same handler runs on Cloudflare Workers, Deno Deploy, and Node 22+.
//
// Data shapes
//   Config   { ownerUserId, groups: { [groupId]: GroupConfig } }
//   GroupConfig { enabled, trigger: 'mention' | 'all', features: string[], note }
//   Item     { id, kind: 'message' | 'join' | 'leave', source, text, replyToken,
//              lineTimestamp, receivedAt, group, triggeredBy, deadline }
//              deadline = receivedAt + itemDeadlineMs for messages, null for join/leave; absent
//              (legacy data) never expires. Past it, an unfinished item is completed with
//              result { via: 'expired' } the first time anyone looks at it.
//              Stored items also carry status 'queued' | 'leased' | 'interim' | 'done', leaseUntil, result
//              (result.via: 'reply' | 'push' | 'none' | 'expired') and, once done, doneAt.
//              'interim' = a "working on it" reply went out and the real answer is still owed:
//              the item carries interim { via, at }, its deadline is null (it was answered in
//              time), it is never leased again, and a push with its id, a reply with allowPush,
//              or an ack completes it.
//              group = GroupConfig snapshot or null; triggeredBy (messages only) =
//              'keyword' | 'mention' | 'all' | 'owner'. Message items also carry messageId,
//              quotedMessageId (string | null, the message this one replies to), quotedImageUrl (only when
//              that message is an image the bridge could host; never in itemView) and quoteToken (string | null, LINE's message.quoteToken; absent on legacy items). Answers
//              to the item quote the original message with it (see withQuote);
//              pulled message items gain context (ContextEntry[], oldest first, excludes the
//              triggering message) and tasks (open Task[] for the same context key).
//   ContextEntry { userId, text, timestamp, messageId }   buffered per key (groupId, or owner userId for 1:1)
//              Media variants, one per image/video/audio message (see INBOUND_MEDIA), at = timestamp:
//              { userId, type: 'image', imageUrl, at, timestamp, messageId }
//              { userId, type: 'video' | 'audio', mediaUrl, at, timestamp, messageId }
//              The URL is null and skipped = 'too_large' | 'download_failed' | 'unsupported_type' when no file could be hosted.
//              The bot's own sent messages are entries too: userId = BOT_USER_ID, timestamp = send time,
//              messageId = LINE's sent-message id, or null when LINE did not return one (null ids are
//              never deduped).
//   Image    { contentType (a key of MEDIA_SNIFF), bytes: Uint8Array, expiresAt }   keyed by a random 32-hex id;
//              holds any hosted media file, video and audio included
//   Task     { id, groupId, title, status, note, createdAt, updatedAt }
//              groupId = context key; status keys of TASK_STATUS
//
// Routes
//   POST /webhook          LINE -> bridge (X-Line-Signature)
//   GET  /agent/pull        the agent long-poll, leases queued items (Bearer AGENT_SHARED_SECRET)
//   POST /agent/reply       the agent answer -> LINE reply (push fallback only when asked);
//                           interim: true sends it without completing the item
//   POST /agent/push        proactive push {groupId|userId, messages, id?}; same monthly quota as reply fallback;
//                           id = item to answer by push (refused once the item is done or expired)
//   GET  /agent/items/:id   lifecycle of one item (see itemView)
//   POST /agent/ack         the agent finished an item without replying
//   GET  /agent/groups      list group configs
//   PUT  /agent/groups/:id  update one group config (owner's decision, relayed by the agent)
//   POST /agent/tasks       create task {groupId, title, status?, note?}
//   PUT  /agent/tasks/:id   update {status?, note?, title?}
//   GET  /agent/tasks       open tasks, optional ?groupId=
//   GET  /agent/quota       reply/push counters for the month
//   POST /agent/images      host an image for LINE image messages: {contentType, dataBase64} -> {id, url, expiresAt};
//                           image/jpeg or image/png only, at most imageMaxBytes decoded (413 beyond)
//   GET  /img/:id           public, no auth: the image bytes; 404 once imageTtlMs has passed
//   POST /agent/media       host a file for LINE image, video, and audio messages: same body and answer as
//                           /agent/images, with url under /media/; any MEDIA_SNIFF type, at most mediaMaxBytes
//   GET  /media/:id         public, no auth: same as /img/:id. Both paths serve any hosted id and honor Range.

const enc = new TextEncoder();

export const BOT_USER_ID = 'bot';

export const DEFAULTS = {
  replyWindowMs: 50_000, // LINE guarantees ~1 min; keep a safety margin
  // Shorter than the reply window, so a dropped long-poll response does not
  // hide an item past its free reply. Duplicate answers are blocked in reply().
  leaseMs: 40_000,
  pullWaitMs: 25_000,
  pushMonthlyLimit: 200,
  pushWarnAt: 180,
  // A message still queued/leased this recently makes new ones get a busy reply.
  busyWindowMs: 90_000,
  contextBufferSize: 200, // text messages kept per group / owner 1:1
  contextAttach: 50, // newest of those attached to each pulled item
  // A message item still unanswered this long after arrival is expired: late answers are refused.
  itemDeadlineMs: 120_000,
  imageMaxBytes: 5 * 1024 * 1024,
  imageTtlMs: 7 * 24 * 60 * 60 * 1000, // every hosted file, whichever route took it
  mediaMaxBytes: 20 * 1024 * 1024,
  mediaDownloadTimeoutMs: 8_000, // fetching one inbound file from LINE
};

// Accepted upload types -> whether the bytes start like such a file.
const startsWith = (...head) => (b) => head.every((x, i) => b[i] === x);
const isMp4 = (b) => startsWith(0x66, 0x74, 0x79, 0x70)(b.subarray(4, 8)); // the 'ftyp' box; m4a is an MP4 container
const MEDIA_SNIFF = {
  'image/jpeg': startsWith(0xff, 0xd8, 0xff),
  'image/png': startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
  'video/mp4': isMp4,
  'audio/mp4': isMp4,
  'audio/x-m4a': isMp4,
  // An ID3 tag, or the 11 set bits that open an MPEG audio frame.
  'audio/mpeg': (b) => startsWith(0x49, 0x44, 0x33)(b) || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0),
};
// Upload route -> what it accepts and where it serves the file.
const HOSTING = {
  '/agent/images': { noun: 'image', types: ['image/jpeg', 'image/png'], maxBytes: 'imageMaxBytes', servePath: '/img/' },
  '/agent/media': { noun: 'media', types: Object.keys(MEDIA_SNIFF), maxBytes: 'mediaMaxBytes', servePath: '/media/' },
};
// Inbound LINE message type -> context URL field and the stored types, tried in order against the bytes.
const INBOUND_MEDIA = {
  image: { urlField: 'imageUrl', contentTypes: ['image/jpeg', 'image/png'] },
  video: { urlField: 'mediaUrl', contentTypes: ['video/mp4'] },
  audio: { urlField: 'mediaUrl', contentTypes: ['audio/mp4', 'audio/mpeg'] },
};
const FAR_FUTURE = 9e14; // upToTs that reaches every buffered entry
const SERVE_PATHS = Object.values(HOSTING).map((h) => h.servePath);
const IMAGE_ID = /^[0-9a-f]{32}$/;

// One "bytes=a-b", "bytes=a-", or "bytes=-n" range as [start, end] inclusive. null = serve the whole file
// (no header, or one this does not parse, as RFC 9110 allows); 'unsatisfiable' = nothing of it is in the file.
function byteRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header ?? '');
  if (!m || (m[1] === '' && m[2] === '')) return null;
  if (m[1] === '') {
    const n = Number(m[2]);
    return n === 0 ? 'unsatisfiable' : [Math.max(0, size - n), size - 1];
  }
  const start = Number(m[1]);
  const end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (start >= size) return 'unsatisfiable';
  return end < start ? null : [start, end];
}

function fromBase64(text) {
  const bin = atob(text);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// Body bytes, or null as soon as they exceed max (the stream is cancelled).
async function readCapped(body, max) {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) { await reader.cancel(); return null; }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

// status -> closed
export const TASK_STATUS = { open: false, in_progress: false, waiting: false, done: true, cancelled: true };

export function newGroupConfig() {
  return { enabled: true, trigger: 'mention', features: ['chat'], note: '' };
}

// ---- signature -----------------------------------------------------------

export async function lineSignature(channelSecret, body) {
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(channelSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const bytes = typeof body === 'string' ? enc.encode(body) : body; // raw request bytes preferred
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes));
  let bin = '';
  for (const b of mac) bin += String.fromCharCode(b);
  return btoa(bin);
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ---- filtering (pure) ----------------------------------------------------

// Returns { action: 'enqueue', item, query } | { action: 'drop', reason }
//   | { action: 'register', groupId, item } | { action: 'bind', groupId, enabled, replyToken }
// query = message text without the trigger prefix (not stored in the item).
export const DEFAULT_KEYWORDS = ['小幫手'];

// Matches a message that starts with one of the keywords, ignoring case. A
// keyword ending in a word character must not run on into more of them, so
// "bot" triggers on "bot, hi" but not on "bottle".
export function keywordPattern(keywords) {
  const alts = keywords.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + (/\w$/.test(k) ? '(?!\\w)' : ''));
  return new RegExp(`^\\s*(?:${alts.join('|')})`, 'i');
}

// TRIGGER_KEYWORDS env: comma-separated; unset or blank falls back to the default.
export function parseKeywords(value) {
  const list = (value ?? '').split(',').map((k) => k.trim()).filter(Boolean);
  return list.length ? list : DEFAULT_KEYWORDS;
}

const DEFAULT_KEYWORD = keywordPattern(DEFAULT_KEYWORDS);
const BIND = /^小幫手[\s\u3000]*綁定群組$/;
const UNBIND = /^小幫手[\s\u3000]*解除綁定$/;

export function classify(event, config, receivedAt, keyword = DEFAULT_KEYWORD) {
  const src = event.source ?? {};
  const base = {
    id: event.webhookEventId,
    source: { type: src.type, groupId: src.groupId ?? src.roomId ?? null, userId: src.userId ?? null },
    replyToken: event.replyToken ?? null,
    lineTimestamp: event.timestamp,
    receivedAt,
  };
  if (event.type === 'message') {
    base.messageId = event.message?.id ?? null;
    base.quoteToken = event.message?.quoteToken ?? null;
    base.quotedMessageId = event.message?.quotedMessageId ?? null;
  }

  if (event.type === 'join') {
    const groupId = base.source.groupId;
    const known = config.groups[groupId];
    // Joining registers an unknown group enabled; a known group keeps its stored state (an unbound group stays off).
    return { action: 'register', groupId, item: { ...base, kind: 'join', text: null, group: known ?? newGroupConfig() } };
  }
  if (event.type === 'leave') {
    return { action: 'enqueue', item: { ...base, kind: 'leave', text: null, replyToken: null, group: null } };
  }
  if (event.type !== 'message') return { action: 'drop', reason: `event type ${event.type} not handled` };
  if (event.message?.type !== 'text') return { action: 'drop', reason: `message type ${event.message?.type} not handled` };

  const text = event.message.text;

  if (src.type === 'user') {
    if (!config.ownerUserId || src.userId !== config.ownerUserId) return { action: 'drop', reason: '1:1 from non-owner' };
    return { action: 'enqueue', item: { ...base, kind: 'message', text, group: null, triggeredBy: 'owner' }, query: text.trim() };
  }

  if (src.type === 'group' || src.type === 'room') {
    const trimmed = text.trim();
    const enabled = BIND.test(trimmed) ? true : UNBIND.test(trimmed) ? false : null;
    if (enabled !== null) {
      if (!config.ownerUserId || src.userId !== config.ownerUserId) return { action: 'drop', reason: 'bind command from non-owner' };
      return { action: 'bind', groupId: base.source.groupId, enabled, replyToken: base.replyToken };
    }
    const group = config.groups[base.source.groupId];
    if (!group) return { action: 'drop', reason: 'unknown group' };
    if (!group.enabled) return { action: 'drop', reason: 'group disabled' };
    const self = event.message.mention?.mentionees?.find((m) => m.isSelf === true);
    let triggeredBy, query;
    if (self) {
      triggeredBy = 'mention';
      query = (text.slice(0, self.index) + text.slice(self.index + self.length)).replace(/^[\s\p{P}]+/u, '').trim();
    } else if (keyword.test(text)) {
      triggeredBy = 'keyword';
      query = text.replace(keyword, '').replace(/^[\s\p{P}]+/u, '').trim();
    } else if (group.trigger === 'all') {
      triggeredBy = 'all';
      query = trimmed;
    } else {
      return { action: 'drop', reason: 'not addressed to the bot' };
    }
    return { action: 'enqueue', item: { ...base, kind: 'message', text, group, triggeredBy }, query };
  }

  return { action: 'drop', reason: `source type ${src.type} not handled` };
}

// Context key of an event's source: an enabled group/room, or the owner's 1:1. null = not buffered.
function contextKey(event, config) {
  const src = event.source ?? {};
  if (src.type === 'user') return config.ownerUserId && src.userId === config.ownerUserId ? src.userId : null;
  if (src.type === 'group' || src.type === 'room') {
    const key = src.groupId ?? src.roomId;
    return config.groups[key]?.enabled ? key : null;
  }
  return null;
}

// Buffered for follow-up context: text from an enabled group/room, or the owner's 1:1.
export function contextEntry(event, config) {
  if (event.type !== 'message' || event.message?.type !== 'text') return null;
  const key = contextKey(event, config);
  if (key === null) return null;
  return { key, entry: { userId: event.source.userId ?? null, text: event.message.text, timestamp: event.timestamp, messageId: event.message.id } };
}

// ---- fast lane (pure) ----------------------------------------------------

const FAST = [
  ['time', /^(?:現在幾點了?|幾點了|現在時間|現在是幾點|目前時間)$/],
  ['date', /^(?:今天是?(?:星期幾|禮拜幾|週幾|幾號|幾月幾[號日])|今天日期|星期幾)$/],
];

function fastKind(query) {
  const q = query.trim().replace(/[?？!！。.~]+$/, '').replace(/[呢啊呀]$/, '').trim();
  return FAST.find(([, re]) => re.test(q))?.[0] ?? null;
}

// Answer for trivial time/date questions (Asia/Taipei), or null to send it to the agent.
export function fastAnswer(query, nowMs) {
  const kind = fastKind(query);
  if (!kind) return null;
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Taipei', year: 'numeric', month: 'numeric', day: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
  }).formatToParts(nowMs).map((x) => [x.type, x.value]));
  if (kind === 'time') return `現在是 ${p.hour}:${p.minute}（台北時間）`;
  const wd = { Sun: '日', Mon: '一', Tue: '二', Wed: '三', Thu: '四', Fri: '五', Sat: '六' }[p.weekday];
  return `今天是 ${p.year}年${p.month}月${p.day}日 星期${wd}（台北時間）`;
}

// ---- LINE API client (injectable for tests) ------------------------------

export function lineApiClient(accessToken, base = 'https://api.line.me', dataBase = 'https://api-data.line.me') {
  const call = async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? safeJson(text) : null };
  };
  return {
    reply: (replyToken, messages) => call('POST', '/v2/bot/message/reply', { replyToken, messages }),
    push: (to, messages) => call('POST', '/v2/bot/message/push', { to, messages }),
    memberCount: (chatId) => call('GET', `/v2/bot/${chatId.startsWith('R') ? 'room' : 'group'}/${chatId}/members/count`),
    content: (messageId, signal) => fetch(`${dataBase}/v2/bot/message/${messageId}/content`, {
      headers: { Authorization: `Bearer ${accessToken}` }, signal,
    }),
    loading: (chatId, seconds) => call('POST', '/v2/bot/chat/loading/start', { chatId, loadingSeconds: seconds }),
  };
}

function safeJson(t) {
  try { return JSON.parse(t); } catch { return t; }
}

// Copy of messages whose first one quotes the original message. Only text, textV2 and sticker
// accept quoteToken; anything else, or a caller-set token, is left as is.
export function withQuote(messages, quoteToken) {
  const first = messages[0];
  if (typeof quoteToken !== 'string' || quoteToken === '') return messages;
  if (!['text', 'textV2', 'sticker'].includes(first?.type) || first.quoteToken !== undefined) return messages;
  return [{ ...first, quoteToken }, ...messages.slice(1)];
}

// ---- item lifecycle (pure) -----------------------------------------------

const DONE_STATUS = { reply: 'replied', push: 'pushed', none: 'acked', expired: 'expired' };

// Public view of a stored item. Allowlist: never exposes text, replyToken, quoteToken, source or context.
export function itemView(it, t) {
  let status;
  if (it.status === 'done') status = DONE_STATUS[it.result?.via] ?? 'acked';
  else if (it.status === 'interim') status = 'replied_interim';
  else if (it.status === 'leased' && it.leaseUntil > t) status = 'leased';
  else status = 'queued';
  return {
    id: it.id,
    kind: it.kind,
    status,
    via: status === 'replied' || status === 'pushed' ? it.result.via : null,
    createdAt: it.receivedAt,
    deadline: it.deadline ?? null,
    completedAt: it.doneAt ?? null,
    leaseUntil: status === 'leased' ? it.leaseUntil : null,
    result: it.result ?? null,
  };
}

// ---- HTTP handler --------------------------------------------------------

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const monthKey = (ms) => new Date(ms).toISOString().slice(0, 7);

const SECRETS = ['LINE_CHANNEL_SECRET', 'LINE_CHANNEL_ACCESS_TOKEN', 'AGENT_SHARED_SECRET'];

// Fail closed: a missing secret would otherwise become the literal "undefined".
// Placeholder values are accepted only when MOCK_MODE=1 (local tests).
export function unusableSecrets(env) {
  return SECRETS.filter((k) => !env[k] || (env[k].startsWith('PLACEHOLDER') && env.MOCK_MODE !== '1'));
}

const BOUND_TEXT = '已綁定，這個群組可以呼叫我了。以關鍵字開頭或 @ 提及我即可。';
const UNBOUND_TEXT = '已解除綁定。';
const BUSY_TEXT = '忙線中，請稍後再問一次。';

class BadRequest extends Error {}
const readJson = async (req) => {
  try { return await req.json(); } catch { throw new BadRequest('body must be JSON'); }
};

export function createBridge({ store, env, line, now = () => Date.now(), opts = {}, log = console.warn }) {
  const o = { ...DEFAULTS, ...opts };
  const keyword = keywordPattern(parseKeywords(env.TRIGGER_KEYWORDS));
  const inflight = new Set(); // reply ids being sent; one bridge instance per queue (DO or Node)

  const agentAuthed = (req) => {
    const h = req.headers.get('Authorization') ?? '';
    return timingSafeEqual(h, `Bearer ${env.AGENT_SHARED_SECRET}`);
  };

  // Owner comes from env when set, so a stored config can never pin a placeholder.
  const loadConfig = async () => {
    const c = await store.getConfig();
    return env.OWNER_USER_ID ? { ...c, ownerUserId: env.OWNER_USER_ID } : c;
  };

  // Buffer what the bot just said, one entry per message with text or altText, in send order.
  // body = LINE's send response; sentMessages[i].id pairs with messages[i].
  // Best effort: the message is already out, and an error here would invite the agent to resend it.
  async function recordSent(key, messages, body) {
    const sent = Array.isArray(body?.sentMessages) ? body.sentMessages : [];
    const timestamp = now();
    try {
      for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        const text = m?.type === 'text' ? m.text : m?.altText;
        if (typeof text !== 'string') continue;
        await store.appendContext(key, { userId: BOT_USER_ID, text, timestamp, messageId: sent[i]?.id ?? null }, o.contextBufferSize);
      }
    } catch { /* context is a convenience; delivery already succeeded */ }
  }

  // Direct replies must never fail the webhook; the token is single use.
  async function directReply(replyToken, text, key) {
    if (!replyToken) return;
    try {
      const messages = [{ type: 'text', text }];
      const r = await line.reply(replyToken, messages);
      if (r.status === 200) {
        await store.addQuota(monthKey(now()), 'reply', 1);
        await recordSent(key, messages, r.body);
      }
    } catch { /* LINE down or token rejected: nothing more to do */ }
  }

  // Store bytes under a fresh public id and return where they are served.
  async function hostFile(contentType, bytes, origin, servePath) {
    const t = now();
    await store.purgeImages(t);
    const id = crypto.randomUUID().replaceAll('-', '');
    const expiresAt = t + o.imageTtlMs;
    await store.putImage(id, { contentType, bytes, expiresAt });
    const base = (env.PUBLIC_BASE_URL || origin).replace(/\/+$/, '');
    return { id, url: `${base}${servePath}${id}`, expiresAt };
  }

  // Download one LINE message's file and host it: { url } | { skipped }. Never throws.
  async function fetchLineMedia(messageId, kind, origin) {
    const skip = (skipped, why) => { log(`inbound media ${skipped}: messageId=${messageId} kind=${kind} ${why}`); return { skipped }; };
    try {
      const res = await line.content(messageId, AbortSignal.timeout(o.mediaDownloadTimeoutMs));
      if (res.status !== 200) { await res.body?.cancel(); return skip('download_failed', `status ${res.status}`); }
      if (Number(res.headers.get('Content-Length')) > o.mediaMaxBytes) { await res.body?.cancel(); return skip('too_large', 'Content-Length over the cap'); }
      const bytes = await readCapped(res.body, o.mediaMaxBytes);
      if (!bytes) return skip('too_large', 'body over the cap');
      // The URL is public: host only bytes that really are a type this kind may be.
      const contentType = INBOUND_MEDIA[kind].contentTypes.find((ct) => MEDIA_SNIFF[ct](bytes));
      if (!contentType) return skip('unsupported_type', 'bytes are not this kind of file');
      return { url: (await hostFile(contentType, bytes, origin, HOSTING['/agent/media'].servePath)).url };
    } catch (err) {
      return skip('download_failed', `${err?.name}: ${err?.message}`);
    }
  }

  const findInContext = async (key, messageId) => (
    (await store.getContext(key, o.contextBufferSize, FAR_FUTURE)).find((e) => e.messageId === messageId)
  );

  // Buffer an inbound image/video/audio for later context. Best effort; classify drops the event either way.
  async function ingestMedia(ev, config, origin) {
    const kind = ev.message.type;
    const key = contextKey(ev, config);
    if (key === null) return;
    try {
      if (await findInContext(key, ev.message.id)) return; // LINE redelivery
      const provider = ev.message.contentProvider;
      let got;
      if (provider?.type !== 'external') got = await fetchLineMedia(ev.message.id, kind, origin);
      else if (typeof provider.originalContentUrl === 'string' && provider.originalContentUrl) got = { url: provider.originalContentUrl };
      else {
        log(`inbound media download_failed: messageId=${ev.message.id} kind=${kind} external without originalContentUrl`);
        got = { skipped: 'download_failed' };
      }
      await store.appendContext(key, {
        userId: ev.source.userId ?? null, type: kind, [INBOUND_MEDIA[kind].urlField]: got.url ?? null,
        at: ev.timestamp, timestamp: ev.timestamp, messageId: ev.message.id, ...(got.url ? {} : { skipped: got.skipped }),
      }, o.contextBufferSize);
    } catch (err) {
      log(`inbound media not stored: messageId=${ev.message.id} kind=${kind} ${err?.name}: ${err?.message}`);
    }
  }

  // URL of the image a message quotes: from context, else fetched from LINE. undefined = none.
  async function quotedImageUrl(item, origin) {
    const key = item.source.groupId ?? item.source.userId;
    const known = await findInContext(key, item.quotedMessageId);
    if (known) return known.type === 'image' ? known.imageUrl ?? undefined : undefined;
    return (await fetchLineMedia(item.quotedMessageId, 'image', origin)).url;
  }

  async function webhook(req) {
    const raw = new Uint8Array(await req.arrayBuffer());
    const sig = req.headers.get('X-Line-Signature');
    const expected = await lineSignature(env.LINE_CHANNEL_SECRET, raw);
    if (!timingSafeEqual(sig, expected)) return json(401, { error: 'bad signature' });

    const receivedAt = now();
    let config = await loadConfig();
    const parsed = safeJson(new TextDecoder().decode(raw));
    const events = Array.isArray(parsed?.events) ? parsed.events : [];
    const outcome = [];
    const origin = new URL(req.url).origin;
    for (const ev of events) {
      if (ev.type === 'message' && Object.hasOwn(INBOUND_MEDIA, ev.message?.type)) await ingestMedia(ev, config, origin);
      const ctx = contextEntry(ev, config);
      if (ctx) await store.appendContext(ctx.key, ctx.entry, o.contextBufferSize);
      const c = classify(ev, config, receivedAt, keyword);
      if (c.action === 'drop') { outcome.push({ id: ev.webhookEventId, dropped: c.reason }); continue; }
      if (c.action === 'bind') {
        await store.putGroup(c.groupId, { enabled: c.enabled });
        config = await loadConfig(); // later events in this batch see the new state
        await directReply(c.replyToken, c.enabled ? BOUND_TEXT : UNBOUND_TEXT, c.groupId);
        outcome.push({ id: ev.webhookEventId, bound: c.enabled });
        continue;
      }
      if (c.action === 'register') await store.registerGroup(c.groupId, c.item.group);
      if (c.item.kind === 'message') {
        const fast = fastAnswer(c.query, receivedAt);
        const key = c.item.source.groupId ?? c.item.source.userId;
        if (fast) {
          await directReply(c.item.replyToken, fast, key);
          outcome.push({ id: c.item.id, fast: fastKind(c.query) });
          continue;
        }
        if (await store.get(c.item.id)) { outcome.push({ id: c.item.id, queued: false, kind: c.item.kind }); continue; }
        if (await store.hasActiveMessage(receivedAt - o.busyWindowMs)) {
          await directReply(c.item.replyToken, BUSY_TEXT, key);
          outcome.push({ id: c.item.id, busy: true });
          continue;
        }
      }
      if (c.item.quotedMessageId) {
        try {
          const url = await quotedImageUrl(c.item, origin);
          if (url) c.item.quotedImageUrl = url;
        } catch (err) { log(`quoted image lookup failed: messageId=${c.item.quotedMessageId} ${err?.name}: ${err?.message}`); }
      }
      c.item.deadline = c.item.kind === 'message' ? receivedAt + o.itemDeadlineMs : null;
      const fresh = await store.enqueue(c.item);
      outcome.push({ id: c.item.id, queued: fresh, kind: c.item.kind });
      if (fresh && c.item.kind === 'message' && c.item.source.type === 'user') {
        // Typing indicator for the owner's 1:1 while the agent wakes. Best effort.
        line.loading(c.item.source.userId, 60).catch(() => {});
      }
    }
    // LINE needs a fast 200; all work beyond enqueue happens on the agent's side.
    return json(200, { outcome });
  }

  // Overdue items become terminal the first time anyone looks at them.
  async function loadItem(id, { holding = false } = {}) {
    const item = await store.get(id);
    if (!item || item.status === 'done' || item.deadline == null || now() < item.deadline) return item;
    if (!holding && inflight.has(id)) return item; // a send accepted before the deadline is still running
    await store.complete(id, { via: 'expired' }, now());
    return store.get(id);
  }

  const doneConflict = (item, answered) => (
    item.result?.via === 'expired'
      ? json(409, { error: 'item expired', result: item.result })
      : json(409, { error: answered, result: item.result })
  );

  async function pull(url) {
    const num = (k, d) => { const v = Number(url.searchParams.get(k) ?? d); return Number.isFinite(v) && v >= 0 ? v : d; };
    const max = Math.min(Math.floor(num('max', 10)), 50) || 1;
    const wait = Math.min(num('wait', o.pullWaitMs), o.pullWaitMs);
    for (const id of await store.listOverdue(now())) await loadItem(id);
    const leased = await store.lease(max, o.leaseMs, wait, now);
    // A lapsed lease can be picked up after a long wait, past its deadline.
    const items = [];
    for (const it of leased) {
      if (it.deadline != null && now() >= it.deadline) await loadItem(it.id);
      else items.push(it);
    }
    const t = now();
    return json(200, {
      now: t,
      items: await Promise.all(items.map(async (it) => {
        const out = { ...it, replyDeadline: it.lineTimestamp + o.replyWindowMs, ageMs: t - it.receivedAt };
        if (it.kind !== 'message') return out;
        const key = it.source.groupId ?? it.source.userId;
        const ctx = await store.getContext(key, o.contextAttach + 1, it.lineTimestamp);
        out.context = ctx.filter((e) => e.messageId !== it.messageId).slice(-o.contextAttach);
        out.tasks = await openTasks(key);
        return out;
      })),
    });
  }

  const openTasks = async (groupId) => (await store.listTasks(groupId)).filter((x) => !TASK_STATUS[x.status]);

  async function costOfPush(to) {
    if (to.startsWith('U')) return 1;
    const r = await line.memberCount(to);
    return r.status === 200 ? r.body.count : null;
  }

  // One chain per instance: concurrent pushes must not both pass the limit check.
  let pushChain = Promise.resolve();
  const quotaPush = (to, messages) => {
    const run = pushChain.then(() => pushOnce(to, messages));
    pushChain = run.catch(() => {});
    return run;
  };

  async function pushOnce(to, messages) {
    const month = monthKey(now());
    const cost = await costOfPush(to);
    const used = (await store.getQuota(month)).pushPoints;
    if (cost === null) return { sent: false, kind: 'unavailable', push: 'skipped: member count unavailable' };
    if (used + cost > o.pushMonthlyLimit) {
      return { sent: false, kind: 'limit', push: `skipped: would exceed ${o.pushMonthlyLimit} (used ${used}, cost ${cost})` };
    }
    const r = await line.push(to, messages);
    if (r.status !== 200) return { sent: false, kind: 'failed', push: `failed ${r.status}`, body: r.body };
    await store.addQuota(month, 'pushPoints', cost);
    return { sent: true, cost, status: r.status, warn: used + cost >= o.pushWarnAt, body: r.body };
  }

  async function push(req) {
    const { groupId, userId, messages, id } = (await readJson(req)) ?? {};
    if (!Array.isArray(messages) || messages.length === 0 || messages.length > 5) {
      return json(400, { error: 'messages must be 1..5 LINE message objects' });
    }
    const hasG = groupId !== undefined && groupId !== null, hasU = userId !== undefined && userId !== null;
    if (hasG === hasU || (hasG && typeof groupId !== 'string') || (hasU && typeof userId !== 'string')) {
      return json(400, { error: 'give exactly one of groupId, userId' });
    }
    if (id === undefined || id === null) return pushTo(groupId ?? userId, hasG, messages, null);
    if (typeof id !== 'string') return json(400, { error: 'id must be an item id' });
    if (inflight.has(id)) return json(409, { error: 'reply already in flight' });
    inflight.add(id);
    try {
      const item = await loadItem(id, { holding: true });
      if (!item) return json(404, { error: 'unknown item' });
      if (item.status === 'done') return doneConflict(item, 'already answered');
      if (item.kind !== 'message') return json(403, { error: `cannot answer a ${item.kind} event` });
      if ((groupId ?? userId) !== (item.source.groupId ?? item.source.userId)) {
        return json(400, { error: 'groupId/userId is not the destination of this item' });
      }
      return await pushTo(groupId ?? userId, hasG, withQuote(messages, item.quoteToken), id);
    } finally {
      inflight.delete(id);
    }
  }

  async function pushTo(to, isGroup, messages, itemId) {
    const config = await loadConfig();
    if (isGroup) {
      if (!config.groups[to]?.enabled) return json(403, { error: 'group not enabled' });
    } else if (!config.ownerUserId || to !== config.ownerUserId) {
      return json(403, { error: 'userId is not the owner' });
    }
    const p = await quotaPush(to, messages);
    const result = p.sent ? { via: 'push', cost: p.cost, status: p.status, warn: p.warn } : null;
    if (p.sent) {
      if (itemId) await store.complete(itemId, result, now());
      await recordSent(to, messages, p.body);
    }
    const quota = await store.getQuota(monthKey(now()));
    if (p.sent) return json(200, { result, quota });
    const { sent, kind, ...rest } = p;
    return json(kind === 'limit' ? 429 : 502, { result: rest, quota });
  }

  async function reply(req) {
    const { id, messages, allowPush = false, interim = false } = await readJson(req);
    if (!Array.isArray(messages) || messages.length === 0 || messages.length > 5) {
      return json(400, { error: 'messages must be 1..5 LINE message objects' });
    }
    if (typeof interim !== 'boolean') return json(400, { error: 'interim must be a boolean' });
    if (inflight.has(id)) return json(409, { error: 'reply already in flight' });
    inflight.add(id);
    try {
      return await replyOnce(id, messages, allowPush === true, interim);
    } finally {
      inflight.delete(id);
    }
  }

  async function replyOnce(id, messages, allowPush, interim) {
    const item = await loadItem(id, { holding: true });
    if (!item) return json(404, { error: 'unknown item' });
    if (item.status === 'done') return doneConflict(item, 'already answered');
    if (interim && item.status === 'interim') return json(409, { error: 'interim reply already sent' });
    if (item.kind !== 'message') return json(403, { error: `cannot answer a ${item.kind} event` });
    if (item.source.groupId) {
      // Re-check now: the group may have been disabled after the item was queued.
      const g = (await loadConfig()).groups[item.source.groupId];
      if (!g?.enabled) return json(403, { error: 'group not enabled' });
    }

    messages = withQuote(messages, item.quoteToken);
    const t = now();
    const month = monthKey(t);
    const to = item.source.groupId ?? item.source.userId;
    let result;
    let sentBody = null;

    if (item.status === 'interim') {
      result = { via: 'reply-used' }; // the interim reply spent the reply token
    } else if (item.replyToken && t - item.lineTimestamp < o.replyWindowMs) {
      const r = await line.reply(item.replyToken, messages);
      if (r.status === 200) {
        await store.addQuota(month, 'reply', 1);
        sentBody = r.body;
        result = { via: 'reply', status: r.status };
      } else {
        result = { via: 'reply-failed', status: r.status, body: r.body };
      }
    } else {
      result = { via: 'reply-expired' };
    }

    if (result.via !== 'reply' && allowPush) {
      const p = await quotaPush(to, messages);
      if (p.sent) sentBody = p.body;
      if (p.sent) result = { via: 'push', cost: p.cost, status: p.status, warn: p.warn };
      else result = { ...result, push: p.push, ...(p.body !== undefined ? { body: p.body } : {}) };
    }

    const delivered = result.via === 'reply' || result.via === 'push';
    if (delivered) {
      if (interim) {
        await store.markInterim(id, { via: result.via, at: now() });
        result = { ...result, interim: true };
      } else {
        await store.complete(id, result, now());
      }
      await recordSent(to, messages, sentBody);
    }
    return json(delivered ? 200 : 502, { result, quota: await store.getQuota(month) });
  }

  const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';
  const validStatus = (v) => typeof v === 'string' && Object.hasOwn(TASK_STATUS, v);

  async function createTask(req) {
    const { groupId, title, status = 'open', note = '' } = (await readJson(req)) ?? {};
    if (!nonEmpty(groupId) || !nonEmpty(title)) return json(400, { error: 'groupId and title must be non-empty strings' });
    if (!validStatus(status)) return json(400, { error: `status must be one of ${Object.keys(TASK_STATUS).join(', ')}` });
    const t = now();
    const task = { id: 'T' + crypto.randomUUID().slice(0, 8), groupId, title, status, note: String(note), createdAt: t, updatedAt: t };
    await store.putTask(task);
    return json(201, { taskId: task.id, task });
  }

  async function updateTask(req, id) {
    const patch = (await readJson(req)) ?? {};
    const task = await store.getTask(id);
    if (!task) return json(404, { error: 'unknown task' });
    if (patch.status !== undefined && !validStatus(patch.status)) return json(400, { error: `status must be one of ${Object.keys(TASK_STATUS).join(', ')}` });
    const allowed = {};
    if (patch.status !== undefined) allowed.status = patch.status;
    if (typeof patch.note === 'string') allowed.note = patch.note;
    if (nonEmpty(patch.title)) allowed.title = patch.title;
    if (!Object.keys(allowed).length) return json(400, { error: 'nothing to update: give status, note or title' });
    const next = { ...task, ...allowed, updatedAt: now() };
    await store.putTask(next);
    return json(200, { task: next });
  }

  async function ack(req) {
    const { id, note = 'no reply' } = await readJson(req);
    const item = await loadItem(id);
    if (!item) return json(404, { error: 'unknown item' });
    if (item.status === 'done') return doneConflict(item, 'already finished');
    await store.complete(id, { via: 'none', note }, now());
    return json(200, { ok: true });
  }

  async function getItem(id) {
    const item = await loadItem(id);
    return item ? json(200, { item: itemView(item, now()) }) : json(404, { error: 'unknown item' });
  }

  async function putGroup(req, groupId) {
    const patch = (await readJson(req)) ?? {};
    const allowed = {};
    if (typeof patch.enabled === 'boolean') allowed.enabled = patch.enabled;
    if (patch.trigger === 'mention' || patch.trigger === 'all') allowed.trigger = patch.trigger;
    if (Array.isArray(patch.features)) allowed.features = patch.features.map(String);
    if (typeof patch.note === 'string') allowed.note = patch.note;
    const g = await store.putGroup(groupId, allowed);
    return json(200, { groupId, group: g });
  }

  async function uploadMedia(req, url, { noun, types, maxBytes, servePath }) {
    const max = o[maxBytes];
    const maxBase64 = Math.ceil(max / 3) * 4;
    const tooLarge = () => json(413, { error: `${noun} must be at most ${max} bytes` });
    // Refuse an oversized body before buffering it; the JSON wrapper is small.
    if (Number(req.headers.get('Content-Length')) > maxBase64 + 1024) return tooLarge();
    const { contentType, dataBase64 } = (await readJson(req)) ?? {};
    if (!types.includes(contentType)) return json(415, { error: `contentType must be one of ${types.join(', ')}` });
    if (typeof dataBase64 !== 'string' || dataBase64 === '') return json(400, { error: 'dataBase64 must be a non-empty base64 string' });
    if (dataBase64.length > maxBase64) return tooLarge();
    let bytes;
    try { bytes = fromBase64(dataBase64); } catch { return json(400, { error: 'dataBase64 is not valid base64' }); }
    if (bytes.length > max) return tooLarge();
    // The URL is public: only serve bytes that really are the declared type.
    if (!MEDIA_SNIFF[contentType](bytes)) return json(400, { error: `data is not a ${contentType} file` });
    return json(201, await hostFile(contentType, bytes, url.origin, servePath));
  }

  async function serveMedia(id, req) {
    const img = IMAGE_ID.test(id) ? await store.getImage(id) : null;
    if (!img || now() >= img.expiresAt) return json(404, { error: 'not found' });
    const size = img.bytes.length;
    const headers = {
      'Content-Type': img.contentType,
      'Accept-Ranges': 'bytes', // video players seek with Range
      'Cache-Control': 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    };
    const range = byteRange(req.headers.get('Range'), size);
    if (range === 'unsatisfiable') return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}` } });
    const [start, end] = range ?? [0, size - 1];
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    headers['Content-Length'] = String(end - start + 1);
    return new Response(req.method === 'HEAD' ? null : img.bytes.subarray(start, end + 1), { status: range ? 206 : 200, headers });
  }

  return {
    async fetch(req) {
      const missing = unusableSecrets(env);
      if (missing.length) return json(500, { error: `bridge not configured: ${missing.join(', ')}` });
      try {
        return await route(req);
      } catch (err) {
        if (err instanceof BadRequest) return json(400, { error: err.message });
        throw err;
      }
    },
  };

  async function route(req) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (req.method === 'POST' && p === '/webhook') return webhook(req);
    const servePath = SERVE_PATHS.find((sp) => p.startsWith(sp));
    if ((req.method === 'GET' || req.method === 'HEAD') && servePath) return serveMedia(p.slice(servePath.length), req);
    if (!p.startsWith('/agent/')) return json(404, { error: 'not found' });
    if (!agentAuthed(req)) return json(401, { error: 'unauthorized' });
    if (req.method === 'GET' && p === '/agent/pull') return pull(url);
    if (req.method === 'POST' && p === '/agent/reply') return reply(req);
    if (req.method === 'POST' && p === '/agent/push') return push(req);
    if (req.method === 'POST' && p === '/agent/tasks') return createTask(req);
    if (req.method === 'PUT' && p.startsWith('/agent/tasks/')) return updateTask(req, decodeURIComponent(p.slice('/agent/tasks/'.length)));
    if (req.method === 'GET' && p === '/agent/tasks') return json(200, { tasks: await openTasks(url.searchParams.get('groupId') || undefined) });
    if (req.method === 'POST' && p === '/agent/ack') return ack(req);
    if (req.method === 'GET' && p.startsWith('/agent/items/')) return getItem(decodeURIComponent(p.slice('/agent/items/'.length)));
    if (req.method === 'GET' && p === '/agent/groups') return json(200, (await store.getConfig()).groups);
    if (req.method === 'PUT' && p.startsWith('/agent/groups/')) return putGroup(req, decodeURIComponent(p.slice('/agent/groups/'.length)));
    if (req.method === 'POST' && Object.hasOwn(HOSTING, p)) return uploadMedia(req, url, HOSTING[p]);
    if (req.method === 'GET' && p === '/agent/quota') return json(200, await store.getQuota(monthKey(now())));
    return json(404, { error: 'not found' });
  }
}
