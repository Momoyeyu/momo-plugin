import https from 'node:https';
import { AppType, Client, DefaultCache, Domain, EventDispatcher, WSClient } from '@larksuiteoapi/node-sdk';
import { boundDispatcher, incoming, receipt, RECEIVE, replyPayload, validId } from './messages.mjs';

const ORIGIN = 'https://open.feishu.cn';
const TOKEN = ORIGIN + '/open-apis/auth/v3/tenant_access_token/internal';
const BOT = ORIGIN + '/open-apis/bot/v3/info';
const SOCKET = ORIGIN + '/callback/ws/endpoint';
const REPLY = ORIGIN + '/open-apis/im/v1/messages/';
// The SDK's default logger can include event bodies, credentials and WS URLs.
const silent = { error() {}, warn() {}, info() {}, debug() {}, trace() {} };

class PlatformError extends Error {}
const codeOf = err => err instanceof PlatformError ? err.message : 'CONNECTION_FAILED';

async function request({ url, method, data, headers }, signal) {
  const response = await fetch(url, {
    method, redirect: 'error', signal,
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  if (response.status === 429) throw new PlatformError('RATE_LIMITED');
  if (response.status === 401) throw new PlatformError('AUTH_FAILED');
  if (response.status === 403) throw new PlatformError('PERMISSION_DENIED');
  if (!response.ok && response.status !== 400) throw new PlatformError('CONNECTION_FAILED');
  const result = await response.json();
  if (!response.ok && !result?.code) throw new PlatformError('CONNECTION_FAILED');
  if (url === SOCKET && result?.code === 0) {
    const endpoint = URL.parse(result.data?.URL);
    if (endpoint?.protocol !== 'wss:' || endpoint.username || endpoint.password ||
        !endpoint.hostname.endsWith('.feishu.cn') || endpoint.port) {
      throw new PlatformError('PERMISSION_DENIED');
    }
    // WSClient multiplies these values by 1,000 and passes them straight to
    // setTimeout. Missing, zero or overflowing intervals cause a 1 ms loop.
    const { PingInterval, ReconnectInterval, ReconnectNonce = 0 } = result.data.ClientConfig ?? {};
    const seconds = n => Number.isInteger(n) && n > 0 && n * 1000 <= 2 ** 31 - 1;
    if (!seconds(PingInterval) || !seconds(ReconnectInterval) ||
        (ReconnectNonce !== 0 && !seconds(ReconnectNonce))) throw new PlatformError('CONFIG');
  }
  return result;
}

export function hasCredentials(appId, credential) {
  return typeof appId === 'string' && /^cli_[a-fA-F0-9]{16}$/.test(appId) &&
    typeof credential === 'string' && !!credential.trim();
}

function api({ appId, credential, signal }, routeRequest) {
  if (!hasCredentials(appId, credential)) throw new PlatformError('AUTH_FAILED');
  async function execute(options, operation) {
    const abort = AbortSignal.any([signal, AbortSignal.timeout(8000), ...(operation?.signal ? [operation.signal] : [])]);
    abort.throwIfAborted();
    const result = await request(options, abort);
    abort.throwIfAborted();
    return result;
  }
  const httpInstance = {
    async post(url, data) {
      if (url !== TOKEN) throw new PlatformError('CONNECTION_FAILED');
      const result = await execute({ url, method: 'POST', data });
      if (result?.code !== 0 || typeof result.tenant_access_token !== 'string' || !result.tenant_access_token) {
        throw new PlatformError('AUTH_FAILED');
      }
      return result;
    },
    async request(options) {
      if (options.url === BOT && options.method === 'GET') return execute(options);
      if (!routeRequest) throw new PlatformError('CONNECTION_FAILED');
      return routeRequest(options, execute);
    },
  };
  const client = new Client({
    appId, appSecret: credential, domain: Domain.Feishu, logger: silent,
    appType: AppType.SelfBuild, httpInstance,
    cache: new DefaultCache(), // Never reuse a token after a credential change.
  });
  async function bot() {
    const info = await client.request({ method: 'GET', url: BOT });
    if (info?.code !== 0 || !validId(info.bot?.open_id) || !info.bot.open_id.startsWith('ou_') ||
        (info.bot.activate_status !== undefined && info.bot.activate_status !== 2)) {
      throw new PlatformError('PERMISSION_DENIED');
    }
    return info.bot.open_id;
  }
  return { client, bot, httpInstance };
}

// No socket or subscriptions are constructed on this path. The player must
// confirm the result locally before a normal connection can be created.
export async function probeIdentity({ appId, credential, signal = new AbortController().signal }) {
  try {
    const actualSelfId = await api({ appId, credential, signal }).bot();
    return { actualSelfId };
  } catch (error) {
    const code = signal?.aborted ? 'CANCELLED' : codeOf(error);
    throw Object.assign(new Error(code), { code });
  }
}

async function accept(receive, event, signal) {
  const ackMs = 2200;
  if (!event) return;
  // Returning false still tells WSClient to ACK. Only a rejection produces
  // a 500 frame. A late durable commit is deduplicated by message_id on retry.
  const deadline = performance.now() + ackMs;
  const interrupted = Promise.withResolvers();
  const interrupt = () => interrupted.reject(new Error('ingress_timeout'));
  const timer = setTimeout(interrupt, ackMs);
  signal.addEventListener('abort', interrupt, { once: true });
  try {
    const delivery = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return receive(event);
    });
    const result = await Promise.race([delivery, interrupted.promise]);
    if (signal.aborted || performance.now() >= deadline ||
        !['committed', 'duplicate', 'ignored'].includes(result?.status)) throw new Error();
  } catch {
    throw new Error('ingress_unconfirmed');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', interrupt);
  }
}

