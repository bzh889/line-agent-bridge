// Keyword trigger, owner bind, fast lane, busy lock. In-process bridge + fake LINE.
import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, fastAnswer, keywordPattern, parseKeywords, lineSignature, createBridge } from '../src/core.mjs';
import { memoryStore } from '../src/store-memory.mjs';

const env = {
  LINE_CHANNEL_SECRET: 'PLACEHOLDER_CHANNEL_SECRET',
  LINE_CHANNEL_ACCESS_TOKEN: 'PLACEHOLDER_ACCESS_TOKEN',
  AGENT_SHARED_SECRET: 'PLACEHOLDER_AGENT_SECRET',
  MOCK_MODE: '1',
};
const OWNER = 'U_OWNER';
const T0 = Date.parse('2026-12-25T10:00:00Z');
const grp = (enabled, trigger = 'mention') => ({ enabled, trigger, features: ['chat'], note: '' });
const baseConfig = () => ({ ownerUserId: OWNER, groups: { C_ON: grp(true), C_OFF: grp(false) } });

let seq = 0;
function ev({ source, text = 'hi', mentionSelf = false, id, replyToken, type = 'message' }) {
  const n = ++seq;
  if (type !== 'message') return { type, timestamp: T0, source, webhookEventId: id ?? `EV${n}`, replyToken: replyToken ?? `RT${n}` };
  return {
    type, timestamp: T0, source, webhookEventId: id ?? `EV${n}`, replyToken: replyToken ?? `RT${n}`,
    message: {
      id: `M${n}`, type: 'text', text,
      ...(mentionSelf ? { mention: { mentionees: [{ index: 0, length: 7, type: 'user', userId: 'U_BOT', isSelf: true }] } } : {}),
    },
  };
}
const group = (groupId, userId = 'U_MEMBER') => ({ type: 'group', groupId, userId });
const owner = (groupId) => group(groupId, OWNER);

function setup({ config = baseConfig(), reply, wrapStore = (x) => x } = {}) {
  let t = T0;
  const calls = [];
  const line = {
    reply: async (token, messages) => { calls.push({ token, text: messages[0].text }); return reply ? reply() : { status: 200, body: {} }; },
    loading: async () => ({ status: 200 }),
  };
  const bridge = createBridge({ store: wrapStore(memoryStore(config)), env, line, now: () => t });
  const agentHeaders = { Authorization: `Bearer ${env.AGENT_SHARED_SECRET}`, 'Content-Type': 'application/json' };
  const agent = async (method, path, body) => {
    const res = await bridge.fetch(new Request(`http://x${path}`, { method, headers: agentHeaders, body: body ? JSON.stringify(body) : undefined }));
    return { status: res.status, body: await res.json() };
  };
  return {
    calls, agent,
    advance: (ms) => { t += ms; },
    deliver: async (...events) => {
      const body = JSON.stringify({ events });
      const sig = await lineSignature(env.LINE_CHANNEL_SECRET, body);
      const res = await bridge.fetch(new Request('http://x/webhook', { method: 'POST', headers: { 'X-Line-Signature': sig }, body }));
      return { status: res.status, outcome: (await res.json()).outcome };
    },
    pull: async () => (await agent('GET', '/agent/pull?wait=0')).body.items,
    groups: async () => (await agent('GET', '/agent/groups')).body,
  };
}

// ---- classify: triggeredBy / query ------------------------------------------

const cls = (text, { groupCfg = grp(true), mentionSelf = false, src = group('C_X') } = {}) =>
  classify(ev({ source: src, text, mentionSelf }), { ownerUserId: OWNER, groups: { C_X: groupCfg } }, T0);

