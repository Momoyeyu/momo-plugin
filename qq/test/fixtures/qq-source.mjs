import { copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

// Exercise the installed module's real relative lookup of resources.lock.json
// beside a synthetic inventory. Never change the repository's signed inputs.
export async function stageQQSource(root) {
  const src = join(root, 'src');
  await mkdir(src, { recursive: true, mode: 0o700 });
  for (const name of ['local-qq.mjs','qq-resources.mjs','qq-invocation.mjs','qq-runtime.mjs','qq-operations.mjs']) {
    await copyFile(new URL('../../src/' + name, import.meta.url), join(src, name));
  }
  return src;
}
