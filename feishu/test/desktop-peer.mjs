// Local peer for the official SDK. Block all outbound sockets except IPv4 loopback.
import { loopbackOnly, peer, envelope } from './fixture.mjs';
import { mock } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { appendFileSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

function note(kind, value) {
  appendFileSync(process.env.TEST_REPORT, JSON.stringify({ kind, value }) + '\n');
}

async function until(ready) {
  const deadline = Date.now() + 15000;
  while (!ready()) {
    if (Date.now() >= deadline) throw Error('test peer timeout');
    await delay(15);
  }
}

const cleanups = [];
const test = { mock, after: fn => cleanups.push(fn) };
loopbackOnly(test);
const platform = await peer(test, {
  reply({ url, data }) {
    const topic = data.reply_in_thread === true;
    const id = new URL(url).pathname.split('/').at(-2);
    note('sent', { id, topic, text: JSON.parse(data.content).text });
    const receipt = topic
      ? { message_id: 'om_g_reply', chat_id: 'oc_g1', thread_id: 'omt_th1', root_id: 'om_root', parent_id: 'om_root' }
      : { message_id: 'om_dm_reply', chat_id: 'oc_dm9', parent_id: 'om_dm' };
    return { code: 0, data: receipt };
  },
});
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  for (const cleanup of cleanups) await cleanup();
}
process.stdin.once('close', () => void close());
process.once('SIGTERM', () => void close());
process.once('SIGINT', () => void close());

await import(pathToFileURL(process.env.TEST_HOST));
try {
  await until(() => platform.sockets.length === 1 && existsSync(process.env.TEST_REPORT + '.ready'));
  const dm = envelope(false);
  dm.event.message.message_id = 'om_dm';
  const repeat = structuredClone(dm);
  repeat.header.event_id = 'evt-dm-second';
  const group = envelope();
  const plain = envelope();
  plain.event.message.message_id = 'om_no_mention';
  plain.event.message.mentions = [];
  const stranger = envelope(false);
  stranger.event.message.message_id = 'om_no_permission';
  stranger.event.sender.sender_id.open_id = 'ou_other';
  for (const event of [dm, repeat, group, plain, stranger]) {
    const ack = await platform.ack(event, event === group ? 2 : 1);
    note('ack', ack.code);
  }
  await until(() => platform.sockets.every(socket => socket.readyState === 3));
} catch (error) {
  note('failed', error.code ?? 'unknown');
} finally {
  await close();
  note('peerStopped', true);
}
