export { QQChannel, ChannelError } from './channels.mjs';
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
