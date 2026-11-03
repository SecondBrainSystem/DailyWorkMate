# Provider Adaptation Guides

这些文档记录内置供应商的认证方式、默认模型、适配状态和后续教程入口。更新模型或新增供应商能力时，优先同步对应供应商文档。

| Provider ID | 文档 |
| --- | --- |
| deepseek | [DeepSeek](deepseek.md) |
| glm | [GLM](glm.md) |
| kimi | [Kimi](kimi.md) |
| minimax | [MiniMax](minimax.md) |
| mimo | [Mimo](mimo.md) |
| perplexity | [Perplexity](perplexity.md) |
| qwen | [Qwen](qwen.md) |
| qwen-ai | [Qwen AI](qwen-ai.md) |
| zai | [Z.ai](zai.md) |

通用适配流程：

1. 在网页登录供应商官网，使用 DevTools 录制登录、发起对话、流式响应、删除会话和模型切换。
2. 更新 `src/main/providers/builtin/<provider>.ts` 的默认模型和模型映射。
3. 更新对应 `src/main/proxy/adapters/<provider>.ts` 的请求体、响应解析、会话创建/删除逻辑。
4. 在供应商管理中添加账号，在模型管理中确认默认模型和自定义模型都能保存。
5. 用 OpenAI-compatible `/v1/chat/completions` 验证流式、非流式、多轮、工具调用、清理对话记录。

## Built-in defaults / 内置默认模型

| Provider | Default models |
| --- | --- |
| DeepSeek | deepseek-v4-flash, deepseek-v4-pro |
| GLM | GLM-5.1 |
| Kimi | Kimi-K2.6 |
| MiniMax | MiniMax-M2.7 |
| Mimo | MiMo-V2.5-Pro, MiMo-V2.5, MiMo-V2-Flash |
| Perplexity | Auto |
| Qwen | Qwen3.6, Qwen3.7-Max, Qwen3.5-Flash, Qwen3-Max, Qwen3-Max-Thinking-Preview, Qwen3-Coder |
| Qwen AI | Qwen3.7-Max, Qwen3.6-Plus, Qwen3.6-35B-A3B, Qwen3.6-27B, Qwen3-Coder |
| Z.ai | Temporarily unavailable due to frontend captcha risk control / 受前端验证码风控限制，暂不可用 |

## API Key 供应商预设 / API key presets

除了上面的网页逆向供应商，还可以在 **模型接入 → 供应商 → 添加 API 供应商** 中用自己的 API Key 接入下列服务。预设定义在 `src/shared/apiProviders.ts`，添加与模型列表逻辑在 `src/main/providers/apiProviders.ts`。添加对话框按厂商、中转站、本地服务分组，支持搜索；也可以选 **OpenAI Compatible** 填写任意 OpenAI 兼容地址。

### 三种协议的地址

每个预设区域登记最多三个地址：

| 地址 | 用途 |
| --- | --- |
| Chat 基址 | OpenAI Chat Completions，默认转发路径；模型列表也从这里读取 |
| Anthropic 基址 | Anthropic Messages。`/v1/messages` 请求原样直通（保留 `cache_control`、思考签名和工具 id，转发 `anthropic-beta`）；OpenAI 格式的请求在模型 ID 含 `claude` 时也改走这里。协议本身是 Anthropic 的预设（Anthropic Claude）总是走这里 |
| Responses 基址 | 只登记和保存，目前转发不使用 |

已添加的供应商可以在卡片菜单的 **供应商设置** 中修改自定义请求头、Anthropic 地址和 Responses 地址；修改 Chat 地址需要删除后重新添加。

### 套餐 Key 规则

