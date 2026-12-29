#!/usr/bin/env python3
"""Build the pinned original mod; generated artifacts never enter source control."""
import argparse
from pathlib import Path
import hashlib
import json
import shutil
import subprocess
import sys
import zipfile

ROOT = Path(__file__).resolve().parents[1]
FABRIC = ROOT / 'minecraft/minecraft-fabric'
RESOURCES = FABRIC / 'src/main/resources'
COMPANION = json.loads((RESOURCES / 'fabric.mod.json').read_bytes())
COMPANION_JAR = f"momo-fabric-companion-{COMPANION['version']}.jar"


def verify_notices(archive):
    entries = set(archive.namelist())
    for base, files in (
        (ROOT, ('LICENSE.md', 'THIRD_PARTY_NOTICES.md', 'licenses/legacy-MIT.txt')),
        (RESOURCES, ('META-INF/licenses/baritone-LGPL-3.0.txt', 'META-INF/licenses/baritone-GPL-3.0.txt')),
    ):
        for name in files:
            if name not in entries or archive.read(name) != (base / name).read_bytes():
                raise ValueError(f'Missing or stale Fabric notice: {name}')


def dependency_lock():
    return json.loads((ROOT / 'scripts/minecraft-resources.json').read_bytes())['baritone']


def validate_distribution(artifact, *, lock=None):
    """Developer world setup must never become an installed game capability."""
    with zipfile.ZipFile(artifact) as archive:
        names = archive.namelist()
        if len(names) != len(set(names)):
            raise ValueError('Duplicate Fabric archive entry')
        for name in names:
            if name.startswith(('dev/momo/fixture/', 'dev/momo/qa/')) or 'acceptance-fixture' in name.lower():
                raise ValueError('Development fixture content cannot enter the companion distribution')
        metadata=json.loads(archive.read('fabric.mod.json'))
        if (metadata != COMPANION or metadata.get('id') != 'momo_companion'
                or metadata.get('license') != 'LicenseRef-momo-Personal-Use-1.0'
                or metadata.get('entrypoints', {}).get('client') != ['dev.momo.CompanionClient']):
            raise ValueError('Expected the production companion mod')
        verify_notices(archive)
        policy = archive.read('momo/turn-pose-v1.txt')
        if hashlib.sha256(policy).hexdigest() != 'd5d29132aeea55e8446464e73eb95f595791d8502c91a9cd5d5142a25cc0ee5b':
            raise ValueError('Invalid turn policy digest')
        steps = archive.read('momo/stride-q1.txt')
        if hashlib.sha256(steps).hexdigest() != '956bd0e3d81cf4a75ac122b24e188d2ef0a994c09133aa0cfa81f29d67e2a268':
            raise ValueError('Invalid stride policy digest')
        skills = json.loads(archive.read('momo-skills.json'))
        if 'lookAt' not in skills or skills != json.loads((ROOT / 'minecraft/src/minecraft-skills.json').read_bytes()):
            raise ValueError('Companion and adapter skill definitions differ')
        lock=lock or dependency_lock()
        nested='META-INF/jars/'+lock['file']
        if metadata.get('jars')!=[{'file':nested}]:raise ValueError('Unpinned nested dependency')
        try:
            if archive.getinfo(nested).file_size>lock['maxBytes']:raise ValueError('Oversized nested dependency')
            if hashlib.sha256(archive.read(nested)).hexdigest()!=lock['sha256']:raise ValueError('Nested dependency checksum mismatch')
            if json.loads(archive.read('META-INF/momo/minecraft-resources.json'))!={'baritone':lock}:raise ValueError('Embedded dependency lock mismatch')
            notice=archive.read('META-INF/licenses/baritone-source.txt').decode()
            if lock['source'] not in notice or lock['release'] not in notice:raise ValueError('Incomplete upstream notice')
        except KeyError as error:raise ValueError('Missing pinned dependency or upstream notice') from error

def provenance(artifact, source_revision, *, lock=None):
    lock=lock or dependency_lock()
    validate_distribution(artifact,lock=lock)
    return {'format':'momo-minecraft-component','version':1,'artifact':Path(artifact).name,
            'sha256':hashlib.sha256(Path(artifact).read_bytes()).hexdigest(),
            'sourceRevision':source_revision,'minecraft':lock['minecraft'],'dependency':lock}

def stage_distribution(artifact, destination, source_revision, *, lock=None):
    """Stage only a build whose receipt matches these exact bytes and source."""
    artifact=Path(artifact);proof=artifact.with_suffix('.provenance.json')
    expected=provenance(artifact,source_revision,lock=lock)
    if not proof.is_file() or json.loads(proof.read_text())!=expected:raise ValueError('Minecraft build provenance mismatch')
    destination=Path(destination);destination.mkdir(parents=True,exist_ok=True)
    shutil.copy2(artifact,destination/artifact.name)
    shutil.copy2(proof,destination/proof.name)
    return expected

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--gradle',type=Path,required=True,help='Qualified Gradle 8.10.2 executable')
    parser.add_argument('--cache',type=Path,required=True,help='Isolated build cache')
    args = parser.parse_args()
    gradle = str(args.gradle.resolve(strict=True))
    version = subprocess.run([gradle,'--version'],capture_output=True,text=True,check=True).stdout
    if 'Gradle 8.10.2' not in version: raise SystemExit('Expected Gradle 8.10.2')
    subprocess.run([sys.executable,str(ROOT/'scripts/prepare-minecraft-runtime.py'),'--offline'],check=True)
    cwd = FABRIC
    subprocess.run([gradle,'--no-daemon','--gradle-user-home',str(args.cache.resolve()),'build'],cwd=cwd,check=True)
    artifact = cwd / 'build/libs' / COMPANION_JAR
    revision=subprocess.check_output(['git','-C',str(ROOT),'rev-parse','HEAD'],text=True).strip()
    record=provenance(artifact,revision)
    artifact.with_suffix('.provenance.json').write_text(json.dumps(record,indent=2)+'\n')
    print(json.dumps({**record,'artifact':str(artifact)}))
if __name__ == '__main__': main()
