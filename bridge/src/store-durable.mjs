// Durable Object storage-backed store. Takes the DO storage object so it runs
// under Node tests with a fake. Same interface as store-memory.mjs.
import { newGroupConfig } from './core.mjs';

// A SQLite-backed Durable Object caps one value at 2 MB, so image bytes are stored in chunks.
const IMAGE_CHUNK = 1024 * 1024;
const chunkKey = (id, i) => `img:${id}:${String(i).padStart(4, '0')}`;

// initialConfig() is read only while no config is stored, so a bad INITIAL_CONFIG cannot break a configured bridge.
export function durableStore(s, { initialConfig = () => ({ ownerUserId: null, groups: {} }) } = {}) {
  let waiters = [];
  const wake = () => { const w = waiters; waiters = []; w.forEach((f) => f()); };
  const getConfig = async () => (await s.get('config')) ?? initialConfig();
  const takeLeasable = async (max, leaseMs, now) => {
    const t = now();
    const queued = await s.list({ prefix: 'item:' });
    const out = [];
    for (const [key, it] of queued) {
      if (out.length >= max) break;
      const free = it.status === 'queued' || (it.status === 'leased' && it.leaseUntil <= t);
      if (!free) continue;
      await s.put(key, { ...it, status: 'leased', leaseUntil: t + leaseMs });
      const { status, leaseUntil, result, doneAt, ...pub } = it;
      out.push(pub);
    }
    return out;
  };

  return {
    getConfig,
    async registerGroup(groupId) {
      const c = await getConfig();
      c.groups[groupId] ??= newGroupConfig();
      await s.put('config', c);
      return c.groups[groupId];
    },
    async putGroup(groupId, patch) {
      const c = await getConfig();
      c.groups[groupId] = { ...(c.groups[groupId] ?? newGroupConfig()), ...patch };
      await s.put('config', c);
      return c.groups[groupId];
    },
    async enqueue(item) {
      // Key sorts by arrival so list() returns FIFO.
      const key = `item:${String(item.receivedAt).padStart(15, '0')}:${item.id}`;
      if (await s.get(`id:${item.id}`)) return false;
      await s.put({ [`id:${item.id}`]: key, [key]: { ...item, status: 'queued', leaseUntil: 0, result: null } });
      wake();
      return true;
    },
    async lease(max, leaseMs, waitMs, now) {
      const got = await takeLeasable(max, leaseMs, now);
      if (got.length || waitMs <= 0) return got;
      await new Promise((resolve) => {
        const waiter = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => { waiters = waiters.filter((w) => w !== waiter); resolve(); }, waitMs);
        waiters.push(waiter);
      });
      return takeLeasable(max, leaseMs, now);
    },
    async get(id) {
      const key = await s.get(`id:${id}`);
      return key ? (await s.get(key)) ?? null : null;
    },
    async hasActiveMessage(sinceMs) {
      // Done items are already gone from item:; keys sort by receivedAt.
      const start = `item:${String(Math.max(0, sinceMs)).padStart(15, '0')}`;
      for (const it of (await s.list({ prefix: 'item:', start })).values()) {
        if (it.kind === 'message' && (it.status === 'queued' || it.status === 'leased') && it.receivedAt >= sinceMs) return true;
      }
      return false;
    },
    async markInterim(id, interim) {
      const key = await s.get(`id:${id}`);
      // An ack can finish the item while the interim send is still running; done stays done.
      if (key === `done:${id}`) return;
      await s.put(key, { ...(await s.get(key)), status: 'interim', interim, deadline: null });
    },
    async complete(id, result, at) {
      const key = await s.get(`id:${id}`);
      const it = await s.get(key);
      // Done items leave the queue; the id marker stays for redelivery dedupe
      // and the audit record keeps the outcome. Completing a done item again
      // overwrites it (last write wins).
      if (key !== `done:${id}`) await s.delete(key);
      await s.put(`done:${id}`, { ...it, status: 'done', result, doneAt: at });
      await s.put(`id:${id}`, `done:${id}`);
    },
    async listOverdue(t) {
      // Done items are not under item:.
      return [...(await s.list({ prefix: 'item:' })).values()]
        .filter((it) => it.deadline != null && it.deadline <= t).map((it) => it.id);
    },
    async appendContext(key, entry, cap) {
      const prefix = `ctx:${key}:`;
      const at = `${prefix}${String(entry.timestamp).padStart(15, '0')}:`;
      let suffix = entry.messageId;
      if (suffix === null) {
        // No LINE id: '~<ordinal>' sorts after any id at this timestamp and keeps send order.
        const last = [...(await s.list({ prefix: `${at}~`, reverse: true, limit: 1 })).keys()][0];
        suffix = `~${String(last ? Number(last.slice(`${at}~`.length)) + 1 : 0).padStart(4, '0')}`;
      }
      await s.put(`${at}${suffix}`, entry);
      const keys = [...(await s.list({ prefix })).keys()];
      if (keys.length > cap) await s.delete(keys.slice(0, keys.length - cap));
    },
    async getContext(key, limit, upToTs) {
      const prefix = `ctx:${key}:`;
      // end is exclusive; every key at upToTs sorts below the next timestamp.
      const end = `${prefix}${String(upToTs + 1).padStart(15, '0')}`;
      const got = await s.list({ prefix, end, reverse: true, limit });
      return [...got.values()].reverse();
    },
    async putTask(task) { await s.put(`task:${task.id}`, task); },
    async getTask(id) { return (await s.get(`task:${id}`)) ?? null; },
    async listTasks(groupId) {
      const all = [...(await s.list({ prefix: 'task:' })).values()].filter((t) => groupId === undefined || t.groupId === groupId);
      return all.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
    },
    async putImage(id, { contentType, bytes, expiresAt }) {
      const chunks = Math.ceil(bytes.length / IMAGE_CHUNK);
      for (let i = 0; i < chunks; i++) await s.put(chunkKey(id, i), bytes.slice(i * IMAGE_CHUNK, (i + 1) * IMAGE_CHUNK));
      // Written last: getImage never sees an image with chunks missing.
      await s.put(`imgmeta:${id}`, { contentType, size: bytes.length, chunks, expiresAt });
    },
    async getImage(id) {
      const meta = await s.get(`imgmeta:${id}`);
      if (!meta) return null;
      const bytes = new Uint8Array(meta.size);
      for (let i = 0; i < meta.chunks; i++) bytes.set(await s.get(chunkKey(id, i)), i * IMAGE_CHUNK);
      return { contentType: meta.contentType, bytes, expiresAt: meta.expiresAt };
    },
    async purgeImages(t) {
      for (const [key, meta] of await s.list({ prefix: 'imgmeta:' })) {
        if (meta.expiresAt > t) continue;
        const id = key.slice('imgmeta:'.length);
        await s.delete([key, ...Array.from({ length: meta.chunks }, (_, i) => chunkKey(id, i))]);
      }
    },
    async getQuota(month) {
      return { month, reply: 0, pushPoints: 0, ...(await s.get(`quota:${month}`)) };
    },
    async addQuota(month, kind, n) {
      const q = { reply: 0, pushPoints: 0, ...(await s.get(`quota:${month}`)) };
      q[kind] += n;
      await s.put(`quota:${month}`, q);
    },
  };
}
