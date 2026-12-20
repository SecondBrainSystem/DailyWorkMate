# 参考项目（ref）

本目录只记录本项目参考或移植过的开源项目：链接、许可证、上游文件与本项目文件的对照，以及**上次融合时的上游提交（基线）**。仓库里不放这些项目的代码副本。

- **平时不下载、不更新。** 只有决定融合某个项目的上游更新时，才临时取下它的代码比对，融合完成后再改这里的基线。
- 只看看有没有新提交，不算融合，不改基线。
- 临时副本放在仓库外（`%TEMP%\dwm-ref\<名称>`），用完可删。`.gitignore` 只允许本目录下的 `.md` 文件进入仓库。
- 第三方代码只读：不运行、不构建、不安装它的依赖。

## 总表

| 项目 | 链接 | 许可证 | 关系 | 基线提交 | 基线日期 |
| --- | --- | --- | --- | --- | --- |
| Chat2API | <https://github.com/xiaoY233/Chat2API> | GPL-3.0 | 本项目派生自它 | `59f03ab` | 2026-05-28 |
| magpie | <https://github.com/yetone/magpie> | MIT | 移植代码 | `68b31ce` | 2026-10-30 |
| magpie 社区插件 | <https://github.com/magpie-community/plugins> | MIT | 移植代码（`zen-free`） | `24d0d42` | 2026-10-30 |
| dsh-our-free-model | <https://github.com/Ebony-Vinyl/dsh-our-free-model> | MIT | 移植代码，协议参考 | `d7fa6a4` | 2026-12-07 |
| terminal-mcp | <https://github.com/elleryfamilia/terminal-mcp> | MIT | 移植代码 | 未记录 | — |
| agent-of-empires | <https://github.com/agent-of-empires/agent-of-empires> | MIT | 移植代码 | 未记录 | — |
| OpenAI Codex | <https://github.com/openai/codex> | Apache-2.0 | 协议参考，未复制代码 | 未记录 | — |
| models.dev | <https://github.com/anomalyco/models.dev> | MIT | 运行时数据源，无需融合 | 不适用 | — |

“未记录”表示移植时没有记下上游提交。下次融合时直接比较上游当前文件和本项目的对应文件，融合后补上基线。

## 对照表

### Chat2API

本项目的起点。两边没有共同的 git 历史：DailyWorkMate 的首个提交（2026-10-15）是一次导入，晚于上游的 `59f03ab`，上游此后没有新提交（2026-11-02 查看）。仓库已配置远程 `upstream`。

涉及范围：网页供应商的代理、适配器、OAuth、管理界面的大部分代码。上游的更新需要逐个提交手动移植，不能直接 `git merge`。

### magpie（yetone/magpie）

| 上游路径 | 本项目文件 | 内容 |
| --- | --- | --- |
| `internal/provider/presets.go` | `src/shared/apiProviders.ts` | API 预设的端点、套餐模型列表、说明 |
| `internal/provider/cline.go` | `src/shared/apiProviders.ts`、`src/main/providers/apiProviders.ts` | Cline 版本号、客户端请求头、免费模型源（`ClineVersion`、`clineHeaders`、`clineFree`、`clineFeed`） |
| `internal/gateway/routing.go` | `src/main/proxy/failureClass.ts`、`src/main/providers/apiProviders.ts` | 失败分类词表（`creditWords`、`usedUpWords`、`rateWords`、`longWords`、`tryAgainIn`、`resetsInWords` 等）、`clineFreeLimit` |
| `internal/gateway/fallback.go` | `src/main/proxy/failureClass.ts` | `quotaWords` |
| `internal/gateway/cline_envelope.go` | `src/main/proxy/forwarder.ts` | 拆开 Cline 的 `{success, data}` 包装 |
| `internal/provider/kilo.go` | `src/main/inference/kiloModels.ts` | Kilo CLI 版本与客户端请求头 |
| `internal/gateway/gateway.go` | `src/main/proxy/degradation.ts` | 学会降级（`optionalFields`、`refusedOptional`、`unforced` 等） |
| `internal/gateway/gateway.go` | `src/main/proxy/sessionAffinity.ts` | 会话请求头列表（`sessionHeaders`） |
| `internal/gateway/chat_call_ids.go` | `src/main/proxy/protocol/chatRepair.ts` | 补全工具调用 id、配对工具结果 |
| `internal/gateway/chat.go` | `src/main/proxy/protocol/thinkTags.ts` | 拆分开头的 `<think>` 块（`chatDecoder.text`、`afterThought`） |
| `internal/gateway/responses.go` | `src/main/proxy/protocol/responses.ts`、`responsesStream.ts` | Responses 转换：custom 工具的 schema、结束原因与用量映射、事件顺序 |
| `internal/gateway/custom_tool.go` | `src/main/proxy/protocol/responsesStream.ts` | custom 工具的流式输出（`customStream`） |
| `internal/catalog/samemodel.go` | `src/main/catalog/sameModel.ts` | 跨厂商的同名模型归一化（有两处有意不同，见文件头） |

