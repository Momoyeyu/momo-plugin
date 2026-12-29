import test from 'node:test';
import assert from 'node:assert/strict';
import descriptor from '../im.json' with { type: 'json' };
import { checkInstance, defineAdapter, replyRoute } from '../../im-sdk/index.mjs';
import { mockHost } from '../../im-sdk/testing.mjs';
import { QQChannel, imAdapter } from '../src/entry.mjs';
import { config, NativeFixture } from './fixtures/native-channel.mjs';

const now = () => 1770000000000;
const binding = {
  source: 'qq', pluginId: 'momo-qq', accountId: 'qq-main', appId: 'qq-main', tenantId: 'personal',
  selfId: '123456', policyRevision: 2, channelId: 'channel-1',
};
const message = extra => ({
  post_type: 'message', message_type: 'private', self_id: '123456', user_id: '456789',
  time: now() / 1000, message_id: '90001', message: [{ type: 'text', data: { text: '@momo' } }],
  ...extra,
});
const group = extra => message({ message_type: 'group', group_id: '777777', ...extra });
const reply = extra => ({ peerId: '456789', text: 'reply', commandId: 'original', beforeDispatch() {}, ...extra });

async function fixture(t, { settings, native = new NativeFixture(), ...options } = {}) {
  const events = [], late = [], controller = new AbortController();
  const context = {
    binding,
    config: config({
      timeoutMs: 2000,
      permissions: { receive: true, reply: true, groups: true, history: true, media: true },
      groupAllowlist: ['777777'], allowlistEnabled: true, allowlist: ['456789'],
      ...settings,
    }),
    signal: controller.signal,
    qq: {
      nativeRuntime: native, now, active: () => true,
      onInbox: event => events.push(event), onLateReceipt: event => late.push(event),
      ...options,
    },
  };
  const adapter = checkInstance(await imAdapter.create(context));
  t.after(() => adapter.close());
  await adapter.connect();
  return { adapter, context, controller, events, late, native };
}

test('QQ offers the signed personal IM contract alongside its legacy channel constructor', async t => {
  const { adapter, context, native, events } = await fixture(t);
  assert.deepEqual(imAdapter.descriptor, descriptor);
  assert.equal(descriptor.provider, 'qq');
  assert.equal(descriptor.pluginId, 'momo-qq');
  assert.equal(descriptor.modId, 'momo.qq');
  assert.deepEqual(descriptor.settings, { auth: 'native', fields: ['ownerPeerId'] });
  const legacy = [];
  const previous = new QQChannel(context.config, {
    nativeRuntime: native, now, structuredDisplay: true, onInbox: row => legacy.push(row),
  });
  t.after(() => previous.close());
  await previous.connect();
  await adapter.grant();
  const incoming = group({
    mentioned_self: true, reply_message_id: '80011', quoted_sender_id: '88111',
    sender: { nickname: '原文', card: '群名片' },
    message: [
      { type: 'reply', data: { id: '80011' } }, { type: 'forward', data: { id: '42' } },
      { type: 'image', data: { message_id: '90001', element_id: '3', name: '图.png', size: 128 } },
    ],
    message_parts: [{ type: 'forward', elementId: '42' }],
  });
  native.event(incoming);
  assert.equal(legacy.length, 1);
  assert.deepEqual(events, [{ ...legacy[0], directMention: true }]);
  assert.equal(events[0].senderId, '456789');
  assert.equal(events[0].quotedSenderId, '88111');
  assert.deepEqual(events[0].attachments, [
    { kind: 'image', elementId: '3', messageId: '90001', name: '图.png', size: 128 },
  ]);
  assert.deepEqual(events[0].parts, incoming.message_parts);
  assert.equal(adapter.health().identityKind, 'personal');
  assert.deepEqual(adapter.health().capabilities, Object.fromEntries(descriptor.capabilities.map(k => [k, true])));
});

