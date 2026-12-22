<p align="center"><img src="build/icon.png" width="112" alt="DailyWorkMate octopus and DWM logo"></p>

<h1 align="center">DailyWorkMate</h1>
<p align="center">Your AI assistant, workspaces, terminals and model connections in one desktop app.</p>
<p align="center"><a href="README_CN.md">简体中文</a> · English · <a href="docs/installation.md">Installation guide</a> · <a href="LICENSE">GPL-3.0</a></p>

DailyWorkMate connects daily planning with actual work. Discuss a task, organize your todos, let an agent work in authorized folders, run commands in a terminal, and manage models and usage from the same window. Connect your API providers, Ollama nodes, the free model gateways offered by OpenCode and Kilo, or Cline's free models with your own Cline key.

## At a glance

The sidebar groups related features into six destinations, with their settings organized inside each section.

| Destination | What you can do |
| --- | --- |
| **Assistant** | Chat, plan, manage Daily Todo, configure voice and character; switch to Work (one agent, or a commander with several) or Terminal. |
| **AI Chat** | Use a separate chat interface with task prompts, translation targets, attachments and conversation history. |
| **Usage monitor** | Explore token usage, trends and model distribution; inspect request and application logs. |
| **Model connections** | Manage providers and accounts, Ollama nodes, model lists and mappings. |
| **API service** | Configure listeners, local API keys, load balancing, sessions, context and advanced options. |
| **Settings** | Adjust theme, language, fonts and display preferences, and view application information. **About** checks for updates of the application and of the OpenCode V2 runtime, and installs them. |

## Assistant and Daily Todo

![Assistant with a sample daily plan](docs/screenshots/assistant.png)

- **Chat and plan:** streaming replies, conversation history and model selection, with an editable assistant name and persona.
- **Todo notes:** a paper-style Markdown note sits beside the chat from the start, also while there are no notes yet (then it is an empty page to write on). The **Todo** button next to **Assistant | AI Chat** in the top bar opens and closes it at any time: beside the Assistant's chat the note has its own place; over AI Chat, Work, Terminal, Settings and every other page the same note floats at the right and stays while you change pages, until you press the button again, ✕, or Esc in the note. Notes support headings, nested checklists, tables, quotes and code.
- **A folder for daily notes:** when no authorized folder looks like a Daily Todo folder, a `DailyNote` folder is created next to the assistant's data without a question, authorized for editing, and starts with today's empty note; the note says where it is. To keep the notes somewhere else, authorize a folder named like `DailyNote` or `DailyTodo` and pick it at the top of the note. If the folder cannot be created, the note shows why and offers **Choose location…**, **Create in the app folder** and **Add later** (a blank note for now; its **Create folder** button opens the choices again).
- **Manage tasks directly:** each Markdown section heading has an **Add task** button that opens an inline form and inserts the new task directly below that heading. The bottom button still appends to the note. Edit and delete tasks with confirmation; switch between To do, Doing and Done. Edits preserve task details and subtasks, and saving checks for external file changes. Personal notes stay local; workspace notes follow folder permissions.
- **Carry plans forward:** **Copy latest** duplicates the complete note. **Copy unfinished** carries over open tasks and unfinished subtasks. Copies use today's date and leave the original intact.
- **Voice and character:** microphone input with live local transcription (text appears while you speak; a sentence starting or ending with "send"/"发送" or "run"/"运行" is sent without pressing Send), an optional spoken-reply switch, full or summarized reading, system voices, optional local speech and compatible speech APIs. Choose the included octopus, a custom image or a supported GLB/GLTF avatar.
- **Attachments:** the paperclip opens the system file picker; text files can also be dropped on the chat or pasted with Ctrl+V (up to 5 files, 512 KiB each). Files can be sent without text, and messages show them by name. Images go to AI Chat, which accepts them.
- **Redo an answer:** the last reply offers **Regenerate**, optionally after picking another model, and this also retries a failed or stopped reply. Each question offers **Edit and send again**, which puts its text and files back in the composer; you are asked first when that would remove later turns or replace an unsent draft. A stopped reply keeps what was written and is marked **Stopped**.
- **Keep your place:** coming back from Work, Terminal or another page, the chat is where you left it; **Jump to latest** appears when you scroll up. The composer grows with your text.
- **New chats keep your setup:** a new chat keeps the workspace, engine and terminal access of the current one.
- **Move from discussion to action:** with a workspace connected and a tool-capable model, hand file tasks to a workspace agent.
- **Keep working while it works:** a running reply, including tool calls, workspace tasks and terminal tools, continues while you switch to Work, Terminal or another page; only **Stop** ends it. The Chat tab and the sidebar's Assistant entry show it running, waiting for your approval (the request also appears above Work and Terminal), finished or failed. A reply that finishes while the window is in the background raises a system notification.

