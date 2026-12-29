import { allowsMessage, bindingOf, bindEvent, checkInstance, deliveryResult, descriptorOf,
  messageKey, replyRoute, safeStatus } from './index.mjs';

function failure(code) {
  return Object.assign(new Error(code), { code });
}

export function mockTransport(selfId) {
  let deliver;
  const replies = [];
  return {
    replies,
    open(receive) { deliver = receive; return selfId; },
    push(event) {
      if (!deliver) return Promise.reject(failure('CANCELLED'));
      return deliver(event);
    },
    reply(messageId, text, deliveryId) {
      replies.push({ messageId, text, deliveryId });
      return { status: 'accepted', externalMessageId: 'sent-' + replies.length };
    },
    close() { deliver = undefined; },
  };
}

/** In-memory test double for the durable game inbox and delivery ledger.
 * Pass the same store to the next mockHost() to exercise redelivery. */
export function mockStore() {
  return { inbox: new Map(), sends: new Map() };
}

export async function mockHost(adapter, options) {
  const descriptor = descriptorOf(adapter.descriptor);
  const binding = bindingOf(descriptor, options.binding);
  const policy = structuredClone(options.policy);
  const store = options.store ?? mockStore();
  const controller = new AbortController();
  const admitted = new Set();
  const records = [];
  const states = [];
  let active = false;
  let revision = 0;
  function requireActive(generation) {
    if (controller.signal.aborted || !active || revision !== generation) throw failure('CANCELLED');
  }

  async function receive(input) {
    const generation = revision;
    requireActive(generation);
    const event = bindEvent(binding, input);
    if (!allowsMessage(descriptor, policy, event)) return { status: 'ignored' };
    const key = messageKey(event);
    if (store.inbox.has(key)) return { status: 'duplicate' };
    try { await options.beforeCommit?.(event); }
    catch { throw failure('ACK_TIMEOUT'); }
    requireActive(generation);
    if (store.inbox.has(key)) return { status: 'duplicate' };
    store.inbox.set(key, event);
    records.push(event);
    if (event.contentType === 'text') admitted.add(event);
    return { status: 'committed' };
  }

  const instance = checkInstance(await adapter.create(Object.freeze({
    binding, signal: controller.signal, credential: options.credential,
    config: Object.freeze({ ...binding }), receive, report: value => states.push(safeStatus(value)),
  })));
  async function close() {
    if (controller.signal.aborted) return;
    active = false;
    revision++;
    controller.abort();
    admitted.clear();
    await instance.close();
  }
  async function grant() {
    if (controller.signal.aborted) throw failure('CANCELLED');
    const generation = revision;
    await instance.grant();
    if (revision !== generation || controller.signal.aborted || instance.health().status !== 'connected') {
      throw failure('CONNECTION_FAILED');
    }
    active = true;
  }
  try {
    await instance.connect();
    await grant();
  } catch {
    await close().catch(() => {});
    throw failure('CONNECTION_FAILED');
  }

  return {
    records, states, store, close, grant,
    health: () => safeStatus(instance.health()),
    async stop() { active = false; revision++; admitted.clear(); await instance.stop(); },
    async reply(event, text, deliveryId, contentType = 'text') {
      const generation = revision;
      requireActive(generation);
      if (contentType !== 'text' || event.contentType !== 'text') return { status: 'unsupported', code: 'UNSUPPORTED' };
      if (!admitted.has(event) || !allowsMessage(descriptor, policy, event)) throw failure('PERMISSION_DENIED');
      if (typeof text !== 'string' || !text.trim() || text.length > 32000 ||
          typeof deliveryId !== 'string' || !deliveryId.trim() || deliveryId.length > 200) throw failure('INPUT');
      const key = JSON.stringify([binding.source, binding.appId, binding.tenantId, binding.accountId, deliveryId]);
      if (store.sends.has(key)) throw failure('DUPLICATE_COMMAND');
      store.sends.set(key, { status: 'pending' });
      let dispatched = false;
      function beforeDispatch() {
        requireActive(generation);
        if (dispatched) throw failure('DUPLICATE_COMMAND');
        dispatched = true;
      }
      let result;
      try {
        result = await instance.send({ route: replyRoute(event), text, deliveryId,
          signal: controller.signal, beforeDispatch });
      } catch { /* Unknown after dispatch. Never expose platform errors. */ }
      const receipt = Object.freeze(deliveryResult(result, dispatched));
      store.sends.set(key, receipt);
      return receipt;
    },
  };
}