for (const [text, query] of [
  ['小幫手 明天天氣', '明天天氣'],
  ['小幫手，幫我', '幫我'],
  ['小幫手', ''],
]) {
  test(`keyword trigger: ${JSON.stringify(text)}`, () => {
    const c = cls(text);
    assert.equal(c.action, 'enqueue');
    assert.equal(c.item.triggeredBy, 'keyword');
    assert.equal(c.query, query);
    assert.equal(c.item.text, text, 'item keeps raw text');
  });
}

for (const text of ['請問小幫手在嗎', '大家好', 'helper hi']) {
  test(`not a keyword trigger: ${JSON.stringify(text)}`, () => {
    assert.deepEqual(cls(text), { action: 'drop', reason: 'not addressed to the bot' });
  });
}

// ---- configurable keywords ---------------------------------------------------

const custom = (text) => classify(ev({ source: group('C_X'), text }), { ownerUserId: OWNER, groups: { C_X: grp(true) } }, T0, keywordPattern(parseKeywords(' helper , 管家 ')));

for (const [text, query] of [
  ['helper hi', 'hi'],
  ['HELPER: hi', 'hi'],
  [' Helper', ''],
  ['管家 明天天氣', '明天天氣'],
]) {
  test(`custom keyword trigger: ${JSON.stringify(text)}`, () => {
    const c = custom(text);
    assert.equal(c.action, 'enqueue');
    assert.equal(c.item.triggeredBy, 'keyword');
    assert.equal(c.query, query);
  });
}

for (const text of ['Helperabc', 'Helper_x', '小幫手 hi']) {
  test(`custom keywords replace the default: ${JSON.stringify(text)} is not a trigger`, () => {
    assert.deepEqual(custom(text), { action: 'drop', reason: 'not addressed to the bot' });
  });
}

test('blank TRIGGER_KEYWORDS falls back to the default keyword', () => {
  for (const v of [undefined, '', ' , ']) assert.deepEqual(parseKeywords(v), ['小幫手']);
});

test('TRIGGER_KEYWORDS env reaches the webhook', async () => {
  const bridge = createBridge({
    store: memoryStore(baseConfig()), env: { ...env, TRIGGER_KEYWORDS: 'helper' },
    line: { reply: async () => ({ status: 200, body: {} }), loading: async () => ({ status: 200 }) }, now: () => T0,
  });
  const body = JSON.stringify({ events: [ev({ source: group('C_ON'), text: 'helper 查一下' }), ev({ source: group('C_ON'), text: '小幫手 查一下' })] });
  const res = await bridge.fetch(new Request('http://x/webhook', { method: 'POST', headers: { 'X-Line-Signature': await lineSignature(env.LINE_CHANNEL_SECRET, body) }, body }));
  const [a, b] = (await res.json()).outcome;
  assert.equal(a.queued, true);
  assert.equal(b.dropped, 'not addressed to the bot');
});

test('keyword in disabled or unknown group is dropped', () => {
  assert.deepEqual(cls('小幫手 hi', { groupCfg: grp(false) }), { action: 'drop', reason: 'group disabled' });
  assert.deepEqual(cls('小幫手 hi', { src: group('C_NOPE') }), { action: 'drop', reason: 'unknown group' });
});

test('triggeredBy priority: mention > keyword > all; owner 1:1', () => {
  const m = cls('@Helper 小幫手 hi', { mentionSelf: true });
  assert.equal(m.item.triggeredBy, 'mention');
  assert.equal(m.query, '小幫手 hi', 'self-mention span removed');
  assert.equal(cls('小幫手 hi', { groupCfg: grp(true, 'all') }).item.triggeredBy, 'keyword');
  const all = cls('隨便聊', { groupCfg: grp(true, 'all') });
  assert.equal(all.item.triggeredBy, 'all');
  assert.equal(all.query, '隨便聊');
  const o = cls(' 提醒我 ', { src: { type: 'user', userId: OWNER } });
  assert.equal(o.item.triggeredBy, 'owner');
  assert.equal(o.query, '提醒我');
});

// ---- owner bind --------------------------------------------------------------