计划与分工记录：`docs/magpie-integration-plan-2026-10-30.md`。WP15（联网搜索注入）、WP16（隐私遮蔽）、WP17（中间件）尚未实现，对应上游 `internal/gateway/search.go`、`search_api.go`。

### magpie 社区插件（magpie-community/plugins）

`packages/zen-free` 的版权人为 xiaozhou26（MIT）。

| 上游路径 | 本项目文件 | 内容 |
| --- | --- | --- |
| `packages/zen-free/provider.mjs` | `src/main/inference/opencodeEnvironment.ts` | 从客户端文本中找工作目录（`statedDirectory()`） |

2026-12-07 起 OpenCode 免费通道改按 dsh-our-free-model 的 2.2.3 形状发送：zen-free 的环境块（`environment()`、`addEnvironment()`）、上游路径（`PATHS`）与占位工具（`CORE_TOOLS`，原 `opencodeToolDefinitions.ts`）已不再使用，见下节。

`docs/free-models.md` 中 OpenCode 免费层 429/403 的时间线也来自该插件的记录；出现新的限流时先看它的最新提交。

### dsh-our-free-model（Ebony-Vinyl/dsh-our-free-model）

| 上游路径 | 本项目文件 | 内容 |
| --- | --- | --- |
| `src/o2a/identity.js`、`headers.js`、`version.js`、`gateway-body.js` | `src/main/inference/opencodeShape.ts` | 会话 ID 铸造（慢钟、补码编码）、客户端请求头、2.2.3 版本号、Chat 体的默认用量与输出上限 |
| `src/o2a/official-prompt.js`、`official-tools.js` | `src/main/inference/opencodeShape.ts` | 官方系统提示（工具指引、`<env>`、skills 行）与 13 个官方工具的渲染 |
| `src/o2a/tool-renames.js`、`toolshape.js` | `src/main/inference/opencodeShape.ts` | 调用方工具改名为 `mcp_<sha256[:12]>`、描述换 NBSP、引用与历史同步、追加官方工具 |
| `src/upstream.js`（`applyFingerprint`、`isTitleRequest`、`placeholderNote`、`endpointFor`） | `src/main/inference/opencodeShape.ts`、`opencodeTransport.ts` | 整体整形顺序、标题请求不整形、注入工具说明、族路径端点 |
| `src/o2a/assets/ofm-agent-context.txt`、`ofm-tool-contracts.json` | `src/main/inference/opencode-assets/agent-context.json`、`tool-contracts.json` | OpenCode v2.2.3（sst/opencode，MIT）的系统提示与工具定义，原样（提示转存为 JSON 字符串） |
| `src/bun-fetch.js` | `src/main/inference/bunFetch.ts` | 经 Bun 子进程发请求（设计参考，代码重写；改为用应用内置的 OpenCode 运行时 `BUN_BE_BUN=1`） |
| `src/kilo.js`（`classifyKilo`） | `src/main/inference/freeTransport.ts` | 解包 `metadata.raw` 中供应商的原始错误 |
| `src/kilo.js`（`KILO_BASE`） | `src/main/inference/kiloModels.ts` | 网关基址 `https://ai-gateway.kilo.ai/api/v1` |
| `src/kilo.js` | `src/main/inference/kiloTransport.ts` | Kilo 免费通道调用（参考，未复制） |