## Workspaces: agents working in authorized folders

![Authorized folders, groups and read/edit permissions](docs/screenshots/workspaces.png)

Drop folders into the app or choose **Add folder**, then grant read-only or editable access. Group related directories together, or narrow a task to a subfolder.

- **Native agent sessions:** use OpenCode, a locally installed Claude Code or Codex CLI, or the built-in agent. Claude Code and Codex start on their own sign-in, or use a model of this app or the global local model. The built-in agent works in a panel of its own (its steps as a log, a message box) with any model of this app, the OpenCode and Kilo free models included, or the global local model; it works with this app's file tools and asks before every command. Each Work tab has its own folder or group, with its model, engine and access scope visible. The folder list shows groups first, then folders on this computer and on servers; model lists are grouped by provider, model mappings, routing groups and free pools, as on the model pages.
- **Parallel tasks:** keep several Work sessions open while switching to chat or other pages.
- **Files and task progress:** browse authorized text files, attach their contents, follow responses, tools, errors and permission requests, and stop tasks when needed.
- **Resume last time's sessions when you need them:** after a restart, Work tabs from last time show **Session from last time**. Looking at them starts no OpenCode or Claude Code process and checks no model; **Resume session** connects and loads the conversation. Sessions opened in this run, including ones from Recent sessions, connect at once.
- **History and recovery:** reopen conversations from Recent sessions. If a display disconnects, reattach to its still-running service. Once the service stops, an explicit restart can restore conversation history; it does not automatically resume the old process.
- **Permission changes:** affected tasks stop until explicitly started again with new permissions; unrelated folder sessions keep running.
- **Focus mode:** work fullscreen with session tabs and controls available. Fold away the title and keep model selection, tips and terminal options in one row.

- **Folders on a server:** choose **Add server folder** to authorize a folder on any saved SSH server as read-only or editable. It can join groups with local folders, its text files can be browsed and attached, and its terminal opens in that folder. A direct Work session opens it in Claude Code or the built-in agent, which run on this computer and read, edit and run commands in the folder through this app's tools over SSH: reading runs without asking, edits and commands ask first. The agents of a planned run can work in it too. A session on a whole group includes the group's server folders: Claude Code and Codex read them through this app's tools, and a commander can also send the built-in agent to work there. Daily Todo stays on local folders.

Folder rules constrain agent tools. Shell commands run with your operating-system account's permissions; modes that cannot reliably constrain commands to a narrower scope disable them.

## Commander: Claude Code or Codex that starts other agents

In **Work**, choose **New session → Commander**. The commander is Claude Code or the Codex CLI and opens in a Work terminal on the account you pick: **its own sign-in** (its default model unless you name one), a **model of this app** (free models included), or the **global local model**. With it come the agents it may start: for each one the program (Claude Code, the Codex CLI or the built-in agent), the same three accounts (the built-in agent has no sign-in of its own: a model of this app, the OpenCode and Kilo free models included, or the global local model), and whether it runs in a **visible terminal** or in the **background**. Claude Code and Codex start on their own sign-in. You talk to the commander as to any Claude Code or Codex session; when work should go to other agents, it starts them with tools of this app.