test('only a live grant admits messages, retries or sends, while existing inbox IDs stay scoped', async t => {
  let retry;
  t.mock.method(globalThis, 'setInterval', fn => { retry = fn; return { unref() {} }; });
  const { adapter, native, events } = await fixture(t);
  assert.equal(adapter.health().status, 'paused');
  assert.equal(adapter.health().capabilities.receive, false);
  native.event(message());
  assert.equal(events.length, 0);
  await assert.rejects(adapter.send(reply()), { code: 'PLUGIN_UNAVAILABLE' });
  await adapter.grant();
  await adapter.grant();
  assert.equal(native.listeners.size, 1);
  native.event(message());
  native.event(message());
  native.event(group());
  native.event(group({ user_id: '333333', mentioned_self: true, message_id: '90002' }));
  native.event(group({ group_id: '888888', mentioned_self: true, message_id: '90003' }));
  native.event(group({ user_id: '123456', message_id: '90004' }));
  assert.equal(events.length, 2);
  assert.deepEqual(events.map(event => [event.peerId, event.directMention]), [
    ['456789', false], ['group:777777', false],
  ]);
  assert.notEqual(events[0].inboxId, events[1].inboxId);
  assert.deepEqual(adapter.ack(events[0].inboxId), { acknowledged: true });
  await adapter.stop();
  native.event(group({ message_id: '90005' }));
  retry();
  assert.equal(events.length, 2);
  await assert.rejects(adapter.send(reply()), { code: 'PLUGIN_UNAVAILABLE' });
  await assert.rejects(adapter.action('history.list', { peerId: '456789' }), { code: 'PLUGIN_UNAVAILABLE' });
  await adapter.grant();
  retry();
  assert.deepEqual(events.slice(2), [events[1]]);
  assert.deepEqual(adapter.ack(events[1].inboxId), { acknowledged: true });
  retry();
  assert.equal(events.length, 3);
  await adapter.close();
  await adapter.grant();
  assert.equal(native.listeners.size, 0);
  await assert.rejects(adapter.connect(), { code: 'PLUGIN_UNAVAILABLE' });
});

test('the SDK keeps private replies, group replies and scoped forward reads on the native runtime', async t => {
  const { adapter, native } = await fixture(t);
  await adapter.grant();
  const expected = { deliveryStatus: 'provider_accepted', externalMessageId: 'native-77' };
  assert.deepEqual(await adapter.send(reply()), expected);
  assert.deepEqual(await adapter.send(reply({ peerId: 'group:777777', commandId: 'group-reply' })), expected);
  const nested = { peerId: 'group:777777', messageId: '90001', forwardElementId: '42', forwardPath: [0, 1] };
  await adapter.action('history.list', nested);
  await adapter.action('media.fetch', { ...nested, elementId: '3' });
  await assert.rejects(adapter.action('private.send', { peerId: '456789', text: 'unapproved' }), { code: 'FORBIDDEN' });
  await assert.rejects(adapter.send(reply({ peerId: '111111' })), { code: 'FORBIDDEN' });
  assert.deepEqual(native.calls.filter(c => c.action !== 'get_login_info').map(c => [c.action, c.params]), [
    ['send_private_msg', { user_id: '456789', message: 'reply' }],
    ['group.send', { peerId: 'group:777777', text: 'reply' }],
    ['history.list', { ...nested, scopePeerIds: ['456789'] }],
    ['media.fetch', { ...nested, elementId: '3', scopePeerIds: ['456789'] }],
  ]);
});

test('a permission pause cannot lend its next grant to an old identity lookup', async t => {
  const { adapter, native } = await fixture(t);
  await adapter.grant();
  let finish;
  native.requestChannel = async (action, params, echo) => {
    native.calls.push({ action, params, echo });
    finish = () => native.event({ echo, status: 'ok', retcode: 0, data: { user_id: native.selfId } });
  };
  const rejected = assert.rejects(adapter.send(reply()), { code: 'CANCELLED', submitted: false });
  await adapter.stop();
  await adapter.grant();
  finish();
  await rejected;
  assert.equal(native.calls.filter(call => call.action !== 'get_login_info').length, 0);
});

