# Terminal activity

The tab indicator describes a task, not whether the shell process is alive.
PowerShell, CMD and WSL prompts reset command tracking through OSC 133 A.
OSC 7 updates the directory and does not end a known Codex turn.

Codex reports lifecycle transitions through OSC 7501. The parser follows the
[upstream implementation](https://github.com/openai/codex/blob/main/codex-rs/tui/src/terminal_program_status.rs):

| Report | Indicator |
| --- | --- |
| `state=working:app=codex` | Working, including quiet tool calls |
| `state=done:app=codex` | Completed immediately |
| `state=error:app=codex` | Task failed, with an alert icon |
| `state=blocked:app=codex:kind=permission/question/auth` | Waiting for user action |
| `state=idle:app=codex` | Idle; older Codex versions use this to finish a working turn |
| `state=clear` | Release active status for terminal handoff or exit; does not imply success |

The `clear` report has no app field and is applied only after recognizing Codex.
Other apps, child task IDs, duplicate state/app fields and unknown values are
ignored. Explicit reports override a stale title or interrupt footer. A finished
or failed result stays visible until the next user input; duplicate reports do
not re-announce it. Waiting remains until the agent reports a transition.

On attach, consume history without notifications, then restore only the final
working/waiting state. Historical done/error events do not become unseen results.
Real shell prompts reset the tracker so subsequent ordinary commands still work.
They also fence old interrupt text still visible above the prompt, including on reattach.
The aggregate indicator prioritizes working, waiting, error, completed, then idle.

Older agents without this protocol continue to use their title/footer and the
existing settling delay. No inactivity timeout is imposed on explicit working
reports: a long silent tool call can still be running.

## Verification

- `node --test tests/renderer/terminal-activity.test.ts`
- `node node_modules/electron/cli.js scripts/check-terminal-activity.cjs`

The second command uses an isolated offscreen Electron window and real xterm,
splits OSC sequences at every boundary, and checks completion, failure, waiting,
clear and reconnect. Optional `--codex-capture=<path>` replays an existing capture;
it does not contact an AI service or launch a user task.