In Work terminals Claude Code starts in its default permission mode, so edits and commands ask first even where its auto mode is the default (Shift+Tab changes it for the session). Codex 0.179 no longer has a mode that asks before every command: in an editable folder its commands run inside its sandbox and only what goes beyond it asks; in a read-only folder it never asks, so no approval can open a write. A Codex commander starts a new conversation each time the app starts.

**AI accounts** keep several sign-ins side by side: one for each account of Claude Code, Codex or another command-line AI. An account is what you would otherwise type before the program: variables such as `CODEX_HOME` or `CLAUDE_CONFIG_DIR` pointing to that account's folder, optional commands to run first (`conda activate ai`) and an optional start command. The **AI accounts** button in the Terminal tab bar, next to the servers and files panel, lists them with their sign-in state:

- Click an account to start its program in a new terminal; the other two buttons switch the current terminal to it, or only open a terminal set up for it. Tabs show the account's name, and reopened, split and restored terminals keep it.
- Account folders already on this computer (`.codex-*`, `.claude-*`, `.codex-profiles/*`, `.claude-profiles/*` in your home folder) are found and added with one click.
- **Manage** edits them. Paste the lines you use today: PowerShell (`$env:CODEX_HOME = "$env:USERPROFILE\.codex-work"`), cmd (`set NAME=value`) or bash (`export NAME=value`). `$env:USERPROFILE`, `%USERPROFILE%`, `$HOME` and a leading `~` are filled in at launch, and an empty value removes a variable. The dialog shows the resulting values and whether the folder holds a sign-in.

The same list is offered next to the account for a direct session, the commander and each of its agents, and planned runs; these use the variables only, and Claude Code and Codex accounts only. An account that was deleted stops the launch instead of falling back to another one. Accounts apply to local shells, not to WSL or servers, and one that holds a key (or changes `PATH`) opens in a new terminal only, so the key is never typed on screen. The list is stored in `data/agents/cli-environments.json`, encrypted by the operating system where it can be, and is removed by a data reset.

With **global local model**, Claude Code or Codex runs as a CLI pointed at this app's local API service under its own default model name (Codex as `gpt-5.5`), the built-in agent asks for the forced model by name, and the model forced by **Model connections → Ollama Nodes → Global Model Routing** answers, for example a free Kilo model. The session dialog shows the forced model and, when the routing or the service is off, offers to turn it on. The forced model applies to every program connected to the local API service.

- **Change its folders later:** **Change** next to the folder in the tab's toolbar (or the folder button beside the session tabs) moves a commander, Claude Code or Codex tab to another folder, group, start folder or subfolder. The program restarts there; Claude Code goes on with the same conversation, Codex starts a new one. A commander's running agents finish their turn where they are; after that it can start and continue agents only in the new folders (an agent whose folder left the session, or may now only be read, is not continued). OpenCode and built-in agent sessions keep their folder.
- **Agents in the commander's tab:** every agent it starts gets a tab in the commander's strip. Terminal agents run in real terminals you can watch and type into; background agents show their steps and reply as a log. Stop an agent or close only its terminal (its log stays, and the commander can continue it in a new terminal) from its tab; the × on its tab, or **Close agent**, ends it for good: it stops if it still runs, its terminal and processes end, and it leaves the strip (the commander is told the user closed it if it asks for it again). Closing the commander's session ends the commander and every agent it started, with their terminals and processes.
- **Reports come back by themselves:** when an agent ends its turn, fails or waits for an answer, a short report is typed into the commander's terminal as soon as the commander is idle and you are not typing. A turn interrupted in its terminal (Esc) that nobody continues within 30 seconds counts as ended and is reported; an agent that stops at a menu right after starting (a new-model notice, a folder trust question) is reported as waiting for you. The commander can also wait for agents, read their status and screen, and send a follow-up into the same conversation.
- **It asks instead of guessing:** the commander lists the agents you set up and the models of this app, and asks you when it is unclear which one should do a task. It never answers an agent's approval question for you. It starts agents only on the accounts and models you set up: another program, account or model (a program's own sign-in may cost money) only when you ask for it.
- **Inside your folders:** the commander is told every folder of its session, and "the group" or "all projects" means all of them, not only its current directory. It reads the group's server folders with its `server_*` tools, and only the built-in agent can work in them. Agents work only in the session's folders and change files only where the session may run commands; they never get more access than the commander. The agents can be changed from the commander's tab (**Agents**) and are offered again for the next commander.
- **Agent board:** one list of every agent in Work and Terminal tabs, the agents of commanders and every planned run, sorted by what needs you: a question, a failure, a finished turn to review or a plan to approve. **Ctrl+Shift+J** jumps to the next one. Desktop notifications are off by default and can be silenced per folder. **Stop** on a working or waiting card interrupts that agent's turn (Esc in its terminal; at an approval question it declines), stops a background agent or a task, and **Cancel** stops a planned run; the terminal stays open. Cards show what the agent wrote, not its input box or hint rows.

