import { QQChannel as ManagedChannel } from './channels.mjs';
export { ChannelError } from './channels.mjs';

// A signed mod may outlive its host. Hosts predating typed labels accept
// only a string in displayText and would otherwise reject the whole event.
export class QQChannel extends ManagedChannel {
  constructor(config, options) {
    super(config, { structuredDisplay: false, ...options });
  }
}
export { QQRuntimeManager, QQRuntimeError } from './qq-runtime.mjs';
export { createManagedQQRuntime } from './qq-invocation.mjs';
export { prepareSettingsChange } from './settings-tools.mjs';

import { localQQConfig } from './local-qq.mjs';
import { createManagedQQRuntime } from './qq-invocation.mjs';
import { QQRuntimeError, QQRuntimeManager } from './qq-runtime.mjs';

export async function openQQ(binding) {
  try {
    return createManagedQQRuntime(await localQQConfig(binding.privateRoot));
  } catch (error) {
    const reason = error.code === 'ENOENT' ? 'RESOURCE_UNAVAILABLE' : 'RESOURCE_INVALID';
    return new QQRuntimeManager({ prepareInvocation: async () => { throw new QQRuntimeError(reason); } });
  }
}