- 标为 **plan** 的区域是 Coding Plan、Token Plan 一类的套餐地址。**套餐 Key 只能用于套餐地址**。既有套餐又有按量 Key 时，同一个预设添加两次，分别选对应区域。
- 供应商 ID：默认区域为 `api-<preset>`，其他区域为 `api-<preset>-<region>`，所以同一预设的按量和套餐可以并存。
- 套餐地址往往没有模型列表，或列表里不是套餐可用的模型。标 † 的区域内置了静态模型列表；标 § 的预设不请求模型列表，直接用静态列表。用静态列表时供应商状态显示为“未知”。静态列表需要随厂商调整手动维护。

### 模型列表与鉴权

- 依次尝试 `{base}/models`、`{base}/v1/models`、`{origin}/v1/models`、`{origin}/models`，遇到 404 换下一个；最多读取 10 页。
- 先用 `Authorization: Bearer`，被拒（401/403）时改用 `x-api-key` 再试，并记住成功的方式；之后的刷新和转发都用这种方式。
- 标 ‡ 的本地服务可以不填 Key，每个供应商只能有一个不填 Key 的账号。
- 自定义请求头：名称须是 RFC 7230 token，不能设置 `host`、`content-length`、`connection`、`transfer-encoding`，值不能换行且不超过 4096 个字符，最多 32 个。自定义请求头不能覆盖鉴权头。
- API 供应商遇到“不支持某参数”的 400/422 时，会去掉该参数（或改名、取消强制 `tool_choice`、调低 `max_tokens`）后在同一账号重发，并记住 24 小时。
- 已知输出上限（来自 models.dev，只对登记了 models.dev 目录的预设查询）时，`max_tokens` 会被限制在上限以内。模型 ID 以 `:free` 结尾、供应商标为免费或 models.dev 价格为 0 的模型显示“免费”标识；不显示价格。

### 预设列表

#### 厂商 / Vendor

| Preset | ID | 区域或套餐 / Regions or plans | Chat | Anthropic | Responses |
| --- | --- | --- | --- | --- | --- |
| OpenAI | `openai` | api.openai.com | ✓ | — | ✓ |
| Anthropic Claude | `anthropic` | api.anthropic.com | — | ✓ (native) | — |
| Google Gemini | `gemini` | generativelanguage.googleapis.com | ✓ | — | — |
| DeepSeek | `deepseek` | api.deepseek.com | ✓ | ✓ | ✓ |
| 智谱 GLM | `zhipu` | 中国 · open.bigmodel.cn<br>**Coding Plan · open.bigmodel.cn** (plan)<br>International · api.z.ai | ✓ | ✓ | 部分 / some |
| Z.ai | `zai` | 按量 · Pay as you go<br>**Coding Plan** (plan) | ✓ | ✓ | 部分 / some |
| Moonshot Kimi | `moonshot` | 中国 · api.moonshot.cn<br>International · api.moonshot.ai | ✓ | ✓ | — |
| Kimi Code | `kimi-code` | **International · api.kimi.ai** (plan)<br>**中国 · api.kimi.com** (plan) | ✓ | ✓ | — |
| 阿里百炼 Qwen | `qwen` | 中国 · dashscope.aliyuncs.com<br>International · dashscope-intl | ✓ | ✓ | — |
| 千问 Token Plan | `qwen-token-plan` | **token-plan.maas.qianwenaiapi.com** (plan) † | ✓ | ✓ | — |
| 百炼 Token Plan | `bailian-token-plan` | **token-plan.cn-beijing.maas.aliyuncs.com** (plan) † | ✓ | ✓ | — |
| MiniMax | `minimax` | 中国 · api.minimaxi.com<br>International · api.minimax.io | ✓ | ✓ | — |
| 阶跃星辰 StepFun | `stepfun` | **Step Plan · 中国 api.stepfun.com** (plan)<br>按量 · 中国 api.stepfun.com<br>**Step Plan · International api.stepfun.ai** (plan)<br>Pay as you go · International api.stepfun.ai | ✓ | ✓ | — |
| 小米 MiMo | `xiaomi` | **Token Plan · 中国** (plan)<br>**Token Plan · Singapore** (plan)<br>**Token Plan · Europe** (plan)<br>按量 · Pay as you go | ✓ | ✓ | ✓ |
| 火山方舟 Volcengine Ark § | `volcengine` | **Coding Plan** (plan) †<br>**Agent Plan** (plan) †<br>按量 · Pay as you go | ✓ | 部分 / some | ✓ |
| 百度千帆 Qianfan § | `baidu-qianfan` | **Token Plan 个人版 / Personal** (plan) †<br>**Token Plan 企业版 / Enterprise** (plan) †<br>按量 · Pay as you go | ✓ | ✓ | ✓ |
| 腾讯云 Tencent Cloud | `tencent-cloud` | **Token Plan · 中国** (plan) †<br>TokenHub 按量 · 中国<br>TokenHub Pay as you go · Global<br>**企业版 Token Plan · 中国** (plan) †<br>**Enterprise Token Plan · Global** (plan) † | ✓ | ✓ | 部分 / some |
| 华为云 MaaS | `huaweicloud` | **Token Plan** (plan) †<br>按量 · Pay as you go | ✓ | ✓ | — |
| xAI Grok | `xai` | api.x.ai | ✓ | ✓ | ✓ |
| Mistral | `mistral` | api.mistral.ai | ✓ | — | — |
| Groq | `groq` | api.groq.com | ✓ | — | ✓ |
| Ollama Cloud | `ollama-cloud` | ollama.com | ✓ | ✓ | — |
| Nous Portal | `nous` | inference-api.nousresearch.com | ✓ | — | — |

