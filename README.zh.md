<div align="center">

# mistai

**在点对点房间中共享 LLM 的库 —— 一个浏览器出借模型，其他浏览器直接使用。**

[![version](https://img.shields.io/github/v/tag/tik-choco-lab/mistai?label=version&color=2f6feb)](https://github.com/tik-choco-lab/mistai/tags)
[![license](https://img.shields.io/badge/license-MPL--2.0-blue)](LICENSE)

[English](README.md) · [日本語](README.ja.md) · 简体中文

</div>

**从 0.11.0 升级时的破坏性变更（DID 配对）**

Grant v1 取代了 `DelegationV1` 和 `mistl-cap-v1`，旧凭证将失效。
**所有已配对的设备都需要重新配对。** 请保留现有的 DID 和密钥。

1. 将应用更新到支持 Grant v1 的版本。如果使用 mistl，请先将其升级到 v0.4.0-beta.4 或更高的支持 Grant v1 的版本。
2. 在每台设备上打开应用的配对界面，按所需用途发起申请。签发方核对设备和用途后批准申请。
3. 如果此前单独获得了 AI 使用权限，请提供方重新签发相应的 Grant。
4. 在每台设备上重新加入房间，确认可以使用获准的服务。

[开发者迁移步骤和 API 对照表（英文）](docs/identity.md#moving-from-delegations-and-capabilities)

---

房间里的某一个对等端持有 API 密钥和模型端点。同一房间中的其他人无需看到该密钥，就能使用它 ——
对话、语音合成、语音识别 —— 因为请求由持有密钥的那一端代为转发。提供方会公布自己提供的服务与
模型，消费方从中挑选匹配者，并在对方失联时切换到下一个候选。

使用 TypeScript 编写，面向浏览器。传输层不随包提供：你可以注入
[mistlib](https://github.com/tik-choco-lab/mistlib) 的 wasm 节点，或任何能向对等端发送字节的
实现。

## 特性

|  |  |
| --- | --- |
| **自带传输层** | mistlib 节点、协作房间，任何能收发的实现皆可 —— 不捆绑任何网格库 |
| **对话 / TTS / STT** | 三者共用一套协议，支持分块流式传输与乱序重排 |
| **能力匹配** | 提供方公布服务、模型与音色；消费方筛选、挑选，并进行一次故障切换 |
| **OpenAI 隧道** | 通过房间代理任意 OpenAI 兼容端点，让对话协议无法表达的功能也能使用 |
| **密钥不出门** | 消费方的请求不携带凭据；由提供方用自己的凭据转发到上游 |
| **可选的 preact UI** | 状态指示器、提供方面板，以及共用的三标签设置界面 |
| **可携带的身份** | 通过签名的 Grant 按用途为每台设备授权 |

## 安装

```sh
npm view @tik-choco/mistai dist-tags        # latest = 稳定版，next = 测试版
npm install --save-exact @tik-choco/mistai@<latest>
```

使用 AI 编程代理时，让它读取 [llms.txt](llms.txt)，或安装[代理技能](skills/README.md)。
无需 UI 和网络即可验证：在克隆的仓库中运行 `npm run build && npm run example:headless`，
输出 `OK headless room chat` 即为成功。

`preact` 是可选的 peerDependency，仅在使用 `/preact` 子路径时需要。若要在同级目录中同时开发库与应用，
用 `"file:../mistai"` 可以免去每次改动后的重新安装 —— 请先在 mistai 目录里执行一次 `npm install`，
让 `prepare` 生成 `dist/`。

## 用法

### 配合网格节点

注入应用自带的 mistlib 包装器中的 `MistNode`。消费方：

```ts
import { ConsumerClient } from '@tik-choco/mistai'
import { MistNode } from '../vendor/mistlib/wrappers/web/index.js'

export const llmClient = new ConsumerClient({
  createNode: (id) => new MistNode(id),
  nodeIdStorageKey: 'my-app:node-id', // 可选：复用应用已持久化的键
})

const reply = await llmClient.requestChat(roomId, messages, { model, onDelta })
const audio = await llmClient.requestTts(roomId, { text, model, voice })
const text  = await llmClient.requestStt(roomId, { audio: blob, model, fileName })
```

提供方（preact）：

```ts
import { streamChatCompletion } from '@tik-choco/mistai'
import { useNetworkProvider } from '@tik-choco/mistai/preact'
import { MistNode } from '../vendor/mistlib/wrappers/web/index.js'

const provider = useNetworkProvider({
  enabled: settings.networkProviderEnabled,
  roomId: settings.roomId,
  createNode: (id) => new MistNode(id),
  callLlm: (messages, model, onDelta) =>
    streamChatCompletion(
      { baseUrl: settings.baseUrl, apiKey: settings.apiKey, model: model ?? settings.model },
      messages,
      onDelta,
    ),
  synthesize: async (text, model, voice) => ({ blob: await ttsUpstream(text, model, voice), mime: 'audio/mpeg' }),
  transcribe: (audio, mime, model, fileName) => sttUpstream(audio, model, fileName),
  advertisedModels: models, // 作为 provider_hello.models 公布
})
```

公布哪些服务，取决于你传入了哪些上游函数。省略 `synthesize`，TTS 请求就会立即以
`unsupported_service` 被拒绝，而不是等到超时。

### 与其他传输层配合

底层的服务只接收一个发送函数，因此完全不涉及网格节点：

```ts
import { ConsumerService, ProviderService, decode, encode } from '@tik-choco/mistai'

// 发送：把消息交给你自己的传输层
const consumer = new ConsumerService((toId, msg) => room.sendTo(toId, encode(msg)))
const provider = new ProviderService((toId, msg) => room.sendTo(toId, encode(msg)), callLlm)

// 接收：解码来自传输层的字节并分发
room.onMessage((fromId, bytes) => {
  const msg = decode(bytes)
  if (!msg) return
  consumer.handleMessage(msg)
  void provider.handleMessage(fromId, msg)
})
```

## API

| import | 内容 |
| --- | --- |
| `@tik-choco/mistai` | 协议、消费方/提供方服务、语音、OpenAI 客户端、隧道、节点门面 |
| `@tik-choco/mistai/preact` | 钩子、状态与日志组件、共用设置界面 |
| `@tik-choco/mistai/dom` | 无需安装 Preact 的命令式共用设置界面 |
| `@tik-choco/mistai/llm-config` | localStorage 中跨应用共享的 LLM 配置 |
| `@tik-choco/mistai/identity` | DID 密钥、节点身份认证、签名的 Grant |
| `@tik-choco/mistai/service-api` | mistl HTTP 管理与用量 API（服务端） |

聊天请求可通过 `signal`、`strictModel` 和 `retry` 控制取消、严格模型选择与重试。
OAI 隧道在原有文本响应之外支持 `requestBytes()`、`requestStream()`、DELETE，
以及固定提供方的视频、音乐和 3D 任务。语音支持 TTS 附加 JSON 和 STT 原始响应
（旧节点可回退到文本）。模型元数据、DID 节点认证、限制及支持的路径详见
[`docs/api.md`](docs/api.md) 和 [`docs/protocol.md`](docs/protocol.md)。

## 本地化

默认消息为英文。请使用 `MistaiError` 的稳定 `code` 来本地化，而不要匹配英文文本。
中止原因、HTTP 状态和 `ServiceApiError` 等应分别处理。

```ts
import { MESSAGES_JA, formatMistaiError, formatMistaiCode } from '@tik-choco/mistai'

label = MESSAGES_JA.consumerPhase[status.phase]

try {
  await llmClient.requestChat(roomId, messages)
} catch (err) {
  showToast(formatMistaiError(err, MESSAGES_JA, '请求失败。'))
}
```

`MESSAGES_EN` 与 `MESSAGES_JA` 提供了消费方生命周期、提供方状态与请求日志的标准措辞，以及每个
错误码对应的一条消息。其他语言请自行提供 `MistaiMessages`：`errors` 记录对 `MistaiErrorCode`
是穷尽的，因此漏译会成为类型错误。

有一项无法本地化：由远端对等端中继而来的错误其代码为 `REMOTE_ERROR`，文本由那一端的提供方以其
自身运行的语言写成。

## 协议

`v: 1` 线路格式上的 15 种消息，与本库所抽取自的实现保持线路兼容，因此新旧客户端可以共处同一
房间。`decode()` 不信任任何输入，遇到格式错误一律返回 `null`。

- [`docs/protocol.md`](docs/protocol.md) —— 消息清单、OpenAI 隧道、传输层注入，以及在单个节点上
  运行多套栈
- [`docs/identity.md`](docs/identity.md) —— DID 与 Grant 迁移指南

## 状态

已在同一系列的多个浏览器应用中使用，但 API 尚未冻结 —— 次版本仍会改动它。已通过 npm 发布。
OpenAI 隧道在 v1 中不支持流式：提供方会解析为一次非流式的上游调用，并一次性中继
响应。

## 发布（维护者）

**Grant v1 测试版发布条件**

- 发布 mistai `0.12.0-beta.1` 前，须确认 mistl 已发布支持 Grant v1 的测试版。
- 此测试版仅发布到 npm 的 `next` 标签下，`latest` 保持不变。
- 是否发布稳定版需另行确认。
- 迁移时，所有已配对的设备都需要重新配对。

在已同步且工作区干净的 `main` 上运行 `just check`，然后执行：

```sh
just publish status
just publish beta --push        # 默认 minor，重复执行递增 beta
just publish stable --push      # 将当前 beta 提升为稳定版
```

使用 `beta patch` / `beta major` 指定版本增量。不加 `--push` 时，`guru s` 仅创建本地版本提交。
推送到 `main` 后，CI 会暂存发布（beta: `next`，稳定版: `latest`）并创建版本标签。
在 npmjs.com 上批准暂存的软件包即可完成发布。

## 许可

[Mozilla Public License 2.0](LICENSE)
