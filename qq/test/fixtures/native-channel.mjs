export const config = extra => ({ id: 'momo-qq', type: 'qq', transport: 'managed', accountId: 'qq-main', expectedSelfId: '123456', policyRevision: 2, permissions: { receive: true, reply: true }, allowlistEnabled: false, allowlist: [], timeoutMs: 80, ...extra });

export class NativeFixture {
  selfId = '123456'; connected = true; reply = true;
  listeners = new Set(); calls = []; pending = new Set();
  status() { return { connected: this.connected, actualSelfId: this.selfId }; }
  onNativeEvent(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  channelQuiescent() { return this.pending.size === 0; }
  event(value) { for (const listener of [...this.listeners]) listener(value); }
  async requestChannel(action, params, echo) {
    if (!this.connected) throw Object.assign(new Error('private native diagnostic'), { submitted: false });
    this.calls.push({ action, params, echo });
    if (action === 'get_login_info') queueMicrotask(() => this.event({ echo, status: 'ok', retcode: 0, data: { user_id: this.selfId } }));
    else {
      this.pending.add(echo);
      if (this.reply) queueMicrotask(() => this.complete(echo));
    }
    return { accepted: true };
  }
  complete(echo, success = true) {
    this.pending.delete(echo);
    this.event({ echo, status: success ? 'ok' : 'failed', retcode: success ? 0 : 1, data: { message_id: 'native-77' } });
  }
}
