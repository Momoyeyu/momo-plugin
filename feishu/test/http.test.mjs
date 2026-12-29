import assert from 'node:assert/strict';
import test from 'node:test';
import { WSClient } from '@larksuiteoapi/node-sdk';
import { createFeishu } from '../src/adapter.mjs';
import { accessToken, binding, credential, outgoing } from './fixture.mjs';

test('real SDK request path keeps secrets local and distinguishes 429, 403, and transport loss', async t => {
  const calls = [];
  const replies = [
    [429, { code: 99991400 }, 'failed', 'RATE_LIMITED'],
    [401, { code: 99991663 }, 'failed', 'AUTH_FAILED'],
    [403, { code: 99991672 }, 'failed', 'PERMISSION_DENIED'],
    [400, { code: 230020 }, 'failed', 'RATE_LIMITED'],
    [400, { code: 230017 }, 'failed', 'PERMISSION_DENIED'],
    [400, { code: 230111 }, 'failed', 'NOT_SENT'],
    [400, { code: 232009 }, 'failed', 'NOT_SENT'],
    [400, { code: 230049 }, 'unknown', 'OUTCOME_UNKNOWN'],
    [500, { code: 99991400 }, 'unknown', 'OUTCOME_UNKNOWN'],
    [200, { code: 0, data: { message_id: 'om_ok' } }, 'accepted'],
  ];
  // The real WebSocket handler is covered separately against a loopback peer.
  // Here we replace only the handshake so production fetch never leaves memory.
  t.mock.method(WSClient.prototype, 'start', async function () { this.onReady(); });
  let status, content;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options });
    if (calls.length === 1) return Response.json({ code: 0, tenant_access_token: accessToken, expire: 7200 });
    if (calls.length === 2) return Response.json({ code: 0, bot: { open_id: binding.selfId, activate_status: 2 } });
    return Response.json({ ...content, msg: credential + accessToken }, { status });
  });
  const reports = [];
  const instance = createFeishu({ binding, credential, signal: new AbortController().signal,
    report: state => reports.push(state), receive: assert.fail });
  t.after(() => instance.close());
  await instance.grant();
  for (const [i, item] of replies.entries()) {
    [status, content] = item;
    const response = await instance.send({ ...outgoing(), deliveryId: 'd' + i });
    assert.deepEqual(response, item[2] === 'accepted'
      ? { status: 'accepted', externalMessageId: 'om_ok' } : { status: item[2], code: item[3] });
    assert.equal(calls.length, i + 3);
    const { url, options } = calls.at(-1);
    assert.equal(url, 'https://open.feishu.cn/open-apis/im/v1/messages/om_m1/reply');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer ' + accessToken);
    assert.equal(JSON.stringify(options).includes(credential), false);
  }
  assert.deepEqual(reports, [{ status: 'connecting' }, { status: 'connected' }]);
});

test('socket discovery rejects untrusted and malformed endpoints before handshake', async t => {
  // Do not open any sockets even if the URL check regresses.
  const connect = t.mock.method(WSClient.prototype, 'connect', async () => true);
  const valid = { PingInterval: 120, ReconnectInterval: 120, ReconnectCount: -1, ReconnectNonce: 30 };
  let endpoint, config = valid;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/internal')) return Response.json({ code: 0, tenant_access_token: accessToken, expire: 7200 });
    if (url.endsWith('/info')) return Response.json({ code: 0, bot: { open_id: binding.selfId } });
    return Response.json({ code: 0, data: { URL: endpoint, ClientConfig: config } });
  });
  const instance = createFeishu({ binding, credential, signal: new AbortController().signal,
    report() {}, receive: assert.fail });
  t.after(() => instance.close());
  for (endpoint of ['invalid', 'ws://test.feishu.cn', 'wss://test.feishu.cn.invalid',
    'wss://user@test.feishu.cn', 'wss://test.feishu.cn:9999/ws']) {
    await instance.connect();
    assert.deepEqual(instance.health(), { status: 'attention_required', code: 'PERMISSION_DENIED' });
  }
  assert.equal(connect.mock.callCount(), 0);
  endpoint = 'wss://test.feishu.cn/ws';
  for (config of [{}, { ...valid, PingInterval: 0 }, { ...valid, ReconnectInterval: -1 },
    { ...valid, PingInterval: 2 ** 32 }]) {
    await instance.connect();
    assert.deepEqual(instance.health(), { status: 'attention_required', code: 'CONFIG' });
  }
  config = valid;
  await instance.connect();
  assert.equal(instance.health().status, 'connected');
  assert.equal(connect.mock.callCount(), 1);
});
