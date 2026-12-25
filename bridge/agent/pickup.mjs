#!/usr/bin/env node
// Agent-side pickup. Outbound HTTPS only; the VM needs no inbound port.
//
//   node pickup.mjs            daemon: long-poll forever, wake the agent per item
//   node pickup.mjs --once     cron/hook mode: one long-poll (<= wait), then exit
//
// Env
//   BRIDGE_URL          e.g. https://<your-bridge-host>
//   AGENT_SHARED_SECRET  same value as the bridge secret (from the agent Secure Vault)
//   AGENT_WAKE_CMD       shell command run once per item; item JSON on stdin
//   PULL_WAIT_MS        long-poll hold, default 25000 (0 = short-poll)
//   PULL_INTERVAL_MS    pause between empty short-polls
//   PICKUP_LOG          JSONL log of pickup timing, default ./pickup.log.jsonl
import { spawn } from 'node:child_process';
import { appendFile } from 'node:fs/promises';

const BRIDGE_URL = process.env.BRIDGE_URL ?? 'http://127.0.0.1:8787';
const SECRET = process.env.AGENT_SHARED_SECRET ?? 'PLACEHOLDER_AGENT_SECRET';
const WAKE = process.env.AGENT_WAKE_CMD ?? 'cat';
const WAIT = Number(process.env.PULL_WAIT_MS ?? 25000);
// Short-poll pause when PULL_WAIT_MS=0 (cheaper on hosts that bill held requests).
const INTERVAL = Number(process.env.PULL_INTERVAL_MS ?? 0);
const LOG = process.env.PICKUP_LOG ?? './pickup.log.jsonl';
const once = process.argv.includes('--once');

async function pullOnce() {
  const res = await fetch(`${BRIDGE_URL}/agent/pull?wait=${WAIT}`, {
    headers: { Authorization: `Bearer ${SECRET}` },
  });
  if (!res.ok) throw new Error(`pull ${res.status}: ${await res.text()}`);
  const { items } = await res.json();
  for (const item of items) {
    const pickedAt = Date.now();
    await appendFile(LOG, JSON.stringify({
      id: item.id, kind: item.kind, receivedAt: item.receivedAt, pickedAt,
      queueToPickupMs: pickedAt - item.receivedAt, msLeftForReply: item.replyDeadline - pickedAt,
    }) + '\n');
    wake(item);
  }
  return items.length;
}

function wake(item) {
  const child = spawn('sh', ['-c', WAKE], { stdio: ['pipe', 'inherit', 'inherit'] });
  child.stdin.end(JSON.stringify(item) + '\n');
}

if (once) {
  await pullOnce();
} else {
  for (;;) {
    try {
      const n = await pullOnce();
      if (n === 0 && INTERVAL > 0) await new Promise((r) => setTimeout(r, INTERVAL));
    } catch (err) {
      console.error(new Date().toISOString(), String(err));
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}
