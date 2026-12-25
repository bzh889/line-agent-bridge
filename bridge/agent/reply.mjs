#!/usr/bin/env node
// Agent answers one item:  node reply.mjs <itemId> "<text>" [--push]
//   --push  allow paid push fallback when the replyToken window has passed
// Agent finishes without answering:  node reply.mjs <itemId> --ack "<note>"
// Agent speaks first:  node reply.mjs --push-to <groupId|userId> "<text>"
const BRIDGE_URL = process.env.BRIDGE_URL ?? 'http://127.0.0.1:8787';
const SECRET = process.env.AGENT_SHARED_SECRET ?? 'PLACEHOLDER_AGENT_SECRET';
const [id, ...rest] = process.argv.slice(2);
if (!id) {
  console.error('usage: reply.mjs <itemId> "<text>" [--push] | <itemId> --ack "<note>" | --push-to <groupId|userId> "<text>"');
  process.exit(2);
}

const headers = { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' };
let res;
if (id === '--push-to') {
  const [to, ...words] = rest;
  if (!to || !words.length) { console.error('usage: reply.mjs --push-to <groupId|userId> "<text>"'); process.exit(2); }
  res = await fetch(`${BRIDGE_URL}/agent/push`, {
    method: 'POST', headers,
    body: JSON.stringify({ [to.startsWith('U') ? 'userId' : 'groupId']: to, messages: [{ type: 'text', text: words.join(' ') }] }),
  });
} else if (rest[0] === '--ack') {
  res = await fetch(`${BRIDGE_URL}/agent/ack`, { method: 'POST', headers, body: JSON.stringify({ id, note: rest[1] ?? '' }) });
} else {
  const allowPush = rest.includes('--push');
  const text = rest.filter((a) => a !== '--push').join(' ');
  res = await fetch(`${BRIDGE_URL}/agent/reply`, {
    method: 'POST', headers, body: JSON.stringify({ id, allowPush, messages: [{ type: 'text', text }] }),
  });
}
console.log(res.status, await res.text());
process.exit(res.ok ? 0 : 1);
