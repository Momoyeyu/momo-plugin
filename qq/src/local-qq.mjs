import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { qualifyQQResources, validateResourceManifest, visitResources } from './qq-resources.mjs';
import { QQRuntimeError } from './qq-runtime.mjs';
import { privateDirectory, privateFile } from './qq-invocation.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const originals = new Map([
  ['QQRuntime.app/Contents/Info.plist', 'native/macos/Info.plist'],
  ['QQRuntime.app/Contents/MacOS/MomoQQRuntime', 'native/build/MomoQQRuntime'],
  ['control/worker.cjs', 'src/qq-native-worker.cjs'],
  ['control/isolation.sb', 'native/macos/isolation.sb'],
  ['control/metadata.json', 'native/macos/metadata.json'],
]);

const vendorPath = /^QQRuntime[.]app\/Contents\/(Frameworks|Resources)\//;

async function matchingVendorCaches(cache, directory, expected) {
  const vendorEntries = expected.entries.filter(entry => vendorPath.test(entry.path));
  const matches = [];
  for (const item of await readdir(cache, { withFileTypes: true })) {
    const candidate = join(cache, item.name);
    if (candidate === directory || !item.isDirectory() || !/^[a-f0-9]{64}$/.test(item.name)) continue;
    try {
      const file = join(candidate, 'manifest.json');
      const info = await lstat(file);
      if (!info.isFile() || info.size > 1024 * 1024 || await realpath(file) !== file) continue;
      const bytes = await readFile(file);
      if (createHash('sha256').update(bytes).digest('hex') !== item.name) continue;
      const manifest = JSON.parse(bytes);
      if (manifest.qq?.version !== expected.qq.version || manifest.qq?.buildVersion !== expected.qq.buildVersion) continue;
      const inventory = new Map(manifest.entries.map(entry => [entry.path, entry]));
      if (vendorEntries.every(entry => {
        const previous = inventory.get(entry.path);
        return previous && previous.sha256 === entry.sha256 && previous.symlink === entry.symlink;
      })) matches.push({ directory:candidate, manifest, vendor:join(candidate, 'resources/QQRuntime.app') });
    } catch { /* An unusable cache entry is not a source for the new package. */ }
  }
  return matches;
}

// The host retires the previous worker before binding this package. Reclaim
// only intact, redundant copies of this exact native closure, and only after
// the replacement has passed qualification. Never touch account data.
async function retireCopies(candidates, expected) {
  const paths = new Set(expected.entries.map(entry => entry.path));
  for (const {directory, manifest} of candidates) {
    try {
      if (manifest.entries.length !== paths.size || manifest.entries.some(entry => !paths.has(entry.path))) continue;
      const owned = await lstat(directory);
      if (!owned.isDirectory() || owned.uid !== process.getuid() || (owned.mode & 0o077) ||
          await realpath(directory) !== directory) continue;
      const contents = await readdir(directory);
      if (contents.length !== 2 || !contents.includes('manifest.json') || !contents.includes('resources')) continue;
      await qualifyQQResources({root:join(directory,'resources'),manifest});
      const current = await lstat(directory);
      if (owned.ino !== current.ino || owned.dev !== current.dev || owned.ctimeMs !== current.ctimeMs) continue;
      await rm(directory, {recursive:true});
    } catch { /* A changed or unrecognized cache stays available for inspection. */ }
  }
}

async function stageResources(cache, destination, manifest, lock, vendor) {
  if (await realpath(vendor) !== vendor) throw new QQRuntimeError('RESOURCE_INVALID');
  const staging = await mkdtemp(join(cache, '.qq-'));
  try {
    const resources = join(staging, 'resources');
    await mkdir(resources, { mode: 0o700 });
    // Create real directories before placing any link. No path in a fresh
    // staging area may be written through a symlink from the same inventory.
    const parents = new Set(manifest.entries.map(entry => dirname(entry.path)));
    await visitResources([...parents], parent =>
      mkdir(join(resources, parent), { recursive: true, mode: 0o700 }));
    await visitResources(manifest.entries, async entry => {
      const target = join(resources, entry.path);
      const original = originals.get(entry.path);
      if (!original && !vendorPath.test(entry.path)) throw new QQRuntimeError('RESOURCE_INVALID');
      const source = original ? join(root, original) : join(vendor, entry.path.slice('QQRuntime.app/'.length));
      if (entry.symlink) {
        if (await readlink(source) !== entry.symlink) throw new QQRuntimeError('RESOURCE_INVALID');
        await symlink(entry.symlink, target);
        return;
      }
      if (await realpath(source) !== source) throw new QQRuntimeError('RESOURCE_INVALID');
      const info = await lstat(source);
      if (!info.isFile()) throw new QQRuntimeError('RESOURCE_INVALID');
      // APFS can clone the immutable bytes into an independent inode.
      await copyFile(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      const executable = entry.path === manifest.roles.bootstrap || (info.mode & 0o100) !== 0;
      await chmod(target, executable ? 0o700 : 0o600);
    });
    await qualifyQQResources({ root: resources, manifest });
    await writeFile(join(staging, 'manifest.json'), lock, { mode: 0o600, flag: 'wx' });
    await rename(staging, destination);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function localQQConfig(privateRoot, application = '/Applications/QQ.app') {
  await privateDirectory(privateRoot);
  const lock = await readFile(join(root, 'resources.lock.json'));
  const cache = join(privateRoot, 'resources');
  await mkdir(cache, { recursive: true, mode: 0o700 });
  await privateDirectory(cache);
  const directory = join(cache, createHash('sha256').update(lock).digest('hex'));
  const config = {
    privateRoot, resourceRoot: join(directory, 'resources'), manifestPath: join(directory, 'manifest.json'),
    dataRoot: join(privateRoot, 'data'), controlRoot: join(privateRoot, 'control'), canaryPath: join(privateRoot, 'barrier-canary'),
  };
  // Only a completely matched and verified closure becomes visible to login.
  let existing;
  try { existing = await lstat(directory); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!existing) {
    // Validate all paths before creating anything from a new manifest.
    const manifest = JSON.parse(lock);
    validateResourceManifest(manifest);
    const candidates = await matchingVendorCaches(cache, directory, manifest);
    const sources = [...candidates.map(item => item.vendor), application];
    for (const [index, source] of sources.entries()) {
      try {
        await stageResources(cache, directory, manifest, lock, source);
        break;
      } catch (error) {
        if (index === sources.length - 1) throw error;
      }
    }
    await retireCopies(candidates, manifest);
  } else {
    await privateDirectory(directory);
    const saved = await privateFile(config.manifestPath, lock.length);
    if (!saved.equals(lock)) throw new QQRuntimeError('RESOURCE_INVALID');
  }
  for (const path of [config.dataRoot, config.controlRoot]) await mkdir(path, { recursive: true, mode: 0o700 });
  try { await writeFile(config.canaryPath, 'momo-private-barrier-check\n', { mode: 0o600, flag: 'wx' }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  return config;
}
