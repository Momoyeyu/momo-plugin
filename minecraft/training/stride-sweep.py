"""Reproduce the turn speed envelope used when walking around larger bends."""
import argparse
import hashlib
import json
from pathlib import Path

import numpy as np


def observations(path, sha):
    payload = path.read_bytes()
    if hashlib.sha256(payload).hexdigest() != sha:
        raise ValueError("Source digest mismatch")
    rows = [json.loads(line) for line in payload.decode("utf8", "replace").splitlines()]
    if any(row["tick"] != i for i, row in enumerate(rows)):
        raise ValueError("Missing game ticks")
    yaw, pitch, ms, gui = np.asarray([
        [row[k] for k in ("yaw", "pitch", "milli", "isGuiOpen")] for row in rows
    ], dtype=float).T
    turn = np.diff(np.rad2deg(np.unwrap(np.deg2rad(yaw))))
    dt = np.diff(ms)
    usable = (gui[1:] == 0) & (gui[:-1] == 0) & (dt > 0) & (dt <= 125)
    usable &= (abs(turn) <= 42) & (abs(np.diff(pitch)) <= 20)
    active = (abs(turn) >= .075).astype(int)
    edges = np.diff(np.r_[0, active, 0])
    for a, b in zip(np.flatnonzero(edges == 1), np.flatnonzero(edges == -1)):
        if a < 2 or b >= len(turn)-1 or not 4 <= b-a <= 38 or not usable[a-1:b+1].all():
            continue
        speed = abs(turn[a:b])
        angle = abs(turn[a:b].sum())
        if not 44 <= angle <= 182 or angle < .9 * speed.sum() or angle < 2 * abs(pitch[b]-pitch[a]):
            continue
        progress = np.r_[0, speed.cumsum()] / speed.sum()
        midpoints = .5 * (progress[:-1] + progress[1:])
        yield np.interp(np.linspace(0, 1, 11), midpoints, speed / speed.max())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    args = parser.parse_args()
    manifest = Path(__file__).with_name("turn-sources.json")
    turns = [curve for row in json.loads(manifest.read_text())["inputs"]
             for curve in observations(args.source / row["file"], row["sha256"])]
    if len(turns) != 599:
        raise ValueError("Training split changed")
    print(", ".join(f"{s:.5f}" for s in np.median(turns, axis=0)))


if __name__ == "__main__":
    main()