const BOUND = '已綁定，這個群組可以呼叫我了。以關鍵字開頭或 @ 提及我即可。';

for (const gid of ['C_NEW', 'C_OFF', 'C_ON']) {
  test(`owner bind/unbind in ${gid}`, async () => {
    const s = setup();
    const r = await s.deliver(ev({ source: owner(gid), text: '小幫手綁定群組', replyToken: 'RT_B' }));
    assert.equal(r.status, 200);
    assert.equal(r.outcome[0].bound, true);
    assert.deepEqual(s.calls, [{ token: 'RT_B', text: BOUND }]);
    assert.equal((await s.groups())[gid].enabled, true);
    assert.equal((await s.groups())[gid].trigger, 'mention');
    assert.equal((await s.pull()).length, 0, 'bind is never queued');

    await s.deliver(ev({ source: group(gid), text: '小幫手 明天天氣' }));
    const queued = await s.pull();
    assert.equal(queued.length, 1, 'keyword works after bind');
    await s.agent('POST', '/agent/ack', { id: queued[0].id });

    const u = await s.deliver(ev({ source: owner(gid), text: '小幫手　解除綁定', replyToken: 'RT_U' }));
    assert.equal(u.outcome[0].bound, false);
    assert.deepEqual(s.calls.at(-1), { token: 'RT_U', text: '已解除綁定。' });
    assert.equal((await s.groups())[gid].enabled, false);
    s.advance(100_000);
    const after = await s.deliver(ev({ source: group(gid), text: '小幫手 hi' }));
    assert.equal(after.outcome[0].dropped, 'group disabled');
    assert.equal((await s.pull()).length, 0);
  });
}

test('join registers an unknown group enabled; mention and keyword are then queued', async () => {
  const s = setup();
  await s.deliver(ev({ source: { type: 'group', groupId: 'C_J' }, type: 'join' }));
  assert.equal((await s.groups()).C_J.enabled, true);
  const [joinItem] = await s.pull();
  assert.equal(joinItem.kind, 'join');
  await s.agent('POST', '/agent/ack', { id: joinItem.id });
  const m = await s.deliver(ev({ source: group('C_J'), mentionSelf: true }));
  assert.equal(m.outcome[0].queued, true);
  const [mi] = await s.pull();
  assert.equal(mi.triggeredBy, 'mention');
  await s.agent('POST', '/agent/ack', { id: mi.id });
  s.advance(100_000);
  const k = await s.deliver(ev({ source: group('C_J'), text: '小幫手 hi' }));
  assert.equal(k.outcome[0].queued, true);
});

test('a group with no record and no join is still dropped as unknown', async () => {
  const s = setup();
  const r = await s.deliver(ev({ source: group('C_NEVER'), mentionSelf: true }));
  assert.equal(r.outcome[0].dropped, 'unknown group');
});

for (const registered of [true, false]) {
  test(`unbind (${registered ? 'after join' : 'never registered'}) stays disabled, also across a re-join`, async () => {
    const s = setup();
    if (registered) await s.deliver(ev({ source: { type: 'group', groupId: 'C_U' }, type: 'join' }));
    await s.deliver(ev({ source: owner('C_U'), text: '小幫手 解除綁定' }));
    assert.equal((await s.groups()).C_U.enabled, false);
    await s.deliver(ev({ source: { type: 'group', groupId: 'C_U' }, type: 'join' }));
    assert.equal((await s.groups()).C_U.enabled, false, 're-join must not re-enable');
    const r = await s.deliver(ev({ source: group('C_U'), mentionSelf: true }));
    assert.equal(r.outcome[0].dropped, 'group disabled');
  });
}

test('PUT on an unknown group id creates it enabled unless the body says otherwise', async () => {
  const s = setup();
  assert.equal((await s.agent('PUT', '/agent/groups/C_P', { note: 'x' })).body.group.enabled, true);
  assert.equal((await s.agent('PUT', '/agent/groups/C_Q', { enabled: false })).body.group.enabled, false);
});