test('cancelling an already submitted send preserves one original late receipt across stop and close', async t => {
  const { adapter, native, late } = await fixture(t);
  await adapter.grant();
  native.reply = false;
  const rejected = assert.rejects(adapter.send(reply()), { code: 'OUTCOME_UNKNOWN', submitted: true });
  await new Promise(resolve => setImmediate(resolve));
  const [echo] = native.pending;
  assert.ok(echo);
  await adapter.stop();
  await rejected;
  assert.equal(adapter.health().executorQuiescent, false);
  await adapter.close();
  native.complete(echo);
  native.complete(echo);
  assert.deepEqual(late, [{
    commandId: 'original', status: 'completed', deliveryStatus: 'provider_accepted', externalMessageId: 'native-77',
  }]);
  assert.equal(native.listeners.size, 0);
  assert.equal(native.calls.filter(c => c.action === 'send_private_msg').length, 1);
});

test('a withdrawn or quarantined binding cannot admit or send on a fresh grant', async t => {
  for (const revoke of [
    ({ controller }) => controller.abort(),
    ({ adapter }) => adapter.quarantine(),
  ]) {
    const row = await fixture(t);
    await row.adapter.grant();
    revoke(row);
    await row.adapter.grant();
    row.native.event(message());
    assert.deepEqual(row.events, []);
    assert.equal(row.adapter.health().capabilities.receive, false);
    await assert.rejects(row.adapter.send(reply()), { code: 'PLUGIN_UNAVAILABLE' });
    assert.equal(row.native.calls.filter(c => c.action !== 'get_login_info').length, 0);
  }
});

test('revoking between identity confirmation and dispatch cannot authorize a stale reply', async t => {
  const { adapter, native } = await fixture(t);
  await adapter.grant();
  const request = native.requestChannel.bind(native);
  native.requestChannel = (action, params, echo, options) => {
    if (action !== 'get_login_info') return request(action, params, echo, options);
    native.event({ echo, status: 'ok', retcode: 0, data: { user_id: native.selfId } });
  };
  // The synchronous echo removed its pending RPC. The continuation still
  // belongs to the old grant when the host pauses and immediately reopens.
  const rejected = assert.rejects(adapter.send(reply()), { code: 'CANCELLED', submitted: false });
  const stopping = adapter.stop();
  await adapter.grant();
  await stopping;
  await rejected;
  assert.equal(native.calls.filter(c => c.action === 'send_private_msg').length, 0);
});

test('a per-command cancellation cannot revoke a different command or authorize a retry', async t => {
  const { adapter, native } = await fixture(t);
  await adapter.grant();
  const caller = new AbortController();
  caller.abort();
  await assert.rejects(adapter.send(reply({ signal: caller.signal })), { code: 'CANCELLED', submitted: false });
  await adapter.send(reply({ commandId: 'other' }));
  assert.equal(native.calls.filter(c => c.action === 'send_private_msg').length, 1);
});

test('invalid platform bindings fail before native subscriptions or IPC', async () => {
  const native = new NativeFixture();
  for (const change of [{ id: 'momo-other' }, { type: 'other' }, { transport: 'onebot' }]) {
    await assert.rejects(async () => {
      const adapter = await imAdapter.create({
        binding, config: config(change), signal: new AbortController().signal,
        qq: { nativeRuntime: native, onInbox() {} },
      });
      try { await adapter.connect(); }
      finally { await adapter.close(); }
    }, { code: 'CONFIG' });
  }
  assert.equal(native.listeners.size, 0);
  assert.equal(native.calls.length, 0);
});

