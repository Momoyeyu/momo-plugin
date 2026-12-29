# 飞书自建应用机器人

本目录提供 `momo.feishu` 的 IM v1 适配器，运行时为 Node 24。启用并获准后，它接收已绑定用户的私聊，以及许可群内获准成员对本机器人的直接提及。首版仅回复原消息的文字，已有话题内的回复保留话题。不会主动群发、抓取历史或下载附件。

## 配置

1. 在中国飞书企业自建应用中启用机器人，配置长连接事件订阅，订阅 [接收消息](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive) `im.message.receive_v1`。私聊需要 `im:message.p2p_msg:readonly`，只有开启群聊时才需要 `im:message.group_at_msg:readonly`，回复需要 `im:message:send_as_bot`。完成应用审核与发布，确认用户在应用可用范围内，机器人在目标群且可发言。单个应用只开一个消费者，多个客户端会分摊事件。
2. 在本机绑定 App ID、租户标识、机器人的 open_id 和允许的个人 open_id。App Secret 只交给宿主私密输入。导出的 `probeIdentity({appId, credential, signal})` 只取应用令牌并[读取机器人身份](https://open.feishu.cn/document/ukTMukTMukTM/uAjMxEjLwITMx4CMyETM)，返回 `{actualSelfId}`。它不会订阅或绑定，正式连接会再次核对机器人身份。
3. 本机明确授权后才处理事件。每条事件核对原始应用、租户与发送者租户。私聊的 chat_id 与发送者 open_id 可不同。群聊要求原生 mentions 指向已确认的机器人，文字内存在对应提及占位符。机器人回声、手打名字、仅 @所有人和跨租户消息不会触发。宿主按账号、会话、成员、话题和授权版本决定准入、去重及回复目标。

## 确认与故障

- [官方 SDK](https://github.com/larksuite/node-sdk) 锁定为 1.78.0。等待 WSClient 的 `onReady` 或 `onReconnected` 才允许业务。暂停或关闭会中止未决请求和握手并关闭长连接。1.78.0 在自动重连时保留了分片缓存，适配器会显式重置它。升级依赖时需复验跨连接分片、迟到确认和发前撤权。
- [事件确认](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/event-subscription-guide) 有 3 秒时限。SDK 等待事件处理器，正常返回发送 200，抛错发送 500。适配器给宿主 2.2 秒确认持久接收、已去重或明确忽略，不等待模型。超时和队列满让平台重推。宿主用原消息 message_id 去重，不依赖事件 event_id。
- 每段调用一次[原消息回复](https://open.feishu.cn/document/server-docs/im-v1/message/reply)。平台 uuid 由稳定投递标识派生，平台仅在一小时内去重。宿主保留持久投递记录，发前再次核验。文本里的飞书原生提及标签会被拒绝。限流、权限不足和不支持的场景返回固定错误码，不自动重试。发送后断线、缺少可信回执或平台仍在发送时，保留结果未知。成功回执只能说明平台接受，不能证明对方看见。
- 接口层不给宿主返回原始平台错误、事件封套、应用密钥或令牌。非文字仅上报类型和空文本，供宿主按权限处理能力不足。

## 离线验证与构建

在插件仓的 `feishu/` 下执行。首次安装需可访问 npm 或已准备对应平台的 npm 缓存。缓存齐备后可全程离线。

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
npm test
npm run build
```

测试使用虚构应用、替代 HTTP 和仅绑定 127.0.0.1 的 WebSocket 对端，经过真实 SDK 的分片、分发、ACK、重连及回复封装。测试不证明真实租户授权、网络连通或收件可见性。

`im.json` 是供外层制包工具读取的描述。构建只需将 `dist/entry.mjs` 与 `dist/THIRD_PARTY_NOTICES.txt` 交给该工具。前者内嵌本仓 IM SDK、飞书 SDK 与运行时依赖，外部模块仅限 Node 自带模块。后者根据实际打包输入生成第三方许可清单。构建时固定 SDK 版本读取，关闭可选的原生 WebSocket 加速和调试颜色探测，无需在玩家机器安装 npm 包。momo 原创代码见[仓库许可](../LICENSE.md)。

### 可选的跨仓宿主联调

`npm test` 不依赖本体。要单独运行 `test/host-probe.mjs`，先准备已构建的 Node 插件宿主和已验签、已展开的临时飞书测试包。第一个参数指向宿主入口文件或包含它的宿主目录，第二个参数指向含 `src/entry.mjs` 的包根。使用绝对路径，仅使用隔离测试目录。

```sh
env MOMO_TEST_HOST_ENTRY=/path/to/plugin-host/src/core/host.mjs \
    MOMO_TEST_FEISHU_ROOT=/path/to/verified-test-package \
    nice -n 15 node --test --test-concurrency=1 test/host-probe.mjs
```

探针会用假凭据和回环对端验证宿主加载、身份探测、心跳、持久收件前的等待、私聊与群话题回复、撤权、未知回执和停用。它会比对入口哈希，签名和完整文件清单由上游验包流程检查。

### 从设置到原会话回复

需要同时验证游戏和插件时，在本目录运行下面的命令。`GAME` 是含 IM v1 的游戏源码目录，需已安装游戏后端测试依赖、宿主和 Pi 的锁定依赖。先按上文安装飞书依赖。两仓可放在任意位置。

```sh
(cd "$GAME/app/harness" && npm run build)
npm run build
"$GAME/app/backend/.venv/bin/python" -B test/desktop-check.py "$GAME"
```

脚本用一次性密钥签名，在临时资料中执行安装、授权、连接、收件、回复和停用。官方 SDK 只连接本机模拟端，模型使用固定答复。五次事件推送应触发两次对话，分别回复原私聊和群话题。重复投递、没有直接提及机器人的群消息和未授权私聊不应触发对话。最后检查回执和宿主退出状态。此项不使用正式账号或发布密钥，线上可见性需在获准的测试租户另验。
