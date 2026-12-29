import { bindingOf, defineAdapter, deliveryResult } from '../../im-sdk/index.mjs';
import descriptor from '../im.json' with { type: 'json' };
import { ChannelError, QQChannel as ManagedChannel } from './channels.mjs';
import { localQQConfig } from './local-qq.mjs';
import { QQ_MUTATIONS, qqGroup } from './qq-operations.mjs';
import { createManagedQQRuntime } from './qq-invocation.mjs';
import { QQRuntimeError, QQRuntimeManager } from './qq-runtime.mjs';

export { ChannelError, createManagedQQRuntime, QQRuntimeError, QQRuntimeManager };
export { prepareSettingsChange } from './settings-tools.mjs';

// A signed mod may outlive its host. Hosts predating typed labels accept
// only a string in displayText and would otherwise reject the whole event.
export class QQChannel extends ManagedChannel {
  constructor(config, options) {
    super(config, { structuredDisplay: false, ...options });
  }
}

// The SDK controls business activity independently of the native login.
// Older hosts use QQChannel directly and do not have a separate grant step.
class QQAdapter extends QQChannel {
  #binding;
  #accountState;
  #identityLost = false;
  #grant;
  #signal;
  #withdraw = () => {
    const grant = this.#grant;
    this.#grant = null;
    grant?.abort();
  };

  constructor({ binding, config, qq, signal, report }) {
    const scope = bindingOf(imAdapter.descriptor, binding);
    const matches = () => config?.id === scope.pluginId && config.type === scope.source &&
      config.accountId === scope.accountId && config.expectedSelfId === scope.selfId &&
      config.policyRevision === scope.policyRevision;
    if (!matches() || scope.appId !== scope.accountId || scope.tenantId !== 'personal' ||
        typeof qq?.onInbox !== 'function') {
      throw new ChannelError('CONFIG', 'A managed QQ channel binding is required');
    }
    if (signal?.aborted) throw new ChannelError('CANCELLED', 'QQ binding was withdrawn');
    super(config, { ...qq, onState: qq.onState ?? report, structuredDisplay: true });
    this.#binding = scope;
    this.#signal = signal;
    signal?.addEventListener('abort', this.#withdraw, { once: true });
    const enabled = this.active;
    this.#accountState = () => {
      if (!this.#grant || this.closed || this.quarantined || signal?.aborted || !enabled() || !matches()) return 'paused';
      if (this.#identityLost) return 'identity_mismatch';
      const native = this.nativeRuntime.status();
      if (native.status === 'identity_mismatch' || (native.connected && native.actualSelfId !== scope.selfId)) {
        this.#identityLost = true;
        return 'identity_mismatch';
      }
      return native.connected ? 'connected' : 'disconnected';
    };
    this.active = () => this.#accountState() === 'connected';
  }

  async connect() {
    if (this.closed || this.#signal?.aborted || this.unsubscribeNative) {
      throw new ChannelError('PLUGIN_UNAVAILABLE', 'QQ binding is no longer available');
    }
    await super.connect();
  }

  // Background checks must remain non-throwing. The first foreground request
  // reports the same identity error as a mismatched get_login_info response.
  #checkAccount() {
    if (this.#accountState() === 'identity_mismatch') this.identityMismatch();
  }

  check(peerId, action) {
    this.#checkAccount();
    super.check(peerId, action);
  }

  checkAction(operation, params, options) {
    this.#checkAccount();
    super.checkAction(operation, params, options);
  }

  identityMismatch() {
    this.#identityLost = true;
    this.#withdraw();
    super.identityMismatch();
  }

  #allowsSender(id) {
    return typeof id === 'string' && /^[1-9]\d{0,19}$/.test(id) && id !== this.#binding.selfId &&
      (!this.config.allowlistEnabled || this.config.allowlist.includes(id));
  }

  receive(message) {
    // Group membership and the identity of the person speaking are distinct.
    if (!this.#allowsSender(message.senderId)) return;
    super.receive({ ...message, directMention: message.mentionedSelf === true });
  }

  health() {
    const result = super.health();
    // Returning to the same number cannot revalidate this channel generation.
    if (result.status === 'identity_mismatch') this.#identityLost = true;
    if (result.status === 'connected') result.status = this.#accountState();
    const live = result.status === 'connected';
    const supported = { ...result.capabilities,
      directMention: result.capabilities.groups, groupProactiveReply: result.capabilities.groups };
    result.capabilities = Object.fromEntries(imAdapter.descriptor.capabilities.map(key =>
      [key, live && supported[key] === true]));
    return result;
  }

  async grant() {
    if (this.closed || this.quarantined || this.#signal?.aborted || this.status !== 'connected' || this.#grant) return;
    this.#grant = new AbortController();
    this.onState(this.health());
  }

  // Hold the original grant across login lookups and asynchronous media
  // conversion. A fresh grant cannot resume work that the old one revoked.
  #operation(options) {
    const signal = this.#grant?.signal;
    if (!signal) return options;
    return { ...options, signal: options.signal ? AbortSignal.any([signal, options.signal]) : signal };
  }

  send(request) {
    // Existing QQ IPC includes the command ID and expects native receipt facts.
    if (!Object.hasOwn(request, 'route') && !Object.hasOwn(request, 'deliveryId')) {
      return super.send(this.#operation(request));
    }
    return this.#reply(request);
  }

  async #reply({ route, deliveryId, text, signal, beforeDispatch }) {
    if (!route || Object.keys(this.#binding).some(key => route[key] !== this.#binding[key])) {
      return { status: 'failed', code: 'STALE_CONFIG' };
    }
    if (route.threadId !== undefined) return { status: 'unsupported', code: 'UNSUPPORTED' };
    if (!this.#grant || signal?.aborted || this.#signal?.aborted) return { status: 'cancelled', code: 'CANCELLED' };
    const { peerId, senderId, conversationKind, externalMessageId, directMention } = route;
    const group = qqGroup(peerId);
    if (!this.#allowsSender(senderId) || typeof directMention !== 'boolean' ||
        (group ? conversationKind !== 'group' || !directMention : conversationKind !== 'private' || peerId !== senderId) ||
        typeof externalMessageId !== 'string' || !externalMessageId.startsWith(`qq:${this.#binding.selfId}:${peerId}:`)) {
      return { status: 'failed', code: 'PERMISSION_DENIED' };
    }
    if (typeof deliveryId !== 'string' || !deliveryId.trim() || deliveryId.length > 200 ||
        typeof text !== 'string' || !text.trim() || text.length > 32000 || typeof beforeDispatch !== 'function') {
      return { status: 'failed', code: 'NOT_SENT' };
    }
    let dispatched = false;
    try {
      this.checkPromptScope(peerId);
      const receipt = await super.send(this.#operation({
        peerId, text, commandId: deliveryId, signal, beforeDispatch: () => {
          this.checkPromptScope(peerId);
          if (!this.#allowsSender(senderId)) throw new ChannelError('FORBIDDEN', 'QQ sender was withdrawn');
          beforeDispatch();
          dispatched = true;
        },
      }));
      return deliveryResult({ status: 'accepted', externalMessageId: receipt.externalMessageId }, dispatched);
    } catch (error) {
      if (error?.submitted) return deliveryResult({ status: 'unknown' }, dispatched);
      if (error?.code === 'CANCELLED') return deliveryResult({ status: 'cancelled' }, dispatched);
      return deliveryResult(error?.submitted === false ? { status: 'failed' } : undefined, dispatched);
    }
  }

  async action(operation, input, options = {}) {
    const request = this.#operation(options);
    const result = await super.action(operation, input, request);
    if (request.signal?.aborted && !QQ_MUTATIONS.has(operation)) {
      throw new ChannelError('CANCELLED', 'QQ read was withdrawn');
    }
    return result;
  }

  async stop() {
    if (this.#grant) {
      this.#withdraw();
      if (!this.closed) this.onState(this.health());
    }
    return super.stop();
  }

  async close() {
    this.#signal?.removeEventListener('abort', this.#withdraw);
    await super.close();
  }
}

export const imAdapter = defineAdapter(descriptor, context => new QQAdapter(context));

export async function openQQ(binding) {
  try {
    return createManagedQQRuntime(await localQQConfig(binding.privateRoot));
  } catch (error) {
    const reason = error.code === 'ENOENT' ? 'RESOURCE_UNAVAILABLE' : 'RESOURCE_INVALID';
    return new QQRuntimeManager({ prepareInvocation: async () => { throw new QQRuntimeError(reason); } });
  }
}
