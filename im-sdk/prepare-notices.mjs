// Keep one authoring copy at the repository root. npm includes these generated
// files in the tarball, where ../ is no longer the plugin source directory.
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const files = ['LICENSE.md', 'THIRD_PARTY_NOTICES.md', 'licenses/legacy-MIT.txt'];
const root = new URL('./', import.meta.url);
await mkdir(new URL('licenses/', root), { recursive: true });
for (const file of files) {
  const data = await readFile(new URL('../' + file, root));
  const output = new URL(file, root);
  try { await writeFile(output, data, { flag: 'wx' }); }
  catch (error) {
    if (error.code !== 'EEXIST' || !data.equals(await readFile(output))) {
      throw new Error('Review stale SDK notice ' + file, { cause: error });
    }
  }
}
