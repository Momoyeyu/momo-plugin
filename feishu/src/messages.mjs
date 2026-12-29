import { createHash } from 'node:crypto';

export const RECEIVE = 'im.message.receive_v1';
export const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(value);

const optionalId = id => id === undefined || id === '' || validId(id);

// EventDispatcher flattens the event over its header. Check the original
// envelope first and never let event.app_id or event.tenant_key shadow it.
export function boundDispatcher(dispatcher, binding) {
  return {
    invoke(envelope, options) {
      const { schema, header, event } = envelope ?? {};
      if (options?.needCheck !== false || schema !== '2.0' || header?.event_type !== RECEIVE ||
          header.app_id !== binding.appId || header.tenant_key !== binding.tenantId) return;
      return dispatcher.invoke({
        schema, header: { event_type: RECEIVE },
        event: { sender: event?.sender, message: event?.message },
      }, options);
    },
  };
}

function botMentions(mentions, { selfId, tenantId }) {
  if (!Array.isArray(mentions)) return new Set();
  const keys = new Set();
  const seen = new Set();
  for (const mention of mentions) {
    const key = mention?.key;
    if (typeof key !== 'string' || !/^@_user_[0-9]+$/.test(key)) continue;
    if (seen.has(key)) return new Set();
    seen.add(key);
    if (mention.id?.open_id === selfId &&
        (mention.mentioned_type === undefined || mention.mentioned_type === 'bot') &&
        (mention.tenant_key === undefined || mention.tenant_key === tenantId)) keys.add(key);
  }
  return keys;
}

export function incoming({ sender, message }, binding) {
  const senderId = sender?.sender_id?.open_id;
  if (sender?.sender_type !== 'user' || sender.tenant_key !== binding.tenantId ||
      !validId(senderId) || senderId === binding.selfId || !validId(message?.message_id) ||
      !validId(message.chat_id) || !['p2p', 'group'].includes(message.chat_type) ||
      !optionalId(message.thread_id) || !optionalId(message.parent_id)) return;

  const group = message.chat_type === 'group';
  const mentions = botMentions(message.mentions, binding);
  if (group && !mentions.size) return;
  const event = {
    senderId, senderType: 'user', peerId: message.chat_id,
    conversationKind: group ? 'group' : 'private',
    externalMessageId: message.message_id,
    ...(message.thread_id ? { threadId: message.thread_id } : {}),
    ...(message.parent_id ? { replyMessageId: message.parent_id } : {}),
    directMention: mentions.size > 0,
  };
  // Keep unsupported content out of the text path. The host still applies
  // the account's permissions before surfacing the capability limit.
  if (message.message_type !== 'text') {
    if (!validId(message.message_type) || message.message_type.length > 64) return;
    return { ...event, contentType: message.message_type, text: '' };
  }
  if (typeof message.content !== 'string') return;
  let text;
  try { text = JSON.parse(message.content)?.text; } catch { return; }
  if (typeof text !== 'string' || !text.isWellFormed()) return;
  let addressed = false;
  if (mentions.size) {
    text = text.replace(/@_user_[0-9]+/g, key => {
      // One native mention consumes one placeholder. Preserve literal repeats.
      if (!mentions.delete(key)) return key;
      addressed = true;
      return '';
    }).trim();
  }
  if ((group && !addressed) || !text.trim()) return;
  if (text.length > 16000) return { ...event, contentType: 'oversize_text', text: '' };
  return { ...event, contentType: 'text', directMention: addressed, text };
}

export function replyPayload({ deliveryId, route, text }, binding) {
  // Only the host supplies the original route. A Feishu text body may itself
  // contain an active @all/@member tag, which is outside this adapter's scope.
  if (!route || !validId(route.externalMessageId) || typeof deliveryId !== 'string' || !deliveryId ||
      typeof text !== 'string' || !text.trim() || /<\s*at\b/i.test(text) ||
      !validId(route.peerId) || !validId(route.senderId) || !optionalId(route.threadId) ||
      !['private', 'group'].includes(route.conversationKind) ||
      (route.conversationKind === 'group' && route.directMention !== true) ||
      ['source', 'pluginId', 'accountId', 'tenantId', 'appId', 'selfId', 'policyRevision', 'channelId']
        .some(key => route[key] !== binding[key])) return;
  // The one-hour native de-duplication window supplements the host's durable
  // delivery ledger. Keep the same uuid across reconnects, below 50 chars.
  const uuid = createHash('sha256').update(JSON.stringify([
    binding.appId, binding.tenantId, binding.accountId, deliveryId,
  ])).digest('base64url');
  const data = {
    msg_type: 'text', content: JSON.stringify({ text }), uuid,
    ...(route.threadId ? { reply_in_thread: true } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(data)) > 150_000) return;
  return { path: { message_id: route.externalMessageId }, data };
}

function matchesReply(data, route) {
  if (!validId(data?.message_id) || !data.message_id.startsWith('om_') ||
      data.message_id === route.externalMessageId || data.deleted === true ||
      (data.msg_type !== undefined && data.msg_type !== 'text') ||
      (data.chat_id !== undefined && data.chat_id !== route.peerId) ||
      (data.thread_id !== undefined && data.thread_id !== (route.threadId ?? ''))) return false;
  const sender = data.sender;
  if (sender !== undefined && (sender?.id_type !== 'app_id' || sender.sender_type !== 'app' ||
      sender.id !== route.appId || (sender.tenant_key !== undefined && sender.tenant_key !== route.tenantId))) {
    return false;
  }
  // For an in-thread reply Feishu reports the thread root as parent_id,
  // including when the URL addresses a child. Never substitute it in the URL.
  return data.parent_id === undefined || data.parent_id === route.externalMessageId ||
    (route.threadId && data.thread_id === route.threadId &&
      validId(data.root_id) && data.parent_id === data.root_id);
}

export function receipt(response, route) {
  const { code, data } = response ?? {};
  if (code === 0 && matchesReply(data, route)) {
    return { status: 'accepted', externalMessageId: data.message_id };
  }
  if ([230020, 99991400].includes(code)) return { status: 'failed', code: 'RATE_LIMITED' };
  if ([230002, 230006, 230013, 230017, 230018, 230027, 230035, 230038, 99991672].includes(code)) {
    return { status: 'failed', code: 'PERMISSION_DENIED' };
  }
  if ([230015, 230054, 230055, 230071, 230072, 230075].includes(code)) return { status: 'unsupported', code: 'UNSUPPORTED' };
  if ([230001, 230011, 230019, 230022, 230025, 230028, 230050, 230099, 230111, 232009].includes(code)) {
    return { status: 'failed', code: 'NOT_SENT' };
  }
  // Malformed success, 230049 (still sending), and unrecognised responses
  // are inconclusive. Never retry, fall back to create, or mark as read.
  return { status: 'unknown', code: 'OUTCOME_UNKNOWN' };
}
