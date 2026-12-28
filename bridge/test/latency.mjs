// Measures webhook -> queue -> pickup.mjs -> wake command, using the real
// pickup client as a child process. Run: node test/latency.mjs [N]
// Writes test/results/latency.txt. Does not include the agent's own thinking time.
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { lineSignature } from '../src/core.mjs';
import { startNodeBridge } from '../src/node-server.mjs';

const N = Number(process.argv[2] ?? 20);
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const results = here('./results/');
await mkdir(results, { recursive: true });
const wakeLog = `${results}wake.jsonl`;
const pickupLog = `${results}pickup.jsonl`;
await rm(wakeLog, { force: true });
await rm(pickupLog, { force: true });

const env = { LINE_CHANNEL_SECRET: 'PLACEHOLDER_CHANNEL_SECRET', LINE_CHANNEL_ACCESS_TOKEN: 'PLACEHOLDER_ACCESS_TOKEN', AGENT_SHARED_SECRET: 'PLACEHOLDER_AGENT_SECRET', MOCK_MODE: '1' };
const config = { ownerUserId: 'U_OWNER', groups: { C_T: { enabled: true, trigger: 'mention', features: ['chat'], note: '' } } };
const server = await startNodeBridge({ env, config, lineBase: 'http://127.0.0.1:9', opts: { pullWaitMs: 25000, busyWindowMs: 0 } });
const BRIDGE = `http://127.0.0.1:${server.address().port}`;

// Wake command stands in for "wake the agent": stamps the time it started.
const wakeCmd = `node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>require('fs').appendFileSync('${wakeLog}',JSON.stringify({id:JSON.parse(s).id,wokeAt:Date.now()})+'\\n'))"`;
const child = spawn(process.execPath, [here('../agent/pickup.mjs')], {
  env: { ...process.env, BRIDGE_URL: BRIDGE, AGENT_SHARED_SECRET: env.AGENT_SHARED_SECRET, AGENT_WAKE_CMD: wakeCmd, PICKUP_LOG: pickupLog },
  stdio: 'inherit',
});

await new Promise((r) => setTimeout(r, 500)); // let the first long-poll attach
const sent = {};
for (let i = 0; i < N; i++) {
  const id = `LAT${i}`;
  const ev = { type: 'message', timestamp: Date.now(), webhookEventId: id, replyToken: `RT${i}`, source: { type: 'group', groupId: 'C_T', userId: 'U_M' }, message: { type: 'text', text: '@Helper ping', mention: { mentionees: [{ isSelf: true }] } } };
  const body = JSON.stringify({ events: [ev] });
  sent[id] = Date.now();
  await fetch(`${BRIDGE}/webhook`, { method: 'POST', headers: { 'X-Line-Signature': await lineSignature(env.LINE_CHANNEL_SECRET, body) }, body });
  await new Promise((r) => setTimeout(r, 200 + Math.random() * 800));
}
await new Promise((r) => setTimeout(r, 1500));
child.kill();
server.close();

const woke = (await readFile(wakeLog, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
const lat = woke.map((w) => w.wokeAt - sent[w.id]).sort((a, b) => a - b);
const pct = (p) => lat[Math.min(lat.length - 1, Math.floor((p / 100) * lat.length))];
const report = [
  `date: ${new Date().toISOString()}  node: ${process.version}  mode: long-poll (wait 25s), local loopback`,
  `sent: ${N}  woke: ${woke.length}`,
  `webhook-send -> wake-cmd-start ms: min ${lat[0]}  p50 ${pct(50)}  p95 ${pct(95)}  max ${lat.at(-1)}`,
  `raw: ${lat.join(' ')}`,
  'Not included: internet RTT to the real bridge (add ~2x agent<->edge RTT) and agent think time.',
].join('\n');
await writeFile(`${results}latency.txt`, report + '\n');
console.log(report);
