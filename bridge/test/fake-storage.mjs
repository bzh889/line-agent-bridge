// Map-backed stand-in for Durable Object storage (get, put, delete, list).
export function fakeStorage() {
  const m = new Map();
  return {
    async get(k) { return m.has(k) ? structuredClone(m.get(k)) : undefined; },
    async put(a, v) {
      // A SQLite-backed Durable Object refuses a value over 2 MB.
      for (const x of typeof a === 'string' ? [v] : Object.values(a)) {
        if (ArrayBuffer.isView(x) && x.byteLength > 2 * 1024 * 1024) throw new Error('value too large: 2 MB limit');
      }
      if (typeof a === 'string') m.set(a, structuredClone(v));
      else for (const [k, x] of Object.entries(a)) m.set(k, structuredClone(x));
    },
    async delete(k) { for (const x of Array.isArray(k) ? k : [k]) m.delete(x); },
    async list({ prefix = '', start, end, reverse = false, limit } = {}) {
      let keys = [...m.keys()].filter((k) => k.startsWith(prefix) && (start === undefined || k >= start) && (end === undefined || k < end)).sort();
      if (reverse) keys.reverse();
      if (limit !== undefined) keys = keys.slice(0, limit);
      return new Map(keys.map((k) => [k, structuredClone(m.get(k))]));
    },
  };
}