test('bind keeps an existing group trigger', async () => {
  const s = setup({ config: { ownerUserId: OWNER, groups: { C_ALL: grp(false, 'all') } } });
  await s.deliver(ev({ source: owner('C_ALL'), text: '小幫手 綁定群組' }));
  assert.deepEqual((await s.groups()).C_ALL, grp(true, 'all'));
});

for (const text of ['小幫手綁定群組', '小幫手 解除綁定']) {
  for (const gid of ['C_ON', 'C_NEW']) {
    test(`non-owner ${JSON.stringify(text)} in ${gid}: silent drop`, async () => {
      const s = setup();
      const before = await s.groups();
      const r = await s.deliver(ev({ source: group(gid, 'U_MEMBER'), text }));
      assert.equal(r.status, 200);
      assert.ok(r.outcome[0].dropped);
      assert.equal(s.calls.length, 0);
      assert.equal((await s.pull()).length, 0);
      assert.deepEqual(await s.groups(), before);
    });
  }
}

test('bind text with extra words is not a bind command', async () => {
  const s = setup();
  const r = await s.deliver(ev({ source: owner('C_NEW'), text: '小幫手 綁定群組 好嗎' }));
  assert.equal(r.outcome[0].dropped, 'unknown group');
  assert.equal(s.calls.length, 0);
});

// ---- fast lane ---------------------------------------------------------------

test('fastAnswer: must match', () => {
  const now = Date.parse('2026-12-25T15:05:00Z'); // Taipei 23:05 Friday
  const time = '現在是 23:05（台北時間）';
  const date = '今天是 2026年12月25日 星期五（台北時間）';
  for (const q of ['現在幾點', '現在幾點了', '幾點了', '現在時間', '現在是幾點', '目前時間', '現在幾點？', '現在幾點呢', ' 現在幾點了嗎'.replace('嗎', '啊') + '？']) {
    assert.equal(fastAnswer(q, now), time, q);
  }
  for (const q of ['今天幾號', '今天日期', '今天幾月幾號', '今天星期幾', '今天禮拜幾', '今天是星期幾', '星期幾', '星期幾？', '今天幾號?']) {
    assert.equal(fastAnswer(q, now), date, q);
  }
});

test('fastAnswer: must not match', () => {
  for (const q of ['現在幾點可以去吃飯', '明天星期幾', '今天日期適合搬家嗎', '幫我查時間管理的書', '時間', '今天', '你覺得現在幾點出門比較好', '']) {
    assert.equal(fastAnswer(q, T0), null, q);
  }
});

test('fastAnswer uses Taipei date, not UTC', () => {
  const now = Date.parse('2026-12-25T17:30:00Z');
  assert.equal(fastAnswer('今天幾號', now), '今天是 2026年12月26日 星期六（台北時間）');
  assert.equal(fastAnswer('現在幾點', now), '現在是 01:30（台北時間）');
  assert.equal(fastAnswer('現在幾點', Date.parse('2026-12-25T16:00:00Z')), '現在是 00:00（台北時間）');
});

test('fast lane: keyword question answered directly, not queued', async () => {
  const s = setup();
  const r = await s.deliver(ev({ source: group('C_ON'), text: '小幫手 現在幾點', replyToken: 'RT_F' }));
  assert.equal(r.outcome[0].fast, 'time');
  assert.deepEqual(s.calls, [{ token: 'RT_F', text: '現在是 18:00（台北時間）' }]);
  assert.equal((await s.pull()).length, 0);
  assert.equal((await s.agent('GET', '/agent/quota')).body.reply, 1);
});

test('fast lane: mention-triggered weekday question', async () => {
  const s = setup();
  const r = await s.deliver(ev({ source: group('C_ON'), text: '@Helper 今天星期幾', mentionSelf: true }));
  assert.equal(r.outcome[0].fast, 'date');
  assert.equal(s.calls[0].text, '今天是 2026年12月25日 星期五（台北時間）');
  assert.equal((await s.pull()).length, 0);
});

