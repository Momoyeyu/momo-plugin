import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { mockHost, mockStore } from '../../im-sdk/testing.mjs';
import { imAdapter } from '../src/entry.mjs';
import descriptor from '../im.json' with { type: 'json' };
import { binding, credential, envelope, peer, until } from './fixture.mjs';

// Exercise the actual unsigned build input with the public SDK contract.
import '../build.mjs';
const packed = await import('../dist/entry.mjs');

const policy = {
  ownerPeerId: 'ou_u1',
  groupAllowlist: [{ peerId: 'oc_g1', memberIds: ['ou_u1'] }],
  permissions: { receive: true, reply: true, groups: true },
};
async function attach(platform, changes = {}) {
  return platform.attach(await mockHost(packed.imAdapter, { binding, credential, policy, ...changes }));
}

test('single-file distribution preserves the SDK descriptor and includes actual dependency licenses', async t => {
  assert.deepEqual(Object.keys(packed), ['imAdapter', 'probeIdentity']);
  assert.deepEqual(imAdapter.descriptor, descriptor);
  assert.deepEqual(packed.imAdapter.descriptor, descriptor);
  const notices = readFileSync(new URL('../dist/THIRD_PARTY_NOTICES.txt', import.meta.url), 'utf8');
  assert.match(notices, /@larksuiteoapi\/node-sdk@1\.78\.0 \(MIT\)/);
  assert.match(notices, /Lark Technologies Pte\. Ltd\./);
  assert.match(notices, /protobufjs@\d+.*BSD-3-Clause/);
  assert.match(notices, /ws@\d+.*MIT/);
  const platform = await peer(t);
  assert.deepEqual(await packed.probeIdentity({ appId: binding.appId, credential }),
    { actualSelfId: binding.selfId });
  assert.equal(platform.paths.length, 2);
  assert.equal(platform.sockets.length, 0);
});

test('packed adapter: owner DM and allowed member @ only, original thread and reply handle', async t => {
  const platform = await peer(t);
  const host = await attach(platform);
  for (const group of [true, false]) {
    const outsider = envelope(group);
    outsider.event.sender.sender_id.open_id = 'ou_outsider';
    assert.equal((await platform.ack(outsider)).code, 200);
  }
  const otherGroup = envelope();
  otherGroup.event.message.chat_id = 'oc_other';
  await platform.ack(otherGroup);
  assert.equal(host.records.length, 0);
  await platform.ack(envelope(), 2);
  await platform.ack(envelope(false));
  const [group, dm] = host.records;
  assert.equal(host.records.length, 2);
  assert.equal(group.threadId, 'omt_th1');
  assert.equal(dm.senderId, 'ou_u1');
  assert.equal(dm.peerId, 'oc_dm9');
  for (const key of ['senderId', 'peerId', 'threadId', 'externalMessageId', 'accountId', 'tenantId']) {
    await assert.rejects(host.reply({ ...group, [key]: 'changed' }, 'x', 'invalid'), { code: 'PERMISSION_DENIED' });
  }
  assert.deepEqual(await host.reply(group, '你好', 'seg1'), { status: 'accepted', externalMessageId: 'om_receipt' });
  assert.equal((await host.reply(dm, 'hello', 'seg2')).status, 'accepted');
  assert.equal(platform.sent.length, 2);
  assert.equal(platform.sent[0].data.reply_in_thread, true);
  assert.equal(platform.sent[1].data.reply_in_thread, undefined);
  for (const { pathname, data } of platform.sent) {
    assert.equal(pathname, '/open-apis/im/v1/messages/om_m1/reply');
    assert.equal(data.receive_id, undefined);
  }
  assert.doesNotMatch(JSON.stringify([host.states, host.records, platform.sent]), /synthetic-offline|private-event-token/);
});

