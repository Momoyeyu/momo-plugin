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

## Short level movement

Use the same Python environment with SciPy 1.18.1 and NumPy 2.5.3. Run the following in this directory. Only the last command needs the public movement logs.

```sh
python3 stride-fit.py "$OUTPUT_DIR/stride-q1.txt"
cmp "$OUTPUT_DIR/stride-q1.txt" ../minecraft-fabric/src/main/resources/momo/stride-q1.txt
python3 stride-sweep.py "$INPUT_DIR"
```

The reference policy has SHA-256 `956bd0e3d81cf4a75ac122b24e188d2ef0a994c09133aa0cfa81f29d67e2a268`. Training uses a small discounted Markov decision process, solved offline with value iteration. The simulator has no game map. The 42 distance bins, 19 signed speed bins and 11 angular error bins define 8,778 states. Each state stores one ASCII digit, the index of the highest-valued action.

For each candidate step the solver averages three simulated ground responses. It rewards arriving with room to coast and penalizes extra ticks, lateral drift, overshooting and sprinting while badly misaligned. It distributes probability to adjacent states by trilinear interpolation. The update is `Q(s,a) = R(s,a) + 0.988 Σ P(s′|s,a) V(s′)` followed by `V(s) = maxₐ Q(s,a)`. The reference run reached a maximum value change below 10⁻⁸ after 270 updates. Each client tick supplies fresh measured motion. Runtime needs a table lookup and no learning environment.

`stride-sweep.py` independently computes the median speed at 11 equal intervals of angular progress, with one vote per turn. The filter selects 599 predominantly horizontal turns of 44–182° over 4–38 ticks in the same 14 training recordings. Compare its output with `SWEEP` in `ApproachMotion.java`. No log, training framework, save or player name is part of the component.

`StridePolicySmoke` tests switching, invalid input, a missing/damaged table and 24,000 seeded approaches across four simplified motion regimes. It checks coast after release and the 9° per-tick cap on this controller. For a live release, also check a moving target, a mid-route obstacle, a change of elevation, pause, manual input and normal termination. The simulator alone does not cover collision, tick scheduling, user preference or server corrections.
