/** Pure data contract. Importing this module starts no provider or background work. */
export const IM_VERSION = 1;
export const CAPABILITIES = Object.freeze([
  'receive', 'reply', 'groups', 'directMention', 'threads',
  'contacts', 'history', 'media', 'proactive', 'friendRequests', 'groupManagement', 'groupProactiveReply',
]);

const settingsFields = ['appId', 'tenantId', 'selfId', 'ownerPeerId'];
const reserved = new Set(['virtual', 'mcp', 'meeting', 'minecraft', 'local', 'owner', 'system']);
const statuses = new Set(['connecting', 'connected', 'disconnected', 'identity_mismatch', 'attention_required', 'paused']);
const errors = new Set([
  'CONFIG', 'AUTH_FAILED', 'IDENTITY_MISMATCH', 'PERMISSION_DENIED', 'CONNECTION_FAILED', 'RATE_LIMITED',
  'UNSUPPORTED', 'NOT_SENT', 'CANCELLED', 'OUTCOME_UNKNOWN', 'INBOX_CAPACITY', 'ACK_TIMEOUT', 'STALE_CONFIG',
]);
const id = value => typeof value === 'string' && value.length <= 200 && value.trim() === value &&
  !!value && !/[\x00-\x1f\x7f]/u.test(value) && value.isWellFormed();
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const keys = (value, names) => object(value) && Object.keys(value).every(key => names.includes(key));
const subset = (items, choices) => Array.isArray(items) && items.length <= choices.length &&
  new Set(items).size === items.length && Array.from(items).every(item => choices.includes(item));

function check(valid, code = 'CONFIG') {
  if (!valid) throw Object.assign(new Error(code), { code });
}

/** Signed declarations are requests, never grants. The host supplies a separate ceiling. */
export function descriptorOf(input) {
  check(keys(input, ['version', 'provider', 'modId', 'pluginId', 'kind', 'capabilities', 'settings']));
  const { version, provider, modId, pluginId, kind, capabilities, settings } = input;
  check(version === IM_VERSION && id(provider) && /^[a-z][a-z0-9_-]{0,39}$/u.test(provider) && !reserved.has(provider));
  check(id(modId) && modId.length <= 80 && /^[a-z][a-z0-9]+(?:[.-][a-z0-9]+)*$/u.test(modId));
  check(id(pluginId) && /^[a-z][a-z0-9_-]{0,63}$/u.test(pluginId) && !reserved.has(pluginId));
  check(['personal', 'bot'].includes(kind) && subset(capabilities, CAPABILITIES));
  check(capabilities.includes('receive') && capabilities.includes('reply'));
  check(['directMention', 'groupManagement', 'groupProactiveReply'].every(key =>
    !capabilities.includes(key) || capabilities.includes('groups')));
  check(keys(settings, ['auth', 'fields']) && ['native', 'appSecret', 'none'].includes(settings.auth));
  check(subset(settings.fields, settingsFields));
  if (settings.auth === 'appSecret') check(settingsFields.every(name => settings.fields.includes(name)));
  return Object.freeze({ version, provider, modId, pluginId, kind,
    capabilities: Object.freeze([...capabilities]),
    settings: Object.freeze({ auth: settings.auth, fields: Object.freeze([...settings.fields]) }),
  });
}

export function defineAdapter(descriptor, create) {
  check(typeof create === 'function');
  return Object.freeze({ descriptor: descriptorOf(descriptor), create });
}

export function checkInstance(instance) {
  check(['connect', 'grant', 'stop', 'close', 'health', 'send'].every(method => typeof instance?.[method] === 'function'));
  return instance;
}

const identity = ['source', 'pluginId', 'accountId', 'appId', 'tenantId', 'selfId', 'channelId'];
export function bindingOf(descriptor, values) {
  check(object(values) && identity.every(key => id(values[key])) &&
    values.source === descriptor.provider && values.pluginId === descriptor.pluginId &&
    Number.isSafeInteger(values.policyRevision) && values.policyRevision >= 0);
  const result = Object.fromEntries(identity.map(key => [key, values[key]]));
  return Object.freeze({ ...result, policyRevision: values.policyRevision });
}

