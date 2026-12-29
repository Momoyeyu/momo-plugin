# momo IM SDK v1

Node 22+ ESM. This directory runs on its own, offline, with no installer, desktop process, QQ account or build step. See [the types](index.d.mts), [mock ports](testing.d.mts), [example adapter](examples/adapter.mjs) and [synthetic binding](examples/fixture.json).

```sh
cd im-sdk
node --test --test-concurrency=1 test/*.test.mjs
```

## A first round trip

Run this from the SDK directory with `node --input-type=module`.

```js
import { example } from './examples/adapter.mjs';
import fixture from './examples/fixture.json' with { type: 'json' };
import { mockHost, mockTransport } from './testing.mjs';

const network = mockTransport(fixture.binding.selfId);
const host = await mockHost(example(network), fixture);
try {
  const ack = await network.push(fixture.event);
  if (ack.status === 'committed') {
    const result = await host.reply(host.records[0], '你好', 'out:run1:0');
    console.log(result.status);
  }
} finally {
  await host.close();
}
```

## Implement a text adapter

Export `const imAdapter = defineAdapter(descriptor, create)`. The descriptor is the data in the package's `im` field. Attach platform targets, the entry point, the package version and `momoApi` to the surrounding signed Mod manifest. Only the host's independently trusted registration can approve a provider, package, signer, entry point, platform or capability. Version 1 of this interface is separate from those versions. The SDK cannot grant trust or load a mod on its own.

| Port | Contract |
| --- | --- |
| `create(context)` | Construct one instance per account and channel generation. Read only the provided binding. Keep the write-only credential out of configuration, logs, URLs, errors, event bodies and results. |
| `connect()`, `health()` | Verify bot identity before reporting connected. Return only a status and a fixed error code. A future session gets a new channel ID. |
| `grant()`, `stop()`, `close()` | Accept messages only while granted. Stop withdraws work. Close releases the client and timers permanently. Respect the lifetime abort signal and the independent send signal. |
| `await context.receive(event)` | Map verified native headers, IDs, mentions and content. Wait for committed, duplicate or ignored. A rejection means no success ACK. Do not wait for inference. No stable provider event ID is required if a message ID is available. |
| `send({route, deliveryId, text, signal, beforeDispatch})` | Use the supplied original message and topic only. Recheck beforeDispatch immediately before the external write. One delivery ID per segment. Return accepted with the actual response ID, or a definite failed, unsupported, cancelled or unknown outcome. A timeout after dispatch is unknown. Never retry an uncertain mutation. |
| `context.report(state)` | Report a status change to this connection only. The host projects status and receipts through a fixed allowlist. |

Private chats require the bound sender. A DM chat ID can differ from the sender ID. A group requires its own member grant and an explicit native mention. Account, app, tenant, bot, conversation, thread and original message ID identify a logical message. Reconnects preserve that identity but revoke old reply handles. Unsupported events carry their content type and empty text and grant no reply route. An accepted reply records provider acceptance only.

The example uses an in-memory inbox. Real persistence, permission checks, cancellation, delivery records and recovery belong to the host and backend. To test a new provider, replace `example` and the mock transport with its entry point and a synthetic platform while retaining the contract assertions. Use a temporary store shared across mock restarts to test deduplication. Calls to a live service require a separate test tenant.

## Offline distribution

In a source checkout, run `npm pack --offline` in this directory. The prepack step includes the repository license, third-party notices and historical MIT text. If your package manager disables lifecycle scripts, run `node prepare-notices.mjs` first. Install the resulting local tarball with `npm install --offline --ignore-scripts /absolute/path/to/file.tgz`. Import `@momoyeyu/im-sdk` and `@momoyeyu/im-sdk/testing` in an independent project.

The [momo Personal Use License](LICENSE.md) and [third-party notices](THIRD_PARTY_NOTICES.md) accompany the offline package. In the source tree, the originals are at the repository root.