export function platform({ binding, credential, receive, signal, active, callbacks }) {
  const inflight = new Map();
  let connectionCode;
  let socketEpoch = new AbortController();
  const { client, bot, httpInstance } = api({ appId: binding.appId, credential, signal }, routeRequest);
  async function routeRequest(options, execute) {
    const { url, data } = options;
    if (url === SOCKET) {
      try {
        const result = await execute(options);
        if (result?.code === 0) {
          connectionCode = undefined;
          return result;
        }
        connectionCode = [403, 514].includes(result?.code) ? 'PERMISSION_DENIED' : 'CONNECTION_FAILED';
        // WSClient destructures data even when endpoint discovery fails.
        return { code: result?.code ?? 403, data: {} };
      } catch (error) {
        connectionCode = codeOf(error);
        if (error instanceof PlatformError && connectionCode !== 'CONNECTION_FAILED') {
          return { code: 403, data: {} };
        }
        throw error;
      }
    }
    const operation = inflight.get(data?.uuid);
    if (!operation || operation.dispatched || url !== operation.url) {
      throw new PlatformError('CONNECTION_FAILED');
    }
    // Token refresh happens inside Client.message.reply. Revalidate only
    // after that await, directly before the one permitted external POST.
    if (!active() || operation.epoch.aborted || operation.signal?.aborted) throw new PlatformError('CANCELLED');
    try {
      if (await operation.beforeDispatch() === false) throw new Error();
    } catch {
      throw new PlatformError('CANCELLED');
    }
    if (!active() || operation.epoch.aborted || operation.signal?.aborted) throw new PlatformError('CANCELLED');
    operation.dispatched = true;
    return execute(options, operation);
  }
  const options = { appId: binding.appId, appSecret: credential, domain: Domain.Feishu,
    logger: silent, httpInstance };
  const dispatcher = new EventDispatcher({ logger: silent, cache: new DefaultCache() }).register({
    [RECEIVE]: data => {
      if (!active()) throw new Error('CANCELLED');
      return accept(receive, incoming(data, binding), socketEpoch.signal);
    },
  });
  // WSClient 1.78.0 only retains an upgraded socket. A session-local
  // agent also lets close() abort a pending upgrade without touching peers.
  const agent = new https.Agent();
  const socket = new WSClient({
    ...options, agent, autoReconnect: true, handshakeTimeoutMs: 8000, wsConfig: { pingTimeout: 10 },
    ...callbacks,
    onReconnecting() {
      socketEpoch.abort();
      socketEpoch = new AbortController();
      // The pinned SDK leaves its fragment cache alive across reconnects.
      // Use its own reset and sweep methods to keep partial frames local.
      socket.dataCache.destroy();
      socket.dataCache.clearAtInterval();
      callbacks.onReconnecting();
    },
    onError: () => callbacks.onError(connectionCode ?? 'CONNECTION_FAILED'),
  });

  return {
    async connect() {
      try {
        const actualSelfId = await bot();
        if (signal.aborted) return;
        if (actualSelfId !== binding.selfId) return callbacks.onError('IDENTITY_MISMATCH');
        await socket.start({ eventDispatcher: boundDispatcher(dispatcher, binding) });
      } catch (error) {
        callbacks.onError(codeOf(error));
      }
    },
    close() {
      socketEpoch.abort();
      socket.close({ force: true });
      agent.destroy();
    },
    async send(outgoing) {
      const payload = replyPayload(outgoing, binding);
      if (!payload) return { status: 'failed', code: 'NOT_SENT' };
      const { signal: cancel, beforeDispatch, route } = outgoing;
      const { uuid } = payload.data;
      if (inflight.has(uuid)) return { status: 'unknown', code: 'OUTCOME_UNKNOWN' };
      const operation = { signal: cancel, epoch: socketEpoch.signal, beforeDispatch,
        url: REPLY + payload.path.message_id + '/reply' };
      inflight.set(uuid, operation);
      try {
        const response = await client.im.message.reply(payload);
        return receipt(response, route);
      } catch (error) {
        const code = codeOf(error);
        if (['RATE_LIMITED', 'PERMISSION_DENIED', 'AUTH_FAILED'].includes(code)) {
          return { status: 'failed', code };
        }
        if (operation.dispatched) return { status: 'unknown', code: 'OUTCOME_UNKNOWN' };
        if (signal.aborted || operation.epoch.aborted || cancel?.aborted || !active() || code === 'CANCELLED') {
          return { status: 'cancelled', code: 'CANCELLED' };
        }
        return { status: 'failed', code };
      } finally {
        inflight.delete(uuid);
      }
    },
  };
}