### Planned run: one goal, a plan you approve

![A plan with three tasks in two local projects and one on a server](docs/screenshots/command.png)

For one well-defined goal, choose **New session → Planned run**. Choose the projects, describe the goal, and pick a **commander** (Claude Code by default). The commander reads the projects, writes a plan and splits it into tasks. After you approve the plan, the tasks go to the **workers** and their results come back to the commander, which checks them, sends corrections and sums up.

- **Workers of different kinds:** Claude Code, the Codex CLI, or the built-in agent, which can use any tool-capable model connected to this app, including local Ollama models, routing groups and the OpenCode and Kilo free models, or the global local model. Claude Code and Codex run with their own account, with a model of this app, or on the global local model.
- **Several projects at once:** up to 12 authorized projects per run, on this computer and on servers, with up to 6 tasks at the same time. Tasks that depend on each other wait for their turn, and two tasks never change the same project folder at once.
- **Tasks in visible terminals:** Claude Code and Codex tasks on folders of this computer run in real terminals. Open a task to watch its agent, answer its questions or step in by typing; when its turn ends, its reply goes back to the commander. A program that cannot be shown in a terminal works in the background as before.
- **You stay in control:** edit or remove tasks before they start, watch each agent's steps, message the commander and answer its questions, stop a task or everything, and continue later. Closing a run's tab does not stop it; **Recent sessions** opens it again.
- **Changes you can review:** for Git projects the changes of each task can be read as a diff. A task in a local Git project can work in a separate copy, which you apply or discard afterwards.

Workers change files and run commands directly in projects marked **Can edit**, with your operating-system account's permissions (or the SSH user's on a server). Commit important projects to Git first. Claude Code and Codex must be installed separately. Codex has been tested here only with a stand-in program, not with a real session.

## Terminal: keep your working layout close at hand

![PowerShell and CMD terminal tabs](docs/screenshots/terminal.png)

The terminal uses a real PTY. On Windows, it supports **PowerShell, CMD, Git Bash and other installed shells, WSL distributions**, and **SSH servers** on every system.

