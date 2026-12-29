# Offline QQ host fixture

The desktop host uses `@momoyeyu/qq-fixture` as a local devDependency for its simulated platform. Build it from the repository root, including a checkout extracted with `git archive`. The packer needs Node 22+ and npm. It needs no installation, native launcher, QQ client or signing key.

```sh
node scripts/pack-qq-fixture.mjs dist/test
node --test --test-concurrency=1 scripts/pack-qq-fixture.test.mjs
```

The command writes `momoyeyu-qq-fixture-1.2.0.tgz` and prints the filename, byte count and SHA-512 integrity value. Use the same Node and npm versions when comparing archive bytes. The offline installation test needs the `silk-wasm` 3.7.1 tarball from `qq/package-lock.json` in the npm cache.

Keep the archive and its `file:` lock entry together in the host test inputs. Compare the reported integrity with the lock before adopting a rebuild. The test checks clean installation and removal with `npm ci --omit=dev`.

- Import the package root for the QQ channel, runtime, error types, settings and IM adapter.
- Use `require('@momoyeyu/qq-fixture/worker')` with a simulated native API.
- Use the `/resources` and `/invocation` exports for resource qualification and invocation tests with inert files.

The archive preserves the source layout and omits the launcher, vendor files, resource inventory and installed dependencies. The signed QQ mod has a separate release build.
