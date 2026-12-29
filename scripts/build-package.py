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
VERSIONS = {'qq': '1.1.19', 'minecraft': '1.0.4'}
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
    if kind not in VERSIONS:
        raise ValueError('Unknown official Mod')
    names = QQ_FILES if kind == 'qq' else MC_FILES
    files = {path: (ROOT/kind/path).read_bytes() for path in names}
    files.update({name: (ROOT/name).read_bytes() for name in NOTICES})
    if kind == 'qq':
        lock = json.loads(files['resources.lock.json'])
        originals = {lock['roles']['bootstrap']: 'native/build/MomoQQRuntime',
                     lock['roles']['worker']: 'src/qq-native-worker.cjs'}
        for row in lock['entries']:
            if row['path'] in originals:
                row['sha256'] = hashlib.sha256(files[originals[row['path']]]).hexdigest()
        files['resources.lock.json'] = json.dumps(lock, sort_keys=True).encode()
        entrypoint = 'src/entry.mjs'
    else:
        # Keep the existing managed path. Fabric reads its version from fabric.mod.json.
        # Changing the filename would load two copies on upgrades from momo 1.0.0.
        files['resources/minecraft/momo-fabric-companion-0.1.0.jar'] = thin_jar(artifact)
        files['resources/minecraft/dependency.json'] = (ROOT/'scripts/minecraft-resources.json').read_bytes()
        entrypoint = 'src/minecraft-adapter.mjs'
    manifest = dict(formatVersion=1, id='momo.' + kind, name={'qq':'QQ','minecraft':'Minecraft'}[kind],
                    kind='integration', version=VERSIONS[kind], momoApi='^1.0.0', platforms=['darwin-arm64'],
                    files={name: hashlib.sha256(raw).hexdigest() for name, raw in files.items()},
                    entrypoints={'darwin-arm64':entrypoint}, capabilities=[kind])
    settings = ROOT / kind / 'settings-tools.json'
    if settings.is_file():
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
    parser.add_argument('kind', choices=['qq','minecraft'])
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
