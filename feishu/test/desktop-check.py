"""Opt-in test of a signed Feishu build, the real game workers and a local peer."""

import argparse
import base64
import io
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("game", type=Path, help="momo checkout with a built Pi harness and plugin-host dependencies")
    app = parser.parse_args().game.resolve() / "app"
    backend = app / "backend"
    entry = app / "plugin-host/src/index.mjs"
    harness = app / "harness/dist/cli.mjs"
    node = shutil.which("node")
    if not node:
        parser.error("Node 24 is required")
    for path in (entry, harness, backend / "tests/conftest.py", HERE.parent / "dist/entry.mjs"):
        if not path.is_file():
            parser.error(f"Missing {path}. See the Feishu build instructions.")
    with tempfile.TemporaryDirectory(prefix="momo-feishu-") as folder:
        # Load the backend's isolated-data and local-model fixtures without writing to either checkout.
        env = {
            "PATH": os.environ["PATH"], "HOME": folder, "USERPROFILE": folder,
            "TMPDIR": folder, "TEMP": folder, "TMP": folder, "NO_PROXY": "*",
            "MOMO_NODE": node, "MOMO_PLUGIN_HOST": str(HERE / "desktop-peer.mjs"),
            "MOMO_HARNESS_ENTRY": str(harness), "TEST_HOST": str(entry),
            "TEST_REPORT": str(Path(folder) / "peer.ndjson"),
            "PYTHONPATH": os.pathsep.join(map(str, (backend, backend / "tests"))),
            "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1", "PYTHONNOUSERSITE": "1",
        }
        for key in ("SystemRoot", "SYSTEMROOT"):
            if key in os.environ:
                env[key] = os.environ[key]
        return subprocess.run(
            [sys.executable, "-B", "-m", "pytest", "-q", "-p", "conftest", "-p", "no:cacheprovider",
             "--tb=short", str(HERE / "desktop-check.py")], cwd=folder, env=env, timeout=75,
        ).returncode


def records(kind):
    log = Path(os.environ["TEST_REPORT"])
    if not log.exists():
        return []
    rows = [json.loads(row) for row in log.read_bytes().split(b"\n")[:-1]]
    assert not any(row["kind"] == "failed" for row in rows)
    return [row["value"] for row in rows if row["kind"] == kind]


def until(condition):
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        if condition():
            return
        time.sleep(.025)
    raise AssertionError(f"Timed out with {len(records('ack'))} ACKs and {len(records('sent'))} replies")


def test_desktop_im_loopback(monkeypatch, tmp_path):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from fastapi.testclient import TestClient
    from app.core import db, state
    from app.main import app
    from app.services import activity_lifecycle, channel_processing, intro, llm, mod_bundle, mods, pi_transport
    from app.services.coordinator import runtime

    assert state.DATA_DIR == tmp_path
    signer = Ed25519PrivateKey.generate()
    public = base64.b64encode(signer.public_key().public_bytes_raw()).decode()
    monkeypatch.setattr(mod_bundle, "PUBLIC_KEY", public)
    monkeypatch.setattr(activity_lifecycle, "_controllers", {})
    monkeypatch.setattr(intro, "restricted", lambda: False)
    requests = []

    def local_model(*args, **kwargs):
        requests.append(1)
        yield {"type": "text", "delta": "<analysis>internal</analysis>接到了。"}

    monkeypatch.setattr(llm, "chat_stream", local_model)
    build = runpy.run_path(str(HERE.parents[1] / "scripts/build-package.py"))["build"]
    package = io.BytesIO(build("feishu", signer))
    accounts = "/api/social/accounts"
    bot = accounts + "/feishu"
    client = TestClient(app)

    def ok(response):
        assert response.status_code == 200, response.status_code
        return response.json()

    def selection():
        return {key: account[key] for key in ("accountId", "policyRevision")}

    runtime.start(channel_processing.process_channel)
    try:
        assert not mods.install(package)["enabled"]
        assert mods.set_enabled("momo.feishu", True)["enabled"]
        assert any(p["id"] == "feishu" for p in ok(client.get(accounts))["providers"])
        runtime.enter("local")
        form = {"policyRevision": 0, "appId": "cli_0000000000000001", "tenantId": "t1",
                "appSecret": "synthetic-offline-test-secret"}
        account = ok(client.post(bot + "/credentials", json=form))
        assert account["hasCredential"] and form["appSecret"] not in str(account)
        account = ok(client.put(bot, json=selection() | {
            "ownerPeerId": "ou_u1", "permissions": {"groups": True},
            "groupAllowlist": [{"peerId": "oc_g1", "memberIds": ["ou_u1"]}],
        }))
        account = ok(client.post(bot + "/connect", json=selection()))
        until(lambda: any(a.get("accountId") == account["accountId"] and a["status"] == "connected"
                          for a in ok(client.get(accounts))["accounts"]))
        Path(os.environ["TEST_REPORT"] + ".ready").touch()
        until(lambda: len(records("ack")) == 5)
        assert records("ack") == [200] * 5
        until(lambda: len(db.query("SELECT 1 FROM inbox WHERE status='completed'")) == 2)
        assert len(db.query("SELECT 1 FROM inbox")) == len(requests) == 2
        sent = records("sent")
        assert sorted((x["id"], x["topic"]) for x in sent) == [("om_dm", False), ("om_m1", True)]
        assert all(x["text"] == "接到了。" for x in sent)
        receipts = ok(client.get(bot + "/records", params={"accountId": account["accountId"]}))["records"]
        assert len(receipts) == 2 and all(r["status"] == "accepted" for r in receipts)
        ok(client.post(bot + "/disconnect", json=selection()))
        until(lambda: records("peerStopped") == [True])
        assert not mods.set_enabled("momo.feishu", False)["enabled"]
        assert not any(p["id"] == "feishu" for p in ok(client.get(accounts))["providers"])
    finally:
        runtime.close()
        client.close()
        pi_transport.shutdown()
        assert runtime.host.process.poll() == 0 and not runtime.worker_thread.is_alive()


if __name__ == "__main__":
    raise SystemExit(main())