/** The transport verifies its own native headers before calling this port.
 * Only these fields cross it. No raw provider buffers, tokens or instructions. */
export function bindEvent(binding, input) {
  check(object(input), 'INPUT');
  for (const key of [...identity, 'policyRevision']) {
    check(!Object.hasOwn(input, key) || input[key] === binding[key], 'IDENTITY_MISMATCH');
  }
  const { senderId, senderType, peerId, conversationKind, externalMessageId, directMention, text } = input;
  const contentType = input.contentType === undefined ? 'text' : input.contentType;
  check([senderId, peerId, externalMessageId].every(id) && ['user', 'bot'].includes(senderType), 'INPUT');
  check(['private', 'group'].includes(conversationKind) && typeof directMention === 'boolean', 'INPUT');
  check(id(contentType) && /^[a-zA-Z0-9_.-]{1,64}$/u.test(contentType), 'INPUT');
  if (contentType === 'text') {
    check(typeof text === 'string' && text.trim() && text.length <= 16000 && text.isWellFormed(), 'INPUT');
  }
  const result = { ...binding, senderId, senderType, peerId, conversationKind, externalMessageId, directMention,
    contentType, text: contentType === 'text' ? text : '' };
  for (const key of ['threadId', 'replyMessageId', 'senderName', 'peerName']) {
    if (input[key] !== undefined) {
      check(id(input[key]), 'INPUT');
      result[key] = input[key];
    }
  }
  return Object.freeze(result);
}

/** Reconnects and provider event IDs must not create a second logical message. */
export function messageKey(event) {
  const { source, pluginId, accountId, appId, tenantId, selfId, conversationKind, peerId, threadId, externalMessageId } = event;
  return JSON.stringify([source, pluginId, accountId, appId, tenantId, selfId, conversationKind, peerId, threadId ?? null, externalMessageId]);
}

export function replyRoute(event) {
  const fields = [...identity, 'policyRevision', 'senderId', 'peerId', 'conversationKind', 'externalMessageId', 'directMention'];
  if (event.threadId !== undefined) fields.push('threadId');
  return Object.freeze(Object.fromEntries(fields.map(key => [key, event[key]])));
}

/** Deny by default. A display name or an @ string is never an identity. */
export function allowsMessage(descriptor, policy, event) {
  if (event.senderType !== 'user' || event.senderId === event.selfId ||
      policy?.permissions?.receive !== true || policy.permissions.reply !== true) return false;
  if (event.threadId && !descriptor.capabilities.includes('threads')) return false;
  if (event.conversationKind === 'private') return id(policy.ownerPeerId) && event.senderId === policy.ownerPeerId;
  return event.conversationKind === 'group' && descriptor.capabilities.includes('groups') &&
    descriptor.capabilities.includes('directMention') && policy.permissions.groups === true &&
    event.directMention === true && Array.isArray(policy.groupAllowlist) && policy.groupAllowlist.some(group =>
      group?.peerId === event.peerId && Array.isArray(group.memberIds) && group.memberIds.includes(event.senderId));
}

export function safeStatus(input) {
  if (!object(input) || !statuses.has(input.status)) return { status: 'attention_required', code: 'CONNECTION_FAILED' };
  const result = { status: input.status };
  if (input.code !== undefined) result.code = errors.has(input.code) ? input.code : 'CONNECTION_FAILED';
  return result;
}

export function deliveryResult(result, dispatched) {
  if (object(result)) {
    if (result.status === 'accepted' && dispatched === true && id(result.externalMessageId) &&
        result.code === undefined && result.error === undefined) {
      return { status: 'accepted', externalMessageId: result.externalMessageId };
    }
    if (['failed', 'unsupported', 'cancelled'].includes(result.status) && !(dispatched && result.status === 'cancelled')) {
      const fallback = { failed: 'NOT_SENT', unsupported: 'UNSUPPORTED', cancelled: 'CANCELLED' };
      return { status: result.status, code: errors.has(result.code) ? result.code : fallback[result.status] };
    }
    if (result.status === 'unknown') return { status: 'unknown', code: 'OUTCOME_UNKNOWN' };
  }
  return dispatched ? { status: 'unknown', code: 'OUTCOME_UNKNOWN' } : { status: 'failed', code: 'NOT_SENT' };
}
