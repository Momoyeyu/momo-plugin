import { createHash } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { qualifyQQResources } from './qq-resources.mjs';
import { QQRuntimeError } from './qq-runtime.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const originals = new Map([
  ['QQRuntime.app/Contents/Info.plist', 'native/macos/Info.plist'],
  ['QQRuntime.app/Contents/MacOS/MomoQQRuntime', 'native/build/MomoQQRuntime'],
  ['control/worker.cjs', 'src/qq-native-worker.cjs'],
  ['control/isolation.sb', 'native/macos/isolation.sb'],
  ['control/metadata.json', 'native/macos/metadata.json'],
]);

export async function localQQConfig(privateRoot, application = '/Applications/QQ.app') {
  const info = await lstat(privateRoot);
  if (await realpath(privateRoot) !== privateRoot || !info.isDirectory() ||
      info.uid !== process.getuid() || (info.mode & 0o077)) throw new QQRuntimeError('RESOURCE_INVALID');
  const lock = await readFile(join(root, 'resources.lock.json'));
  const manifest = JSON.parse(lock);
  const cache = join(privateRoot, 'resources');
  await mkdir(cache, { recursive: true, mode: 0o700 });
  if (await realpath(cache) !== cache) throw new QQRuntimeError('RESOURCE_INVALID');
  const directory = join(cache, createHash('sha256').update(lock).digest('hex'));
  const config = {
    privateRoot, resourceRoot: join(directory, 'resources'), manifestPath: join(directory, 'manifest.json'),
    dataRoot: join(privateRoot, 'data'), controlRoot: join(privateRoot, 'control'), canaryPath: join(privateRoot, 'barrier-canary'),
  };
  // Only a completely matched and verified closure becomes visible to login.
  let existing;
  try { existing = await lstat(directory); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!existing) {
    if (await realpath(application) !== application) throw new QQRuntimeError('RESOURCE_INVALID');
    const staging = await mkdtemp(join(cache, '.qq-'));
    try {
      const resources = join(staging, 'resources');
      await mkdir(resources, { mode: 0o700 });
      for (const entry of manifest.entries) {
        const destination = join(resources, entry.path);
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
        const original = originals.get(entry.path);
        if (!original && !/^QQRuntime[.]app\/Contents\/(Frameworks|Resources)\//.test(entry.path))
          throw new QQRuntimeError('RESOURCE_INVALID');
        const source = original ? join(root, original) : join(application, entry.path.slice('QQRuntime.app/'.length));
        if (entry.symlink) {
          if (await readlink(source) !== entry.symlink) throw new QQRuntimeError('RESOURCE_INVALID');
          await symlink(entry.symlink, destination);
        } else {
          if (await realpath(source) !== source) throw new QQRuntimeError('RESOURCE_INVALID');
          await copyFile(source, destination);
          const executable = entry.path === manifest.roles.bootstrap || ((await lstat(source)).mode & 0o100) !== 0;
          await chmod(destination, executable ? 0o700 : 0o600);
        }
      }
      await qualifyQQResources({ root: resources, manifest });
      await writeFile(join(staging, 'manifest.json'), lock, { mode: 0o600, flag: 'wx' });
      await rename(staging, directory);
    } finally { await rm(staging, { recursive: true, force: true }); }
  } else if (!existing.isDirectory() || await realpath(directory) !== directory ||
             !(await readFile(config.manifestPath)).equals(lock)) {
    throw new QQRuntimeError('RESOURCE_INVALID');
  }
  for (const path of [config.dataRoot, config.controlRoot]) await mkdir(path, { recursive: true, mode: 0o700 });
  try { await writeFile(config.canaryPath, 'momo-private-barrier-check\n', { mode: 0o600, flag: 'wx' }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  return config;
}
