// Cloudflare Workers entry. Every request goes to one Durable Object, which
// gives the queue strong consistency (KV is eventually consistent and unsafe
// for a queue) and lets a long-poll wake the moment a webhook lands.
import { DurableObject } from 'cloudflare:workers';
import { createBridge, lineApiClient } from './core.mjs';
import { durableStore } from './store-durable.mjs';

export default {
  fetch(request, env) {
    const stub = env.BRIDGE.get(env.BRIDGE.idFromName('main'));
    return stub.fetch(request);
  },
};

export class BridgeQueue extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.bridge = createBridge({
      store: durableStore(ctx.storage, { initialConfig: () => JSON.parse(env.INITIAL_CONFIG ?? '{"ownerUserId":null,"groups":{}}') }),
      env,
      line: lineApiClient(env.LINE_CHANNEL_ACCESS_TOKEN),
    });
  }

  fetch(request) {
    return this.bridge.fetch(request);
  }
}
