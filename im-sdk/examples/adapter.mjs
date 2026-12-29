import { defineAdapter } from '../index.mjs';
import fixture from './fixture.json' with { type: 'json' };

// Each instance owns its transport. Never share a socket between accounts.
export function example(transport) {
  return defineAdapter(fixture.descriptor, ({ binding, receive, signal }) => {
    let status = 'disconnected';
    let active = false;
    return {
      async connect() {
        const selfId = await transport.open(receive, signal);
        status = selfId === binding.selfId ? 'connected' : 'identity_mismatch';
      },
      grant() { active = status === 'connected' && !signal.aborted; },
      stop() { active = false; },
      async close() { active = false; status = 'disconnected'; await transport.close(); },
      health() { return { status: active ? status : status === 'connected' ? 'paused' : status }; },
      async send({ route, text, deliveryId, beforeDispatch, signal }) {
        if (!active || signal.aborted) return { status: 'cancelled' };
        beforeDispatch();
        return transport.reply(route.externalMessageId, text, deliveryId, signal);
      },
    };
  });
}
