<p align="center"><img src="build/icon.png" width="112" alt="DailyWorkMate octopus and DWM logo"></p>

<h1 align="center">DailyWorkMate</h1>
<p align="center">Your AI assistant, workspaces, terminals and model connections in one desktop app.</p>
<p align="center"><a href="README_CN.md">简体中文</a> · English · <a href="docs/installation.md">Installation guide</a> · <a href="LICENSE">GPL-3.0</a></p>

DailyWorkMate connects daily planning with actual work. Discuss a task, organize your todos, let an agent work in authorized folders, run commands in a terminal, and manage models and usage from the same window. Connect your API providers, Ollama nodes, the free model gateways offered by OpenCode and Kilo, or Cline's free models with your own Cline key.

## At a glance

The sidebar groups related features into six destinations, with their settings organized inside each section.

| Destination | What you can do |
| --- | --- |
| **Assistant** | Chat, plan, manage Daily Todo, configure voice and character; switch to Work, Terminal or Command. |
| **AI Chat** | Use a separate chat interface with task prompts, translation targets, attachments and conversation history. |
| **Usage monitor** | Explore token usage, trends and model distribution; inspect request and application logs. |
| **Model connections** | Manage providers and accounts, Ollama nodes, model lists and mappings. |
| **API service** | Configure listeners, local API keys, load balancing, sessions, context and advanced options. |
| **Settings** | Adjust theme, language, fonts and display preferences, and view application information. |

## Assistant and Daily Todo

![Assistant with a sample daily plan](docs/screenshots/assistant.png)

- **Chat and plan:** streaming replies, conversation history and model selection, with an editable assistant name and persona.
- **Todo notes:** a paper-style Markdown note can appear when you mention DailyTodo, Daily or Todo, or when a related document is found in an authorized workspace. Notes support headings, nested checklists, tables, quotes and code.
- **Manage tasks directly:** add, edit and delete tasks with confirmation; switch between To do, Doing and Done. Edits preserve task details and subtasks, and saving checks for external file changes. Personal notes stay local; workspace notes follow folder permissions.
- **Carry plans forward:** **Copy latest** duplicates the complete note. **Copy unfinished** carries over open tasks and unfinished subtasks. Copies use today's date and leave the original intact.
- **Voice and character:** microphone input with live local transcription (text appears while you speak; a sentence starting or ending with "send"/"发送" or "run"/"运行" is sent without pressing Send), an optional spoken-reply switch, full or summarized reading, system voices, optional local speech and compatible speech APIs. Choose the included octopus, a custom image or a supported GLB/GLTF avatar.
- **Move from discussion to action:** with a workspace connected and a tool-capable model, hand file tasks to a workspace agent.

## Workspaces: agents working in authorized folders

![Authorized folders, groups and read/edit permissions](docs/screenshots/workspaces.png)

Drop folders into the app or choose **Add folder**, then grant read-only or editable access. Group related directories together, or narrow a task to a subfolder.

- **Native agent sessions:** use OpenCode or a locally installed Claude Code CLI. Each Work tab has its own folder or group, with its model, engine and access scope visible.
- **Parallel tasks:** keep several Work sessions open while switching to chat or other pages.
- **Files and task progress:** browse authorized text files, attach their contents, follow responses, tools, errors and permission requests, and stop tasks when needed.
- **History and recovery:** reopen conversations from Recent sessions. If a display disconnects, reattach to its still-running service. Once the service stops, an explicit restart can restore conversation history; it does not automatically resume the old process.
- **Permission changes:** affected tasks stop until explicitly started again with new permissions; unrelated folder sessions keep running.
- **Focus mode:** work fullscreen with session tabs and controls available. Fold away the title and keep model selection, tips and terminal options in one row.

- **Folders on a server:** choose **Add server folder** to authorize a folder on any saved SSH server as read-only or editable. It can join groups with local folders, its text files can be browsed and attached, and its terminal opens in that folder. The Command tab's agents can work in it; Work tabs and Daily Todo stay on local folders.

Folder rules constrain agent tools. Shell commands run with your operating-system account's permissions; modes that cannot reliably constrain commands to a narrower scope disable them.

