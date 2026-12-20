# 参考项目（ref）

本目录记录本项目参考或移植过的开源项目：链接、许可证、上游文件与本项目文件的对照，以及**上次融合时的上游提交（基线）**。

- 持续跟进的项目（motty、T3 Code）在本目录下放一份本地副本（`ref/motty`、`ref/t3code`），方便随时比对上游更新。其他项目需要融合时再取，用完可删。
- 副本**只留在本机**：`.gitignore` 只允许本目录下的 `.md` 文件进入仓库，换电脑后用 `npm run ref -- update motty t3code` 取回。
- 只看看有没有新提交、或只更新了副本，都不算融合，不改基线。
- 第三方代码只读：不修改、不运行、不构建、不安装它的依赖。副本里的 `AGENTS.md`、`CLAUDE.md` 是上游自己的开发规范，不适用于本项目。

```powershell
npm run ref                          # 各项目的基线、上游最新提交，有没有新提交
npm run ref -- update                # 更新本机已有的副本（update <名称> 取回或更新指定项目）
npm run ref -- diff motty            # 基线以来上游改了什么（提交列表和文件统计）
npm run ref -- diff motty internal/sshconn    # 只看对照表里的某个路径，显示完整差异
```

名称就是副本的文件夹名（仓库名的小写）。脚本是 `scripts/ref.cjs`，只读取下面的总表。

## 总表

| 项目 | 链接 | 许可证 | 关系 | 基线提交 | 基线日期 |
| --- | --- | --- | --- | --- | --- |
| Chat2API | <https://github.com/xiaoY233/Chat2API> | GPL-3.0 | 本项目派生自它 | `59f03ab` | 2026-05-28 |
| magpie | <https://github.com/yetone/magpie> | MIT | 移植代码 | `68b31ce` | 2026-10-30 |
| magpie 社区插件 | <https://github.com/magpie-community/plugins> | MIT | 移植代码（`zen-free`） | `24d0d42` | 2026-10-30 |
| dsh-our-free-model | <https://github.com/Ebony-Vinyl/dsh-our-free-model> | MIT | 移植代码，协议参考 | `d7fa6a4` | 2026-12-07 |
| terminal-mcp | <https://github.com/elleryfamilia/terminal-mcp> | MIT | 移植代码 | 未记录 | — |
| agent-of-empires | <https://github.com/agent-of-empires/agent-of-empires> | MIT | 移植代码；重新实现其代理控制工具（Rust → TypeScript） | 未记录（控制工具参照 `2d9ccba`） | 2026-12-19 |
| Fibo | <https://github.com/majiayu000/fibo> | MIT | 重新实现其 Agent 状态、看板与提醒，`fibo run`（任务在看得见的终端里跑、结束后汇报），以及把汇报输入回发起者终端（Rust → TypeScript） | `481d149` | 2026-12-20 |
| motty | <https://github.com/t8y2/motty> | Apache-2.0 | 重新实现其终端功能（Go → TypeScript） | `e9f71e1` | 2026-12-17 |
| T3 Code | <https://github.com/pingdotgg/t3code> | MIT（仅源代码，不含商标） | 多智能体委派、远程工作区的设计参考；交互式总指挥的工具约定和指令按 `7dd93b9` 重新实现 | `88013c5` | 2026-12-17 |
| OpenAI Codex | <https://github.com/openai/codex> | Apache-2.0 | 协议参考，未复制代码；Responses 工具命名空间按 `8aedba0` 重新实现 | `8aedba0` | 2026-12-19 |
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
| `src/server/mcp/control.rs`、`src/server/mcp/wait.rs`（`2d9ccba`，重新实现） | `src/main/agents/commanderHub.ts` | 交互式总指挥的代理工具：带任务启动子代理、追加消息、等它结束这一轮、读取它的输出和屏幕、停止；子代理的权限不超过启动者 |

### Fibo（majiayu000/fibo）

用 TypeScript 重新实现，未复制 Rust 代码。Fibo 的 hook 是一段写 Unix socket 的 shell 命令；本项目让 Claude Code 用 HTTP hook 直接发到本机回环地址，且只写入本软件自有的 Claude Code 配置目录。

