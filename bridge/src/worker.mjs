// Cloudflare Workers entry. Every request goes to one Durable Object, which
// gives the queue strong consistency (KV is eventually consistent and unsafe
// for a queue) and lets a long-poll wake the moment a webhook lands.
import { DurableObject } from 'cloudflare:workers';
import { createBridge, lineApiClient, newGroupConfig } from './core.mjs';

export default {
  fetch(request, env) {
    const stub = env.BRIDGE.get(env.BRIDGE.idFromName('main'));
    return stub.fetch(request);
  },
};

export class BridgeQueue extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.waiters = [];
    this.bridge = createBridge({
      store: this.store(),
      env,
      line: lineApiClient(env.LINE_CHANNEL_ACCESS_TOKEN),
    });
  }

  fetch(request) {
    return this.bridge.fetch(request);
  }

  store() {
    const s = this.ctx.storage;
    const env = this.env;
    const wake = () => { const w = this.waiters; this.waiters = []; w.forEach((f) => f()); };
    const getConfig = async () => (await s.get('config')) ?? JSON.parse(env.INITIAL_CONFIG ?? '{"ownerUserId":null,"groups":{}}');
    const takeLeasable = async (max, leaseMs, now) => {
      const t = now();
      const queued = await s.list({ prefix: 'item:' });
      const out = [];
      for (const [key, it] of queued) {
        if (out.length >= max) break;
        const free = it.status === 'queued' || (it.status === 'leased' && it.leaseUntil <= t);
        if (!free) continue;
        await s.put(key, { ...it, status: 'leased', leaseUntil: t + leaseMs });
        const { status, leaseUntil, result, ...pub } = it;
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
          const timer = setTimeout(() => { this.waiters = this.waiters.filter((w) => w !== waiter); resolve(); }, waitMs);
          this.waiters.push(waiter);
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
      async complete(id, result) {
        const key = await s.get(`id:${id}`);
        const it = await s.get(key);
        // Done items leave the queue; the id marker stays for redelivery dedupe
        // and the audit record keeps the outcome.
        await s.delete(key);
        await s.put(`done:${id}`, { ...it, status: 'done', result, doneAt: Date.now() });
        await s.put(`id:${id}`, `done:${id}`);
      },
      async appendContext(key, entry, cap) {
        const prefix = `ctx:${key}:`;
        await s.put(`${prefix}${String(entry.timestamp).padStart(15, '0')}:${entry.messageId}`, entry);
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
}