## Command: one agent plans, others do the work

![A plan with three tasks in two local projects and one on a server](docs/screenshots/command.png)

Choose the projects, describe the goal, and pick a **commander** (Claude Code by default). The commander reads the projects, writes a plan and splits it into tasks. After you approve the plan, the tasks go to the **workers** and their results come back to the commander, which checks them, sends corrections and sums up.

- **Workers of different kinds:** Claude Code, the Codex CLI, or the built-in agent, which can use any tool-capable model connected to this app, including local Ollama models. Claude Code and Codex run either with their own account or with a model of this app.
- **Several projects at once:** up to 12 authorized projects per run, on this computer and on servers, with up to 6 tasks at the same time. Tasks that depend on each other wait for their turn, and two tasks never change the same project folder at once.
- **You stay in control:** edit or remove tasks before they start, watch each agent's steps, message the commander and answer its questions, stop a task or everything, and continue later.
- **Changes you can review:** for Git projects the changes of each task can be read as a diff. A task in a local Git project can work in a separate copy, which you apply or discard afterwards.

Workers change files and run commands directly in projects marked **Can edit**, with your operating-system account's permissions (or the SSH user's on a server). Commit important projects to Git first. Claude Code and Codex must be installed separately. Codex has been tested here only with a stand-in program, not with a real session.

## Terminal: keep your working layout close at hand

![PowerShell and CMD terminal tabs](docs/screenshots/terminal.png)

The terminal uses a real PTY. On Windows, it supports **PowerShell, CMD, Git Bash and other installed shells, WSL distributions**, and **SSH servers** on every system.

- **Tabs and split panes:** use up to four independent shells per tab and drag dividers to resize them.
- **Restore directories and layouts:** save unclosed tabs, panes, shell types and working directories. Restarting the app starts fresh shells as needed; switching pages while the app runs keeps existing processes alive.
- **Continue the last tasks on startup** (terminal options, off by default): Claude Code and Codex reopen the conversations that were open when you quit, and psmux attaches again. No message is sent, ordinary commands are not repeated, and SSH tabs still wait for you to reconnect. Together with Settings → Auto Start, the computer starts where you left off.
- **Visible activity:** running tasks show an animated indicator, completion a check, waiting for approval/input a pause, and errors an alert. Codex's explicit completion clears activity immediately; typing acknowledges a result. Reattaching restores live work without replaying old completions. See [terminal activity](docs/terminal-activity.md).
- **Directory shortcuts:** drop a folder to open a terminal there. The footer follows `cd` changes and opens the current directory in your file manager.
- **Servers over SSH:** save servers, import them from `~/.ssh/config`, or type `user@address` to connect. Passwords, key files, the SSH agent, verification codes, jump hosts and HTTP/SOCKS proxies are supported. Server keys are checked on every connection; saved passwords are encrypted with the operating system's key store.
- **Server tools in the side panel:** browse, edit, upload and download files; forward ports in both directions or through a SOCKS5 proxy; watch CPU, memory, disks, network and processes.
- **Commands at hand:** saved snippets and a private command history that skips commands containing secrets. Ctrl+Shift+P opens terminals, servers and snippets by name.
- **Output controls:** search (Ctrl+Shift+F), saving output to a file, clickable links, highlighted errors and addresses, selection copying, adjustable scrollback, display redraw and fullscreen focus mode.
- **Same input everywhere:** type once into all panes of a tab. Pasting several lines that would run at once asks first.
- **Appearance:** colour schemes, font, size (Ctrl+wheel), cursor and GPU acceleration.
- **Controlled shutdown:** quitting waits for ordinary terminal and work processes to stop. Detected psmux sessions can be closed or retained, or quitting can be cancelled. Minimizing to the tray keeps the app running.

| Action | Shortcut |
| --- | --- |
| Copy a terminal selection | Ctrl+C / ⌘C, Ctrl+Shift+C or right-click. Without a selection, Ctrl+C interrupts the command. |
| Select or scroll when a program captures the mouse | Hold Shift while dragging or scrolling. |
| Split right / down | Alt+Shift+= / Alt+Shift+-. |
| Switch panes | Alt+Arrow. |
| Enter / leave focus mode | F11. Esc inside a terminal continues to reach the running program. |

