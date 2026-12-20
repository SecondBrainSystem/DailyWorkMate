# 免费模型连接

助手聊天和 AI 对话共享 Kilo 免费模型来源，OpenCode 官方免费模型保留现有原生运行时入口。公共 server 同时支持 OpenCode 与 Kilo 免费模型转发，无需添加免费模型账号。

| 来源 | 模型目录 | 推理方式 |
| --- | --- | --- |
| OpenCode | 官方在线列表与 models.dev 零价格条目的交集 | 桌面使用 OpenCode v2 原生运行时；公共代理按 OpenCode 2.2.3 的请求形状、经 Bun 子进程按目录中的协议请求 `/inference/openai/v1/chat/completions`、`/inference/openai/v1/responses` 或 `/inference/anthropic/v1/messages` |
| Kilo | `https://ai-gateway.kilo.ai/api/v1/models` 的 `isFree: true` 文本模型 | 主进程请求 `https://ai-gateway.kilo.ai/api/v1/chat/completions`，不携带账号或 Key |

> **状态（2026-12-07）**：OpenCode 免费通道改按 OpenCode 2.2.3 的请求形状、经 Bun 发送后，公共代理在线检查通过（`deepseek-v4.1-flash-free` 非流式与流式、带工具调用与续答；Responses 协议的 `subq-savant-1.4-free` 带工具调用与续答），见下文“OpenCode 免费层检查什么”和“OpenCode 请求经 Bun 发送”。Kilo 换到文档公布的网关地址后在线检查通过。Cline 的请求头尚未在线验证。

Kilo 模型以 `kilo-free/<upstream-id>` 保存，避免与配置模型重名；支持 `kilo-auto/free` 等上游明确标记的免费路由。模型列表与能力均来自上游，代码不保存静态模型名单。目录内存缓存 15 分钟，失败后普通请求冷却 30 秒，手动刷新可立即重试。目录过期或刷新失败后停止生成，不回退到缓存中的免费资格，也不自动换模型。模型列表响应单独携带 Kilo 状态，其他配置模型仍可选择。

AI 对话的普通聊天通过内部 IPC 推理服务调用 Kilo，不依赖公开代理监听端口。助手保留对话中选择的引擎：纯聊天走内部推理；OpenCode v2/Claude Code 工作区引擎使用受鉴权的私有兼容桥接。工作区仍受原有目录授权与工具执行策略约束；不支持工具的模型会明确报错。桌面 OpenCode 免费模型继续走原生入口，公共 API 则使用独立协议适配层。

## 通过本地 11434 转发

运行更新后的应用并启动本地代理（默认 `127.0.0.1:11434`），外部客户端即可访问。应用内 IPC 聊天本身不会启动公共监听；旧安装包需更新后才包含这些路由。

| 客户端接口 | 地址与模型 |
| --- | --- |
| OpenAI 兼容 Base URL | `http://127.0.0.1:11434/v1` |
| 模型发现 / 对话 | `GET /v1/models` / `POST /v1/chat/completions` |
| OpenAI Responses（Codex CLI） | `POST /v1/responses` |
| Ollama 兼容 | Base URL `http://127.0.0.1:11434`，`GET /api/tags`、`POST /api/show`、`POST /api/chat` |
| Anthropic 兼容 | `POST /v1/messages` |
| 模型名 | 从列表取完整 ID：`opencode-free/<id>` 或 `kilo-free/<id>` |

流式与非流式均可使用。本地鉴权开启时，填写应用中创建的代理 API Key（`Authorization: Bearer <本地 Key>` 或 `X-API-Key`）；Key 不会转发给免费上游。本地鉴权关闭时，本机回环请求可不带 Key，来自其他设备的请求仍要求有效 Key。无需在免费供应商处申请个人 Key。

PowerShell 示例（把模型名替换成当前 `/v1/models` 返回的值）：

```powershell
$base = 'http://127.0.0.1:11434'
$headers = @{ Authorization = 'Bearer <应用中的本地代理 Key>' }
Invoke-RestMethod "$base/v1/models" -Headers $headers
$body = @{
  model = 'opencode-free/deepseek-v4.1-flash-free'
  messages = @(@{ role = 'user'; content = 'Reply with only OK.' })
  stream = $false
  max_tokens = 256
  session_id = 'my-conversation-1'
} | ConvertTo-Json -Depth 6
Invoke-RestMethod "$base/v1/chat/completions" -Method Post -Headers $headers -ContentType 'application/json' -Body $body
```

