import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const script = 'scripts/pack-qq-fixture.mjs';
const filename = 'momoyeyu-qq-fixture-1.2.0.tgz';
const fixture = '@momoyeyu/qq-fixture';
const inputs = [
  'LICENSE.md', 'THIRD_PARTY_NOTICES.md', 'licenses/legacy-MIT.txt',
  'qq/licenses/SILK-LICENSE.txt', 'qq/licenses/Skype-SILK.txt',
  'im-sdk/index.mjs', 'qq/im.json',
  ...['channels', 'entry', 'local-qq', 'qq-invocation', 'qq-operations', 'qq-resources',
    'qq-runtime', 'qq-voice', 'settings-tools'].map(name => `qq/src/${name}.mjs`),
  'qq/src/qq-native-worker.cjs',
];
const json = async path => JSON.parse(await readFile(path, 'utf8'));

async function temporary(t) {
  const path = await mkdtemp(join(tmpdir(), 'momo qq fixture-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function mirror(t) {
  const directory = await temporary(t);
  for (const name of [script, ...inputs]) {
    await mkdir(dirname(join(directory, name)), { recursive: true });
    await copyFile(join(root, name), join(directory, name));
  }
  return directory;
}

function pack(source, out) {
  return JSON.parse(execFileSync(process.execPath, [join(source, script), out], {
    encoding: 'utf8', stdio: 'pipe',
  }));
}

test('a git-free source tree and the working tree produce the same bytes and SHA-512 integrity', async t => {
  const archive = await mirror(t), original = await temporary(t);
  const out = join(archive, 'output');
  for (const name of ['qq/resources.lock.json', 'qq/src/extra.mjs', 'qq/native/build/MomoQQRuntime',
    'qq/node_modules/fake/index.js', 'qq/.env', 'im-sdk/testing.mjs', 'key.pem']) {
    await mkdir(dirname(join(archive, name)), { recursive: true });
    await writeFile(join(archive, name), 'inert exclusion probe');
  }
  const receipt = pack(root, original);
  const previous = process.umask(0o077);
  try { assert.deepEqual(pack(archive, out), receipt); }
  finally { process.umask(previous); }
  const bytes = await readFile(join(out, filename));
  assert.deepEqual(bytes, await readFile(join(original, filename)));
  assert.deepEqual(receipt, {
    filename, size: bytes.length, integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
  });
  assert.deepEqual(await readdir(out), [filename]);
});

test('an aliased input cannot replace a verified artifact', async t => {
  const source = await mirror(t), out = join(source, 'output');
  pack(source, out);
  const before = await readFile(join(out, filename));
  const entry = join(source, 'qq/src/entry.mjs');
  await rm(entry);
  await symlink(join(source, 'LICENSE.md'), entry);
  assert.throws(() => pack(source, out), /Expected a regular fixture input/);
  assert.deepEqual(await readFile(join(out, filename)), before);
  assert.deepEqual(await readdir(out), [filename]);
});

function npm(cwd, ...args) {
  execFileSync('npm', [...args, '--offline', '--ignore-scripts', '--no-fund', '--no-audit', '--logs-max=0'], {
    cwd, shell: process.platform === 'win32',
    env: {
      PATH: process.env.PATH, HOME: cwd,
      npm_config_cache: process.env.npm_config_cache || join(homedir(), '.npm'),
    },
  });
}

async function inventory(root, prefix = '') {
  const files = [];
  for (const item of await readdir(join(root, prefix), { withFileTypes: true })) {
    const name = prefix + item.name;
    if (item.isDirectory()) files.push(...await inventory(root, name + '/'));
    else {
      assert.ok(item.isFile(), name);
      files.push(name);
    }
  }
  return files.sort();
}

test('offline install and clean install preserve only the reviewed test sources, exports and notices', async t => {
  const app = await temporary(t);
  const { integrity } = pack(root, app);
  const spec = 'file:./' + filename;
  const consumer = { name: 'isolated-host', private: true, devDependencies: { [fixture]: spec } };
  await writeFile(join(app, 'package.json'), JSON.stringify(consumer));
  // Reuse the reviewed codec pin, so an offline cache only needs its tarball.
  const lock = await json(join(root, 'qq/package-lock.json'));
  const codec = lock.packages['node_modules/silk-wasm'];
  const initial = { name: consumer.name, lockfileVersion: 3, requires: true, packages: {
    '': { name: consumer.name }, 'node_modules/silk-wasm': { ...codec, dev: true },
  } };
  await writeFile(join(app, 'package-lock.json'), JSON.stringify(initial));
  npm(app, 'install', '--include=dev');
  const { packages } = await json(join(app, 'package-lock.json'));
  assert.equal(packages['node_modules/' + fixture].integrity, integrity);
  assert.equal(packages['node_modules/' + fixture].dev, true);
  assert.equal(packages['node_modules/silk-wasm'].integrity, codec.integrity);
  npm(app, 'ci', '--include=dev');
  const installed = join(app, 'node_modules', fixture);
  const metadata = await json(join(installed, 'package.json'));
  assert.equal(metadata.name, fixture);
  assert.equal(metadata.version, '1.2.0');
  assert.equal(metadata.private, true);
  assert.equal(metadata.scripts, undefined);
  assert.equal(metadata.license, 'SEE LICENSE IN LICENSE.md');
  assert.deepEqual(metadata.dependencies, { 'silk-wasm': '3.7.1' });
  const names = ['package.json'];
  for (const name of inputs) {
    const member = name.replace(/^qq\/licenses\//, 'licenses/');
    names.push(member);
    assert.deepEqual(await readFile(join(installed, member)), await readFile(join(root, name)), member);
  }
  assert.deepEqual(await inventory(installed), names.sort());
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    import * as qq from '@momoyeyu/qq-fixture';
    import { qualifyQQResources } from '@momoyeyu/qq-fixture/resources';
    import { prepareQQInvocation, createManagedQQRuntime } from '@momoyeyu/qq-fixture/invocation';
    const require = createRequire(import.meta.url);
    const { createNativeWorker } = require('@momoyeyu/qq-fixture/worker');
    assert.equal(qq.imAdapter.descriptor.provider, 'qq');
    assert.equal(qq.imAdapter.descriptor.version, 1);
    assert.equal(qq.createManagedQQRuntime, createManagedQQRuntime);
    for (const api of [qq.QQChannel, qq.ChannelError, qq.QQRuntimeError, qq.QQRuntimeManager,
        qq.openQQ, qq.prepareSettingsChange, createNativeWorker, qualifyQQResources, prepareQQInvocation]) {
      assert.equal(typeof api, 'function');
    }
    assert.throws(() => require.resolve('@momoyeyu/qq-fixture/qq/src/entry.mjs'),
      { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
    const runtime = new qq.QQRuntimeManager();
    await assert.rejects(runtime.begin({ ownerAction: true }), { code: 'RESOURCE_UNAVAILABLE' });
    assert.equal(runtime.status().running, false);
    await runtime.stop();
  `], { cwd: app });
  npm(app, 'ci', '--omit=dev');
  await assert.rejects(readFile(join(installed, 'package.json')), { code: 'ENOENT' });
});