## Usage monitor: trends, model distribution and request performance

![Token usage monitor with fictional demonstration data](docs/screenshots/monitor.png)

- **7, 30 and 90-day views:** inspect recorded tokens, requests, failures, success rate and average completion time.
- **Usage trends:** the continuous summary-and-chart panel supports area and bar views, token/request metrics and pointer/keyboard date inspection. Selecting a model filters the chart; the summary continues to show all models.
- **Model distribution:** a stacked share strip and ranked, expandable model list show token totals and percentages. Dark and light themes support narrow windows.
- **13-week activity heatmap:** explore active dates, daily usage and the period's peak.
- **History coverage:** retain at least 180 days of usage history. Data removed by earlier versions is marked unavailable; incomplete history disables period comparisons instead of treating missing days as zero.
- **Linked logs:** open a recent request's details and switch between request and application logs. The visible monitor refreshes every ten seconds and supports manual refresh.
- **Token breakdown per request:** request details show uncached input, output, cache reads and writes, reasoning tokens and the model that actually answered. Costs are not estimated.

The monitor covers usage recorded by this app. Some native direct connections, internal summaries and upstream responses without token data are not fully included. Provider balances and bills remain authoritative for quotas and charges.

## Model connections and global routing

| Source | Features |
| --- | --- |
| **Providers and APIs** | Built-in web channels (DeepSeek, GLM, Kimi, MiniMax, MiMo, Perplexity, Qwen, Qwen AI, Z.ai) signed in with your own account credentials, multiple accounts and model mappings. API-key presets for vendors, relays and local servers (LM Studio, oMLX, MLX-Serve, no key needed), with regions and Coding/Token Plan addresses, Anthropic endpoints, custom request headers and custom compatible endpoints. Models marked free (`:free`, provider-listed, or priced at 0 on models.dev) show a **Free** badge. |
| **Ollama** | Local or LAN nodes, scanning and bulk import, authentication, model refresh and connection checks. |
| **OpenCode free models** | A dynamic free catalog and capability information, with supported connections for chat, workspaces or the compatibility proxy. The proxy route currently fails its live check (the upstream answers 429); see [free model connections](docs/free-models.md). |
| **Kilo free models** | Models from the upstream free catalog without a personal API key; workspace use requires tool support. |
| **Cline free models** | Cline's free models through your own Cline account key. Each model has a daily allowance; when one runs out, only that model pauses for that key. The preset imitates the Cline desktop client, so read the [risk note](docs/free-models.md#cline-免费模型) first. |

**Model connections → Ollama Nodes → Global Model Routing** offers two behaviors:

- **Force selected model:** route applicable API requests to a chosen Ollama or supported free model target.
- **Route the original request model:** select an available node using the model name requested by the client.

Both options are available in the same configuration; forcing a model takes precedence when enabled. The forced model can also be a routing group. A routing test button checks the configuration. An unavailable saved target stays selected and reports an error. Explicit model selections in desktop chats are preserved.

Free catalogs, availability and quotas are controlled upstream; a listed model does not guarantee available free inference. Image, reasoning, search and tool capabilities depend on the provider and model. See the [provider reference](docs/providers/README.md) and [free model connections](docs/free-models.md).

### Routing groups

**Model connections → Models → Routing Groups** puts several models behind one model id, `group/<id>`. Members can be configured models or free models; groups cannot contain other groups.

- **Strategies:** *order* always starts with the first member; *rotate* starts each request with the next member; *weighted* spreads first choices by integer weights.
- **Failover:** when a member fails in a way another model may fix (rate limit, used-up quota, outage, no available account), the next member takes over before any output reaches the client. Errors such as an over-long prompt are returned directly.
- **Session affinity:** a conversation stays on the member and account that last answered it for 30 minutes. The session comes from `x-session-id`, `x-claude-code-session-id`, `x-opencode-session-id` or `session_id`, otherwise from the first user message and the client key.
- Enabled groups appear in `/v1/models` and the Ollama model list, and are included in configuration backups.