| 上游路径 | 本项目文件 | 内容 |
| --- | --- | --- |
| `crates/fibo-core/src/status.rs` | `src/shared/agentBoard.ts`、`src/main/agentBoard/service.ts` | 状态判定（等你回答 / 出错 / 等你验收 / 停了 / 做完了），“需要你”的先后顺序 |
| `crates/fibo-core/src/status_group.rs` | `src/shared/agentBoard.ts` | 看板分栏 |
| `crates/fibo-host/src/store/outcome_turns.rs` | `src/main/agentBoard/service.ts` | 按轮记住“标记完成”，新一轮自动重开 |
| `crates/fibo-host/src/agents/claude.rs`、`crates/fibo-host/src/agents/codex.rs` | `src/shared/agentTranscript.ts`、`src/main/agentBoard/transcripts.ts` | 读 Claude Code 对话日志和 Codex rollout 判断这一轮的状态 |
| `crates/fibo-host/src/content/mod.rs`、`content/result.rs`、`content/hook_question.rs` | `src/shared/agentTranscript.ts` | hook 事件、问题文本、“轮次结束时仍在等回答”的保护 |
| `crates/fibo-host/src/agents/hooks.rs`、`crates/fibo-host/src/host/client/hook.rs` | `src/main/agentBoard/claudeHooks.ts` | 要装的 hook 事件、识别并替换自己的条目、hook 与终端的对应 |
| `crates/fibo-app/src/workbench/board.rs`、`workbench/board/{column,card}.rs` | `src/renderer/src/components/companion/AgentBoardPanel.tsx` | 看板界面：分栏、卡片、标记完成与重开 |
| `crates/fibo-app/src/workbench/sidebar_machines.rs` | `src/shared/agentBoard.ts`（`nextNeedingYou`） | 跳到下一个等你的 |
| `crates/fibo-app/src/desktop.rs`、`workbench/notifications.rs` | `src/main/agentBoard/service.ts`、`src/main/agentBoard/ipc.ts` | 什么时候提醒：默认不提醒、窗口在前台不提醒、安静工作区不提醒、启动时的状态不算新消息 |
| `crates/fibo-host/src/control/run_agent.rs` | `src/main/agents/terminalRunner.ts`、`src/main/agents/agentTerminals.ts` | `fibo run`：给任务单独开一个可交互的终端启动 Agent，等它就绪后交给它任务 |
| `crates/fibo-host/src/host/report_back.rs` | `src/main/agents/terminalRunner.ts` | Agent 每结束一轮就把结果交回发起者；等回答或被打断的一轮不算结束 |
| `crates/fibo-host/src/host/report_back.rs` | `src/main/agents/commanderHub.ts`（汇报） | 交互式总指挥：代理的每轮结束、出错或等回答作为带标记的汇报，在总指挥空闲且没人输入时输入到它的终端；截断到 6000 字，每个代理只排最新一条，最多 20 条；等回答的汇报只让总指挥去问用户，不替用户批准 |
| `crates/fibo-core/src/agent_input.rs`、`crates/fibo-core/src/terminal.rs`（`find_prompts`） | `src/main/agents/commanderHub.ts`（`promptState`） | 只在空的输入行输入汇报；编号菜单和未发送的草稿都不算空 |

### motty（t8y2/motty）

motty 是 Go 写的桌面终端。两边语言和界面框架都不同，所以是按它的行为重新实现，不能直接合并它的提交；上游改了下表某个路径时，看差异里的行为变化，再改右边的文件。

