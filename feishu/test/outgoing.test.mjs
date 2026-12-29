import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, outgoing, until } from './fixture.mjs';

test('native reply stays on original message and topic, using a stable segment uuid', async t => {
  const f = await fixture(t);
  const message = outgoing();
  let checks = 0;
  message.beforeDispatch = () => { checks++; };
  assert.deepEqual(await f.adapter.send(message), { status: 'accepted', externalMessageId: 'om_receipt' });
  assert.equal(checks, 1);
  const [{ data }] = f.sent;
  assert.ok(data.uuid.length > 0 && data.uuid.length <= 50);
  assert.deepEqual(f.sent[0], {
    method: 'POST', pathname: '/open-apis/im/v1/messages/om_m1/reply',
    data: { uuid: data.uuid, msg_type: 'text', reply_in_thread: true,
      content: JSON.stringify({ text: message.text }) },
  });
  const dm = outgoing(false);
  dm.deliveryId = 'delivery2';
  await f.adapter.send(dm);
  assert.equal(Object.hasOwn(f.sent[1].data, 'reply_in_thread'), false);
  assert.notEqual(f.sent[1].data.uuid, data.uuid);
  assert.equal(f.paths.length, 5);
});

test('denied or invalid replies and a second target encoded in text cannot be sent', async t => {
  const f = await fixture(t);
  const base = outgoing();
  for (const change of [
    { text: '<at user_id="all">all</at>' },
    { text: 'mention <AT user_id="ou_other"/> now' },
    { text: '☁'.repeat(51_000) }, { text: ' ' },
    { route: { ...base.route, externalMessageId: '../send?chat=x' } },
    { route: { ...base.route, tenantId: 't2' } },
    { route: { ...base.route, directMention: false } },
    { route: { ...base.route, channelId: 'c2' } },
    { route: { ...base.route, policyRevision: 2 } },
  ]) {
    assert.equal((await f.adapter.send({ ...base, ...change })).status, 'failed');
  }
  const blocked = await f.adapter.send({ ...base, beforeDispatch: () => false });
  assert.equal(blocked.status, 'cancelled');
  const revoked = await f.adapter.send({ ...base, beforeDispatch() { throw new Error('revoked'); } });
  assert.deepEqual(revoked, { status: 'cancelled', code: 'CANCELLED' });
  const controller = new AbortController();
  assert.equal((await f.adapter.send({ ...base, signal: controller.signal,
    beforeDispatch: () => controller.abort() })).status, 'cancelled');
  assert.deepEqual(f.sent, []);
});

test('re-check after token refresh, before the single external dispatch', async t => {
  const barrier = Promise.withResolvers();
  let requests = 0, checks = 0;
  const f = await fixture(t, {
    token: async () => {
      if (++requests > 1) await barrier.promise;
      return { code: 0, tenant_access_token: 'test-token', expire: 1 };
    },
  });
  const controller = new AbortController();
  const result = f.adapter.send({
    ...outgoing(), signal: controller.signal, beforeDispatch: () => checks++,
  });
  await until(() => requests === 2);
  controller.abort();
  barrier.resolve();
  assert.equal((await result).status, 'cancelled');
  assert.equal(checks, 0);
  assert.equal(f.sent.length, 0);
});

test('lost receipts, permission errors, rate limits and bad responses never trigger a retry', async t => {
  const cases = [
    [() => { throw new Error('private-response-data'); }, 'unknown', 'OUTCOME_UNKNOWN'],
    [() => { throw new DOMException('deadline', 'TimeoutError'); }, 'unknown', 'OUTCOME_UNKNOWN'],
    [() => ({ code: 230049 }), 'unknown', 'OUTCOME_UNKNOWN'],
    [() => ({ code: 230020 }), 'failed', 'RATE_LIMITED'],
    [() => ({ code: 230027 }), 'failed', 'PERMISSION_DENIED'],
    [() => ({ code: 230071 }), 'unsupported', 'UNSUPPORTED'],
    [() => ({ code: 230011 }), 'failed', 'NOT_SENT'],
    [() => ({ code: 0, data: {} }), 'unknown', 'OUTCOME_UNKNOWN'],
    [() => ({ code: 0, data: { message_id: 'om_r', chat_id: 'oc_other' } }), 'unknown', 'OUTCOME_UNKNOWN'],
    [() => ({ code: 0, data: { message_id: 'om_r', thread_id: 'omt_other' } }), 'unknown', 'OUTCOME_UNKNOWN'],
    [() => ({ code: 0, data: { message_id: 'om_r', parent_id: 'om_other' } }), 'unknown', 'OUTCOME_UNKNOWN'],
  ];
  let reply;
  const f = await fixture(t, { reply: () => reply() });
  for (const [id, [fn, status, code]] of cases.entries()) {
    reply = fn;
    assert.deepEqual(await f.adapter.send({ ...outgoing(), deliveryId: 'd' + id }), { status, code });
    assert.equal(f.sent.length, id + 1);
  }
  assert.equal(f.paths.length, 3 + cases.length);
});

test('cancel after dispatch leaves delivery uncertain, including a late success', async t => {
  const barrier = Promise.withResolvers();
  const f = await fixture(t, { reply: () => barrier.promise });
  const pending = f.adapter.send(outgoing());
  await until(() => f.sent.length === 1);
  assert.equal((await f.adapter.send(outgoing())).status, 'unknown');
  f.adapter.stop();
  barrier.resolve({ code: 0, data: { message_id: 'om_r' } });
  assert.deepEqual(await pending, { status: 'unknown', code: 'OUTCOME_UNKNOWN' });
  assert.equal(f.sent.length, 1);
});
