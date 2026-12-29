"""Check the inventory before signing. No provider, private key or game is needed."""
import hashlib
import io
import json
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest.mock import patch
import zipfile


ROOT = Path(__file__).resolve().parents[1]
FABRIC = ROOT / "minecraft/minecraft-fabric/src/main/resources"
COMPONENT = runpy.run_path(str(ROOT / "scripts/build-minecraft-component.py"))
PACKAGE = runpy.run_path(str(ROOT / "scripts/build-package.py"))
NOTICES = ("LICENSE.md", "THIRD_PARTY_NOTICES.md", "licenses/legacy-MIT.txt")
BARITONE = ("META-INF/licenses/baritone-LGPL-3.0.txt", "META-INF/licenses/baritone-GPL-3.0.txt")
MANAGED_JAR = "resources/minecraft/momo-fabric-companion-0.1.0.jar"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def fixture():
    # A small inert dependency exercises the same inventory checks offline.
    lock = COMPONENT["dependency_lock"]()
    dependency = b"local fixture"
    lock["sha256"] = digest(dependency)
    files = {name: (ROOT / name).read_bytes() for name in NOTICES}
    for name in (*BARITONE, "META-INF/licenses/baritone-source.txt", "fabric.mod.json",
                 "momo/turn-pose-v1.txt", "momo/stride-q1.txt"):
        files[name] = (FABRIC / name).read_bytes()
    files["momo-skills.json"] = (ROOT / "minecraft/src/minecraft-skills.json").read_bytes()
    files["META-INF/jars/" + lock["file"]] = dependency
    files["META-INF/momo/minecraft-resources.json"] = json.dumps({"baritone": lock}).encode()
    return files, lock