test('packed adapter: independent accounts, concurrent and replayed duplicates, unsupported content', async t => {
  const platform = await peer(t);
  const store = mockStore();
  const pending = Promise.withResolvers();
  let commits = 0;
  const first = await attach(platform, { store, beforeCommit() { commits++; return pending.promise; } });
  const input = envelope();
  platform.push(input);
  input.header.event_id = 'evt2';
  platform.push(input);
  await until(() => commits === 2);
  assert.equal(platform.acks.length, 0);
  pending.resolve();
  await until(() => platform.acks.length === 2);
  assert.deepEqual(platform.acks.map(ack => ack.code), [200, 200]);
  assert.equal(first.records.length, 1);
  platform.sockets[0].terminate();
  await until(() => platform.sockets.length === 2 && first.health().status === 'connected');
  input.header.event_id = 'evt3';
  assert.equal((await platform.ack(input)).code, 200);
  assert.equal(first.records.length, 1);
  await first.close();

  const next = await attach(platform, { store, binding: { ...binding, channelId: 'c2', policyRevision: 2 } });
  assert.equal((await platform.ack(input)).code, 200);
  assert.equal(next.records.length, 0);
  await assert.rejects(next.reply(first.records[0], 'late', 'id'), { code: 'PERMISSION_DENIED' });
  await next.close();

  const other = await attach(platform, { store, binding: { ...binding, accountId: 'app2' } });
  await platform.ack(input);
  assert.equal(other.records.length, 1);
  assert.equal(store.inbox.size, 2);
  const media = envelope(false);
  media.event.message.message_type = 'audio';
  await platform.ack(media);
  assert.equal(other.records[1].text, '');
  assert.equal((await other.reply(other.records[1], 'no', 'media')).status, 'unsupported');
  assert.equal((await other.reply(other.records[0], 'no', 'voice', 'audio')).status, 'unsupported');
  const long = envelope(false);
  long.event.message.message_id = 'om_long';
  long.event.message.content = JSON.stringify({ text: 'x'.repeat(16001) });
  assert.equal((await platform.ack(long)).code, 200);
  assert.equal(other.records[2].contentType, 'oversize_text');
  assert.equal(platform.sent.length, 0);
});

test('packed adapter: losing the response cannot retry a segment under pressure or after restart', async t => {
  const platform = await peer(t, {
    reply: (_request, signal) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  });
  const store = mockStore();
  const host = await attach(platform, { store });
  await platform.ack(envelope());
  const send = () => host.reply(host.records[0], 'original', 'stable-id');
  const first = send();
  await until(() => platform.sent.length === 1);
  await assert.rejects(send(), { code: 'DUPLICATE_COMMAND' });
  await host.stop();
  assert.deepEqual(await first, { status: 'unknown', code: 'OUTCOME_UNKNOWN' });
  await host.close();
  const next = await attach(platform, { store, binding: { ...binding, channelId: 'c2' } });
  await platform.ack(envelope(false));
  await assert.rejects(next.reply(next.records[0], 'retry', 'stable-id'), { code: 'DUPLICATE_COMMAND' });
  assert.equal(platform.sent.length, 1);
});

test('packed adapter: actual request deadline leaves the one external write unknown', async t => {
  const platform = await peer(t, { reply: (_request, signal) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }) });
  const host = await attach(platform);
  await platform.ack(envelope(false));
  const timeLimit = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => timeLimit(Math.min(ms, 25)));
  const send = () => host.reply(host.records[0], 'reply', 'deadline-id');
  assert.deepEqual(await send(), { status: 'unknown', code: 'OUTCOME_UNKNOWN' });
  await assert.rejects(send(), { code: 'DUPLICATE_COMMAND' });
  assert.equal(platform.sent.length, 1);
});

test('packed adapter: the group member grant does not confer DM or group enablement', async t => {
  const platform = await peer(t);
  const disabled = await attach(platform, { policy: {
    ...policy, ownerPeerId: '', permissions: { ...policy.permissions, groups: false },
  } });
  for (const group of [true, false]) assert.equal((await platform.ack(envelope(group))).code, 200);
  assert.deepEqual(disabled.records, []);
  await disabled.close();
  const groupOnly = await attach(platform, { policy: { ...policy, ownerPeerId: '' } });
  await platform.ack(envelope(false));
  await platform.ack(envelope());
  assert.deepEqual(groupOnly.records.map(item => item.conversationKind), ['group']);
});
