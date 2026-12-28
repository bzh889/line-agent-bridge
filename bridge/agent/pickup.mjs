#!/usr/bin/env node
// Agent-side pickup. Outbound HTTPS only; the agent's machine needs no inbound port.
//
//   node pickup.mjs            daemon: long-poll forever, run AGENT_WAKE_CMD per item
//   node pickup.mjs --once     cron/hook mode: one long-poll (<= wait), then exit
//
// Env
//   BRIDGE_URL          e.g. https://<your-bridge-host>
//   AGENT_SHARED_SECRET  same value as the bridge secret of that name
//   AGENT_WAKE_CMD       shell command run once per item; item JSON on stdin. The command must
//                        answer through reply.mjs or the /agent/* routes: its stdout is not sent to LINE.
//                        Unset, items are only printed. Any program works: agent/examples/cli-agent.sh wraps
//                        a command-line program, and agent/echo-agent.mjs is a complete agent without pickup.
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

if (!process.env.BRIDGE_URL) console.error(`pickup: BRIDGE_URL is not set, using ${BRIDGE_URL}. Set it to your Worker URL.`);
if (!process.env.AGENT_SHARED_SECRET) console.error('pickup: AGENT_SHARED_SECRET is not set, using a placeholder that only a MOCK_MODE=1 bridge accepts.');
if (!process.env.AGENT_WAKE_CMD) console.error('pickup: AGENT_WAKE_CMD is not set. Items are only printed here and nothing is sent back to LINE. For a working example run agent/echo-agent.mjs.');
console.error(`pickup: polling ${BRIDGE_URL}`);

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
  // shell: true picks sh on Linux and macOS and cmd.exe on Windows.
  const child = spawn(WAKE, { shell: true, stdio: ['pipe', 'inherit', 'inherit'] });
  const failed = (err) => console.error(new Date().toISOString(), `item ${item.id}: AGENT_WAKE_CMD failed: ${err.message}`);
  child.on('error', failed);
  child.stdin.on('error', failed);
  child.on('exit', (code) => { if (code) console.error(new Date().toISOString(), `item ${item.id}: AGENT_WAKE_CMD exited with code ${code}`); });
  child.stdin.end(JSON.stringify(item) + '\n');
}

if (once) {
  try {
    await pullOnce();
  } catch (err) {
    console.error(new Date().toISOString(), String(err), err.cause?.message ?? '');
    process.exit(1);
  }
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