test('withdrawal discards a pending read projection but preserves an already confirmed write', async t => {
  for (const read of [true, false]) {
    const { adapter, native } = await fixture(t);
    await adapter.grant();
    native.reply = false;
    const result = read ? adapter.action('history.list', { peerId: '456789' }) : adapter.send(reply());
    const verdict = read ? assert.rejects(result, { code: 'CANCELLED' }) : result;
    await new Promise(resolve => setImmediate(resolve));
    const [echo] = native.pending;
    assert.ok(echo);
    native.complete(echo);
    const stopping = adapter.stop();
    await adapter.grant();
    await stopping;
    const value = await verdict;
    if (!read) assert.deepEqual(value, { deliveryStatus: 'provider_accepted', externalMessageId: 'native-77' });
  }
});

test('SDK text host receives the native message and replies only to its original QQ conversation', async t => {
  const native = new NativeFixture();
  const policy = {
    ownerPeerId: '456789', groupAllowlist: [{ peerId: 'group:777777', memberIds: ['456789'] }],
    permissions: { receive: true, reply: true, groups: true },
  };
  let confirmation;
  // Supply the desktop's native extension to the standalone text host. Its
  // durable inbox decision is what releases the corresponding QQ retry slot.
  const adapter = defineAdapter(descriptor, context => {
    const instance = imAdapter.create({
      ...context,
      config: config({ permissions: policy.permissions, groupAllowlist: ['777777'] }),
      qq: {
        nativeRuntime: native,
        onInbox(event) {
          confirmation = context.receive({ ...event, senderType: 'user' }).then(ack => {
            assert.deepEqual(instance.ack(event.inboxId), { acknowledged: true });
            return ack;
          });
        },
      },
    });
    return instance;
  });
  const host = await mockHost(adapter, { binding, policy });
  t.after(() => host.close());
  for (const [event, status] of [
    [message(), 'committed'], [message(), 'duplicate'], [group(), 'ignored'],
    [group({ message_id: '90002', mentioned_self: true }), 'committed'],
  ]) {
    confirmation = undefined;
    native.event(event);
    assert.deepEqual(await confirmation, { status });
  }
  assert.equal(host.records.length, 2);
  for (const [i, event] of host.records.entries()) {
    assert.deepEqual(await host.reply(event, 'reply', 'delivery-' + i),
      { status: 'accepted', externalMessageId: 'native-77' });
    await assert.rejects(host.reply(event, 'retry', 'delivery-' + i), { code: 'DUPLICATE_COMMAND' });
  }
  assert.deepEqual(native.calls.filter(c => c.action !== 'get_login_info').map(c => [c.action, c.params]), [
    ['send_private_msg', { user_id: '456789', message: 'reply' }],
    ['group.send', { peerId: 'group:777777', text: 'reply' }],
  ]);
});

test('SDK routes are bound to the full QQ generation and cannot switch scope or invent a thread', async t => {
  const { adapter, native, events } = await fixture(t);
  await adapter.grant();
  native.event(group({ mentioned_self: true }));
  const route = replyRoute({ ...binding, ...events[0] });
  const before = native.calls.length;
  let dispatches = 0;
  const attempt = patch => adapter.send({
    route: { ...route, ...patch }, deliveryId: 'denied', text: 'no', beforeDispatch() { ++dispatches; },
  });
  for (const key of Object.keys(binding)) {
    assert.deepEqual(await attempt({ [key]: key === 'policyRevision' ? 3 : 'other' }),
      { status: 'failed', code: 'STALE_CONFIG' });
  }
  for (const patch of [
    { senderId: '999999' }, { peerId: 'group:888888' }, { directMention: false },
    { conversationKind: 'private' }, { externalMessageId: 'qq:123456:456789:1770000000:90001' },
  ]) {
    assert.deepEqual(await attempt(patch), { status: 'failed', code: 'PERMISSION_DENIED' });
  }
  assert.deepEqual(await attempt({ threadId: 'unsupported' }), { status: 'unsupported', code: 'UNSUPPORTED' });
  assert.equal(dispatches, 0);
  assert.equal(native.calls.length, before);
});

