import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { probeIdentity } from '../src/transport.mjs';
import { accessToken, binding, credential, envelope, fixture, outgoing, until } from './fixture.mjs';

test('identity probe checks only tenant token and bot identity, never opens WS', async t => {
  const paths = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    paths.push(new URL(url).pathname);
    assert.equal(options.redirect, 'error');
    if (paths.length === 1) {
      assert.equal(options.method, 'POST');
      assert.deepEqual(JSON.parse(options.body), { app_id: binding.appId, app_secret: credential });
      return Response.json({ code: 0, tenant_access_token: accessToken, expire: 7200 });
    }
    assert.equal(options.headers.Authorization, 'Bearer ' + accessToken);
    assert.equal(options.method, 'GET');
    return Response.json({ code: 0, bot: { open_id: binding.selfId, app_name: 'not returned' } });
  });
  const result = await probeIdentity({ appId: binding.appId, credential, signal: new AbortController().signal });
  assert.deepEqual(result, { actualSelfId: binding.selfId });
  assert.deepEqual(paths, ['/open-apis/auth/v3/tenant_access_token/internal', '/open-apis/bot/v3/info']);
});

test('errors and cancelled probes expose neither SDK input nor server text', async t => {
  const logs = [];
  for (const key of ['debug', 'log', 'info', 'warn', 'error']) t.mock.method(console, key, arg => logs.push(arg));
  const http = t.mock.method(globalThis, 'fetch', async () => { throw new Error(credential + accessToken); });
  const args = { appId: binding.appId, credential, signal: new AbortController().signal };
  await assert.rejects(probeIdentity(args), { code: 'CONNECTION_FAILED', message: 'CONNECTION_FAILED' });
  await assert.rejects(probeIdentity({ ...args, signal: AbortSignal.abort() }), { code: 'CANCELLED' });
  await assert.rejects(probeIdentity({ ...args, appId: 'invalid' }), { code: 'AUTH_FAILED' });
  assert.equal(http.mock.callCount(), 1);
  http.mock.mockImplementation(async url => Response.json(url.endsWith('/internal')
    ? { code: 0, tenant_access_token: accessToken, expire: 7200 }
    : { code: 0, bot: { open_id: accessToken }, msg: credential }));
  await assert.rejects(probeIdentity(args), { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED' });
  assert.deepEqual(logs, []);
});

test('a successful credential check must match configured bot before WS discovery', async t => {
  const f = await fixture(t, { manual: true, bot: () => ({ code: 0, bot: { open_id: 'ou_wrong' } }) });
  await f.adapter.connect();
  assert.deepEqual(f.adapter.health(), { status: 'identity_mismatch', code: 'IDENTITY_MISMATCH' });
  assert.equal(f.paths.length, 2);
  assert.equal(f.sockets.length, 0);
  assert.equal((await f.adapter.send(outgoing())).status, 'cancelled');
});

test('SDK terminal errors and invalid credentials do not signal readiness', async t => {
  const f = await fixture(t, { manual: true, endpoint: () => ({ code: 514, msg: credential }) });
  await f.adapter.connect();
  assert.deepEqual(f.adapter.health(), { status: 'attention_required', code: 'PERMISSION_DENIED' });
  assert.equal(f.sockets.length, 0);
  assert.equal(JSON.stringify(f.states).includes(credential), false);
});

test('WS handshake and grant are separate barriers, reconnection resumes only while granted', async t => {
  const f = await fixture(t, { manual: true });
  const pending = f.adapter.connect();
  assert.equal(f.adapter.health().status, 'connecting');
  await pending;
  assert.equal((await f.ack(envelope())).code, 500);
  assert.equal(f.received.length, 0);
  await f.adapter.grant();
  f.sockets[0].terminate();
  await until(() => f.sockets.length === 2 && f.adapter.health().status === 'connected');
  assert.deepEqual(f.states.map(x => x.status), ['connecting', 'connected', 'connecting', 'connected']);
  assert.equal((await f.ack(envelope())).code, 200);
  assert.equal(f.received.length, 1);
  f.adapter.stop();
  assert.equal(f.adapter.health().status, 'paused');
  await f.adapter.grant();
  assert.equal((await f.ack(envelope())).code, 200);
  assert.equal(f.sockets.length, 3);
  f.controller.abort();
  await until(() => f.sockets.every(socket => socket.readyState === 3));
  assert.equal(f.adapter.health().status, 'disconnected');
  await f.adapter.grant();
  await f.adapter.connect();
  assert.equal(f.sockets.length, 3);
});

test('a delayed durable acknowledgement after stop cannot advance the next socket', async t => {
  const barrier = Promise.withResolvers();
  const f = await fixture(t, { receive: () => barrier.promise });
  f.push(envelope());
  await until(() => f.received.length === 1);
  f.adapter.stop();
  await f.adapter.grant();
  barrier.resolve({ status: 'committed' });
  await f.ack(envelope(false));
  assert.deepEqual(f.acks, [{ id: 2, code: 200 }]);
});

test('closing during credential verification suppresses late handshake and reports', async t => {
  const barrier = Promise.withResolvers();
  const f = await fixture(t, { manual: true, bot: () => barrier.promise });
  const connecting = f.adapter.connect();
  await until(() => f.paths.length === 2);
  f.adapter.close();
  barrier.resolve({ code: 0, bot: { open_id: binding.selfId } });
  await connecting;
  await delay(5);
  assert.deepEqual(f.states, [{ status: 'connecting' }, { status: 'disconnected' }]);
  assert.equal(f.sockets.length, 0);
});

test('a disabled app is rejected before discovery even if its bot ID matches', async t => {
  const f = await fixture(t, { manual: true, bot: () => ({
    code: 0, bot: { open_id: binding.selfId, activate_status: 1 },
  }) });
  await f.adapter.connect();
  assert.equal(f.adapter.health().code, 'PERMISSION_DENIED');
  assert.equal(f.paths.length, 2);
  assert.equal(f.sockets.length, 0);
});

test('grant waits for the original handshake and cannot jump to a later session', async t => {
  const first = Promise.withResolvers();
  let attempts = 0;
  const f = await fixture(t, { manual: true, bot: () => ++attempts === 1
    ? first.promise : { code: 0, bot: { open_id: binding.selfId } } });
  const connecting = f.adapter.connect();
  const grant = f.adapter.grant();
  await until(() => attempts === 1);
  f.adapter.stop();
  await f.adapter.connect();
  first.resolve({ code: 0, bot: { open_id: binding.selfId } });
  await Promise.all([connecting, grant]);
  assert.equal((await f.ack(envelope())).code, 500);
  assert.equal(f.received.length, 0);
  await f.adapter.grant();
  assert.equal((await f.ack(envelope())).code, 200);
});

test('stale receipt cannot travel over a reconnected socket', async t => {
  const first = Promise.withResolvers();
  let count = 0;
  const f = await fixture(t, { receive: () => ++count === 1 ? first.promise : { status: 'duplicate' } });
  const incoming = envelope();
  f.push(incoming);
  await until(() => f.received.length === 1);
  f.sockets[0].terminate();
  await until(() => f.sockets.length === 2 && f.adapter.health().status === 'connected');
  first.resolve({ status: 'committed' });
  incoming.header.event_id = 'evt2';
  await f.ack(incoming);
  assert.deepEqual(f.acks, [{ id: 2, code: 200 }]);
});

test('missing binding cannot be inferred from platform traffic', async t => {
  const f = await fixture(t, { manual: true, binding: { ...binding, selfId: '' } });
  await f.adapter.connect();
  assert.deepEqual(f.adapter.health(), { status: 'attention_required', code: 'AUTH_FAILED' });
  assert.deepEqual(f.paths, []);
  assert.equal(f.sockets.length, 0);
});

test('restarting a connection does not reuse the old SDK cache', async t => {
  const f = await fixture(t);
  f.adapter.stop();
  await f.adapter.grant();
  assert.equal(f.paths.filter(path => path.endsWith('/internal')).length, 2);
});

test('closing while the SDK is waiting for upgrade cancels the original handshake', async t => {
  let pending;
  const f = await fixture(t, { manual: true,
    verifyClient(info, _finish) { pending = info.req.socket; },
  });
  const connecting = f.adapter.connect();
  await until(() => pending);
  try {
    f.adapter.close();
    await connecting;
    // The pending server-side upgrade can remain half-open after client FIN.
    await until(() => pending.readableEnded || pending.destroyed);
    assert.equal(f.sockets.length, 0);
    assert.equal(f.adapter.health().status, 'disconnected');
  } finally {
    pending.destroy();
  }
});

test('incomplete frames from different sockets cannot be merged into a new message', async t => {
  const f = await fixture(t);
  const current = envelope();
  current.event.sender.sender_id.open_id = 'ou_u2';
  f.push(envelope(), 2, { id: 'split', index: 0 });
  await f.ack(envelope(false)); // drain the earlier, partial frame
  f.sockets[0].terminate();
  await until(() => f.sockets.length === 2 && f.adapter.health().status === 'connected');
  f.push(current, 2, { id: 'split', index: 1 });
  await f.ack(envelope(false));
  assert.equal(f.received.filter(event => event.conversationKind === 'group').length, 0);
  f.push(current, 2, { id: 'split', index: 0 });
  await until(() => f.received.length === 3);
  assert.equal(f.received.at(-1).senderId, 'ou_u2');
});
