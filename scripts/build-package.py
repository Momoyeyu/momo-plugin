"""Build a signed, deterministic .momomod from explicitly selected release inputs."""
import argparse
import base64
import hashlib
import io
import json
from pathlib import Path
import runpy
import zipfile

ROOT = Path(__file__).resolve().parents[1]
INTEGRATIONS = json.loads((ROOT/'scripts/integrations.json').read_bytes())
VERSIONS = {key: spec['version'] for key, spec in INTEGRATIONS.items()}
NOTICES = ('LICENSE.md', 'THIRD_PARTY_NOTICES.md', 'licenses/legacy-MIT.txt')
QQ_FILES = [
    'src/entry.mjs', 'src/local-qq.mjs', 'src/channels.mjs', 'src/qq-invocation.mjs',
    'src/qq-operations.mjs', 'src/qq-resources.mjs', 'src/qq-runtime.mjs',
    'src/qq-native-worker.cjs', 'src/qq-voice.mjs', 'src/settings-tools.mjs', 'resources.lock.json',
    'native/build/MomoQQRuntime', 'native/macos/Info.plist', 'native/macos/metadata.json',
    'native/macos/isolation.sb', 'licenses/SILK-LICENSE.txt', 'licenses/Skype-SILK.txt',
    'node_modules/silk-wasm/lib/index.cjs', 'node_modules/silk-wasm/lib/silk.wasm',
    'node_modules/silk-wasm/package.json', 'node_modules/silk-wasm/LICENSE',
]
MC_FILES = ['src/minecraft-adapter.mjs', 'src/minecraft-skills.mjs', 'src/minecraft-skills.json']


def write_zip(files):
    data = io.BytesIO()
    with zipfile.ZipFile(data, 'w') as archive:
        for path, raw in sorted(files.items()):
            entry = zipfile.ZipInfo(path)
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, raw, compress_type=zipfile.ZIP_DEFLATED)
    return data.getvalue()


def thin_jar(artifact):
    proof = json.loads(artifact.with_suffix('.provenance.json').read_bytes())
    build = runpy.run_path(str(ROOT/'scripts/build-minecraft-component.py'))
    if proof != build['provenance'](artifact, proof['sourceRevision']):
        raise ValueError('Minecraft build provenance mismatch')
    with zipfile.ZipFile(artifact) as archive:
        keep = {}
        for name in archive.namelist():
            if name.endswith('/') or name.startswith('META-INF/jars/'):
                continue
            keep[name] = archive.read(name)
        metadata = json.loads(keep['fabric.mod.json'])
        del metadata['jars']
        keep['fabric.mod.json'] = json.dumps(metadata, indent=2).encode()
        keep['META-INF/licenses/baritone-source.txt'] = (
            'External Fabric dependency, installed separately.\n'
            + json.dumps(build['dependency_lock'](), indent=2)
        ).encode()
        return write_zip(keep)


def release_inputs(kind, artifact=None):
    """Prepare the exact inventory for review without a signing key."""
    if kind not in INTEGRATIONS:
        raise ValueError('Unknown official Mod')
    spec = INTEGRATIONS[kind]
    root = ROOT / kind
    family = spec['capability']
    files = {name: (ROOT/name).read_bytes() for name in NOTICES}
    manifest = dict(formatVersion=1, id='momo.' + kind, name=spec['name'], kind='integration',
                    version=spec['version'], momoApi='^1.0.0', platforms=spec['platforms'],
                    entrypoints={platform: spec['entry'] for platform in spec['platforms']},
                    capabilities=[family])
    if family in ('qq', 'im'):
        package = json.loads((root/'package.json').read_bytes())
        im = json.loads((root/'im.json').read_bytes())
        if (im.get('version') != 1 or type(im['version']) is not int
                or im.get('provider') != kind or im.get('modId') != manifest['id']
                or im.get('pluginId') != package['name'] or package['version'] != spec['version']
                or im.get('kind') != ('personal' if family == 'qq' else 'bot')):
            raise ValueError('IM identity does not match the release registration')
        manifest.update(im=im, momoApi='^1.1.0')
    if family == 'im':
        # Standalone text integrations bundle their own dependencies. Never
        # include the working tree, local credentials or development servers.
        files[spec['entry']] = (root/'dist/entry.mjs').read_bytes()
        files[f'licenses/{kind}.txt'] = (root/'dist/THIRD_PARTY_NOTICES.txt').read_bytes()
    elif family == 'qq':
        files.update({path: (root/path).read_bytes() for path in QQ_FILES})
        files['im.json'] = (root/'im.json').read_bytes()
        files['im-sdk/index.mjs'] = (ROOT/'im-sdk/index.mjs').read_bytes()
        entry = files[spec['entry']]
        if entry.count(b"'../../im-sdk/index.mjs'") != 1:
            raise ValueError('Review QQ IM SDK location')
        files[spec['entry']] = entry.replace(b"'../../im-sdk/index.mjs'", b"'../im-sdk/index.mjs'")
        lock = json.loads(files['resources.lock.json'])
        originals = {lock['roles']['bootstrap']: 'native/build/MomoQQRuntime',
                     lock['roles']['worker']: 'src/qq-native-worker.cjs'}
        for row in lock['entries']:
            if row['path'] in originals:
                row['sha256'] = hashlib.sha256(files[originals[row['path']]]).hexdigest()
        files['resources.lock.json'] = json.dumps(lock, sort_keys=True).encode()
    elif family == 'minecraft':
        files.update({path: (root/path).read_bytes() for path in MC_FILES})
        # Keep the existing managed path. Fabric reads its version from fabric.mod.json.
        # Changing the filename would load two copies on upgrades from momo 1.0.0.
        files['resources/minecraft/momo-fabric-companion-0.1.0.jar'] = thin_jar(artifact)
        files['resources/minecraft/dependency.json'] = (ROOT/'scripts/minecraft-resources.json').read_bytes()
    else:
        raise ValueError('Unsupported integration family')
    manifest['files'] = {name: hashlib.sha256(raw).hexdigest() for name, raw in files.items()}
    settings = root / 'settings-tools.json'
    if settings.is_file():
        if family == 'im':
            raise ValueError('Text bots cannot contribute settings tools')
        manifest['momoApi'] = '^1.1.0'
        manifest['settingsTools'] = json.loads(settings.read_bytes())
    return manifest, files


def build(kind, key, artifact=None):
    manifest, files = release_inputs(kind, artifact)
    canonical = json.dumps(manifest, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()
    manifest['signature'] = base64.b64encode(key.sign(canonical)).decode()
    files['manifest.json'] = json.dumps(manifest, sort_keys=True, indent=2).encode()
    return write_zip(files)


if __name__ == '__main__':
    from cryptography.hazmat.primitives.serialization import load_pem_private_key

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('kind', choices=INTEGRATIONS)
    parser.add_argument('--key', type=Path, required=True)
    parser.add_argument('--artifact', type=Path)
    parser.add_argument('--output', type=Path, default=ROOT/'dist')
    args = parser.parse_args()
    if args.kind == 'minecraft' and not args.artifact:
        parser.error('Minecraft requires the built Fabric JAR and its adjacent provenance receipt')
    key = load_pem_private_key(args.key.read_bytes(), None)
    payload = build(args.kind, key, args.artifact)
    args.output.mkdir(parents=True,exist_ok=True)
    target = args.output / f'momo.{args.kind}-{VERSIONS[args.kind]}.momomod'
    target.write_bytes(payload)
    print(target.name, len(payload), hashlib.sha256(payload).hexdigest())