test('an SDK cancellation after native dispatch is unknown and preserves its original delivery ID', async t => {
  const { adapter, native, events, late } = await fixture(t);
  await adapter.grant();
  native.event(message());
  const route = replyRoute({ ...binding, ...events[0] });
  const controller = new AbortController();
  native.reply = false;
  let dispatches = 0;
  const pending = adapter.send({
    route, deliveryId: 'original', signal: controller.signal, text: 'one', beforeDispatch() { ++dispatches; },
  });
  await new Promise(resolve => setImmediate(resolve));
  const [echo] = native.pending;
  assert.equal(dispatches, 1);
  controller.abort();
  assert.deepEqual(await pending, { status: 'unknown', code: 'OUTCOME_UNKNOWN' });
  native.complete(echo);
  assert.deepEqual(late, [{
    commandId: 'original', status: 'completed', deliveryStatus: 'provider_accepted', externalMessageId: 'native-77',
  }]);
  assert.equal(native.calls.filter(c => c.action === 'send_private_msg').length, 1);
});

test('a foreign app, tenant, account, identity or permission revision cannot open native QQ', () => {
  const native = new NativeFixture();
  for (const key of ['source', 'pluginId', 'appId', 'tenantId', 'accountId', 'selfId', 'policyRevision']) {
    assert.throws(() => imAdapter.create({
      binding: { ...binding, [key]: key === 'policyRevision' ? 3 : 'other' },
      config: config(), signal: new AbortController().signal, qq: { nativeRuntime: native, onInbox() {} },
    }), { code: 'CONFIG' });
  }
  assert.equal(native.listeners.size, 0);
  assert.equal(native.calls.length, 0);
});

test('the SDK cannot infer delivery from a missing provider ID or a control acknowledgment', async t => {
  const { adapter, native, events } = await fixture(t);
  await adapter.grant();
  native.event(message());
  const route = replyRoute({ ...binding, ...events[0] });
  const send = deliveryId => adapter.send({ route, deliveryId, text: 'reply', beforeDispatch() {} });
  native.complete = echo => {
    native.pending.delete(echo);
    native.event({ echo, status: 'ok', retcode: 0, data: {} });
  };
  assert.deepEqual(await send('missing-id'), { status: 'unknown', code: 'OUTCOME_UNKNOWN' });
  assert.equal(native.calls.filter(c => c.action === 'send_private_msg').length, 1);
});

