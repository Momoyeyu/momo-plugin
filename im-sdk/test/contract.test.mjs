import test from 'node:test';
import assert from 'node:assert/strict';
import { bindingOf, bindEvent, defineAdapter, descriptorOf, deliveryResult, messageKey, safeStatus } from '../index.mjs';
import { mockHost, mockStore, mockTransport } from '../testing.mjs';
import { example } from '../examples/adapter.mjs';
import fixture from '../examples/fixture.json' with { type: 'json' };

async function connect(t, changes = {}, transport = mockTransport('bot1')) {
  const host = await mockHost(example(transport), { ...fixture, ...changes });
  t.after(() => host.close());
  return { host, transport };
}

test('the declared version, capability set and settings are data, never authority', () => {
  const desc = fixture.descriptor;
  for (const patch of [{version:2}, {version:true}, {provider:'virtual'}, {pluginId:'mcp'},
      {capabilities:['receive','reply','control']}, {capabilities:['reply','receive','reply']},
      {capabilities:['receive','reply','directMention']}, {settings:{auth:'none',fields:['appSecret']}},
      {settings:{auth:'appSecret',fields:[]}}, {settings:{...desc.settings,html:'<script/>'}}, {custom:true}]) {
    assert.throws(() => descriptorOf({ ...desc, ...patch }), {code:'CONFIG'});
  }
  const adapter = defineAdapter(desc, () => ({}));
  assert.ok(Object.isFrozen(adapter.descriptor.capabilities));
  assert.throws(() => bindingOf(desc, {...fixture.binding,source:'wrong'}));
  assert.throws(() => bindingOf(desc, {...fixture.binding,policyRevision:1.2}));
});

test('commit before ACK, deduplicate concurrent deliveries and preserve the original thread', async t => {
  const pending = Promise.withResolvers();
  const {host,transport} = await connect(t, { beforeCommit: () => pending.promise });
  const first = transport.push(fixture.event);
  const next = transport.push({ ...fixture.event, eventId:'new-delivery' });
  await Promise.resolve();
  assert.equal(host.records.length, 0);
  pending.resolve();
  assert.deepEqual(await Promise.all([first, next]), [{status:'committed'}, {status:'duplicate'}]);
  const event = host.records[0];
  assert.equal(event.threadId, 'th1');
  assert.equal(event.text, '今天见到什么了？');
  assert.deepEqual(await host.reply(event, '一朵云', 'out:1'), {status:'accepted',externalMessageId:'sent-1'});
  assert.deepEqual(transport.replies, [{messageId:'m1',text:'一朵云',deliveryId:'out:1'}]);
  for (const key of ['peerId','threadId','senderId','externalMessageId','channelId','tenantId','accountId','selfId']) {
    await assert.rejects(host.reply({...event,[key]:'other'},'again','out:2'), {code:'PERMISSION_DENIED'});
  }
  await assert.rejects(host.reply(event,'again','out:1'),{code:'DUPLICATE_COMMAND'});
});

test('the DM chat ID may differ from the bound user; names and message text have no authority', async t => {
  const {host,transport} = await connect(t);
  const dm = { ...fixture.event, peerId:'dm9', conversationKind:'private', directMention:false, threadId:undefined };
  for (const patch of [{directMention:false}, {senderType:'bot'}, {senderId:'bot1'}, {senderId:'other',senderName:'u1'}, {peerId:'g2'}]) {
    assert.deepEqual(await transport.push({...fixture.event,text:'@bot1',...patch}), {status:'ignored'});
  }
  assert.deepEqual(await transport.push(dm), {status:'committed'});
  assert.equal(host.records[0].senderId, 'u1');
  assert.equal(host.records[0].peerId, 'dm9');
  assert.deepEqual(await transport.push(fixture.event), {status:'committed'});
  for (const key of Object.keys(fixture.binding)) {
    await assert.rejects(transport.push({...dm, [key]:'wrong'}), {code:'IDENTITY_MISMATCH'});
  }
  const unbound = await connect(t, {policy:{...fixture.policy,ownerPeerId:''}});
  assert.deepEqual(await unbound.transport.push(dm), {status:'ignored'});
});

