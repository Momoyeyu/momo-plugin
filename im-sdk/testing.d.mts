import type { Ack, Adapter, AdapterContext, Binding, BoundEvent, Inbound, Policy, Receipt, State } from './index.mjs';
export interface MockStore {
  inbox: Map<string, BoundEvent>;
  sends: Map<string, Receipt | {status:'pending'}>;
}
export function mockStore(): MockStore;
export function mockTransport(selfId: string): {
  readonly replies: {messageId:string; text:string; deliveryId:string}[];
  open(receive: AdapterContext['receive'], signal?: AbortSignal): string;
  push(event: Inbound): Promise<Ack>;
  reply(messageId: string, text: string, deliveryId: string, signal?: AbortSignal): Receipt;
  close(): void;
};
export function mockHost(adapter: Adapter, options: {
  binding: Binding;
  policy: Policy;
  store?: MockStore;
  credential?: string;
  beforeCommit?(event: BoundEvent): void | Promise<void>;
}): Promise<{
  readonly records: BoundEvent[];
  readonly states: State[];
  readonly store: MockStore;
  health(): State;
  reply(event: BoundEvent, text: string, deliveryId: string, contentType?: string): Promise<Receipt>;
  stop(): Promise<void>;
  grant(): Promise<void>;
  close(): Promise<void>;
}>;
