// Offline devDependency for the desktop host's simulated QQ integration tests.
// Preserve the source layout so both entry points import the original bytes.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.argv.length !== 3 || !process.argv[2].trim()) {
  throw new Error('Usage: node scripts/pack-qq-fixture.mjs <out-dir>');
}
const root = await realpath(fileURLToPath(new URL('../', import.meta.url)));
const out = resolve(process.argv[2]);
const inputs = [
  'qq/src/entry.mjs', 'qq/src/local-qq.mjs', 'qq/src/channels.mjs',
  'qq/src/qq-invocation.mjs', 'qq/src/qq-operations.mjs', 'qq/src/qq-resources.mjs',
  'qq/src/qq-runtime.mjs', 'qq/src/qq-native-worker.cjs', 'qq/src/qq-voice.mjs',
  'qq/src/settings-tools.mjs', 'qq/im.json', 'im-sdk/index.mjs',
  'LICENSE.md', 'THIRD_PARTY_NOTICES.md', 'licenses/legacy-MIT.txt',
  'qq/licenses/SILK-LICENSE.txt', 'qq/licenses/Skype-SILK.txt',
];
const manifest = {
  name: '@momoyeyu/qq-fixture', version: '1.2.0', private: true, type: 'module',
  description: 'Offline QQ test fixture for the momo plugin host',
  license: 'SEE LICENSE IN LICENSE.md', engines: { node: '>=22' },
  exports: {
    '.': './qq/src/entry.mjs',
    './worker': './qq/src/qq-native-worker.cjs',
    './resources': './qq/src/qq-resources.mjs',
    './invocation': './qq/src/qq-invocation.mjs',
  },
  dependencies: { 'silk-wasm': '3.7.1' },
};
const filename = `momoyeyu-qq-fixture-${manifest.version}.tgz`;

await mkdir(out, { recursive: true });
const scratch = await mkdtemp(join(out, '.qq-fixture-'));
try {
  const stage = join(scratch, 'package');
  const inventory = ['package.json'];
  for (const source of inputs) {
    const path = join(root, source);
    if (await realpath(path) !== path || !(await lstat(path)).isFile()) {
      throw new Error(`Expected a regular fixture input: ${source}`);
    }
    // The notices refer to both SILK texts relative to the package root.
    const target = source.replace(/^qq\/licenses\//, 'licenses/');
    const file = join(stage, target);
    await mkdir(dirname(file), { recursive: true });
    await copyFile(path, file);
    await chmod(file, 0o644);
    inventory.push(target);
  }
  await writeFile(join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  await chmod(join(stage, 'package.json'), 0o644);
  // npm packs regular files with normalized timestamps. The stage has no
  // lifecycle scripts, credentials, release inputs or installed tree.
  const [packed] = JSON.parse(execFileSync('npm', [
    'pack', '--offline', '--ignore-scripts', '--json', '--no-audit', '--no-fund',
  ], {
    cwd: stage, encoding: 'utf8', shell: process.platform === 'win32',
    env: { PATH: process.env.PATH, HOME: scratch, npm_config_cache: join(scratch, 'cache') },
  }));
  assert.equal(packed.filename, filename);
  assert.deepEqual(packed.files.map(file => file.path).sort(), inventory.sort());
  const archive = join(stage, filename);
  const bytes = await readFile(archive);
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
  assert.equal(integrity, packed.integrity);
  await rename(archive, join(out, filename));
  console.log(JSON.stringify({ filename, size: bytes.length, integrity }));
} finally {
  await rm(scratch, { recursive: true, force: true });
}