## API service: share your model setup with other clients

- **Compatible interfaces:** OpenAI Chat Completions, legacy Completions and Responses, Anthropic Messages (with `count_tokens` estimates), and Ollama model-list and chat endpoints. Anthropic requests to providers with an Anthropic endpoint pass through unchanged, keeping prompt caching and thinking signatures.
- **Shared connections:** reuse configured providers, Ollama nodes and supported free models from other clients.
- **Service controls:** manage listen addresses and ports, local API keys, load balancing, retries, timeouts and model mappings.
- **Context and tool adaptation:** configure tool behavior for provider capabilities and manage context with sliding windows, token limits or summaries. Tool calls without ids and unanswered tool calls are repaired, and leading `<think>` blocks are moved into reasoning content.
- **Failover and cooldowns:** failures are classified (invalid key, restricted account, used-up balance or quota, rate limit, missing model, over-long prompt, content moderation, outage). Accounts or single models rest for a matching time, and rests survive a restart; moderation refusals and over-long prompts are returned without retry or cooldown. For API and custom providers, Anthropic passthrough and free models, a stream that fails before its first output moves to another account or routing-group member; built-in web providers are relayed directly. When every account is resting, the reply is 503 with `Retry-After`.
- **Learned compatibility:** when an API provider rejects an optional parameter, the request is resent without it, and the adjustment is remembered for that provider and model for 24 hours.

### Address and authentication

Start the service in **API service**, or turn on **Auto Start Proxy** in **Settings** to launch it with the app. Out of the box:

| Setting | Default |
| --- | --- |
| Listen address | `127.0.0.1:11434`. OpenAI and Anthropic clients use `http://127.0.0.1:11434/v1`, Ollama clients `http://127.0.0.1:11434`. If another program (for example a local Ollama) already uses the port, change it in API service. |
| Local API keys | Off: requests from this machine need no key. Requests that arrive on a non-loopback listener or from another device always need a valid key, even with key checking off. |
| Load balancing, timeout, retries | Round robin across accounts, 60 seconds, 3 retries. |

Create keys in **API service** and send one as `Authorization: Bearer <key>`, `X-API-Key: <key>` (what Anthropic SDKs send) or the `api_key` query parameter. `GET /` and `GET /health` need no key. A missing or wrong key returns 401:

```json
{ "error": { "message": "API key is required", "type": "invalid_request_error", "code": "missing_api_key" } }
```

### Endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /v1/models`, `GET /v1/models/{model}` | Models that can be served now: configured models and mappings, enabled `group/<id>` routing groups, and `kilo-free/…` / `opencode-free/…` free models. Free models carry `"free": true`. |
| `POST /v1/chat/completions` | OpenAI Chat Completions, streamed as SSE with `"stream": true`. |
| `POST /v1/completions` | Legacy text completions (`prompt`), answered through the chat path. |
| `POST /v1/responses` | OpenAI Responses, stateless (see [Codex CLI](#codex-cli)). |
| `POST /v1/messages`, `POST /v1/messages/count_tokens` | Anthropic Messages; `count_tokens` is a local estimate and is not forwarded. |
| `GET /api/tags`, `POST /api/show`, `POST /api/chat`, `GET /api/version` | Ollama model list, model details and chat (NDJSON when streaming). |
| `GET /health` | Service state, uptime and request counters. |
| `/v0/management/…` | Management API for providers, accounts, API keys, model mappings, sessions, statistics and the proxy itself. Off by default; enable it and set a secret in API service, then send `Authorization: Bearer <secret>` or `X-Management-Secret: <secret>`. |

On `/v1/chat/completions`, the body fields `web_search`, `deep_research` and `reasoning_effort` and the headers `x-web-search: true`, `x-deep-research: true`, `x-reasoning-effort`, `x-enable-thinking` and `x-enable-vision` switch the matching features; body fields win over headers. Whether a switch has an effect depends on the provider and model.

### Request examples

The examples assume the default address and a local key in `DAILYWORKMATE_API_KEY` (drop the key header if key checking is off). Model ids come from `GET /v1/models`; replies are shortened, and ids, text and token counts vary.

**List models**

```bash
curl http://127.0.0.1:11434/v1/models -H "Authorization: Bearer $DAILYWORKMATE_API_KEY"
```

```json
{
  "object": "list",
  "data": [
    { "id": "group/coding", "object": "model", "created": 0, "owned_by": "Routing Group" },
    { "id": "deepseek-v4-flash", "object": "model", "created": 1767225600, "owned_by": "DeepSeek" },
    { "id": "kilo-free/<model>", "name": "<model name>", "object": "model", "created": 1767225600, "owned_by": "Kilo Free", "free": true }
  ],
  "kilo": { "updatedAt": 1767225600000, "stale": false }
}
```

**OpenAI Chat Completions**

```bash
curl http://127.0.0.1:11434/v1/chat/completions \
  -H "Authorization: Bearer $DAILYWORKMATE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model": "deepseek-v4-flash", "messages": [{"role": "user", "content": "Say hello in one word."}]}'
```

```json
{
  "id": "chatcmpl-…",
  "object": "chat.completion",
  "created": 1767225600,
  "model": "deepseek-v4-flash",
  "choices": [{ "index": 0, "message": { "role": "assistant", "content": "Hello!" }, "finish_reason": "stop" }],
  "usage": { "prompt_tokens": 12, "completion_tokens": 2, "total_tokens": 14 }
}
```

Reasoning models add `message.reasoning_content`. With `"stream": true` the reply is `text/event-stream`: `data: {"object": "chat.completion.chunk", …}` lines followed by `data: [DONE]`. Any OpenAI SDK works with the same base URL:

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:11434/v1", api_key="<local key, or any text when keys are off>")
reply = client.chat.completions.create(model="group/coding", messages=[{"role": "user", "content": "Hello"}])
print(reply.choices[0].message.content)
```

**Anthropic Messages**

```bash
curl http://127.0.0.1:11434/v1/messages \
  -H "x-api-key: $DAILYWORKMATE_API_KEY" \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{"model": "deepseek-v4-flash", "max_tokens": 256, "messages": [{"role": "user", "content": "Say hello in one word."}]}'
```

```json
{
  "id": "msg_…",
  "type": "message",
  "role": "assistant",
  "model": "deepseek-v4-flash",
  "content": [{ "type": "text", "text": "Hello!" }],
  "stop_reason": "end_turn",
  "stop_sequence": null,
  "usage": { "input_tokens": 12, "output_tokens": 2 }
}
```

`POST /v1/messages/count_tokens` with the same body answers `{"input_tokens": 13}`: a local estimate over the JSON of `system`, `messages` and `tools`, one token per CJK character plus one per four other characters. Providers with a native Anthropic endpoint return their own reply unchanged.

**OpenAI Responses**

```bash
curl http://127.0.0.1:11434/v1/responses \
  -H "Authorization: Bearer $DAILYWORKMATE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model": "group/coding", "input": "Say hello in one word."}'
```

```json
{
  "id": "resp_…",
  "object": "response",
  "status": "completed",
  "model": "deepseek-v4-flash",
  "output": [{
    "id": "msg_…", "type": "message", "role": "assistant", "status": "completed",
    "content": [{ "type": "output_text", "text": "Hello!", "annotations": [] }]
  }],
  "usage": {
    "input_tokens": 12, "output_tokens": 2, "total_tokens": 14,
    "input_tokens_details": { "cached_tokens": 0 }, "output_tokens_details": { "reasoning_tokens": 0 }
  }
}
```

**Ollama chat**

```bash
curl http://127.0.0.1:11434/api/chat \
  -H "Authorization: Bearer $DAILYWORKMATE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model": "deepseek-v4-flash", "stream": false, "messages": [{"role": "user", "content": "Say hello in one word."}]}'
