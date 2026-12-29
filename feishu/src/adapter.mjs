import { hasCredentials, platform } from './transport.mjs';
import { validId } from './messages.mjs';

export function createFeishu({ binding, credential, receive, signal, report }) {
  let state = { status: 'disconnected' };
  let session;
  let granted = false;
  let closed = false;

  function setState(status, code) {
    state = { status, ...(code ? { code } : {}) };
    report({ ...state });
  }
  function release() {
    const previous = session;
    session = undefined;
    granted = false;
    if (previous) {
      clearTimeout(previous.timer);
      previous.controller.abort();
      previous.platform.close();
      previous.ready.resolve();
    }
  }
  function close() {
    if (closed) return;
    closed = true;
    credential = undefined;
    signal.removeEventListener('abort', close);
    release();
    setState('disconnected');
  }
  async function connect() {
    if (closed || signal.aborted) return;
    if (session) return session.ready.promise;
    if (!hasCredentials(binding.appId, credential) || !validId(binding.tenantId) ||
        !validId(binding.selfId)) {
      setState('attention_required', 'AUTH_FAILED');
      return;
    }

    const current = { controller: new AbortController(), ready: Promise.withResolvers() };
    const active = () => session === current && granted && !signal.aborted && state.status === 'connected';
    function connected() {
      if (session !== current) return;
      clearTimeout(current.timer);
      setState('connected');
      current.ready.resolve();
    }
    function failed(code) {
      if (session !== current) return;
      release();
      setState(code === 'IDENTITY_MISMATCH' ? 'identity_mismatch' : 'attention_required', code);
    }
    current.platform = platform({
      binding, credential, receive, active, signal: current.controller.signal,
      callbacks: {
        onReady: connected, onReconnected: connected, onError: failed,
        onReconnecting() { if (session === current) setState('connecting', 'CONNECTION_FAILED'); },
      },
    });
    session = current;
    current.timer = setTimeout(() => failed('CONNECTION_FAILED'), 20_000);
    setState('connecting');
    // WSClient.start() returns before handshake. Only onReady opens ingress.
    void current.platform.connect();
    return current.ready.promise;
  }
  signal.addEventListener('abort', close, { once: true });
  return {
    connect,
    async grant() {
      if (closed || signal.aborted || ['identity_mismatch', 'attention_required'].includes(state.status)) return;
      const ready = connect();
      const pending = session;
      await ready;
      if (pending && pending === session && !signal.aborted) granted = true;
    },
    stop() {
      if (closed) return;
      release();
      setState('paused');
    },
    close,
    health() { return { ...state }; },
    async send(outgoing) {
      if (!granted || !session || signal.aborted || state.status !== 'connected' || outgoing.signal?.aborted) {
        return { status: 'cancelled', code: 'CANCELLED' };
      }
      return session.platform.send(outgoing);
    },
  };
}
