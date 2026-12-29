# Notices for the official momo mods

[The momo Personal Use License 1.0](LICENSE.md) applies to the original work identified there. The Fabric metadata uses `LicenseRef-momo-Personal-Use-1.0` for that license. This file covers the official integrations and IM SDK. Each package contains only the dependencies for its own integration.

## Earlier versions

Parts of these integrations originated in the MIT-licensed momo-web project. Existing grants remain in effect for the material distributed under those terms. The [historical MIT text](licenses/legacy-MIT.txt) preserves the original notice. See the [earlier source and license](https://github.com/Momoyeyu/momo-plugin/tree/763623658d4448bc16d3a90841c90043c00cbf3f).

## QQ

- [silk-wasm 3.7.1](https://www.npmjs.com/package/silk-wasm/v/3.7.1) carries its own MIT license, © 2024 idranme. The QQ archive includes `node_modules/silk-wasm/LICENSE`.
- The QQ archive keeps the Russell and Skype SILK notices in `licenses/SILK-LICENSE.txt` and `licenses/Skype-SILK.txt`.
- Tencent QQ is obtained separately. The player supplies the required runtime files from their own QQ installation. Tencent's terms apply to those files.

## Feishu

The Feishu integration includes [the Lark Node SDK](https://github.com/larksuite/node-sdk) and its runtime dependencies. Their versions, source URLs and license texts are collected from the locked build in `licenses/feishu.txt`. The standalone momo IM SDK does not bundle these libraries.

## Minecraft and Fabric

- Minecraft, Fabric Loader and Fabric API are installed separately. Their own terms apply.
- The Fabric companion uses [Baritone API Fabric 1.11.3](https://github.com/cabaletta/baritone/releases/tag/v1.11.3) under LGPL-3.0. Its [corresponding source](https://github.com/cabaletta/baritone/tree/v1.11.3) and release information are recorded in `META-INF/licenses/baritone-source.txt` inside the companion. The LGPL and the GPL text it incorporates are in `META-INF/licenses/baritone-LGPL-3.0.txt` and `META-INF/licenses/baritone-GPL-3.0.txt`.
- The development JAR embeds the upstream Baritone JAR, including its nested nether-pathfinder component. The distributed companion uses Baritone as a separate, replaceable Fabric dependency. Its upstream terms and notices remain in effect.
- Training inputs for camera motion are listed in [turn-sources.json](https://github.com/Momoyeyu/momo-plugin/blob/master/minecraft/training/turn-sources.json). No source recordings or upstream checkpoints ship with the companion.