test('a delayed native commit remains withdrawn even after a fresh grant', async t => {
  const { adapter, native, events } = await fixture(t);
  await adapter.grant();
  native.event(message());
  const route = replyRoute({ ...binding, ...events[0] });
  const request = native.requestChannel.bind(native);
  native.requiresChannelCommit = true;
  let commit, dispatches = 0;
  native.requestChannel = (action, params, echo, options) => {
    if (action === 'get_login_info') return request(action, params, echo);
    commit = options.beforeCommit;
    return { accepted: true };
  };
  const result = adapter.send({ route, deliveryId: 'withdrawn', text: 'reply', beforeDispatch() { ++dispatches; } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof commit, 'function');
  await adapter.stop();
  await adapter.grant();
  assert.throws(commit, { code: 'CANCELLED' });
  assert.equal(dispatches, 0);
  assert.deepEqual(await result, { status: 'unknown', code: 'OUTCOME_UNKNOWN' });
});

for (const [operation, invoke] of [
  ['prompt context', adapter => adapter.checkPromptScope('456789')],
  ['send', adapter => adapter.send(reply())],
  ['history', adapter => adapter.action('history.list', { peerId: '456789' })],
]) {
  test(`the first ${operation} after a native identity change reports the mismatch and retires the grant`, async t => {
    const states = [];
    const { adapter, native, events } = await fixture(t, { onState: state => states.push(state) });
    await adapter.grant();
    native.selfId = '234567';
    native.event(message());
    assert.deepEqual(events, []);
    assert.equal(adapter.health().capabilities.receive, false);
    await assert.rejects(async () => invoke(adapter), { code: 'ACCOUNT_MISMATCH', submitted: false });
    assert.equal(states.at(-1).status, 'identity_mismatch');
    await assert.rejects(async () => invoke(adapter), { code: 'PLUGIN_UNAVAILABLE' });
    native.selfId = binding.selfId;
    await adapter.grant();
    native.event(message());
    assert.deepEqual(events, []);
    await assert.rejects(adapter.send(reply()), { code: 'PLUGIN_UNAVAILABLE' });
    assert.equal(states.filter(state => state.error === 'ACCOUNT_MISMATCH').length, 1);
    assert.deepEqual(native.calls.map(call => call.action), ['get_login_info']);
  });
}

test('a mismatched identity response fences ingress even when the native status still looks connected', async t => {
  const { adapter, native, events } = await fixture(t);
  await adapter.grant();
  native.requestChannel = async (action, params, echo) => {
    assert.equal(action, 'get_login_info');
    native.event({ echo, status: 'ok', retcode: 0, data: { user_id: '234567' } });
  };
  await assert.rejects(adapter.send(reply()), { code: 'ACCOUNT_MISMATCH' });
  await adapter.grant();
  native.event(message());
  assert.deepEqual(events, []);
  await assert.rejects(adapter.send(reply()), { code: 'PLUGIN_UNAVAILABLE' });
});

test('a brief mismatch seen by health or ingress cannot revive the old grant when the same number returns', async t => {
  for (const probe of [row => row.adapter.health(), row => row.native.event(message())]) {
    const row = await fixture(t);
    await row.adapter.grant();
    row.native.selfId = '234567';
    probe(row);
    row.native.selfId = binding.selfId;
    row.native.event(message());
    assert.deepEqual(row.events, []);
    await assert.rejects(row.adapter.send(reply()), { code: 'ACCOUNT_MISMATCH', submitted: false });
    await assert.rejects(row.adapter.send(reply()), { code: 'PLUGIN_UNAVAILABLE' });
    assert.deepEqual(row.native.calls.map(call => call.action), ['get_login_info']);
  }
});

test('a stale login response cannot turn a pre-dispatch identity failure into unknown delivery', async t => {
  const { adapter, native } = await fixture(t);
  await adapter.grant();
  const writes = [];
  native.requestChannel = async (action, params, echo) => {
    if (action !== 'get_login_info') { writes.push(action); return; }
    native.event({ echo, status: 'ok', retcode: 0, data: { user_id: binding.selfId } });
    native.selfId = '234567';
  };
  await assert.rejects(adapter.send(reply()), { code: 'ACCOUNT_MISMATCH', submitted: false });
  await assert.rejects(adapter.send(reply()), { code: 'PLUGIN_UNAVAILABLE' });
  assert.deepEqual(writes, []);
});

test('cancelling synchronously inside the dispatch gate never reaches native IPC', async t => {
  const { adapter, native, late } = await fixture(t);
  await adapter.grant();
  const caller = new AbortController();
  const result = await adapter.send(reply({
    signal: caller.signal, beforeDispatch: () => caller.abort(),
  })).catch(error => ({ code: error.code, submitted: error.submitted }));
  assert.deepEqual(native.calls.map(call => call.action), ['get_login_info', 'get_login_info']);
  assert.deepEqual(result, { code: 'CANCELLED', submitted: false });
  assert.deepEqual(late, []);
});

test('a revoked grant cannot allow a prepared native commit after the last permission check', async t => {
  const { adapter, native } = await fixture(t);
  await adapter.grant();
  native.requiresChannelCommit = true;
  const request = native.requestChannel.bind(native);
  let commit;
  native.requestChannel = (action, params, echo, options) => {
    if (action === 'get_login_info') return request(action, params, echo);
    commit = options.beforeCommit;
    return { accepted: true };
  };
  const caller = new AbortController();
  const result = assert.rejects(adapter.send(reply({
    signal: caller.signal, beforeDispatch: () => caller.abort(),
  })), { code: 'OUTCOME_UNKNOWN', submitted: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.throws(commit, { code: 'CANCELLED' });
  await result;
});
