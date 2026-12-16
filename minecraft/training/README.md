# Local camera training

This directory is for maintainers. The packaged client loads a verified text resource and has no training dependencies.

## Reproduce

Use the public action log URLs in [turn-sources.json](turn-sources.json). Each entry pins the SHA-256 digest and the expected number of accepted turns. Only the JSONL input is needed. The [VPT publisher's description](https://github.com/openai/Video-Pre-Training#contractor-demonstrations) explains the coordinate and tick fields.

The reference build used x86-64 Linux, Python 3.12.14, PyTorch 2.6.0+cu124 with one CPU thread, NumPy 2.5.3 and seed 37. From this directory, place those 14 files in a temporary directory using the manifest names, then run the following steps.

```sh
python3 turn-policy-fit.py "$INPUT_DIR" "$OUTPUT_DIR/candidate.txt"
cmp "$OUTPUT_DIR/candidate.txt" ../minecraft-fabric/src/main/resources/momo/turn-pose-v1.txt
```

The published text has SHA-256 `d5d29132aeea55e8446464e73eb95f595791d8502c91a9cd5d5142a25cc0ee5b`. A different math library can change the fit. Inspect differences before intentionally adopting new weights. Coordinate the resource, both build verifiers and the Java checks.

## What is learned

Take contiguous camera strokes bounded by idle ticks. Keep 3–24 tick strokes without menus, recording gaps or implausible jumps. Select net displacements of 4–80° with pitch magnitude at most 65°, and net travel at least 85% of path length. A goal is given to every method in this comparison.

| Input | Definition |
| --- | --- |
| Magnitude | Square root of the angular distance divided by 9 |
| Horizontal extent | Absolute yaw divided by 60 |
| Vertical extent | Absolute pitch divided by 45 |
| Walking | Horizontal displacement at onset at least 0.05 blocks per tick |
| Vertical share | Absolute pitch divided by angular distance |

A 12-unit tanh layer feeds 20 logits per axis. Softmax produces a distribution over ticks, converted to cumulative fractions in Java. Training minimizes smooth L1 of the integrated error plus penalties for velocity error, abrupt acceleration changes and limit violations. Inference is a bounded proposal. The current target, control scope and gameplay checks remain authoritative.

### Validation

For each tick of an observed turn we computed the Euclidean angular error in yaw and pitch. Padded ticks were excluded. The first two evaluation sets informed method selection. Eight additional recordings were selected by position in the original index before comparing the new policy. Their recorder aliases are disjoint from training. Data came from the 8.x, 9.x and 10.x VPT recorder series.

| Held-out set | Strokes | Bounded steps | Smooth curve | Two-axis model |
| --- | ---: | ---: | ---: | ---: |
| Initial | 439 | 10.43° | 5.43° | 5.25° |
| Extended | 1,535 | 8.77° | 4.54° | 4.20° |
| Additional eight recordings | 1,329 | 9.78° | 5.05° | 4.63° |

For the last set, mean duration error was 2.59 ticks for the model and 2.32 for the curve. Three seeds gave 4.61–4.63° trajectory error. All 1,329 strokes settled in the reference simulation. This checks a known endpoint only. It cannot measure whether a player finds the behavior natural or whether a model selected the right target.