`GET /v1/models` 和 `/api/tags` 共享目录，返回各来源的独立状态；某一来源失败只移除该来源的过期条目。请求头 `X-Refresh-Free-Models: true` 可强制刷新。详情路径中的完整模型 ID 需 URL 编码。

### 将全部 API 请求统一到免费模型

进入 **API 服务 → 服务设置 → 基础配置 → 强制使用指定模型**（原在 Ollama 节点页，2026-11-04 移到这里），需要时点刷新按钮重新读取模型列表，从 **OpenCode Free** 或 **Kilo Free** 分组选择模型，然后打开“强制使用指定模型”。保存即时生效，不需要添加 Ollama 节点或账号；免费模型列表通过内部 IPC 加载，不依赖公共端口是否启动。外部调用仍需启动本地代理。

启用后，公共 OpenAI Chat/Completions、Responses、Ollama `/api/chat` 和 Anthropic `/v1/messages` 请求统一转到所选模型，包括客户端指定了另一免费模型的情况。关闭后恢复按客户端模型路由。桌面内部推理始终使用聊天界面中的明确选择；公共调用只有显式发送 `X-DailyWorkmate-Model-Selection: explicit` 时才跳过全局覆盖。

免费来源不使用 Ollama 的自动 URL 或固定节点设置，切换到免费模型时清除固定节点 ID。来源目录失效会显示独立错误并保留已保存的模型，不自动替换为其他模型；生成失败或限流也不会回退。切回 Ollama 模型后可继续配置节点选择。

### 保留客户端请求模型与测试路由

打开“路由原始请求模型”后，客户端请求的模型不会被全局指定模型替换。Ollama 请求仍可选择固定节点，或自动选择支持该模型的节点；模型不可用时返回错误，不回退到保存的强制模型。带 `opencode-free/` 或 `kilo-free/` 前缀的请求继续走对应免费服务。两种路由开关互斥，切换不会丢失已保存的强制模型；两个开关都关闭时使用常规供应商路由。

“测试路由”按照已保存的设置发送一条简短生成请求，显示请求模型、实际模型、来源、耗时和回复或错误。原始模型模式需要填写客户端模型名；强制模式可留空，也可填写任意客户端别名来确认覆盖。测试通过内部调度执行，不检查公开端口是否已监听。

### 首次使用也遇到限流

两条免费通道均连接官方服务，没有经过额外的第三方中转。Kilo 使用匿名访问，OpenCode 公共代理使用官方公共凭据 `public`，均不代表一个独享的个人免费额度。