- **Tabs and split panes:** use up to four independent shells per tab and drag dividers to resize them. Drag tabs to change their order (or Ctrl+Shift+←/→ on a focused tab); the order is kept. Work tabs can be moved the same way.
- **Restore directories and layouts:** save unclosed tabs, panes, shell types and working directories. Restarting the app starts fresh shells as needed; switching pages while the app runs keeps existing processes alive.
- **Pick up where you left off:** on exit, each terminal's last 200 lines (at most 16 KB) are saved once as plain text and kept dimmed in the scrollback right above the new prompt when that terminal opens again (scroll up to see them); the new shell starts on a clean screen, so typing is never drawn over them. A command that was still running (such as `npm run dev`) is offered with **Run again**, never run on its own. The file is deleted once read, and the terminal options can turn this off. Terminals closed during a run are kept in memory only and reopen with their last lines from **Recently closed** or the empty view (Ctrl+Shift+T reopens the latest).
- **Continue the last tasks on startup** (terminal options, off by default): Claude Code and Codex reopen the conversations that were open when you quit, and psmux attaches again. No message is sent, ordinary commands are not repeated, and SSH tabs still wait for you to reconnect. Together with Settings → Auto Start, the computer starts where you left off.
- **Visible activity:** running tasks show an animated indicator, completion a check, waiting for approval/input a pause, and errors an alert. Codex's explicit completion clears activity immediately; typing acknowledges a result. Reattaching restores live work without replaying old completions. See [terminal activity](docs/terminal-activity.md).
- **Directory shortcuts:** drop a folder to open a terminal there. The footer follows `cd` changes and opens the current directory in your file manager.
- **Servers over SSH:** save servers, import them from `~/.ssh/config`, or type `user@address` to connect. Passwords, key files, the SSH agent, verification codes, jump hosts and HTTP/SOCKS proxies are supported. Server keys are checked on every connection; saved passwords are encrypted with the operating system's key store.
- **Remembered server folders:** each server keeps the folders its terminals opened or moved to (`cd`), ranked by how often and how recently they were used; its home folder is learned and shown as `~` but not listed. They appear under the server in the side panel (open a terminal there, show it in Files, pin or forget it), in Ctrl+Shift+P, and as suggestions for a new terminal's folder and the server's start folder. **Pin** in Files keeps a folder there like a bookmark. Only paths are stored, in `data/ssh/folders.json`; removing a server removes its folders.
- **Server tools in the side panel:** browse, edit, upload and download files; forward ports in both directions or through a SOCKS5 proxy; watch CPU, memory, disks, network and processes.
- **Commands at hand:** saved snippets and a private command history that skips commands containing secrets. Ctrl+Shift+P opens terminals, servers and snippets by name.
- **Output controls:** search (Ctrl+Shift+F), saving output to a file, clickable links, highlighted errors and addresses, selection copying, adjustable scrollback, display redraw and fullscreen focus mode.
- **Same input everywhere:** switch on "Broadcast input" in the terminal options to type once into all panes of a tab. Pasting several lines that would run at once asks first.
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
- **Linked logs:** open a recent request's details and switch between request and application logs. The visible monitor refreshes every ten seconds and supports manual refresh. The failed count opens the failed requests.
- **Why a request failed:** each row shows its error and how many attempts it took; a failed request opens on its error, and the **Attempts** tab lists every provider, account and model tried with status, failure kind and duration. Provider and account link to their settings, and **Related application logs** filters the event log by the request id. Search, status, provider and account filters stay in the address, so they survive leaving the page.
- **Token breakdown per request:** request details show uncached input, output, cache reads and writes, reasoning tokens and the model that actually answered. Costs are not estimated.

The monitor covers usage recorded by this app. Some native direct connections, internal summaries and upstream responses without token data are not fully included. Provider balances and bills remain authoritative for quotas and charges.

## Model connections and global routing

| Source | Features |
| --- | --- |
| **Providers and APIs** | Built-in web channels (DeepSeek, GLM, Kimi, MiniMax, MiMo, Perplexity, Qwen, Qwen AI, Z.ai) signed in with your own account credentials, multiple accounts and model mappings. API-key presets for vendors, relays and local servers (LM Studio, oMLX, MLX-Serve, no key needed), with regions and Coding/Token Plan addresses, Anthropic endpoints, custom request headers and custom compatible endpoints. Models marked free (`:free`, provider-listed, or priced at 0 on models.dev) show a **Free** badge. |
| **Ollama** | Local or LAN nodes, scanning and bulk import, authentication, model refresh and connection checks. |
| **OpenCode free models** | A dynamic free catalog and capability information, with supported connections for chat, workspaces or the compatibility proxy. The proxy route sends through the bundled OpenCode runtime (Bun), as OpenCode's free tier requires, and passed its live check on 2026-12-07; see [free model connections](docs/free-models.md). |
| **Kilo free models** | Models from the upstream free catalog without a personal API key; workspace use requires tool support. |
| **Cline free models** | Cline's free models through your own Cline account key. Each model has a daily allowance; when one runs out, only that model pauses for that key. The preset imitates the Cline desktop client, so read the [risk note](docs/free-models.md#cline-免费模型) first. |