#### 中转站 / Relay

| Preset | ID | 区域或套餐 / Regions or plans | Chat | Anthropic | Responses |
| --- | --- | --- | --- | --- | --- |
| OpenRouter | `openrouter` | openrouter.ai | ✓ | ✓ | — |
| OpenCode Go | `opencode-go` | **opencode.ai/zen/go** (plan) | ✓ | ✓ | ✓ |
| 硅基流动 SiliconFlow | `siliconflow` | 中国 · api.siliconflow.cn<br>International · api.siliconflow.com | ✓ | — | — |
| NVIDIA NIM | `nvidia` | integrate.api.nvidia.com | ✓ | — | — |
| 魔搭 ModelScope | `modelscope` | api-inference.modelscope.cn | ✓ | — | ✓ |
| Together AI | `together` | api.together.xyz | ✓ | — | — |
| Fireworks | `fireworks` | api.fireworks.ai | ✓ | — | — |
| AiHubMix | `aihubmix` | aihubmix.com | ✓ | ✓ | — |
| 302.AI | `302ai` | api.302.ai | ✓ | ✓ | — |
| CherryIN | `cherryin` | open.cherryin.ai | ✓ | ✓ | ✓ |
| Cline Free Models | `cline` | api.cline.bot † | ✓ | — | — |
| OpenAI Compatible | `openai-compatible` |  | ✓ | — | — |

#### 本地服务 / Local

| Preset | ID | 区域或套餐 / Regions or plans | Chat | Anthropic | Responses |
| --- | --- | --- | --- | --- | --- |
| LM Studio ‡ | `lmstudio` | localhost:1234 | ✓ | — | — |
| oMLX ‡ | `omlx` | localhost:8000 | ✓ | ✓ | ✓ |
| MLX-Serve ‡ | `mlx-serve` | localhost:11234 | ✓ | ✓ | ✓ |

† 内置静态模型列表；§ 不请求模型列表；‡ 可以不填 Key。“部分”表示只有部分区域登记了该地址。Cline Free Models 的说明见 [免费模型连接](../free-models.md#cline-免费模型)。

预设的端点、套餐模型列表和说明参考 [yetone/magpie](https://github.com/yetone/magpie)（MIT）的 `internal/provider/presets.go`。Vertex、Bedrock、Azure 的认证方式特殊，暂未提供预设。
