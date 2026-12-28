// In-memory store for local runs and tests. Same interface the Durable Object
// store implements; long-poll waiters are woken the instant an item is enqueued.
import { newGroupConfig } from './core.mjs';

export function memoryStore(initialConfig) {
  const config = structuredClone(initialConfig);
  const items = new Map(); // id -> { ...item, status, leaseUntil, result, interim? }
  const quota = new Map(); // month -> { reply, pushPoints }
  const contexts = new Map(); // key -> ContextEntry[] in arrival order
  const tasks = new Map(); // id -> Task, insertion = creation order
  const images = new Map(); // id -> Image
  let waiters = [];

  const wake = () => { const w = waiters; waiters = []; w.forEach((f) => f()); };

  const takeLeasable = (max, leaseMs, now) => {
    const t = now();
    const out = [];
    for (const it of items.values()) {
      if (out.length >= max) break;
      const free = it.status === 'queued' || (it.status === 'leased' && it.leaseUntil <= t);
      if (!free) continue;
      it.status = 'leased';
      it.leaseUntil = t + leaseMs;
      out.push(publicItem(it));
    }
    return out;
  };

  return {
    async getConfig() { return structuredClone(config); },
    async registerGroup(groupId) {
      config.groups[groupId] ??= newGroupConfig();
      return config.groups[groupId];
    },
    async putGroup(groupId, patch) {
      config.groups[groupId] = { ...(config.groups[groupId] ?? newGroupConfig()), ...patch };
      return config.groups[groupId];
    },
    async enqueue(item) {
      if (items.has(item.id)) return false; // LINE redelivery: same webhookEventId
      items.set(item.id, { ...item, status: 'queued', leaseUntil: 0, result: null });
      wake();
      return true;
    },
    async lease(max, leaseMs, waitMs, now) {
      let got = takeLeasable(max, leaseMs, now);
      if (got.length || waitMs <= 0) return got;
      await new Promise((resolve) => {
        const waiter = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => { waiters = waiters.filter((w) => w !== waiter); resolve(); }, waitMs);
        waiters.push(waiter);
      });
      return takeLeasable(max, leaseMs, now);
    },
    async get(id) { const it = items.get(id); return it ? structuredClone(it) : null; },
    async hasActiveMessage(sinceMs) {
      for (const it of items.values()) {
        if (it.kind === 'message' && (it.status === 'queued' || it.status === 'leased') && it.receivedAt >= sinceMs) return true;
      }
      return false;
    },
    async markInterim(id, interim) {
      const it = items.get(id);
      // An ack can finish the item while the interim send is still running; done stays done.
      if (it.status !== 'done') Object.assign(it, { status: 'interim', interim, deadline: null });
    },
    async complete(id, result, at) {
      const it = items.get(id);
      it.status = 'done';
      it.result = result;
      it.doneAt = at;
    },
    async listOverdue(t) {
      return [...items.values()].filter((it) => it.status !== 'done' && it.deadline != null && it.deadline <= t).map((it) => it.id);
    },
    async appendContext(key, entry, cap) {
      const buf = contexts.get(key) ?? [];
      // null ids (the bot's own messages) are never deduped; sort is stable, so ties keep insertion order
      if (entry.messageId === null || !buf.some((e) => e.messageId === entry.messageId)) buf.push(entry);
      buf.sort((a, b) => a.timestamp - b.timestamp);
      contexts.set(key, buf.slice(-cap));
    },
    async getContext(key, limit, upToTs) {
      return structuredClone((contexts.get(key) ?? []).filter((e) => e.timestamp <= upToTs).slice(-limit));
    },
    async putTask(task) { tasks.set(task.id, structuredClone(task)); },
    async getTask(id) { const t = tasks.get(id); return t ? structuredClone(t) : null; },
    async listTasks(groupId) {
      return structuredClone([...tasks.values()].filter((t) => groupId === undefined || t.groupId === groupId));
    },
    async putImage(id, image) { images.set(id, { ...image, bytes: image.bytes.slice() }); },
    async getImage(id) { const im = images.get(id); return im ? { ...im, bytes: im.bytes.slice() } : null; },
    async purgeImages(t) {
      for (const [id, im] of images) if (im.expiresAt <= t) images.delete(id);
    },
    async getQuota(month) { return { month, reply: 0, pushPoints: 0, ...quota.get(month) }; },
    async addQuota(month, kind, n) {
      const q = { reply: 0, pushPoints: 0, ...quota.get(month) };
      q[kind] += n;
      quota.set(month, q);
    },
  };
}

function publicItem(it) {
  const { status, leaseUntil, result, doneAt, ...rest } = it;
  return structuredClone(rest);
}