```

```json
{
  "model": "deepseek-v4-flash",
  "created_at": "2026-01-01T00:00:00.000Z",
  "message": { "role": "assistant", "content": "Hello!" },
  "done": true,
  "done_reason": "stop",
  "prompt_eval_count": 12,
  "eval_count": 2
}
```

**Errors.** OpenAI-style routes answer `{"error": {"message", "type", "param", "code"}}`, the Anthropic route `{"type": "error", "error": {"type", "message"}}`. When every account for a model is cooling down, the status is 503 with code `accounts_cooling_down` and a `Retry-After` header.

### Codex CLI

Codex CLI can use the proxy through the Responses endpoint. Add a provider to `~/.codex/config.toml` and pick any model id from `GET /v1/models`, including a `group/<id>`:

```toml
model = "group/coding"
model_provider = "dailyworkmate"

[model_providers.dailyworkmate]
name = "DailyWorkMate"
base_url = "http://127.0.0.1:11434/v1"
wire_api = "responses"
env_key = "DAILYWORKMATE_API_KEY"   # holds a local proxy key from API service
```

The proxy keeps no response history: send the full conversation (`previous_response_id` returns 400) and use HTTP streaming (WebSocket requests return 426). Function tools, Codex's `apply_patch` and web search are supported; `local_shell` and `file_search` are not. With the Kilo and OpenCode free models, a request with web search returns 400, so turn web search off for them. The setup has been tested through the proxy's own routes, but not yet with a live Codex CLI session.

## Appearance and preferences

Choose English or Chinese, light or dark themes, font settings, a collapsed or hidden sidebar, and GPU compositing preferences that apply after restart. Switch between Assistant, Work, Terminal and Command as the task changes, with layouts that adapt to smaller windows.

Screenshots show the actual app with fictional conversations, directories and usage data. The terminal capture uses local PowerShell; the Command capture uses scripted agents. Desktop validation currently focuses on Windows.

## Installation and startup

Prebuilt Windows builds (folder build, installer, portable EXE) are published on [Releases](https://github.com/SecondBrainSystem/DailyWorkMate/releases) when one matches your version. The [installation guide](docs/installation.md) compares them and covers builds, optional resources, data locations and upgrades.

From source you need **Node.js 22.18 or newer**, npm and Git. Native dependencies need platform build tools when no compatible prebuilt binary is available; on Windows this usually means Python and the Visual Studio C++ Build Tools.

```bash
git clone https://github.com/SecondBrainSystem/DailyWorkMate.git
cd DailyWorkMate
npm ci
npm run dev:win   # Windows development mode
npm run dev       # macOS / Linux development mode
```

| Command | Purpose |
| --- | --- |
| `npm run build`, then `npm run preview` | Build into `out/` and run the production build locally. |
| `npm run build:folder` | Windows x64 folder build: `dist/DailyWorkMate-folder/win-unpacked/DailyWorkMate.exe`. |
| `npm run build:win` | Windows installer and portable EXE in `dist/`. |
| `npm run build:mac` / `npm run build:linux` | macOS / Linux packaging entry points (not validated as equivalent to Windows). |
| `npm run typecheck`, `npm test` | Type checks and regression tests. |

Optional components are downloaded into `companion/runtime/` and are not committed to Git. Install them before packaging to bundle them.

| Command | Adds |
| --- | --- |
| `npm run companion:setup` | The OpenCode v2 runtime for Work sessions (currently a Windows executable). |
| `npm run companion:speech:setup` | Local speech: recognition, live recognition and synthesis models with their runtimes. A large download, exercised on Windows x64. |
| `npm run companion:speech:live` | Only the live-recognition models (X-ASR, Silero VAD) for an existing local speech install. |

Claude Code is not installed by these scripts; Work uses a locally installed Claude Code CLI.

**First run:** add a provider account, API key or Ollama node in **Model connections** (or refresh and pick a free model), then choose a model in Assistant or AI Chat. Workspace tasks need a tool-capable model. To serve other clients, start **API service** and point them at `http://127.0.0.1:11434/v1` (see [API service](#api-service-share-your-model-setup-with-other-clients)).

## Configuration and environment variables

Everything is configured in the app; there is no `.env` file. **Settings** can export and import the configuration.