| 上游路径 | 本项目文件 | 内容 |
| --- | --- | --- |
| `internal/sshconfig` | `src/main/ssh/config.ts` | 读取 `~/.ssh/config`：Include、ProxyJump、跳过只有通配符的 Host |
| `internal/sshconn` | `src/main/ssh/connection.ts`、`auth.ts`、`manager.ts`、`proxySocket.ts` | 连接、登录方式的顺序、跳板机、代理（在 ssh2 上实现） |
| `internal/sshconn/integration.go` | `src/main/terminal/shellIntegration.ts` | 不往用户 Shell 里打字就装好提示符标记（脚本是自己写的） |
| `internal/knownhosts` | `src/main/ssh/knownHosts.ts` | 核对服务器密钥 |
| `internal/sftpclient`、`internal/sshfiles` | `src/main/ssh/files.ts` | 远程文件：先写临时文件再替换、整个文件夹的传输 |
| `internal/portforward` | `src/main/ssh/forwards.ts` | 本地、远程和 SOCKS5 转发 |
| `internal/remotestats` | `src/main/ssh/stats.ts` | 服务器状态，每次读取只运行一条只读命令 |
| `internal/localshell` | `src/main/terminal/shells.ts` | 查找本机已安装的 Shell |
| `internal/cmdhistory` | `src/renderer/src/lib/terminalHistory.ts` | 命令历史，以及哪些命令不记录 |
| `internal/highlight` | `src/renderer/src/lib/terminalHighlight.ts` | 输出关键词高亮 |
| `internal/workbench/scheme.go` | `src/renderer/src/lib/terminalAppearance.ts` | 配色数值（取自几个 MIT 项目，见上游 `NOTICE`） |
| `internal/workbench/broadcast.go`、`command_palette.go` | `src/renderer/src/components/companion/TerminalPanel.tsx`、`terminal/QuickMenu.tsx` | 同步输入、快速打开（只参考功能） |

上游有、本项目还没有的功能（按 `e9f71e1` 的 README 和文档核对）：

| 方面 | 没有移植 |
| --- | --- |
| 终端 | 终端内显示图片（Kitty / iTerm2 / SIXEL）、会话录制与持续写日志、输入时的命令补全、输出触发器、按命令折叠、粘贴多行时等提示符、字体连字、自定义高亮规则和配色、点击路径打开文件、拖动标签排序、同步输入到其他标签 |
| 登录 | 从 PuTTY / Xshell / MobaXterm / WinSCP 等导入、PPK v3 密钥、OpenSSH 证书、密钥代理转发、硬件密钥、Kerberos、保存动态验证码、生成密钥并装到服务器、测试连接、`ProxyCommand`、标签 |
| 文件 | 断点续传、以 sudo 读写、没有 SFTP 时改用 SCP、在服务器上压缩解压、按名称搜索、递归改权限、书签、语法高亮编辑器、图片预览 |
| 转发 | 监听非本机地址、HTTP 代理规则、X11 |
| 服务器工具 | Docker 容器、结束进程 |
| 其他协议 | VNC / RDP / SPICE、串口、telnet、mosh、ET、zmodem / trzsz、S3 / WebDAV、adb |
| 其他 | 云同步、保险库、内置 AI、供外部代理使用的 MCP 服务 |

`af18d9c..e9f71e1` 已看完：移植了命令历史的密钥判断和 `ssh://` 跳板机的用户名编码；没有移植旧密钥代理的签名重试（`a0e20ce`）；其余改动在没有移植的功能里。

### T3 Code（pingdotgg/t3code）

只参考设计，没有复制代码。许可证不含名称和商标（见上游 `TRADEMARK.md`）。