test('fast lane: owner 1:1 and trigger-all question', async () => {
  const s = setup({ config: { ownerUserId: OWNER, groups: { C_ALL: grp(true, 'all') } } });
  await s.deliver(ev({ source: { type: 'user', userId: OWNER }, text: '現在幾點' }));
  await s.deliver(ev({ source: group('C_ALL'), text: '今天幾號' }));
  assert.equal(s.calls.length, 2);
  assert.equal((await s.pull()).length, 0);
});

test('a longer time-related question goes to the agent', async () => {
  const s = setup();
  const r = await s.deliver(ev({ source: group('C_ON'), text: '小幫手 現在幾點可以去吃飯' }));
  assert.equal(r.outcome[0].queued, true);
  assert.equal(s.calls.length, 0);
  assert.equal((await s.pull()).length, 1);
});

// ---- busy lock ---------------------------------------------------------------

const ask = (text = '小幫手 明天天氣', extra = {}) => ev({ source: group('C_ON'), text, ...extra });
const BUSY = '忙線中，請稍後再問一次。';

test('busy: second message within the window gets a busy reply, first stays queued', async () => {
  const s = setup();
  await s.deliver(ask());
  s.advance(5_000);
  const r = await s.deliver(ask('小幫手 後天天氣', { replyToken: 'RT_2' }));
  assert.deepEqual(r.outcome[0], { id: r.outcome[0].id, busy: true });
  assert.deepEqual(s.calls, [{ token: 'RT_2', text: BUSY }]);
  const items = await s.pull();
  assert.equal(items.length, 1);
  assert.equal(items[0].text, '小幫手 明天天氣');
});

test('busy: leased but unanswered still counts; ack frees the lock', async () => {
  const s = setup();
  await s.deliver(ask());
  const [first] = await s.pull();
  s.advance(1_000);
  assert.equal((await s.deliver(ask())).outcome[0].busy, true);
  await s.agent('POST', '/agent/ack', { id: first.id });
  const r = await s.deliver(ask('小幫手 再問一次'));
  assert.equal(r.outcome[0].queued, true);
  assert.equal(s.calls.length, 1, 'only the busy reply was sent');
});

test('busy: lock expires after the window', async () => {
  const s = setup();
  await s.deliver(ask());
  s.advance(89_000);
  assert.equal((await s.deliver(ask())).outcome[0].busy, true);
  s.advance(2_000);
  assert.equal((await s.deliver(ask())).outcome[0].queued, true);
});

test('busy: same batch, second message is busy', async () => {
  const s = setup();
  const r = await s.deliver(ask(), ask());
  assert.equal(r.outcome[0].queued, true);
  assert.equal(r.outcome[1].busy, true);
  assert.equal(s.calls.length, 1);
});

test('busy: join and leave events are still queued', async () => {
  const s = setup();
  await s.deliver(ask());
  const r = await s.deliver(
    ev({ type: 'join', source: { type: 'group', groupId: 'C_J' } }),
    ev({ type: 'leave', source: { type: 'group', groupId: 'C_J' } }),
  );
  assert.deepEqual(r.outcome.map((o) => o.queued), [true, true]);
  assert.equal(s.calls.length, 0);
});

test('busy: redelivery of the queued event is not a busy reply', async () => {
  const s = setup();
  const e = ask('小幫手 hi', { id: 'EV_DUP' });
  await s.deliver(e);
  const again = await s.deliver(e);
  assert.deepEqual(again.outcome[0], { id: 'EV_DUP', queued: false, kind: 'message' });
  assert.equal(s.calls.length, 0);
  assert.equal((await s.pull()).length, 1);
});

