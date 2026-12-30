// Runs the bridge on plain Node (local mock, or any small VM such as Fly/Render).
import http from 'node:http';
import { createBridge, lineApiClient } from './core.mjs';
import { memoryStore } from './store-memory.mjs';

export function startNodeBridge({ port = 0, env, config, lineBase, lineDataBase, opts } = {}) {
  const bridge = createBridge({
    store: memoryStore(config),
    env,
    line: lineApiClient(env.LINE_CHANNEL_ACCESS_TOKEN, lineBase, lineDataBase),
    opts,
  });
  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(err);
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end('{"error":"internal"}');
    });
  });
  async function handle(req, res) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const request = new Request(`http://${req.headers.host}${req.url}`, {
      method: req.method,
      headers: req.headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
    });
    const response = await bridge.fetch(request);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  }
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

// CLI: real secrets from env; placeholders only work with MOCK_MODE=1.
if (process.argv[1] && import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href) {
  const { readFile } = await import('node:fs/promises');
  const config = JSON.parse(await readFile(new URL('../config.example.json', import.meta.url), 'utf8'));
  const env = {
    LINE_CHANNEL_SECRET: process.env.LINE_CHANNEL_SECRET ?? 'PLACEHOLDER_CHANNEL_SECRET',
    LINE_CHANNEL_ACCESS_TOKEN: process.env.LINE_CHANNEL_ACCESS_TOKEN ?? 'PLACEHOLDER_ACCESS_TOKEN',
    AGENT_SHARED_SECRET: process.env.AGENT_SHARED_SECRET ?? 'PLACEHOLDER_AGENT_SECRET',
    MOCK_MODE: process.env.MOCK_MODE,
    OWNER_USER_ID: process.env.OWNER_USER_ID,
    TRIGGER_KEYWORDS: process.env.TRIGGER_KEYWORDS,
    PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL,
  };
  const server = await startNodeBridge({ port: Number(process.env.PORT ?? 8787), env, config, lineBase: process.env.LINE_API_BASE, lineDataBase: process.env.LINE_DATA_API_BASE });
  console.log(`bridge listening on ${server.address().port}`);
}
