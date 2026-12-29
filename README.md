# momo official Mods

[momo](https://github.com/Momoyeyu/momo) loads these integrations after a local user installs and enables them. The official QQ and Minecraft integrations target Apple silicon Macs. The desktop app supplies the Node runtime. Each signed package installs independently.

## License

The [momo Personal Use License 1.0](LICENSE.md) covers the official mods, including the Fabric companion. You can play and modify them privately for personal, noncommercial use. Commercial use and redistribution require separate written permission. Earlier MIT grants remain in effect. See [third-party and historical notices](THIRD_PARTY_NOTICES.md).

## Install

Open **Settings → Customize → Mods** in momo. Install QQ or Minecraft, enable it, then select the settings icon on its row. To install a signed package manually, import its `.momomod` file from [Releases](https://github.com/Momoyeyu/momo-plugin/releases).

- **QQ** requires Tencent QQ for Mac **6.9.95 build 48517** at `/Applications/QQ.app`. On enable, momo privately copies the native resource files identified by the signed SHA-256 inventory. Allow about 850 MiB of free space. Mismatched or missing resources leave login unavailable. After correcting the installed QQ version, disable and enable the Mod again. Use momo's QQ login control to request a QR code. The integration starts with a fresh private session.
- **Minecraft (optional Fabric integration)** adds world information and longer tasks such as gathering and building. The companion JAR requires an existing Java 1.21.1 Fabric instance, Java 21, Fabric Loader 0.16.14 and Fabric API 0.116.4+1.21.1. Place [Baritone API Fabric 1.11.3](https://github.com/cabaletta/baritone/releases/tag/v1.11.3) into that instance's mods directory. Its file is `baritone-api-fabric-1.11.3.jar` and its SHA-256 is `f9a9b17a41d7d7ad22c759058b14fd01e3319663282e66f99e18153237fa6767`. From a checkout you can run `python3 scripts/prepare-minecraft-runtime.py --destination "/absolute/path/to/instance/mods"` to fetch and verify the dependency. Install the companion into the same instance from momo, restart the game and select the running world in momo.

For other Java versions, the macOS desktop source also has a game-window mode. Select the game from the chat toolbar to share just that window. This path uses the desktop vision tools and does not require a Mod or a change of version.

[Minecraft controls and local inference](minecraft/minecraft-fabric/README.md) explains what momo can see, how to interrupt a task and how to test the Fabric component.

Stopping or uninstalling a momo Mod leaves its private history in the profile. Fabric mods use the selected game's mods directory. Remove them there when you want to change the game installation.

## Set up QQ

1. Under **Account**, scan the QR code with **momo’s QQ account**. The saved session can reconnect when you start a conversation. Closing settings leaves it signed in.
2. Enter **your own** profile number in **My QQ number**. Check the friend remark or nickname when available. The saved QQ number identifies you. A matching name or a phone number used to sign in does not establish identity.
3. Under **Permissions**, choose **Who can chat**. A new profile starts with **Only me** and **Group replies** off. Existing profiles keep their choices. To let a friend chat, select **Allowlist** and include each person you want to hear from, including yourself.
4. For a group, add the group to **Allowed groups** and choose **Mentions only** or **When relevant**. The sender must also be in scope. With **Mentions only**, a message must directly tag momo. Typing her name or mentioning everyone is insufficient.

Open the phone in chat to read conversations. Ask momo to look up an earlier message, preview a saved sticker or reply with it. If a message type is unavailable, momo can still see that a message arrived. **More permissions** controls starting conversations, handling friend requests and managing groups.

### Shared chat records

With QQ 1.1.18 or later and a matching desktop host, ask momo about a merged chat record in the conversation where it was shared. In a mentions-only group, reply to the card and tag momo. Sharing a card alone does not start a reply.

QQ must still be able to open the original. Each read checks the sender and conversation. Momo can request more pages, nested records and supported attachments. Quoted messages never grant permissions. An expired or ambiguous card may show only its title.

## Develop an IM integration

The [IM SDK](im-sdk/README.md) contains the v1 contract, a text adapter, mock host, synthetic transport and offline tests. [Feishu](feishu/README.md) implements this interface for self-built apps in China. It replies in place to the bound user's text messages and explicit mentions by authorized members of selected groups. It needs a matching desktop host and a signed integration. The source checkout does not grant access to a bot or install a release.

For a new text bot, provide `im.json`, a package manifest, a self-contained Node ESM entry and third-party notices under `dist/`. Register the release inputs in `scripts/integrations.json`. The desktop host requires a separate trusted registration and signature before executing any module.

## Build release packages

The source targets QQ 1.2.0, Feishu 1.0.0 and Minecraft 1.0.4 with Fabric companion 0.2.3. The managed filename stays `momo-fabric-companion-0.1.0.jar` so an update replaces the existing component.

Run from the repository root. Use a private Ed25519 PEM stored outside the checkout. Building requires Python 3.11+ and the Python package `cryptography`. The core pins the official public key. A locally generated key can be used with a development verifier configured for that key.

```sh
npm ci --prefix qq --ignore-scripts
mkdir -p qq/native/build
MACOS_SDK="$(xcode-select -p)/SDKs/MacOSX.sdk"
test -d "$MACOS_SDK" || MACOS_SDK="$(xcrun --sdk macosx --show-sdk-path)"
clang -isysroot "$MACOS_SDK" -target arm64-apple-macos14.0 \
  qq/native/macos/launcher.m -framework Foundation -o qq/native/build/MomoQQRuntime
python3 scripts/build-package.py qq --key "$SIGNING_KEY"
```

Set `MACOS_SDK` to a macOS SDK supported by the installed clang and linker. The release builder records the hashes of the original compiled launcher and worker alongside the pinned Tencent inventory. The public archive contains the original launcher, worker and importer, plus the SILK decoder and its license notices. Users supply Tencent's proprietary bytes from their own QQ installation.

```sh
npm ci --prefix feishu --ignore-scripts
npm run --prefix feishu build
python3 scripts/build-package.py feishu --key "$SIGNING_KEY"
```

```sh
python3 scripts/prepare-minecraft-runtime.py
python3 scripts/build-minecraft-component.py --gradle "$GRADLE_8_10_2" --cache "$GRADLE_CACHE"
python3 scripts/build-package.py minecraft --key "$SIGNING_KEY" \
  --artifact minecraft/minecraft-fabric/build/libs/momo-fabric-companion-0.2.3.jar
```

The builder checks Fabric identity, build provenance, dependency digests and notices, then writes the release JAR with an external Baritone dependency. The modpack excludes the upstream binary and its nested nether-pathfinder component. License and source references remain in the companion JAR. Minecraft game and account files stay in the player's instance.

The output files appear in `dist/`. Each has a format-1 root manifest with SHA-256 file hashes and an Ed25519 signature over its compact, sorted UTF-8 JSON fields excluding the signature. The signed inventory includes the license, third-party notices and earlier MIT notice. The QQ package keeps the silk-wasm and SILK notices. The Fabric component also carries a copy of the terms so they remain readable after installation.

Run `python3 -m unittest discover -s scripts -p 'test_*.py'` to check release metadata and notices offline without signing keys.
