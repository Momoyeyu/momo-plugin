import assert from 'node:assert/strict';
import test from 'node:test';
import { envelope, fixture, until } from './fixture.mjs';

test('official WSClient reassembles fragments and ACKs only after durable acceptance', async t => {
  const barrier = Promise.withResolvers();
  const f = await fixture(t, { receive: () => barrier.promise });
  f.push(envelope(), 3);
  await until(() => f.received.length === 1);
  assert.deepEqual(f.acks, []);
  assert.deepEqual(f.received[0], {
    senderId: 'ou_u1', senderType: 'user', conversationKind: 'group', peerId: 'oc_g1',
    externalMessageId: 'om_m1', threadId: 'omt_th1', replyMessageId: 'om_previous',
    contentType: 'text', text: '今天见到什么了？', directMention: true,
  });
  barrier.resolve({ status: 'committed' });
  await until(() => f.acks.length === 1);
  assert.deepEqual(f.acks, [{ id: 1, code: 200 }]);
  await f.ack(envelope(false));
  assert.deepEqual(f.received[1], {
    senderId: 'ou_u1', senderType: 'user', conversationKind: 'private', peerId: 'oc_dm9',
    externalMessageId: 'om_m1', contentType: 'text', text: '今天见到什么了？', directMention: false,
  });
});

test('queue full, missing durable status and delayed commit produce 500, retry can ACK a duplicate', async t => {
  const slow = Promise.withResolvers();
  const cases = [
    () => { throw new Error('private database details'); },
    () => undefined, () => false, () => ({ status: 'queued' }),
    () => slow.promise, () => ({ status: 'duplicate' }), () => ({ status: 'ignored' }),
  ];
  const f = await fixture(t, { receive: () => cases.shift()() });
  const event = envelope();
  for (let i = 0; i < 4; i++) assert.equal((await f.ack(event)).code, 500);
  const start = performance.now();
  const result = await f.ack(event);
  assert.equal(result.code, 500);
  assert.ok(performance.now() - start < 3000);
  slow.resolve({ status: 'committed' });
  event.header.event_id = 'evt2';
  assert.equal((await f.ack(event)).code, 200);
  assert.equal((await f.ack(event)).code, 200);
  assert.equal(f.acks.length, 7);
  assert.deepEqual([...new Set(f.received.map(x => x.externalMessageId))], ['om_m1']);
});

test('header provenance, sender identity and structural mention are mandatory', async t => {
  const f = await fixture(t);
  const invalid = [
    e => { e.schema = '1.0'; }, e => { e.header.event_type = 'app_ticket'; },
    e => { e.header.app_id = 'other'; e.event.app_id = 'cli_0000000000000001'; },
    e => { e.header.tenant_key = 't2'; e.event.tenant_key = 't1'; },
    (_e, s) => { s.tenant_key = 't2'; }, (_e, s) => { s.sender_type = 'bot'; },
    (_e, s) => { s.sender_id.open_id = 'ou_bot1'; }, (_e, s) => { delete s.sender_id.open_id; },
    (_e, _s, m) => { m.chat_type = 'other'; }, (_e, _s, m) => { m.message_id = '../x'; },
    (_e, _s, m) => { m.content = '{'; }, (_e, _s, m) => { m.content = '{"text":"@momo"}'; },
    (_e, _s, m) => { m.content = '{"text":"@_user_10 hello"}'; },
    (_e, _s, m) => { m.content = '{"text":"@_user_1"}'; },
    (_e, _s, m) => { m.mentions = []; }, (_e, _s, m) => { m.mentions[0].id.open_id = 'all'; },
    (_e, _s, m) => { m.mentions[0].tenant_key = 't2'; },
    (_e, _s, m) => { m.mentions[0].key = '@_all'; m.content = '{"text":"@_all hello"}'; },
    (_e, _s, m) => { m.mentions[0].mentioned_type = 'user'; },
    (_e, _s, m) => { m.mentions.push({ key: '@_user_1', id: { open_id: 'other' } }); },
  ];
  for (const mutate of invalid) {
    const e = envelope();
    mutate(e, e.event.sender, e.event.message);
    assert.equal((await f.ack(e)).code, 200);
    assert.equal(f.received.length, 0, String(mutate));
  }
  const many = envelope();
  many.event.message.content = '{"text":"@_user_1 你好 @_user_2，字面量是 @_user_1"}';
  many.event.message.mentions.push({ key: '@_user_2', id: { open_id: 'ou_other' } });
  await f.ack(many);
  assert.equal(f.received[0].text, '你好 @_user_2，字面量是 @_user_1');
});

test('unsupported payloads never cross as message text or trigger resource downloads', async t => {
  const f = await fixture(t);
  for (const type of ['audio', 'media', 'image', 'post', 'interactive', 'file', 'merge_forward']) {
    const e = envelope(false);
    e.event.message.message_type = type;
    e.event.message.content = '{"text":"not text", "file_key":"private"}';
    assert.equal((await f.ack(e)).code, 200);
    assert.equal(f.received.at(-1).contentType, type);
    assert.equal(f.received.at(-1).text, '');
  }
  assert.equal(f.paths.length, 3);
  assert.deepEqual(f.sent, []);
});