上游 `src/o2a/` 最早移植自 opencode2api（GPL-3.0），2.8.6 起上游说明已重写为不共享文本；本项目本身为 GPL-3.0，两种来源都兼容。上游的协议记录在 `docs/free-lane-wire.md`、`docs/oc-free-transport.md`、`docs/opencode-assets.md`，融合时先读这三份。

### terminal-mcp（elleryfamilia/terminal-mcp）

| 上游路径 | 本项目文件 | 内容 |
| --- | --- | --- |
| `src/utils/keys.ts` | `src/shared/terminalKeys.ts` | 按键名到终端输入序列 |

### agent-of-empires（agent-of-empires/agent-of-empires）

| 上游路径 | 本项目文件 | 内容 |
| --- | --- | --- |
| `src/tmux/detect/manifests/{claude,codex,opencode,shared}.toml` | `src/shared/agentScreenRules.ts` | 判断智能体在等待用户的屏幕规则 |

### OpenAI Codex（openai/codex）

| 上游路径 | 本项目文件 | 内容 |
| --- | --- | --- |
| `codex-rs/tui/src/terminal_program_status.rs` | `src/shared/terminalActivity.ts`、`src/main/terminal/mirror.ts` | OSC 7501 任务状态报告的格式（按协议重新实现） |

说明见 `docs/terminal-activity.md`。

### models.dev（anomalyco/models.dev）

运行时读取 `https://models.dev/api.json`（`src/main/catalog/modelsDev.ts`），用于输出上限和免费判断。没有移植代码，不需要融合；接口格式变化时改 `modelsDev.ts`。

## 融合上游更新的步骤

以 magpie 为例（PowerShell）：

```powershell
# 1. 看有没有新提交（只读远程引用，不下载代码）
git ls-remote https://github.com/yetone/magpie.git HEAD

# 2. 决定融合时，取到仓库外的临时目录（文件内容按需下载）
git clone --filter=blob:none https://github.com/yetone/magpie.git "$env:TEMP\dwm-ref\magpie"

# 3. 只看对照表里的路径自基线以来的变化
git -C "$env:TEMP\dwm-ref\magpie" log --oneline 68b31ce..HEAD -- internal/provider internal/gateway internal/catalog
git -C "$env:TEMP\dwm-ref\magpie" diff 68b31ce HEAD -- internal/gateway/routing.go
```

4. 按变化修改本项目文件，保留文件头的出处注释（格式：`Adapted from <owner>/<repo> (<许可证>): <上游路径>`）。
5. 运行相关测试。
6. 更新本文件：总表的基线提交和日期，对照表的新增或删除行；在 `update/CHANGELOG.md` 记一笔。
7. 删除临时副本。

Chat2API 已配置远程 `upstream`：用 `git ls-remote upstream HEAD` 查看，融合时 `git fetch upstream` 后用 `git log 59f03ab..upstream/main` 和 `git diff 59f03ab upstream/main` 逐个移植。

一次查看全部项目有没有新提交：

```powershell
'xiaoY233/Chat2API','yetone/magpie','magpie-community/plugins','Ebony-Vinyl/dsh-our-free-model','elleryfamilia/terminal-mcp','agent-of-empires/agent-of-empires','openai/codex' |
  ForEach-Object { '{0,-36} {1}' -f $_, (git ls-remote "https://github.com/$_.git" HEAD).Substring(0, 7) }
```

## 新增参考项目

1. 在总表加一行，写一节对照表。
2. 移植的文件写上出处注释；MIT 等许可证要求保留版权声明的，同时补到仓库根目录的 `NOTICE`。
3. 在 `README.md` 和 `README_CN.md` 的致谢表中加一行。