**API service → Service settings → Basic configuration → Force selected model** routes applicable API requests to one model: any configured provider model (web or API key, routed with its mappings and load balancing), a model mapping, an Ollama model, a supported free model or a routing group. While it is on, a **Forced: <model>** pill in the top bar opens the setting. Explicit model selections in desktop chats are preserved; an unavailable saved target stays selected and reports an error.

**Model connections → Ollama Nodes → Global Model Routing** keeps **Route the original request model** (select an available node by the model name the client asked for), the node choice and a routing test button. Forcing a model takes precedence when both are on.

**Model connections → Models → Model list** tests a model with one real request (the result and latency show in the row), and its menu sets the model as the forced model, adds it to a routing group or copies its id. After a provider is added, the notice offers to open and test its models. **Manage models** has a search box and deletes several models after one confirmation. Model mappings are saved as soon as they are added, edited or deleted.

**Cooldowns are visible:** an account resting after failures shows **Cooling down · reason · time left** (or **Backing off** for a short rest) in the account list, the account details and the load-balancing rotation, which no longer counts it as rotating. Provider cards show how many accounts are cooling, the model list marks a model whose accounts all rest, and the sidebar's Model connections entry shows the number of cooling accounts. **End cooldown** lets an account serve again at once.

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

Start the service with the play button in the top bar or in **API service**; after the first manual start the app offers to start it automatically, the same switch as **Start the local service automatically** in **Settings → General**. Each listen address has a copy button, and the tray menu has **Copy API base URL**. Out of the box:

| Setting | Default |
| --- | --- |
| Listen address | `127.0.0.1:11434`. OpenAI and Anthropic clients use `http://127.0.0.1:11434/v1`, Ollama clients `http://127.0.0.1:11434`. If another program (for example a local Ollama) already uses the port, change it in API service. |
| Local API keys | Off: requests from this machine need no key. Requests that arrive on a non-loopback listener or from another device always need a valid key, even with key checking off. |
| Load balancing, timeout, retries | Round robin across accounts, 60 seconds, 3 retries. |

Create keys in **API service** (a new key is copied to the clipboard, and **Copy client config** copies the base URL, the key and a model as OpenAI or Anthropic environment variables or a curl command) and send one as `Authorization: Bearer <key>`, `X-API-Key: <key>` (what Anthropic SDKs send) or the `api_key` query parameter. `GET /` and `GET /health` need no key. A missing or wrong key returns 401:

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

