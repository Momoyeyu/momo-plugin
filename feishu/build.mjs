import { build } from 'esbuild';
import { readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { join } from 'node:path';

const root = import.meta.dirname;
const read = path => readFileSync(join(root, path), 'utf8');
const lock = JSON.parse(read('package-lock.json')).packages;
const sdk = 'node_modules/@larksuiteoapi/node-sdk';
const version = lock[sdk].version;
const source = read(sdk + '/es/index.js');

const result = await build({
  absWorkingDir: root, entryPoints: ['src/entry.mjs'], outfile: 'dist/entry.mjs',
  bundle: true, write: false, metafile: true, format: 'esm', platform: 'node',
  mainFields: ['module', 'main'], target: 'node24', minify: true, legalComments: 'eof',
  banner: { js: "import { createRequire as __makeRequire } from 'node:module';const require=__makeRequire(import.meta.url);" },
  define: {
    'process.env.WS_NO_BUFFER_UTIL': '"1"',
    'process.env.WS_NO_UTF_8_VALIDATE': '"1"',
  },
  plugins: [{
    name: 'pin-sdk-version',
    setup(builder) {
      // The optional debug peer must not resolve from the player's computer.
      builder.onResolve({ filter: /^supports-color$/ }, () => ({ path: 'disabled', namespace: 'no-color' }));
      builder.onLoad({ filter: /.*/, namespace: 'no-color' }, () => ({ contents: 'module.exports = false' }));
      // The SDK's __dirname-based lookup is invalid in a single-file ESM
      // bundle and would search for unrelated package.json files above it.
      builder.onLoad({ filter: /[\\/]@larksuiteoapi[\\/]node-sdk[\\/]es[\\/]index\.js$/ }, () => {
        const contents = source.replace(/function getSdkVersion\(\) \{[\s\S]+?\n\}/,
          'function getSdkVersion() { return ' + JSON.stringify(version) + '; }');
        if (contents === source) throw new Error('Review SDK version lookup before bundling');
        return { contents, loader: 'js' };
      });
    },
  }],
});
const output = result.metafile.outputs['dist/entry.mjs'];
if (!output.inputs[sdk + '/es/index.js'] || output.imports.some(dep => !isBuiltin(dep.path))) {
  throw new Error('Review SDK bundle and non-builtin runtime dependencies');
}

function notice(directory) {
  const { version, license, resolved } = lock[directory];
  const name = directory.split('node_modules/').at(-1);
  const file = readdirSync(join(root, directory)).find(name => /^licen[cs]e(\.txt|\.md)?$/i.test(name));
  // agent-base and https-proxy-agent ship the MIT text inside their README.
  const terms = file ? read(directory + '/' + file) :
    read(directory + '/README.md').match(/\(The MIT License\)[\s\S]+?THE SOFTWARE\./)?.[0];
  if (!license || !terms || !resolved) throw new Error('Review license of ' + name);
  return [name + '@' + version + ' (' + license + ')', resolved, terms.trim()].join('\n');
}
const packages = new Set(Object.keys(output.inputs)
  .map(file => file.match(/^(node_modules\/(?:@[^/]+\/)?[^/]+)/)?.[1]).filter(Boolean));
const helpers = source.match(/Copyright \(c\) Microsoft Corporation\.[\s\S]+?PERFORMANCE OF THIS SOFTWARE\./)?.[0];
if (!helpers) throw new Error('Review bundled SDK helper notice');
const notices = [
  'Third-party notices for momo-feishu',
  'The bundled Lark SDK reads its version from the build lockfile.',
  helpers, ...[...packages].sort().map(notice),
].join('\n\n').replaceAll('\r\n', '\n') + '\n';
mkdirSync(join(root, 'dist'), { recursive: true });
writeFileSync(join(root, 'dist/entry.mjs'), result.outputFiles[0].contents);
writeFileSync(join(root, 'dist/THIRD_PARTY_NOTICES.txt'), notices);
console.log(`Bundled Feishu SDK ${version}, ${packages.size} packages, ${output.bytes} bytes`);