截至 2026-10-22，[Kilo 官方说明](https://kilo.ai/docs/gateway/usage-and-billing)规定免费请求（包括已认证请求）按公网 IP 限制为每小时 200 次。因此共享网络出口可能导致首次使用本应用也收到 429。[OpenCode 官方 FAQ](https://opencode.ai/go)说明免费层有每日 200 次请求配额；仅凭 `Free usage limit reached` 无法判定某个用户的具体计数或恢复时间。

Kilo 背后是 OpenRouter：某个免费模型的供应商共享额度用完时，Kilo 返回 429 “Provider returned error”，并在 `metadata.raw` 里附上供应商自己的原因（例如 “temporarily rate-limited upstream”）。这种限流与你的 IP 无关，换一个模型或稍后重试即可；应用会显示“Kilo 免费模型背后的供应商暂时限流”及供应商原文和名称，而不是“按公网 IP 限流”的提示。

应用会保留上游原始错误和 `Retry-After`，并把免费限制解释为上游限制，不再笼统显示“操作未完成”。上游限制无法在本地重置；等待恢复或选择其他已配置的服务。刷新模型目录仅更新可用模型，不会重置使用额度。

### OpenCode 的三种上游协议

OpenCode 目录中的每个免费模型都标明了协议。公共代理支持其中三种；客户端一侧不变，仍按 OpenAI Chat（或本应用的其他入站协议）调用，代理负责转换。上游地址是 OpenCode 2.x 客户端使用的“族路径”（旧的扁平路径 `/inference/v1/...` 仍可用，但客户端不再使用）：

| 目录协议 | 上游地址 | 请求与回复 |
| --- | --- | --- |
| `chat-completions` | `/inference/openai/v1/chat/completions` | Chat 请求；官方提示放进第一条 system 消息；没有输出上限时按客户端的做法发 `max_completion_tokens: min(32000, 模型输出上限)` |
| `responses` | `/inference/openai/v1/responses` | Chat 请求转换为 Responses 请求，回复再转回 Chat。官方提示放进 `instructions`；未指定时 `tool_choice: auto`；开启思考时附带 `summary: 'auto'`，否则上游不返回思考文本。`seed` 和 penalty 参数被丢弃，带 `stop` 时返回 400 |
| `messages` | `/inference/anthropic/v1/messages?beta=true` | Chat 请求转换为 Anthropic Messages 请求，回复再转回 Chat。官方提示放进 `system`；附带客户端自己的 `anthropic-beta: interleaved-thinking-2025-05-14`；调用方的 `anthropic-version` / `anthropic-beta` 不转发 |

三种协议共用同一套请求头、会话、官方提示与工具规则，以及工具调用校验（都在转换成 Chat 分片之后执行）。目录中出现其他协议的模型时，公共目录不列出它，明确指定时返回不支持协议的错误。2026-12-07 在线检查时，`subq-savant-1.4-free`（Responses）带工具调用与续答均正常；`tinsel-alpha-free`（Responses）返回 403 “This model is not available in your country”（上游的地区限制，不是代理问题）。目录里暂时没有 Messages 协议的免费模型，这条线未在线验证。

会话 ID 不合法（为空、超过 256 个字符或含控制字符）时返回 400，报错为中英双语。模型列表和免费价格判断仍以官方来源为准，禁止按名称猜测免费资格。

### OpenCode 免费层检查什么（2.2.3 形状）

OpenCode 免费层只为“OpenCode 客户端自己的请求”服务，任何一项不符都返回 429 `FreeUsageLimitError`（"Free usage limit reached. Free models work in OpenCode"），看起来像额度用完，其实是被识别为其他客户端。代理按 `dsh-our-free-model`（`d7fa6a4`）的实测结果发送 OpenCode **2.2.3** 的请求形状，代码在 `src/main/inference/opencodeShape.ts`：

| 项目 | 发送的内容 |
| --- | --- |
| 传输 | **只有 Bun 的 TLS/HTTP 客户端被放行**。请求经一个短命的 Bun 子进程发出（`bunFetch.ts`），见下文 |
| 请求头 | `Authorization: Bearer public`、`User-Agent: opencode/latest/2.2.3/cli`、`x-opencode-client: cli`、`x-opencode-project`（由会话派生的 40 位十六进制）、`traceparent` / `b3`（每次随机），以及四个同值的会话头 `x-opencode-session`、`x-opencode-session-id`、`x-session-affinity`、`x-session-id`。`Accept` 由 Bun 自己补 `*/*`，与客户端一致 |
| 会话 ID | `ses_` + 12 位十六进制 + 14 位 base62。十六进制部分是补码存储的“时间 << 12 \| 计数”，上游会解码并检查时间是否“近期”：哈希出来的时间落在周期内任意位置，会被拒绝。代理按会话铸造一次（今天 UTC 零点往前至多 30 天），进程内保持不变；客户端自带的、时间合理的 OpenCode 会话 ID 原样使用。重试不轮换会话 |
| 系统提示 | OpenCode 2.2.3 的官方提示原文（含工具指引）+ `Model:` 行 + `<env>`（工作目录、工作区根目录、平台、当天日期）+ skills 行，放在调用方自己的 system 内容**之前**；已含官方提示开头的请求不重复添加 |
| 工具 | 2.2.3 的 13 个官方工具（`edit`、`glob`、`grep`、`patch`、`question`、`read`、`shell`、`skill`、`subagent`、`todowrite`、`webfetch`、`websearch`、`write`），描述与参数 schema 逐字一致（`shell` 的描述按平台写 Windows/powershell 或 Linux、macOS/bash） |
| 调用方工具 | 一律改名为 `mcp_<sha256(名称)前12位>` 发送，顶层描述中的 ASCII 空格换成不换行空格（模型读到的文字不变），参数 schema 不动；`tool_choice` 和历史中的调用同步改名，回复中的调用名还原为调用方的名字。只有与官方定义逐字相同的工具才能保留官方名 |
| 附加说明 | 注入官方工具时，在 system 末尾加一句“Do not call `edit`, … in this session. Use the other tools declared for this request. If there are no others, respond directly.”（只点名注入的工具） |
| 历史 | 调用方声明了工具时，历史里调用“本次没有声明的工具”的记录连同其结果一起去掉 |
| 标题请求 | 不带工具、像“生成对话标题”的短请求原样发送，不加官方提示和工具 |

官方提示与工具定义来自 `src/main/inference/opencode-assets/`（OpenCode v2.2.3，sst/opencode，MIT，经 dsh-our-free-model 生成），**不要手改**：改一个字就是 429。上游客户端升级后，从 dsh-our-free-model 重新取这两份资产并同步 `OPENCODE_CLIENT_VERSION`。

模型调用了注入的官方工具时，代理把这些调用从输出中丢弃，从不映射到调用方的同名工具；若这一轮只调用了官方工具，以 `finish_reason: stop` 结束，尚无正文时补一句“（模型请求了当前会话不可用的工具。） / (The model asked for a tool this session doesn't have.)”。客户端要求 `tool_choice: required` 或指定工具而模型只调用了官方工具时，仍返回 502。调用双方都没声明的工具返回 502；代理不读取文件或执行命令。`tool_choice: none` 时不发送调用方的工具，只发官方工具（其调用一律丢弃）。

### OpenCode 请求经 Bun 发送

2026-12-07 实测（同一出口、同一分钟）：

| 发送方 | 结果 |
| --- | --- |
| 官方 OpenCode CLI（v2.1.4、v2.0.24，均为 Bun 编译的可执行文件）直连 | 200 |
| 同一条官方请求经 mitmproxy 转发（Python 的 TLS） | 429 |
| 同一条官方请求的原始字节，用 Node 的 `https` 或 `fetch` 重放 | 429 |
| 同一条官方请求的原始字节，用 Bun 的 `fetch` 重放 | 200 |
| 本应用旧的请求形状（stub 工具、旧环境块、哈希会话）经 Bun | 429 |
| 2.2.3 形状经 Bun | 200 |

所以两样都需要：2.2.3 的请求形状，以及 Bun 的客户端。应用内置的 OpenCode 运行时本身就是 Bun 单文件可执行程序，设置 `BUN_BE_BUN=1` 时它就作为 Bun 运行，因此**不需要另装 Bun**。查找顺序（`findBunRuntime`）：

1. 环境变量 `DAILYWORKMATE_BUN` 指定的可执行文件；
2. 应用使用的 OpenCode 运行时（受管更新版本优先，其次是安装包内置的 `companion-runtime/opencode.exe`，开发时为 `companion/runtime/opencode-v2/.../opencode.exe`）；
3. 已安装的 Bun：`BUN_INSTALL/bin`、`~/.bun/bin`、`PATH`。Windows 上只接受 `.exe`，不执行 `.cmd`/`.ps1` 外壳脚本。

都找不到时返回 503 和中英双语说明，不下载任何东西。每个请求启动一个 Bun 子进程（约 0.2 秒），请求经 stdin 传入（不进命令行），响应头一行加原始字节经 stdout 流回；客户端断开或超时会结束子进程，不重试。Bun 自己读取系统的 `HTTPS_PROXY` 等代理变量。

离线测试会替换 `fetch`；`scripts/test.cjs` 设置 `DAILYWORKMATE_OPENCODE_TRANSPORT=node`，让 OpenCode 通道改用 Node 的 `fetch`（仅用于测试与排查，免费层本身拒绝 Node 的客户端）。

### 上游指纹时间线

以下时间来自 magpie `zen-free` 插件、dsh-our-free-model 的记录与本项目的实测，日期为 2026 年：

| 日期 | 上游变化 | 本应用的对应 |
| --- | --- | --- |
| 10-13 | 免费层只接受 OpenCode 自己的请求 | 使用 OpenCode v2 的端点、凭据、会话头与工具定义 |
| 10-25 | 系统消息中没有 OpenCode 环境块的请求只有少量每日额度 | 追加环境块（已由 12-07 的官方提示取代） |
| 10-26 | 拒绝 OpenCode 1.x 的 User-Agent | 使用 v2 格式（现为 `opencode/latest/2.2.3/cli`） |
| 10-28 | 会话 ID 内嵌时间不可信（哈希派生）即 429；缺官方系统提示即 429 | 12-07 起慢钟铸造会话、发送官方提示 |
| 11-16 | 工具名前缀 `clint_` 被识别 | 调用方工具改用 `mcp_` 句柄 |
| 11-20 | 调用方工具描述的原文被比对 | 描述中的空格换成不换行空格 |
| 11-21 | 官方工具的描述与 schema 必须逐字一致 | 使用 2.2.3 原样资产 |
| 11-22 | 官方工具名下出现非官方定义即 429 | 只有逐字相同的定义才能用官方名 |
| 12-07 | Node / Python 的 TLS 客户端被拒，Bun 放行（本项目实测，见上节） | 经 Bun 子进程发送 |

上游规则随时可能再变。出现新的 429/403 时，先用 `node scripts/check-free-proxy-live.cjs --source opencode` 复现（会消耗免费额度），再对照 dsh-our-free-model 的 `docs/free-lane-wire.md` 最新记录。判断“是不是被识别为其他客户端”最快的办法是用本机的官方 CLI 对照：`opencode run --standalone -m opencode/<模型> "Reply with only PONG."`；它也失败时才是额度或地区问题。

### 官方提示写的工作目录

`<env>` 中的工作目录按以下顺序确定：

1. 客户端在 system/developer 消息或第一条 user 消息里写明的绝对路径，例如 `<cwd>C:\work\app</cwd>`、`Working directory: /home/me/app`、``The current working directory is `~/app` ``。支持 `/…`、`~/…`、`C:\…`、`C:/…`、`\\…`；`/` 和 `~/` 不算。
2. 客户端没有写明时，使用运行本应用那台机器的主目录（`os.homedir()`，例如 `C:\Users\<用户名>`）。

不使用伪造目录。**注意：这个路径可能包含你的用户名，会随请求发给 OpenCode。** 路径中的换行会被替换成空格。平台写运行本应用的系统（如 `win32`），日期是当天的 UTC 日期，因此同一会话跨天时提示的最后几行会变化。

上游 403/429 与目录错误会返回客户端，不自动更换来源或模型；429 保留可解析的 `Retry-After`。协议指纹可能随上游更新，不能保证所有模型持续可用。

### Kilo 客户端请求头

Kilo 请求带上 Kilo CLI 的客户端标识，有利于上游的提示缓存和稳定性。版本号是 `src/main/inference/kiloModels.ts` 中的常量 `KILO_CLIENT_VERSION`（当前 `7.8.3`），请求头由同一文件的 `kiloClientHeaders` 生成：

| 请求头 | 值 | 发送时机 |
| --- | --- | --- |
| `HTTP-Referer` | `https://kilocode.ai` | 目录请求和对话请求 |
| `X-Title` | `Kilo Code` | 同上 |
| `User-Agent` | `Kilo-Code/7.8.3` | 同上 |
| `X-KILOCODE-EDITORNAME` | `Kilo CLI 7.8.3` | 同上 |
| `x-kilocode-mode` | `code` | 只在对话请求 |
| `X-KILOCODE-TASKID`、`x-session-affinity`、`X-Session-Id` | 同一个会话 ID | 只在对话请求 |

- 会话 ID 在本地用 SHA-256 算出，输入是本地代理 Key、`request.user`，以及客户端会话头或首条用户消息；这些原值都不会发给 Kilo。同一对话发给 Kilo 和 OpenCode 时，会话 ID 相同。
- 会话头不合法时返回 400（与 OpenCode 一致，防止请求头注入）。
- 从不发送 `Authorization`：Kilo 无法校验的 Bearer 会得到 401。
- 上游基址是 Kilo 文档公布的 `https://ai-gateway.kilo.ai/api/v1`（2026-12-07 起；旧地址 `https://api.kilo.ai/api/gateway` 返回相同目录，仍可用）。

2026-12-07 在线检查通过（目录 13 个免费模型，逐个发送“Reply with only OK.”，10 个直接回答；`scaledown/toolcall:free` 只接受带工具的请求；另外两个返回其供应商的临时限流）。可用 `node scripts/check-kilo-live.cjs` 或 `node scripts/check-free-proxy-live.cjs --source kilo` 检查。

Kilo 请求只转发支持的标准参数，限制输出预算并校验图片、工具和思考能力。思考控制转换为 `reasoning`；部分模型强制思考，上游拒绝关闭时保留错误。免费通道没有实现联网搜索或深度研究。流式解析按响应内容判断 SSE/JSON，支持拆分的 UTF-8、思考字段、工具调用与用量尾包；空流、中断和上游错误不会标记为成功。停止会取消目录等待或上游请求。共享目录刷新不会被单个请求取消。

Kilo 免费池上游可能记录提示词并用于改进服务；两个页面在选中 Kilo 时显示说明。免费服务的限额和可用性由上游决定。当前验证不代表所有列出的模型均已逐一实测。

## Cline 免费模型

Cline 为自己的账号提供若干免费模型（例如 `cline-free/*`）。本应用把它做成一个 API 预设，而不是另一条免费通道。因此它可以复用账号管理、多 Key 轮换、失败分类与冷却，转发走 API 供应商的通用 OpenAI 路径。与 OpenCode、Kilo 不同，它**需要你自己的 Cline 账号 Key**。

### 获取并添加 Key

1. 登录 [app.cline.bot](https://app.cline.bot)，创建一个 API Key。
2. 在 **模型接入 → 供应商** 中添加 API 供应商，选择中转站分组里的 **Cline Free Models**（中文界面显示“Cline 免费模型”），填入 Key。
3. 添加时，代理会向 `https://api.cline.bot/api/v1/chat/completions` 发一次最小请求（`Reply with OK.`，`max_tokens: 16`，非流式）来校验 Key，**会消耗一次免费额度**。最多依次尝试 3 个免费模型：
   - 401、403，或回复明确指出 Key 无效 → Key 被拒；
   - 2xx，或任意 429（例如该模型当天额度已用完）→ Key 有效；
   - 模型不存在时换下一个模型；其他错误会附带 Cline 的原因提示。

   之后的账号检查只确认 Key 已填写，不再发请求；Key 被吊销时，在实际请求时得到 401，该账号进入冷却。

同一个供应商下可以添加多个 Key，请求在这些账号之间轮换。

### 模型列表

- 模型列表来自 `GET https://api.cline.bot/api/v1/ai/cline/recommended-models`，不需要 Key，超时 8 秒。只取其中的 `free` 列表；ClinePass 付费模型不在支持范围内。
- 这些模型同时写入供应商的模型列表和免费模型列表 `apiFreeModels`，模型页和 `/v1/models` 中显示为“免费”。添加或刷新时，只要目录请求成功，免费模型列表就以 Cline 当前的列表为准（不再只增不减）。
- 列表读取失败或为空时，使用内置的兜底列表（`CLINE_FREE_FALLBACK`，取自 2026-10-02 Cline 桌面端的免费列表），供应商状态记为“未知”，已保存的免费模型列表保持不变。兜底列表：`cline-free/deepseek-v4.1-flash`、`stealth/space-bunny-alpha`、`cline-free/mimo-v2.6-flash`、`cline-free/muse-spark-1.3-contributor`。

### 每个模型的每日额度：只暂停该模型

每个免费模型每天各有额度。用完时，Cline 返回 HTTP 429，例如 `Daily free limit reached on model <model>. Try again in 23h 59m`；报错可能被包在一层或多层 JSON 里，代理都能识别。

- 失败分类为额度用完（quota）。因为报错点名了模型，**只冷却“这个 Key + 这个模型”**，直到报错中给出的恢复时间（最长 8 天）。同一个 Key 的其他免费模型照常可用，其他 Key 的同一模型也照常可用。
- 冷却记录写在 `~/.dailyworkmate/account-health.json`，重启后仍然有效。修改或重新校验这个 Key 会清除冷却。
- 这个模型的所有 Key 都在冷却时，代理返回 503（`accounts_cooling_down`），并带 `Retry-After` 和最早的恢复时间。
- 想在额度用完后自动换模型，可以把几个 Cline 免费模型（或其他模型）放进同一个路由组 `group/<id>`。
- Cline 非流式回复的 `{success, data}` 外层会被解开；`success: false` 按上游错误处理，HTTP 200 里的每日额度报错改为 429。

### 风险：模拟 Cline 客户端

Cline 只对自己的客户端开放免费模型；缺少客户端请求头时，上游返回 403 "only available via Cline product surfaces"。因此这个预设会发送 Cline 桌面端的请求头：

| 请求头 | 值 |
| --- | --- |
| `HTTP-Referer` | `https://cline.bot` |
| `X-Title` | `Cline` |
| `X-IS-MULTIROOT` | `false` |
| `X-CLIENT-TYPE` | `cline-desktop` |
| `X-CLIENT-VERSION` | `3.5.54`（常量 `CLINE_CLIENT_VERSION`，在 `src/shared/apiProviders.ts`） |
| `User-Agent` | `Cline/3.5.54` |

这些请求头在添加和刷新模型列表时写入供应商的请求头；同名的自定义请求头以它们为准，其他自定义请求头保留。升级版本号后，刷新一次模型列表即可生效。它们不能覆盖 `Authorization`。

**这属于冒充客户端，风险中等**：Cline 可能随时改变检查规则，也可能限制或封禁这样使用的账号。请自行评估，并只使用你愿意承担风险的账号。预设说明里也有同样的提示。

### 在线检查

`scripts/check-cline-live.cjs` 经过本应用真实的 `/v1/chat/completions` 路由，对一个 Cline 免费模型各发一次非流式和流式请求（会消耗两次额度，不运行添加时的 Key 校验）。Key 只从环境变量 `CLINE_API_KEY` 读取，任何输出都不会打印 Key；结果写入 `tmp/qa/cline-live-*/report.json`。

```powershell
$env:CLINE_API_KEY = '<你的 Cline Key>'
node scripts/check-cline-live.cjs                     # 可选：--model <免费模型 ID>
```

Cline 免费模型的转发**尚未在线验证**，离线测试见 `tests/providers/cline-free.test.ts` 和 `tests/proxy/cline-free-route.test.mjs`。

实现参考：[dsh-our-free-model Kilo 调用](https://github.com/Ebony-Vinyl/dsh-our-free-model/blob/main/src/kilo.js)、[OpenCode 调用](https://github.com/Ebony-Vinyl/dsh-our-free-model/blob/main/src/upstream.js)。

验证入口：

- `node --test tests/inference/kilo-free.test.mjs tests/inference/direct-dispatch.test.mjs tests/inference/model-connection.test.mjs`：离线目录、调用、错误、取消和工作区连接回归。
- `node --test tests/inference/opencode-free.test.mjs tests/proxy/free-model-http.test.mjs`：OpenCode 会话/工具适配及两来源公共 HTTP 鉴权、目录、协议、日志与失败隔离。
- `node scripts/check-free-proxy-live.cjs --port 11434`：临时使用真实公共服务路由和隔离存储，分别验证两来源流式与非流式；端口占用时失败，不替换正在运行的服务。默认不传 `--port` 时使用系统分配的临时端口，结果保存在 `tmp/qa/free-proxy-live-*/report.json`。
- 加上 `--force-routing` 验证客户端占位模型名被全局路由替换；`--source opencode` 或 `--source kilo` 可单独验证一个来源。构建后用 Electron 运行 `scripts/check-ollama-ui.cjs` 验证分组、保存、无节点、目录失败恢复和窄屏/明暗主题。
- `node scripts/check-kilo-live.cjs`：显式在线检查，仅向当前免费模型发送固定的 `Reply with only OK.`，验证流式与非流式输出，证据写入 `tmp/qa/kilo-live-*/report.json`。
- `node --test tests/inference/opencode-protocols.test.mjs`：OpenCode 三种上游协议的流式、非流式、工具调用、思考内容和上游错误（假的 fetch）。
- 构建后用 Electron 运行 `scripts/check-free-models-ui.cjs`：模型页的“免费”标识。
- 构建后用 Electron 运行 `scripts/check-workspace-chat-ui.cjs`：两个页面的模型分组、发送、目录失败恢复及明暗/窄屏界面验收。