test('busy: fast-lane question and owner bind still work', async () => {
  const s = setup();
  await s.deliver(ask());
  const f = await s.deliver(ask('小幫手 現在幾點'));
  assert.equal(f.outcome[0].fast, 'time');
  const b = await s.deliver(ev({ source: owner('C_NEW'), text: '小幫手綁定群組' }));
  assert.equal(b.outcome[0].bound, true);
  assert.deepEqual(s.calls.map((c) => c.text), ['現在是 18:00（台北時間）', BOUND]);
  assert.equal((await s.pull()).length, 1);
});

test('busy: busyWindowMs is configurable', async () => {
  const store = memoryStore(baseConfig());
  let t = T0;
  const bridge = createBridge({ store, env, line: { reply: async () => ({ status: 200 }) }, now: () => t, opts: { busyWindowMs: 1_000 } });
  const send = async (e) => {
    const body = JSON.stringify({ events: [e] });
    const res = await bridge.fetch(new Request('http://x/webhook', { method: 'POST', headers: { 'X-Line-Signature': await lineSignature(env.LINE_CHANNEL_SECRET, body) }, body }));
    return (await res.json()).outcome[0];
  };
  assert.equal((await send(ask())).queued, true);
  t += 2_000;
  assert.equal((await send(ask())).queued, true);
});

// ---- LINE failures -----------------------------------------------------------

for (const [name, reply] of [
  ['throws', () => { throw new Error('network down'); }],
  ['returns 400', () => ({ status: 400, body: { message: 'Invalid reply token' } })],
]) {
  test(`direct reply: line.reply ${name} -> webhook still 200`, async () => {
    const s = setup({ reply });
    const fast = await s.deliver(ask('小幫手 現在幾點'));
    assert.equal(fast.status, 200);
    assert.equal(fast.outcome[0].fast, 'time');
    const bind = await s.deliver(ev({ source: owner('C_NEW'), text: '小幫手綁定群組' }));
    assert.equal(bind.status, 200);
    assert.equal((await s.groups()).C_NEW.enabled, true);
    await s.deliver(ask());
    const busy = await s.deliver(ask());
    assert.equal(busy.status, 200);
    assert.equal(busy.outcome[0].busy, true);
    assert.equal((await s.agent('GET', '/agent/quota')).body.reply, 0, 'failed replies are not counted');
  });
}

test('direct reply: a failing context append never fails the webhook', async () => {
  const s = setup({
    wrapStore: (st) => ({ ...st, appendContext: async (k, e, cap) => { if (e.userId === 'bot') throw new Error('storage down'); return st.appendContext(k, e, cap); } }),
  });
  const fast = await s.deliver(ask('小幫手 現在幾點'));
  assert.equal(fast.status, 200);
  assert.equal(fast.outcome[0].fast, 'time');
  const bind = await s.deliver(ev({ source: owner('C_NEW'), text: '小幫手綁定群組' }));
  assert.equal(bind.status, 200);
  assert.equal((await s.groups()).C_NEW.enabled, true);
});

test('review additions: mention with punctuation, extra date phrasings', () => {
  const t = Date.parse('2026-12-25T17:30:00Z');
  for (const q of ['今天是幾號', '今天週幾？', '今天幾月幾日']) assert.equal(fastAnswer(q, t), '今天是 2026年12月26日 星期六（台北時間）', q);
  for (const q of ['今天是', '今天幾號有空嗎']) assert.equal(fastAnswer(q, t), null, q);
  const c = classify({
    type: 'message', webhookEventId: 'X1', timestamp: t, replyToken: 'r',
    source: { type: 'group', groupId: 'G', userId: 'U' },
    message: { type: 'text', text: '@Helper, 現在幾點', mention: { mentionees: [{ index: 0, length: 7, isSelf: true }] } },
  }, { ownerUserId: 'O', groups: { G: { enabled: true, trigger: 'mention', features: [], note: '' } } }, t);
  assert.equal(c.query, '現在幾點');
});
