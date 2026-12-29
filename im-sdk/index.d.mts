export const IM_VERSION: 1;
export type Capability = 'receive' | 'reply' | 'groups' | 'directMention' | 'threads' |
  'history' | 'media' | 'contacts' | 'proactive' | 'friendRequests' | 'groupManagement' | 'groupProactiveReply';
export const CAPABILITIES: readonly Capability[];
export interface Descriptor {
  readonly version: 1;
  readonly provider: string;
  readonly modId: string;
  readonly pluginId: string;
  readonly kind: 'personal' | 'bot';
  readonly capabilities: readonly Capability[];
  readonly settings: {
    readonly auth: 'native' | 'appSecret' | 'none';
    readonly fields: readonly ('appId' | 'tenantId' | 'selfId' | 'ownerPeerId')[];
  };
}
export interface Binding {
  source: string;
  pluginId: string;
  accountId: string;
  appId: string;
  tenantId: string;
  selfId: string;
  channelId: string;
  policyRevision: number;
}
export interface Inbound {
  senderId: string;
  senderType: 'user' | 'bot';
  peerId: string;
  conversationKind: 'private' | 'group';
  externalMessageId: string;
  directMention: boolean;
  threadId?: string;
  replyMessageId?: string;
  senderName?: string;
  peerName?: string;
  contentType?: string;
  text: string;
}
export type BoundEvent = Readonly<Binding & Inbound & {contentType: string}>;
export type Route = Readonly<Binding & Pick<Inbound, 'senderId' | 'peerId' | 'conversationKind' |
  'externalMessageId' | 'directMention' | 'threadId'>>;
export interface Policy {
  ownerPeerId?: string;
  groupAllowlist?: readonly { peerId: string; memberIds: readonly string[] }[];
  permissions: Readonly<Partial<Record<Capability, boolean>>>;
}
export type Receipt = {status: 'accepted'; externalMessageId: string} |
  {status: 'failed' | 'unknown' | 'unsupported' | 'cancelled'; code?: string};
export type State = {
  status: 'connecting' | 'connected' | 'disconnected' | 'identity_mismatch' | 'attention_required' | 'paused';
  code?: string;
  actualSelfId?: string;
  executorQuiescent?: boolean;
};
export type Ack = {status: 'committed' | 'duplicate' | 'ignored'};
export interface AdapterContext {
  readonly binding: Readonly<Binding>;
  readonly config: Readonly<Record<string, unknown>>;
  readonly signal: AbortSignal;
  readonly credential?: string;
  receive(event: Inbound): Promise<Ack>;
  report(state: State): void;
}
export interface Outgoing {
  readonly route: Route;
  readonly deliveryId: string;
  readonly text: string;
  readonly signal: AbortSignal;
  beforeDispatch(): void;
}
type MaybePromise<T> = T | Promise<T>;
export interface Connection {
  connect(): MaybePromise<void>;
  grant(): MaybePromise<void>;
  health(): State;
  send(outgoing: Outgoing): MaybePromise<Receipt>;
  stop(): MaybePromise<void>;
  close(): MaybePromise<void>;
}
export interface Adapter {
  readonly descriptor: Descriptor;
  create(context: AdapterContext): MaybePromise<Connection>;
}
export function defineAdapter(descriptor: Descriptor, create: Adapter['create']): Adapter;
export function descriptorOf(input: unknown): Descriptor;
export function checkInstance(instance: unknown): Connection;
export function bindingOf(descriptor: Descriptor, input: unknown): Readonly<Binding>;
export function bindEvent(binding: Readonly<Binding>, input: unknown): BoundEvent;
export function messageKey(event: BoundEvent | Route): string;
export function replyRoute(event: BoundEvent): Route;
export function allowsMessage(descriptor: Descriptor, policy: Policy, event: BoundEvent): boolean;
export function safeStatus(input: unknown): State;
export function deliveryResult(value: unknown, dispatched: boolean): Receipt;
