import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Socket } from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { beforeEach } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import protobuf from 'protobufjs/minimal.js';
import { WebSocketServer } from 'ws';
import { createFeishu } from '../src/adapter.mjs';

// Reject non-loopback attempts before DNS, even if a future SDK bypasses
// an injected HTTP transport. Do not record credential-bearing request data.
export function loopbackOnly(t) {
  const connect = Socket.prototype.connect;
  let blocked = 0;
  t.mock.method(Socket.prototype, 'connect', function (...args) {
    const [first, host] = Array.isArray(args[0]) ? args[0] : args;
    if ((first?.host ?? host) !== '127.0.0.1') {
      blocked++;
      throw new Error('only the local test peer is allowed');
    }
    return connect.apply(this, args);
  });
  t.after(() => assert.equal(blocked, 0));
}

beforeEach(loopbackOnly);

export const binding = Object.freeze({
  source: 'feishu', pluginId: 'momo-feishu', accountId: 'app1',
  appId: 'cli_0000000000000001', tenantId: 't1', selfId: 'ou_bot1',
  channelId: 'c1', policyRevision: 1,
});
export const credential = 'synthetic-offline-test-secret';
export const accessToken = 'synthetic-offline-test-token';

export function envelope(group = true) {
  return {
    schema: '2.0',
    header: { event_type: 'im.message.receive_v1', app_id: binding.appId,
      tenant_key: 't1', event_id: 'evt1', token: 'private-event-token' },
    event: {
      sender: { sender_id: { open_id: 'ou_u1', user_id: 'other' }, sender_type: 'user', tenant_key: 't1' },
      message: {
        message_id: 'om_m1', chat_id: group ? 'oc_g1' : 'oc_dm9', chat_type: group ? 'group' : 'p2p',
        message_type: 'text', create_time: '1735000000000',
        content: JSON.stringify({ text: group ? '@_user_1 今天见到什么了？' : '今天见到什么了？' }),
        ...(group ? { thread_id: 'omt_th1', parent_id: 'om_previous', root_id: 'om_root',
          mentions: [{ key: '@_user_1', id: { open_id: binding.selfId },
            tenant_key: 't1', mentioned_type: 'bot', name: 'momo' }] } : {}),
      },
    },
  };
}

export function outgoing(group = true) {
  return {
    deliveryId: 'delivery1',
    text: '今天有一朵云。\nこんばんは 🌙',
    signal: new AbortController().signal,
    beforeDispatch: () => true,
    route: { ...binding, senderId: 'ou_u1', peerId: group ? 'oc_g1' : 'oc_dm9',
      conversationKind: group ? 'group' : 'private', externalMessageId: 'om_m1',
      ...(group ? { threadId: 'omt_th1' } : {}), directMention: group },
  };
}

export async function until(predicate) {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail('Timed out waiting for loopback transport');
}

export async function peer(t, overrides = {}) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, verifyClient: overrides.verifyClient });
  if (overrides.verifyClient) {
    t.mock.method(https, 'Agent', function (...args) { return new http.Agent(...args); });
  }
  await once(server, 'listening');
  // Reuse the frame codec that ships with the locked SDK, with a fake peer.
  const { Frame } = protobuf.roots.default.pbbp2;
  const sockets = [], acks = [], paths = [], sent = [];
  server.on('connection', socket => {
    sockets.push(socket);
    socket.on('message', buffer => {
      const frame = Frame.decode(buffer);
      if (frame.method === 1) acks.push({ id: Number(frame.SeqID), ...JSON.parse(Buffer.from(frame.payload)) });
    });
  });
  let seq = 0;
  function push(event, fragments = 1, part) {
    const id = ++seq;
    const payload = Buffer.from(JSON.stringify(event));
    const size = Math.ceil(payload.length / fragments);
    for (let index = fragments - 1; index >= 0; index--) {
      if (part && part.index !== index) continue;
      const headers = { type: 'event', message_id: part?.id ?? 'frame' + id, seq: String(index), sum: String(fragments) };
      sockets.at(-1).send(Frame.encode({
        SeqID: id, LogID: 1, method: 1, service: 1,
        headers: Object.entries(headers).map(([key, value]) => ({ key, value })),
        payload: payload.subarray(index * size, (index + 1) * size),
      }).finish());
    }
    return id;
  }
  async function ack(event, fragments) {
    const id = push(event, fragments);
    await until(() => acks.some(frame => frame.id === id));
    return acks.find(frame => frame.id === id);
  }

  // Intercept the SDK's HTTPS upgrade at the transport boundary. The real
  // adapter, including its endpoint allowlist, is unchanged in these tests.
  t.mock.method(https, 'request', options => {
    assert.equal(options.host, 'loopback-test.feishu.cn');
    assert.equal(options.headers.Upgrade, 'websocket');
    return http.request({ host: '127.0.0.1', port: server.address().port,
      agent: options.agent?.protocol === 'http:' ? options.agent : false,
      method: 'GET', headers: options.headers, path: options.path });
  });
  t.mock.method(globalThis, 'fetch', async (url, { method, headers, body, signal }) => {
    assert.equal(new URL(url).origin, 'https://open.feishu.cn');
    const data = body === undefined ? undefined : JSON.parse(body);
    return Response.json(await handle({ url, method, headers, data }, signal));
  });
  async function handle(options, signal) {
    const { pathname } = new URL(options.url);
    paths.push(pathname);
    if (pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      if (overrides.token) return overrides.token(options);
      return { code: 0, tenant_access_token: accessToken, expire: 7200 };
    }
    if (pathname === '/open-apis/bot/v3/info') {
      if (overrides.bot) return overrides.bot(options);
      return { code: 0, bot: { open_id: binding.selfId } };
    }
    if (pathname === '/callback/ws/endpoint') {
      if (overrides.endpoint) return overrides.endpoint();
      return { code: 0, data: {
        URL: 'wss://loopback-test.feishu.cn/ws/v2?device_id=fake&service_id=1',
        ClientConfig: { PingInterval: 30, ReconnectCount: 2, ReconnectInterval: 1, ReconnectNonce: 0 },
      } };
    }
    if (pathname.endsWith('/reply')) {
      sent.push({ pathname, method: options.method, data: options.data });
      if (overrides.reply) return overrides.reply(options, signal);
      return { code: 0, data: { message_id: 'om_receipt', parent_id: 'om_m1' } };
    }
    throw new Error('unexpected request');
  }
  const attached = [];
  function attach(instance) { attached.push(instance); return instance; }
  t.after(async () => {
    for (const instance of attached) await instance.close();
    for (const socket of sockets) socket.terminate();
    await new Promise(resolve => server.close(resolve));
  });
  return { attach, sockets, acks, paths, sent, push, ack };
}

export async function fixture(t, overrides = {}) {
  const platform = await peer(t, overrides);
  const received = [], states = [];
  const controller = new AbortController();
  const adapter = createFeishu({
    binding: overrides.binding ?? binding, credential, signal: controller.signal,
    report: event => states.push(event),
    receive: event => {
      received.push(event);
      if (overrides.receive) return overrides.receive(event);
      return Promise.resolve({ status: 'committed' });
    },
  });
  platform.attach(adapter);
  if (!overrides.manual) {
    await adapter.connect();
    assert.equal(adapter.health().status, 'connected');
    await adapter.grant();
  }
  return { ...platform, adapter, controller, states, received };
}
