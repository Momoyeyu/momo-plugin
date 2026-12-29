import { defineAdapter } from '../../im-sdk/index.mjs';
import descriptor from '../im.json' with { type: 'json' };
import { createFeishu } from './adapter.mjs';

export const imAdapter = defineAdapter(descriptor, createFeishu);
export { probeIdentity } from './transport.mjs';