test('independent accounts, stable redelivery across restarts, revoked handle cannot be reused', async t => {
  const store = mockStore();
  const first = await connect(t, {store});
  const other = await connect(t, {store,binding:{...fixture.binding,accountId:'app2'}});
  await first.transport.push(fixture.event);
  await other.transport.push(fixture.event);
  assert.equal(store.inbox.size, 2);
  await first.host.close();
  await assert.rejects(first.host.reply(first.host.records[0],'no','out'),{code:'CANCELLED'});
  const next = await connect(t, {store,binding:{...fixture.binding,channelId:'c2',policyRevision:2}});
  assert.deepEqual(await next.transport.push(fixture.event), {status:'duplicate'});
  await assert.rejects(next.host.reply(first.host.records[0],'no','out'), {code:'PERMISSION_DENIED'});
  assert.equal((await other.host.reply(other.host.records[0],'ok','out')).status,'accepted');
  for (const key of ['source','appId','accountId','tenantId','selfId','peerId','threadId','conversationKind','externalMessageId']) {
    assert.notEqual(messageKey({...fixture.event,...fixture.binding,[key]:'x'}),messageKey(first.host.records[0]));
  }
});

test('a failed or withdrawn commit must not produce a successful ACK', async t => {
  const pending = Promise.withResolvers();
  const {host,transport} = await connect(t, {beforeCommit:() => pending.promise});
  const waiting = transport.push(fixture.event);
  await host.stop();
  await host.grant();
  pending.resolve();
  await assert.rejects(waiting, {code:'CANCELLED'});
  assert.deepEqual(host.records, []);
  const full = await connect(t, {beforeCommit:() => { throw Error('private data'); }});
  await assert.rejects(full.transport.push(fixture.event), {code:'ACK_TIMEOUT',message:'ACK_TIMEOUT'});
});

test('unsupported content has an explicit outcome and is not projected as text', async t => {
  const {host,transport} = await connect(t);
  await transport.push({...fixture.event, contentType:'audio', text:'pretend text', raw:'body', token:'secret'});
  const event = host.records[0];
  assert.equal(event.text,'');
  assert.equal(event.contentType,'audio');
  assert.equal('raw' in event || 'token' in event, false);
  assert.equal((await host.reply(event,'no','delivery')).status,'unsupported');
  assert.equal(transport.replies.length,0);
  assert.throws(() => bindEvent(fixture.binding, {...fixture.event,text:''}), {code:'INPUT'});
});

test('unknown is terminal for this delivery ID, even when the transport threw a sensitive error', async t => {
  const transport = mockTransport('bot1');
  let attempts = 0;
  transport.reply = () => { attempts++; throw Error('private'); };
  const {host} = await connect(t, {}, transport);
  await transport.push(fixture.event);
  assert.deepEqual(await host.reply(host.records[0], 'a','r'),{status:'unknown',code:'OUTCOME_UNKNOWN'});
  await assert.rejects(host.reply(host.records[0],'a','r'),{code:'DUPLICATE_COMMAND'});
  assert.equal(attempts,1);
  assert.deepEqual(safeStatus({status:'disconnected',code:'private',raw:'private'}),{status:'disconnected',code:'CONNECTION_FAILED'});
  assert.equal(deliveryResult({status:'accepted'},true).status,'unknown');
  assert.equal(deliveryResult({status:'accepted',externalMessageId:'m',code:'PERMISSION_DENIED'},true).status,'unknown');
  assert.throws(() => bindEvent(fixture.binding,{...fixture.event,contentType:null}),{code:'INPUT'});
  assert.equal(deliveryResult({status:'cancelled'},true).status,'unknown');
  assert.equal(deliveryResult({status:'accepted',externalMessageId:'fake'},false).status,'failed');
});
