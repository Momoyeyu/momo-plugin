"""Rebuild the local two-axis turn profile from public VPT action records.

Only explicitly supplied JSONL files are opened. Run outside the game.
See the accompanying training manifest and Minecraft README.
"""
import argparse
import hashlib
import json
import math
from pathlib import Path

import numpy as np
import torch
from torch import nn


HORIZON = 20
HERE = Path(__file__).resolve().parent


def strokes(path, checksum):
    content = path.read_bytes()
    if hashlib.sha256(content).hexdigest() != checksum:
        raise ValueError(f"Unexpected source digest: {path.name}")
    rows = [json.loads(line) for line in content.decode("utf-8", errors="replace").splitlines()]
    if any(row["tick"] != index for index, row in enumerate(rows)):
        raise ValueError("Discontinuous record")
    # Some ancillary labels are not UTF-8. Only these numeric fields and menu state matter.
    yaw, pitch, ms, x, z = np.asarray([
        [row[key] for key in ("yaw", "pitch", "milli", "xpos", "zpos")] for row in rows
    ], dtype=float).T
    if not all(np.isfinite(axis).all() for axis in (yaw, pitch, ms, x, z)):
        raise ValueError("Non-finite telemetry")
    gui = np.array([row["isGuiOpen"] for row in rows], dtype=bool)
    du = np.diff(np.rad2deg(np.unwrap(np.deg2rad(yaw))))
    dv, dt = np.diff(pitch), np.diff(ms)
    dx, dz = np.round(np.diff(x), 6), np.round(np.diff(z), 6)
    valid = (~gui[:-1] & ~gui[1:] & (dt > 0) & (dt <= 125) & (abs(du) <= 18) & (abs(dv) <= 14))
    active = np.hypot(du, dv) >= .075
    changes = np.diff(np.r_[0, active.astype(int), 0])
    for start, end in zip(np.flatnonzero(changes == 1), np.flatnonzero(changes == -1)):
        if start < 2 or end >= len(du) - 1 or not 3 <= end - start <= 24:
            continue
        if not valid[start-1:end+1].all():
            continue
        moves = np.stack([du[start:end], dv[start:end]], axis=-1)
        u, v = moves.sum(0)
        extent = math.hypot(u, v)
        if not 4 <= extent <= 80 or abs(v) > 65 or extent < .85 * np.hypot(*moves.T).sum():
            continue
        walking = math.hypot(dx[start-1], dz[start-1]) >= .05
        trace = np.zeros((32, 2))
        trace[:len(moves)] = moves
        yield trace, walking


def tensors(directory):
    manifest = json.loads((HERE / "turn-sources.json").read_bytes())
    samples = []
    for source in manifest["inputs"]:
        examples = list(strokes(directory / source["file"], source["sha256"]))
        if len(examples) != source["turns"]:
            raise ValueError("Selected training split changed")
        samples.extend(examples)
    y = np.array([s[0] for s in samples], np.float32)
    speed = np.array([s[1] for s in samples], np.float32)
    goal = y.sum(1)
    distance = np.sqrt(np.square(goal).sum(-1))
    yaw, pitch = abs(goal).T
    features = np.stack([
        np.sqrt(distance) / 9, yaw / 60, pitch / 45, speed, pitch / np.maximum(1, distance)
    ], axis=-1)
    return [torch.from_numpy(a) for a in (features, goal, y[:, :HORIZON])]


def train(directory):
    torch.set_num_threads(1)
    torch.manual_seed(37)
    net = nn.Sequential(nn.Linear(5, 12), nn.Tanh(), nn.Linear(12, HORIZON * 2))
    features, angles, trace = tensors(directory)
    opt = torch.optim.AdamW(net.parameters(), lr=.012, weight_decay=.01)
    limit = torch.tensor([18., 14.])
    for epoch in range(165):
        if epoch == 110:
            opt.param_groups[0]["lr"] = .003
        for batch in torch.randperm(len(features)).split(128):
            scores = net(features[batch]).reshape(-1, 2, HORIZON)
            steps = scores.softmax(-1).transpose(1, 2) * angles[batch, None, :]
            error = steps - trace[batch]
            loss = nn.functional.smooth_l1_loss(error.cumsum(1), torch.zeros_like(error), beta=1.)
            loss = loss + .32 * error.abs().mean() + .045 * steps.diff(2, dim=1).abs().mean()
            loss = loss + .3 * (steps.abs() - limit).relu().mean()
            opt.zero_grad(set_to_none=True)
            loss.backward()
            opt.step()
    return np.concatenate([w.detach().numpy().flatten() for w in net.parameters()])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path, help="Local directory with the pinned JSONL recordings")
    parser.add_argument("output", type=Path, help="New text file for the candidate weights")
    args = parser.parse_args()
    weights = train(args.input)
    if len(weights) != 592 or not np.isfinite(weights).all():
        raise ValueError("Invalid trained weights")
    lines = [" ".join(format(float(x), ".9g") for x in row) for row in weights.reshape(-1, 8)]
    raw = ("\n".join(lines) + "\n").encode("ascii")
    with args.output.open("xb") as out:
        out.write(raw)
    print("SHA-256", hashlib.sha256(raw).hexdigest())


if __name__ == "__main__":
    main()