class ReleaseInputs(unittest.TestCase):
    def check_inventory(self, kind, manifest, files):
        self.assertNotIn("signature", manifest)
        self.assertEqual(manifest["id"], "momo." + kind)
        platforms = ["darwin-arm64", "win32-x64"] if kind == "feishu" else ["darwin-arm64"]
        self.assertEqual(manifest["platforms"], platforms)
        self.assertEqual(set(manifest["entrypoints"]), set(platforms))
        self.assertEqual(manifest["files"], {k: digest(v) for k, v in files.items()})
        self.assertIn(manifest["entrypoints"]["darwin-arm64"], files)
        for name in NOTICES:
            self.assertEqual(files[name], (ROOT / name).read_bytes())
        self.assertIn(b"momo Personal Use License 1.0", files["LICENSE.md"])
        self.assertEqual(digest(files["licenses/legacy-MIT.txt"]),
                         "34c0d53131f7a969d8c2aea0f3afa0aa8d859931154acd23ac65f62008e34572")

    def test_qq_keeps_dependency_licenses_and_settings(self):
        read = Path.read_bytes

        def inputs(path):
            if path.is_relative_to(ROOT / "qq/node_modules") or path.name == "MomoQQRuntime":
                return b"local fixture"
            return read(path)

        with patch.object(Path, "read_bytes", inputs):
            manifest, files = PACKAGE["release_inputs"]("qq")
        self.check_inventory("qq", manifest, files)
        package = json.loads((ROOT / "qq/package.json").read_bytes())
        lock = json.loads((ROOT / "qq/package-lock.json").read_bytes())
        self.assertEqual(manifest["version"], package["version"])
        self.assertEqual(lock["packages"][""]["version"], package["version"])
        self.assertEqual(lock["packages"]["node_modules/silk-wasm"]["license"], "MIT")
        self.assertIn("node_modules/silk-wasm/LICENSE", files)
        for name in ("licenses/Skype-SILK.txt", "licenses/SILK-LICENSE.txt"):
            self.assertEqual(files[name], read(ROOT / "qq" / name))
        self.assertEqual(manifest["settingsTools"], json.loads(read(ROOT / "qq/settings-tools.json")))
        self.assertEqual(manifest["im"], json.loads(files["im.json"]))
        self.assertEqual(files["im-sdk/index.mjs"], read(ROOT / "im-sdk/index.mjs"))
        self.assertIn(b"'../im-sdk/index.mjs'", files["src/entry.mjs"])
        self.assertNotIn(b"'../../im-sdk/", files["src/entry.mjs"])

    def test_text_bot_inventory_includes_only_bundle_terms_and_descriptor(self):
        read = Path.read_bytes
        root = ROOT / "feishu"
        dist = {root / "dist/entry.mjs": b"example", root / "dist/THIRD_PARTY_NOTICES.txt": b"terms"}

        def inputs(path):
            return dist[path] if path in dist else read(path)

        with patch.object(Path, "read_bytes", inputs):
            manifest, files = PACKAGE["release_inputs"]("feishu")
            dist[root / "im.json"] = read(ROOT / "qq/im.json")
            with self.assertRaisesRegex(ValueError, "IM identity"):
                PACKAGE["release_inputs"]("feishu")
        self.check_inventory("feishu", manifest, files)
        self.assertEqual(set(files), {*NOTICES, "src/entry.mjs", "licenses/feishu.txt"})
        self.assertEqual(files["licenses/feishu.txt"], b"terms")
        self.assertEqual(manifest["im"], json.loads(read(root / "im.json")))
        self.assertEqual(manifest["capabilities"], ["im"])
        self.assertEqual(manifest["momoApi"], "^1.1.0")
        self.assertNotIn("settingsTools", manifest)

    def test_fabric_notices_remain_after_dependency_extraction(self):
        files, lock = fixture()
        with tempfile.TemporaryDirectory() as directory:
            jar = Path(directory) / COMPONENT["COMPANION_JAR"]
            jar.write_bytes(PACKAGE["write_zip"](files))
            receipt = COMPONENT["provenance"](jar, "fixture", lock=lock)
            jar.with_suffix(".provenance.json").write_text(json.dumps(receipt))
            original = Path.read_bytes

            def inputs(path):
                if path == ROOT / "scripts/minecraft-resources.json":
                    return files["META-INF/momo/minecraft-resources.json"]
                return original(path)

            with patch.object(Path, "read_bytes", inputs):
                manifest, payload = PACKAGE["release_inputs"]("minecraft", jar)
        self.check_inventory("minecraft", manifest, payload)
        self.assertEqual([name for name in payload if name.endswith(".jar")], [MANAGED_JAR])
        with zipfile.ZipFile(io.BytesIO(payload[MANAGED_JAR])) as archive:
            metadata = json.loads(archive.read("fabric.mod.json"))
            self.assertEqual(metadata["license"], "LicenseRef-momo-Personal-Use-1.0")
            self.assertEqual(metadata["depends"]["baritone"], lock["version"])
            self.assertNotIn("jars", metadata)
            self.assertFalse(any(name.endswith(".jar") for name in archive.namelist()))
            for name in (*NOTICES, *BARITONE):
                self.assertEqual(archive.read(name), files[name])
            notice = archive.read("META-INF/licenses/baritone-source.txt").decode()
            self.assertIn(lock["source"], notice)
            self.assertIn(lock["release"], notice)

    def test_missing_or_stale_notices_stop_the_build(self):
        files, lock = fixture()
        for name in (*NOTICES, *BARITONE):
            for missing in (True, False):
                with self.subTest(name=name, missing=missing):
                    candidate = files.copy()
                    if missing:
                        del candidate[name]
                    else:
                        candidate[name] = b"unrelated terms"
                    with self.assertRaisesRegex(ValueError, "Fabric notice"):
                        COMPONENT["validate_distribution"](io.BytesIO(PACKAGE["write_zip"](candidate)), lock=lock)

    def test_stale_fabric_identity_or_license_stops_the_build(self):
        files, lock = fixture()
        for changed in ({"version": "0.2.2"}, {"license": "MIT"}, {"license": None}):
            with self.subTest(changed=changed):
                meta = {**COMPONENT["COMPANION"], **changed}
                if meta["license"] is None:
                    del meta["license"]
                files["fabric.mod.json"] = json.dumps(meta).encode()
                with self.assertRaisesRegex(ValueError, "production companion"):
                    COMPONENT["validate_distribution"](io.BytesIO(PACKAGE["write_zip"](files)), lock=lock)
