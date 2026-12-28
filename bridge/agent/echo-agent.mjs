#!/usr/bin/env node
// Echo agent: the smallest complete agent for the bridge. It needs no AI key.
//
//   node --env-file=.env agent/echo-agent.mjs           run until Ctrl+C
//   node --env-file=.env agent/echo-agent.mjs --check   test the connection, then exit
//
// It long-polls GET /agent/pull and handles each item by kind:
//   message      POST /agent/reply with the text "echo: <original text>"
//   join, leave  POST /agent/ack (these cannot be replied to, and stay queued until acked)
//
// Env
//   BRIDGE_URL           root URL of the bridge, for example https://line-agent-bridge.<subdomain>.workers.dev
//   AGENT_SHARED_SECRET  same value as the bridge secret of that name
//
// Copy this file to start your own agent: replace answer() with a call to any model or program.
const BRIDGE_URL = (process.env.BRIDGE_URL ?? '').trim().replace(/\/+$/, '');
const SECRET = (process.env.AGENT_SHARED_SECRET ?? '').trim();
const WAIT_MS = 25_000;
const RETRY_MS = 3_000;
const LINE_TEXT_MAX = 5000;
const check = process.argv.includes('--check');

const log = (...a) => console.log(new Date().toISOString(), ...a);
const fail = (...a) => console.error(new Date().toISOString(), 'ERROR', ...a);

function configProblem() {
  const unset = (v) => !v || v.startsWith('REPLACE_') || v.includes('<');
  if (unset(BRIDGE_URL)) return 'BRIDGE_URL is not set. Put your Worker URL in bridge/.env and start with: node --env-file=.env agent/echo-agent.mjs';
  if (unset(SECRET)) return 'AGENT_SHARED_SECRET is not set. Put the same value you gave `wrangler secret put AGENT_SHARED_SECRET` in bridge/.env.';
  let url;
  try { url = new URL(BRIDGE_URL); } catch { return `BRIDGE_URL is not a URL: ${BRIDGE_URL}`; }
  if (!['http:', 'https:'].includes(url.protocol)) return `BRIDGE_URL must start with https:// (got ${url.protocol}//)`;
  if (url.pathname !== '/' && url.pathname !== '') return `BRIDGE_URL must be the root URL without a path. Remove "${url.pathname}" (the /webhook path belongs only in the LINE console).`;
  return null;
}

// What to check for each failure the bridge or the network can report.
function hint(status, body) {
  const error = typeof body?.error === 'string' ? body.error : '';
  const via = body?.result?.via;
  if (status === 0) return 'Cannot reach the bridge. Check BRIDGE_URL and your internet connection.';
  if (status === 401) return 'AGENT_SHARED_SECRET does not match the bridge. Use the exact value you gave `wrangler secret put AGENT_SHARED_SECRET`.';
  if (status === 500 && error.startsWith('bridge not configured')) return 'The Worker is missing a secret. Run `npx wrangler secret put <NAME>` for each name listed.';
  if (status === 404 && error === 'unknown item') return 'The bridge does not know this item.';
  if (status === 404) return 'BRIDGE_URL points at something that is not this bridge. Use the Worker root URL from `wrangler deploy`.';
  if (status === 403 && error === 'group not enabled') return 'The group is unbound. The owner sends "小幫手 綁定群組" in the group to enable it.';
  if (status === 409) return 'The item was already answered or passed its 120 second deadline. Is a second agent running?';
  if (via === 'reply-expired') return 'The item was picked up more than 50 seconds after it was sent, so the free reply is gone. Keep the agent running and send a new message.';
  if (via === 'reply-failed') return `LINE refused the reply (HTTP ${body.result.status}). 401 means LINE_CHANNEL_ACCESS_TOKEN is wrong: issue a new token and run \`npx wrangler secret put LINE_CHANNEL_ACCESS_TOKEN\`.`;
  return 'See the troubleshooting table in README.md.';
}

async function call(method, path, body) {
  let res;
  try {
    res = await fetch(BRIDGE_URL + path, {
      method,
      headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(WAIT_MS + 15_000),
    });
  } catch (err) {
    return { ok: false, status: 0, body: { error: String(err.cause?.code ?? err.cause?.message ?? err.message) } };
  }
  const text = await res.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = { error: text.slice(0, 200) }; }
  return { ok: res.ok, status: res.status, body: parsed };
}

const describe = (r) => `HTTP ${r.status || 'none'} ${JSON.stringify(r.body)}\n    -> ${hint(r.status, r.body)}`;

// The whole "AI" of this agent. Replace it with a call to any model or program.
function answer(item) {
  return `echo: ${item.text}`.slice(0, LINE_TEXT_MAX);
}

async function handle(item) {
  const where = item.source?.groupId ? 'group' : 'direct message';
  if (item.kind !== 'message') {
    const r = await call('POST', '/agent/ack', { id: item.id, note: `echo-agent: ${item.kind}` });
    if (r.ok) log(`${item.kind} ${item.id}: acknowledged`);
    else fail(`${item.kind} ${item.id}: ack failed. ${describe(r)}`);
    return;
  }
  const r = await call('POST', '/agent/reply', { id: item.id, messages: [{ type: 'text', text: answer(item) }] });
  if (r.ok) log(`message ${item.id} (${where}): replied`);
  else fail(`message ${item.id} (${where}): reply failed. ${describe(r)}`);
}

const problem = configProblem();
if (problem) {
  console.error(`echo-agent: ${problem}`);
  process.exit(2);
}

const hello = await call('GET', '/agent/quota');
if (!hello.ok) {
  console.error(`echo-agent: cannot use the bridge at ${BRIDGE_URL}. ${describe(hello)}`);
  process.exit(1);
}
log(`connected to ${BRIDGE_URL} (this month: ${hello.body.reply} replies, ${hello.body.pushPoints} push points)`);
if (check) process.exit(0);
log('waiting for LINE messages. Press Ctrl+C to stop.');

for (;;) {
  const r = await call('GET', `/agent/pull?wait=${WAIT_MS}`);
  if (!r.ok) {
    fail(`pull failed. ${describe(r)}`);
    await new Promise((done) => setTimeout(done, RETRY_MS));
    continue;
  }
  for (const item of r.body.items ?? []) await handle(item);
}