| Data | Location |
| --- | --- |
| Configuration, providers and account credentials | `~/.dailyworkmate/data.json`. It is encrypted with a fixed key built into the app, which hides it from casual reading but does not protect it from anyone who can read the file, so keep the folder private. |
| Usage statistics, account cooldowns, logs | `statistics.json`, `account-health.json`, `request-logs/` and `logs/` in the same folder. |
| UI preferences and conversation databases | Electron's user-data directory, normally `%APPDATA%/dailyworkmate/` on Windows. |
| Assistant runtimes, models and data | `companion/`: the checkout in development, next to the EXE for folder and portable builds, inside user data for the installer. |

| Environment variable | Effect |
| --- | --- |
| `DAILYWORKMATE_DATA_DIR` | An absolute path used instead of `~/.dailyworkmate/`; Electron user data then moves to its `electron/` subfolder. Useful for a separate test profile next to the installed app. Relative paths are ignored. |
| `DAILYWORKMATE_COMPANION_HOME` | Use an existing `companion/` directory. It changes only that directory. |
| `DAILYWORKMATE_DEVTOOLS=1` | Source builds only: open DevTools at startup (F12 or Ctrl+Shift+I toggle them in any source build). |
| `DAILYWORKMATE_RECOGNITION_SAMPLES` | Development builds save live speech samples to `tmp/qa/recognition-samples/`; `0` turns this off, an absolute folder turns it on, also in packaged builds. |
| `DAILYWORKMATE_UPDATE_FEED` | HTTPS address of a trusted update feed. Without it, automatic updates are disabled. |

`DAILYWORKMATE_API_KEY` in the examples above is only a shell variable for your clients; the app does not read it.

## Further reading

[Installation guide](docs/installation.md) · [Speech guide](docs/speech.md) · [Provider reference](docs/providers/README.md) · [Free model connections](docs/free-models.md)

## License and acknowledgements

GPL-3.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

DailyWorkMate builds on the following open-source projects. Many thanks to their authors and contributors.

| Project | License | Used for |
| --- | --- | --- |
| [Chat2API](https://github.com/xiaoY233/Chat2API) by xiaoY233 | GPL-3.0 | The project DailyWorkMate is derived from: the proxy for web providers, their adapters and the management app. |
| [magpie](https://github.com/yetone/magpie) by yetone | MIT | API provider presets, Cline free models, Kilo client headers, failure classification, learned parameter degradation, tool-call repair, `<think>` splitting, Responses conversion, session headers and model-name matching. |
| [magpie community plugins](https://github.com/magpie-community/plugins) | MIT | The `zen-free` plugin by xiaozhou26: OpenCode free-model paths, environment block and placeholder tools. |
| [dsh-our-free-model](https://github.com/Ebony-Vinyl/dsh-our-free-model) by Ebony-Vinyl | MIT | OpenCode v2 tool definitions; reference for the OpenCode and Kilo free-model calls. |
| [terminal-mcp](https://github.com/elleryfamilia/terminal-mcp) by Ellery Familia | MIT | Key names to terminal input sequences. |
| [agent-of-empires](https://github.com/agent-of-empires/agent-of-empires) by Nathan Brake | MIT | Screen rules that detect an agent waiting for the user. |
| [motty](https://github.com/t8y2/motty) by t8y2 | Apache-2.0 | Model for the SSH terminal, server files and status, SSH configuration import, shell discovery, command history, output highlighting and colour schemes, written anew in TypeScript. |
| [T3 Code](https://github.com/pingdotgg/t3code) by T3 Tools Inc. | MIT | Design reference for handing tasks from one agent to others and for remote workspaces; no code copied. |
| [OpenAI Codex](https://github.com/openai/codex) | Apache-2.0 | Reference for the OSC 7501 task status shown as terminal activity. |
| [models.dev](https://github.com/anomalyco/models.dev) | MIT | Model metadata: output limits and free pricing. |

Adapted source files name their origin in a header comment. [ref/README.md](ref/README.md) maps upstream files to ours and records the upstream commit last merged from each project.

Electron, OpenCode, Claude Code, node-pty, ssh2, xterm.js and the optional speech components (sherpa-onnx, ONNX Runtime, the voice models, [X-ASR](https://github.com/Gilgamesh-J/X-ASR) live recognition and [Silero VAD](https://github.com/snakers4/silero-vad)) are separate projects with their own licenses and requirements.
