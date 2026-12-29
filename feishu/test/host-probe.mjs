// Optional cross-repository probe. The caller owns package signature and
// inventory verification. This test only exercises the actual Node boundary.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { replyRoute } from '../../im-sdk/index.mjs';
import im from '../im.json' with { type: 'json' };
import { accessToken, binding, credential, envelope, peer, until } from './fixture.mjs';

async function inputPath(name) {
  const value = process.env[name];
  assert.ok(value && isAbsolute(value), name + ' must be an explicit absolute path');
  return realpath(value);
}

test('Feishu package through PluginHost: durable ACK, original replies, revocation and shutdown',
  { timeout: 20_000 }, async t => {
  const entry = await inputPath('MOMO_TEST_HOST_ENTRY');
  const hostFile = (await stat(entry)).isDirectory() ? join(entry, 'src/core/host.mjs') : entry;
  const modRoot = await inputPath('MOMO_TEST_FEISHU_ROOT');
  const modEntrypoint = join(modRoot, 'src/entry.mjs');
  const entryHash = createHash('sha256').update(await readFile(modEntrypoint)).digest('hex');
  const mod = { modRoot, modEntrypoint, entryHash, im };

  // peer() intercepts HTTP and upgrades before the host or package is loaded.
  // fixture.mjs independently blocks non-loopback sockets before lookup.
  const platform = await peer(t, {
    reply({ data }, signal) {
      if (JSON.parse(data.content).text === 'pending') {
        return new Promise((_, reject) => signal.addEventListener('abort',
          () => reject(new Error(credential + accessToken)), { once: true }));
      }
      return { code: 0, data: data.reply_in_thread
        ? { message_id: 'om_g_reply', chat_id: 'oc_g1', thread_id: 'omt_th1',
          root_id: 'om_root', parent_id: 'om_root' }
        : { message_id: 'om_dm_reply', chat_id: 'oc_dm9', parent_id: 'om_dm' } };
    },
  });
  const { PluginHost } = await import(pathToFileURL(hostFile).href);
  const token = 'synthetic-offline-host-authentication-token';
  const secrets = [token, credential, accessToken, 'private-event-token'];
  const events = [];
  let leaked = false;
  t.after(() => assert.equal(leaked, false, 'private material left the host'));
  function checked(value) {
    const raw = JSON.stringify(value) ?? '';
    if (secrets.some(secret => raw.includes(secret)) ||
        /"(credential|token|appSecret|tenant_access_token|authorization)"\s*:/i.test(raw)) {
      // An SDK may swallow errors from an event callback. Also fail teardown.
      leaked = true;
      assert.fail('private material left the host');
    }
    return value;
  }
  const host = platform.attach(new PluginHost({ emit: frame => events.push(checked(frame)) }));
  let id = 0;
  async function request(method, params = {}) {
    try {
      return checked(await host.request({ v: 1, id: ++id, method, params, token }));
    } catch (error) {
      checked({ ...error, message: error.message });
      throw error;
    }
  }
  const records = name => events.filter(frame => frame.event === name).map(frame => frame.data);
  const coreInstance = 'synthetic-core';
  const { hostInstance } = await request('hello', { coreInstance, token, heartbeatMs: 15_000 });
  const { pluginId, accountId, channelId, appId, tenantId, selfId } = binding;
  const lane = { pluginId, accountId, channelId };
  const policy = {
    ownerPeerId: 'ou_u1', permissions: { receive: true, reply: true, groups: true },
    groupAllowlist: [{ peerId: 'oc_g1', memberIds: ['ou_u1'] }],
  };
  const account = { binding, credential, policy };
  const configure = binding => request('mods.configure', { id: im.modId, binding });
  const probe = () => request('channels.probe', { pluginId, appId, tenantId, credential });
  const connected = (laneId, count) => until(() => records('channel.status')
    .filter(row => row.channelId === laneId && row.status === 'connected').length === count);
  let activityEpoch = 1;
  const heartbeat = () => request('heartbeat', { activityEpoch });
  let serial = 0;
  async function send(route, deliveryId, text = 'test', extra = {}) {
    const permit = { coreInstance, hostInstance, activityEpoch, runId: 'synthetic-run',
      commandId: 'cmd-' + ++serial, expiresAt: Date.now() + 15_000 };
    const { peerId, policyRevision } = route;
    const { receipt } = await request('channels.send',
      { pluginId, accountId, peerId, selfId, policyRevision, route, deliveryId, text, permit, ...extra });
    assert.deepEqual(receipt, records('receipt').find(item => item.commandId === permit.commandId));
    assert.equal(receipt.deliveryId, deliveryId);
    assert.equal(receipt.channelId, route.channelId);
    assert.equal(receipt.activityEpoch, permit.activityEpoch);
    return receipt;
  }

  await assert.rejects(configure({ ...mod, entryHash: '0'.repeat(64) }), { code: 'CONFIG' });
  assert.equal((await configure(mod)).enabled, true);
  assert.deepEqual(await probe(), { actualSelfId: selfId });
  assert.equal((await request('channels.connect', account)).status, 'paused');
  assert.equal(platform.sockets.length, 0);
  assert.equal((await heartbeat()).paused, false);
  await connected(channelId, 1);

  const outsider = envelope();
  outsider.event.sender.sender_id.open_id = 'ou_outsider';
  assert.equal((await platform.ack(outsider)).code, 200);
  assert.equal(records('inbox').length, 0);

  const dm = envelope(false);
  dm.event.message.message_id = 'om_dm';
  const group = envelope();
  const frameIds = [platform.push(dm), platform.push(group, 2)];
  group.header.event_id = 'evt-replayed';
  frameIds.push(platform.push(group));
  await until(() => new Set(records('inbox').map(item => item.inboxId)).size === 2);
  const [direct, topic] = ['private', 'group'].map(kind => records('inbox')
    .find(item => item.conversationKind === kind));
  for (const [key, value] of Object.entries(binding)) {
    assert.equal(direct[key], value);
    assert.equal(topic[key], value);
  }
  assert.equal(direct.senderId, 'ou_u1');
  assert.equal(direct.peerId, 'oc_dm9');
  assert.equal(topic.threadId, 'omt_th1');
  assert.equal(topic.directMention, true);
  const directRoute = replyRoute(direct), groupRoute = replyRoute(topic);
  const pending = send(directRoute, 'dm-reply');
  // Leave a full host retransmission interval before committing either row.
  await until(() => records('inbox').filter(item => item.inboxId === direct.inboxId).length >= 2);
  assert.equal(platform.sent.length, 0);
  assert.equal(platform.acks.some(frame => frameIds.includes(frame.id)), false);
  assert.deepEqual(await request('channels.ack', { ...lane,
    inboxIds: [direct.inboxId, topic.inboxId], status: 'committed' }), { acknowledged: 2 });
  const acks = () => platform.acks.filter(frame => frameIds.includes(frame.id));
  await until(() => acks().length >= frameIds.length);
  assert.deepEqual(acks().map(frame => frame.id).sort(), [...frameIds].sort());
  assert.ok(acks().every(frame => frame.code === 200));
  const directReceipt = await pending;
  assert.equal(directReceipt.status, 'accepted');
  assert.equal(directReceipt.externalMessageId, 'om_dm_reply');
  const topicReceipt = await send(groupRoute, 'group-reply');
  assert.equal(topicReceipt.status, 'accepted');
  assert.equal(topicReceipt.externalMessageId, 'om_g_reply');
  for (const route of [directRoute, groupRoute]) {
    for (const extra of [
      {parts:[{type:'voice',mediaId:'fake'}]}, {file_key:'fake'},
      {attachments:[{kind:'audio',elementId:'voice'}]}, {contentType:'text',parts:[{type:'audio'}]},
      {contentType:'audio'}, {contentType:null}, {upload:{key:'fake'}},
    ]) {
      const unsupported = await send(route, 'media-' + serial, 'caption', extra);
      assert.equal(unsupported.status, 'unsupported');
      assert.equal(unsupported.code, 'UNSUPPORTED');
    }
  }
  assert.equal((await send({ ...groupRoute, threadId: 'omt_other' }, 'forged')).status, 'failed');
  assert.deepEqual(platform.sent.map(({ pathname, data }) => [pathname, data.reply_in_thread]), [
    ['/open-apis/im/v1/messages/om_dm/reply', undefined],
    ['/open-apis/im/v1/messages/om_m1/reply', true],
  ]);

  // A transport reconnect keeps the account/channel IDs but retires reply
  // handles. A duplicate ACK must not mint a replacement for the old route.
  platform.sockets.at(-1).terminate();
  await connected(channelId, 2);
  async function receiveAgain(messageId, eventId) {
    const count = records('inbox').length;
    const packet = envelope();
    packet.header.event_id = eventId;
    packet.event.message.message_id = messageId;
    const frameId = platform.push(packet);
    await until(() => records('inbox').length > count);
    const row = records('inbox')[count];
    assert.equal(row.externalMessageId, messageId);
    return {
      route: replyRoute(row),
      ack: status => request('channels.ack', { ...lane, inboxId: row.inboxId, status }),
      async expectFrame(code) {
        await until(() => platform.acks.some(frame => frame.id === frameId));
        assert.deepEqual(platform.acks.filter(frame => frame.id === frameId), [{ id: frameId, code }]);
      },
    };
  }
  const replay = await receiveAgain(topic.externalMessageId, 'evt-duplicate');
  assert.deepEqual(await replay.ack('duplicate'), { acknowledged: true });
  await replay.expectFrame(200);
  assert.equal((await send(groupRoute, 'after-reconnect')).status, 'failed');

  // Advance only the monotonic clock, between the host's 2s deadline and
  // the adapter's 2.2s timeout. No periodic sweep has run in the gap.
  const expired = await receiveAgain('om_expired', 'evt-expired');
  const now = performance.now.bind(performance);
  const skew = t.mock.method(performance, 'now', () => now() + 2050);
  try {
    assert.deepEqual(await expired.ack('committed'), { acknowledged: false });
  } finally {
    skew.mock.restore();
  }
  await expired.expectFrame(500);
  assert.equal((await send(expired.route, 'expired')).status, 'failed');
  assert.equal(platform.sent.length, 2);

  const fresh = await receiveAgain('om_fresh', 'evt-fresh');
  assert.deepEqual(await fresh.ack('committed'), { acknowledged: true });
  await fresh.expectFrame(200);
  const writing = send(fresh.route, 'uncertain', 'pending');
  await until(() => platform.sent.length === 3);
  const stopped = await request('revoke', { activityEpoch: ++activityEpoch });
  assert.equal(stopped.stopped, true);
  const unknown = await writing;
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.code, 'OUTCOME_UNKNOWN');
  assert.equal(unknown.stale, true);
  await until(() => platform.sockets.at(-1).readyState === 3);
  assert.equal((await heartbeat()).paused, true);
  await assert.rejects(send(groupRoute, 'paused'), { code: 'PAUSED' });
  assert.equal((await request('grant', { activityEpoch })).paused, false);
  await connected(channelId, 3);
  await assert.rejects(send(fresh.route, 'uncertain'), { code: 'DUPLICATE_COMMAND' });
  assert.equal((await send(fresh.route, 'stale-route')).status, 'failed');
  assert.equal(platform.sent.length, 3);
  assert.deepEqual((await request('receipts.list')).receipts, records('receipt'));

  assert.equal((await request('channels.disconnect', lane)).stopped, true);
  const next = { ...binding, channelId: 'c2', policyRevision: 2 };
  assert.equal((await request('channels.connect', { ...account, binding: next })).status, 'connecting');
  await connected(next.channelId, 1);
  await assert.rejects(send(fresh.route, 'old-generation'), { code: 'STALE_CONFIG' });
  assert.equal((await send({ ...fresh.route, ...next }, 'forged-generation')).status, 'failed');
  assert.equal(platform.sent.length, 3);
  await assert.rejects(request('channels.ack', { ...lane, inboxId: topic.inboxId, status: 'duplicate' }),
    { code: 'STALE_CONFIG' });
  assert.equal((await configure(null)).stopped, true);
  await until(() => platform.sockets.every(socket => socket.readyState === 3));
  await assert.rejects(probe(), { code: 'CHANNEL_UNAVAILABLE' });
  assert.deepEqual(await request('shutdown'), { stopped: true });
  t.diagnostic('Feishu entry SHA-256 ' + entryHash);
});