| 上游路径 | 本项目文件 | 内容 |
| --- | --- | --- |
| `apps/server/src/mcp/toolkits/orchestrator` | `src/main/agents/commander.ts` | 总指挥通过 MCP 工具交出任务、等待并读取结果 |
| `apps/server/src/mcp/toolkits/orchestrator/tools.ts`（`7dd93b9`） | `src/main/agents/commanderHub.ts` | 交互式总指挥（工作区里的 Claude Code）的工具：委派前先调用一次 `list_agents`，子代理只看到任务本身，结果直接内联返回 |
| `packages/provider-core/src/server/orchestrationInstructions.ts`（`7dd93b9`） | `src/main/agents/commanderHub.ts`（`commanderInstructions`） | 总指挥的指令：不擅自换程序或模型、不清楚交给谁时先问用户、不轮询，汇报会自己回来 |
| `apps/server/src/mcp/McpHttpServer.ts`、`McpSessionRegistry.ts` | `src/main/agents/toolServer.ts` | 本机 MCP 服务，每个代理一个令牌 |
| `apps/server/src/orchestration-v2` | `src/main/agents/orchestrator.ts`、`src/shared/orchestration.ts` | 任务状态、依赖、并发、重启后继续 |
| `apps/server/src/orchestration-v2/Adapters` | `src/main/agents/claudeRunner.ts`、`codexRunner.ts`、`builtinRunner.ts` | 每种代理一个适配器 |
| `apps/server/src/mcp/toolkits/worktree`、`apps/server/src/checkpointing` | `src/main/agents/repository.ts` | 任务在单独的 Git 工作树里进行，按任务看差异 |
| `docs/internals/05_remote.md` | `src/main/companion/remoteWorkspaces.ts`、`src/main/agents/workspaceTools.ts` | 远程工作区。T3 Code 在远端运行自己的服务；本项目只用 SSH 和 SFTP，服务器上不安装任何东西 |

上游有、本项目还没有的功能：定时任务、连接其他电脑并在电脑之间移动会话、跟踪 PR、远程项目的独立副本、把 OpenCode 等更多代理作为执行者。

### OpenAI Codex（openai/codex）

| 上游路径 | 本项目文件 | 内容 |
| --- | --- | --- |
| `codex-rs/tui/src/terminal_program_status.rs` | `src/shared/terminalActivity.ts`、`src/main/terminal/mirror.ts` | OSC 7501 任务状态报告的格式（按协议重新实现） |
| `codex-rs/protocol/src/models.rs`、`codex-rs/core/src/tools/router.rs`（`8aedba0`） | `src/main/proxy/protocol/responses.ts`、`responsesStream.ts` | `namespace` 工具：展开成扁平函数名，调用按（命名空间，名称）还原，默认命名空间 `functions` 不加前缀；客户端 `tool_search` 的调用和结果（按协议重新实现） |
| `codex-rs/core/src/client.rs`（`8aedba0`） | `src/main/proxy/protocol/responses.ts` | Responses lite：工具放在 `additional_tools` 输入项里（按协议重新实现） |
| `codex-rs/core/src/windows_sandbox.rs`（`8aedba0`） | `src/main/agents/codexRunner.ts` | 本软件自己的 `CODEX_HOME` 没有 Windows 沙箱设置时命令全被拒绝，因此传 `windows.sandbox="unelevated"` |

说明见 `docs/terminal-activity.md`。

### models.dev（anomalyco/models.dev）

运行时读取 `https://models.dev/api.json`（`src/main/catalog/modelsDev.ts`），用于输出上限和免费判断。没有移植代码，不需要融合；接口格式变化时改 `modelsDev.ts`。

## 融合上游更新的步骤

以 motty 为例（PowerShell）：

```powershell
npm run ref                                  # 1. 看有没有新提交
npm run ref -- update motty                  # 2. 取回或更新本机副本
npm run ref -- diff motty                    # 3. 基线以来的提交
npm run ref -- diff motty internal/sshconn   #    只看对照表里的路径
```

4. 按变化修改本项目文件，保留文件头的出处注释（格式：`Adapted from <owner>/<repo> (<许可证>): <上游路径>`）。
5. 运行相关测试。
6. 更新本文件：总表的基线提交和日期，对照表的新增或删除行；在 `update/CHANGELOG.md` 记一笔。

Chat2API 已配置远程 `upstream`：用 `git ls-remote upstream HEAD` 查看，融合时 `git fetch upstream` 后用 `git log 59f03ab..upstream/main` 和 `git diff 59f03ab upstream/main` 逐个移植。

## 新增参考项目

1. 在总表加一行，写一节对照表。
2. 移植的文件写上出处注释；MIT 等许可证要求保留版权声明的，同时补到仓库根目录的 `NOTICE`。
3. 在 `README.md` 和 `README_CN.md` 的致谢表中加一行。