The proxy keeps no response history: send the full conversation (`previous_response_id` returns 400) and use HTTP streaming (WebSocket requests return 426). Function tools, tool namespaces (Codex's MCP servers and agent tools), Codex's `apply_patch`, its client-side `tool_search`, the `additional_tools` of its recent models and web search are supported; `local_shell` and `file_search` are not. The Kilo and OpenCode free models cannot search: the web search tool Codex offers with every request is left out for them, and a request that requires a search returns 400. Tested with Codex CLI 0.179 through the global model routing on a Kilo free model. With `--model gpt-5.5` Codex uses its classic tools, which free models handle well; its newer default models only offer a JavaScript `exec` tool, which works but takes a free model many attempts.

## Appearance and preferences

Choose English or Chinese, light or dark themes, font settings, a collapsed or hidden sidebar, and GPU compositing preferences that apply after restart. Switch between Assistant, Work and Terminal as the task changes, with layouts that adapt to smaller windows. AI Chat, like the Assistant, keeps a running reply going while another page is shown, and its sidebar entry shows the reply's state.

**Keyboard shortcuts** (⌘ for Ctrl and ⌥ for Alt on macOS; the keyboard button in the top bar or Ctrl+/ lists them):

| Keys | Action |
|---|---|
| Ctrl+/ · Ctrl+, | Shortcut list · Settings |
| Alt+1 / Alt+2 / Alt+3 | Assistant: Chat / Work / Terminal (also from inside a terminal) |
| Ctrl+N · Ctrl+H · Esc | New chat · Chat history · Stop the reply (Assistant chat and AI Chat; not inside a terminal) |
| Ctrl+V | Paste files or screenshots as attachments |
| F11 | Focus mode (Work and Terminal) |
| Alt+Shift+= / Alt+Shift+- · Alt+arrows | Split the terminal right / down · Move between panes |
| Ctrl+Shift+T | Reopen the terminal closed last, with its last lines |

The model menus of the Assistant and AI Chat have a search button (type part of a name or ID) and a shared **Recent** group. The app has no window menu on Windows and Linux, so Ctrl+R and Ctrl+W no longer reload or close the window by accident; macOS keeps the standard app, edit and window menus.

Screenshots show the actual app with fictional conversations, directories and usage data. The terminal capture uses local PowerShell; the commander capture uses scripted agents. Desktop validation currently focuses on Windows.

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
| [magpie community plugins](https://github.com/magpie-community/plugins) | MIT | The `zen-free` plugin by xiaozhou26: finding the working directory a client states. |
| [dsh-our-free-model](https://github.com/Ebony-Vinyl/dsh-our-free-model) by Ebony-Vinyl | MIT | The OpenCode free-model request shape (sessions, headers, official prompt and tools, tool handles), the Bun transport design, and Kilo error details. |
| [OpenCode](https://github.com/sst/opencode) by opencode | MIT | The v2.2.3 system prompt and tool definitions the OpenCode free models expect. |
| [terminal-mcp](https://github.com/elleryfamilia/terminal-mcp) by Ellery Familia | MIT | Key names to terminal input sequences. |
| [agent-of-empires](https://github.com/agent-of-empires/agent-of-empires) by Nathan Brake | MIT | Screen rules that detect an agent waiting for the user; the commander's agent tools (start, message, wait, read the output) and the rule that an agent never gets more access than its starter, written anew. |
| [Fibo](https://github.com/majiayu000/fibo) by the Fibo contributors | MIT | Agent board: one status per coding agent from its conversation log and hooks, per-turn "done", the jump to the next agent that needs you and the notification rules, and reports of finished agents typed back into the commander's terminal, written anew in TypeScript. |
| [motty](https://github.com/t8y2/motty) by t8y2 | Apache-2.0 | Model for the SSH terminal, server files and status, SSH configuration import, shell discovery, command history, output highlighting and colour schemes, and reports of finished agents typed back into the commander's terminal, written anew in TypeScript. |
| [T3 Code](https://github.com/pingdotgg/t3code) by T3 Tools Inc. | MIT | The commander's tool contract and instructions (list the agents before delegating, hand over only the task, never switch models unasked, results come back without polling), written anew; design reference for remote workspaces. |
| [OpenAI Codex](https://github.com/openai/codex) | Apache-2.0 | Reference for the OSC 7501 task status shown as terminal activity. |
| [models.dev](https://github.com/anomalyco/models.dev) | MIT | Model metadata: output limits and free pricing. |

Adapted source files name their origin in a header comment. [ref/README.md](ref/README.md) maps upstream files to ours and records the upstream commit last merged from each project.

Electron, OpenCode, Claude Code, node-pty, ssh2, xterm.js and the optional speech components (sherpa-onnx, ONNX Runtime, the voice models, [X-ASR](https://github.com/Gilgamesh-J/X-ASR) live recognition and [Silero VAD](https://github.com/snakers4/silero-vad)) are separate projects with their own licenses and requirements.
