# Switchboard: portable build spec

A self-contained description of how Switchboard works, written so that an agent or engineer with no access to the original machine can rebuild it. Nothing here depends on the original owner's accounts, domain, folders or other tooling.

Switchboard is a private web front end for every Claude Code session on one computer. It lists the sessions Claude Code already keeps, shows them live, lets the owner name and group them, and runs any session in a background process that is driven from a browser on the same computer or, optionally, from a phone.

## 0. How to read this

- **Reference implementation**: Node.js 24 running TypeScript directly, of which the core described here was about 4,700 lines (daemon 2,600, session shim 140, web app 1,800). Tested on Linux only (with a systemd user session and without).
- **Sections 4 and 6 to 9 are the contract**: file formats, command lines, wire protocols and rules. Any language or stack that provides the capabilities in section 2 can implement them.
- **Section 4 describes Claude Code's own behavior as observed on version 2.1.288.** It is not a documented guarantee. Run the probes in 4.9 against the installed version before building on it.
- **This spec covers the core**: Claude sessions, the shim, delivery, sign-in and the base screen. What was built on it later (Gemini as a second boss, workers, the council, voice, filing, the health panel) is described in the README and at the top of each file that does it. Where the two differ, the code is right.
- Values in angle brackets are yours to choose:

| Placeholder | Meaning | Reference default |
|---|---|---|
| `<HOME>` | The owner's home folder | |
| `<CLAUDE_DIR>` | Claude Code's state folder | `<HOME>/.claude` |
| `<CLAUDE_BIN>` | Path of the `claude` binary | `<HOME>/.local/bin/claude` |
| `<LAUNCH_DIR>` | Folder new sessions start in | `<HOME>` |
| `<PORT>` | Local port | 3040 |
| `<DATA_DIR>` | Switchboard's own database folder | `<HOME>/.local/share/switchboard` |
| `<RUN_DIR>` | Sockets and exit records, mode 0700 | `$XDG_RUNTIME_DIR/switchboard`, else `sb-<uid>` in the temporary folder |
| `<PUBLIC_ORIGIN>` | Optional public address, `https://<PUBLIC_HOST>` | unset (no public access) |
| `<TERMINAL>` | Terminal emulator for "Open in terminal" | `Terminal` on macOS, else the first installed of five (3) |

## 1. What it does

1. Lists every Claude Code session whose transcript is in the watched project folders, plus every session that is running right now anywhere on the machine.
2. Shows per session: title, where it runs (here, terminal, background, other program, closed), status (working, idle, needs an answer), unread, model.
3. Lets the owner rename, group, pin and archive sessions, with undo. This metadata lives in Switchboard's own database.
4. Shows a session's conversation live: prompts, replies, tool calls with results, thinking, notes.
5. Runs sessions itself ("here"): new ones, and existing ones resumed by id. Replies stream in; the owner can interrupt, answer Claude's questions, approve plans, stop background tasks, and change model, effort and permission mode.
6. Moves a session between a terminal tab and Switchboard in both directions ("Take over" and "Open in terminal").
7. Optionally serves the same app on a public hostname behind passkey sign-in.

**Rules that shape the design**

- Never write into Claude Code's own files. Read transcripts and the registry; keep everything else in an own database.
- A session must never run in two processes at once.
- Restarting the daemon must never stop a running reply.
- The transcript on disk is the record. Anything streamed live is a temporary overlay.
- Every session can run arbitrary commands as the owner, so the server is treated as a remote shell: loopback only, strict origin checks, strong sign-in for anything public.

**Not in scope**: multi-user access, running sessions on other machines, editing or rewinding earlier messages, a terminal emulator in the browser.

## 2. Dependencies, generalized

Each row is a capability. The reference choice is what the original uses; any substitute that meets the requirement works. Substitutes marked "untested" were not tried.

### 2.1 Required

| Capability | Requirement | Reference choice | Substitutes |
|---|---|---|---|
| Claude Code CLI | Installed and signed in for the owner; supports headless `stream-json` input and output (section 4.3) | Claude Code 2.1.288 | Later versions after re-running the probes in 4.9 |
| Daemon runtime | One long-running process with: HTTP server, WebSocket server, child processes, local sockets, file watching, an embedded SQL database | Node.js 24 or later (runs `.ts` files directly; built-in `node:sqlite` and `node:test`) | Node 22 with a TypeScript runner and `better-sqlite3`; Bun; Deno; Python; Go (all untested) |
| WebSocket server | Per-message handling, ping and pong, custom close codes, 64 MB messages (for images) | `ws` 8 | Any WebSocket library |
| Embedded database | Transactions, WAL or equivalent | SQLite through `node:sqlite` | Any SQLite binding |
| Detached process launcher | Start a named process that (a) is not a child of the daemon and survives its restart, (b) can be listed and inspected, (c) is cleaned up after exit | `systemd-run --user --collect --property=KillMode=process` (one transient unit per session) | A process in a session of its own (`setsid`; the reference does this where there is no systemd). Untested: tmux or screen, launchd, a container per session. `KillMode=process` also leaves a session's own background children alive when the session ends, as a terminal tab would; keep that property if you want parity |
| Local IPC | A private channel per session between daemon and shim | Unix domain sockets in `<RUN_DIR>` (mode 0700) | Named pipes; loopback TCP with a per-session secret |
| Process identity check | Given a pid: is it alive, is it the same process as before (start time), does it belong to the owner, is it Claude | Linux `/proc/<pid>/stat` field 22, `/proc/<pid>/status` Uid, `/proc/<pid>/cmdline` | `ps -o lstart= -p <pid>` and `ps -o uid= -o command= -p <pid>` on macOS and BSD (one `-o` per column: after a `=`, the rest is a heading); a process library |
| Login environment | The environment variables a terminal tab would give Claude (PATH, tool managers, API keys) | The owner's login shell (`-lic`) running Node to print its environment as JSON, cached 10 minutes | The owner's shell; a static environment file |
| File watching | Change events on two folders, with polling as a fallback | `fs.watch` plus a 3 second poll of the registry | inotify, FSEvents, pure polling |
| Web UI | A single-page app served by the daemon; markdown rendering with sanitizing | React 19, Vite 8, Tailwind 4, `marked` 18, `dompurify` 3, a bundled monospace font | Any UI stack. Keep the sanitizer and the strict Content Security Policy (section 10.2) |

### 2.2 Optional

| Capability | Requirement | Reference choice | Substitutes |
|---|---|---|---|
| "Open in terminal" | A terminal that can open a new tab or window in a folder and run a shell command, leaving a shell afterwards | `konsole --new-tab --workdir <dir> -e bash -ic '<command>; exec bash'` | Any terminal with an equivalent flag set, or `tmux new-window` (untested). The command syntax differs per terminal: make it a template, not just a binary name |
| Public access | An HTTPS front that forwards `<PUBLIC_HOST>` to `127.0.0.1:<PORT>`. It must: terminate TLS with a valid certificate, pass the `Host` header unchanged, support WebSocket upgrade, pass the client address in a header, and not cache | Cloudflare Tunnel (client address in `cf-connecting-ip`) | A reverse proxy with a real certificate (Caddy, nginx), another tunnel, a VPN-only hostname (untested). Change the header name the gate reads |
| Passkey sign-in | A WebAuthn relying-party library on the server and a browser helper | `@simplewebauthn/server` 14, `@simplewebauthn/browser` 14 | Any WebAuthn library for your runtime |
| QR code | Render a URL as an image | `qrcode` 1.5 | Any QR library |
| Type checking and tests | | TypeScript 7 (`tsc --noEmit`), `node --test` | Your stack's tools |

### 2.3 Seams in the reference code

The reference code runs on Linux (with or without systemd), WSL2 and macOS (not yet tried on a real Mac). What differs between them is in `server/platform.ts`; these are the seams for any other platform:

| File | Platform assumption | Replace with |
|---|---|---|
| `server/engine.ts` (`launch`), `server/platform.ts` | `systemd-run --user`, or a detached process | Your detached launcher |
| `server/platform.ts` (`procStart`, `isOurClaude`) | `/proc`, or `ps`, for start time, owner, command line | Your process identity check |
| `server/env.ts` | A POSIX login shell, and a list of variables to drop | Your shell; keep the drop list (section 7.5) |
| `server/platform.ts` (`launchTerminal`) | The flags of five Linux terminals; Terminal and iTerm on macOS | Your terminal's command template |
| `server/http.ts` (`gate`) | `cf-connecting-ip`, and a list of proxy headers that mark a request as not local | Your proxy's headers |
| `server/config.ts` | Default paths under `<HOME>` | Already overridable through `SB_*` variables (section 3) |

Nothing else from the original environment is needed. In particular it uses no cloud service besides the optional tunnel, no external database, and no other agent tooling.

## 3. Configuration

All settings are environment variables so that a second instance can run beside the real one for tests.

| Variable | Default | Meaning |
|---|---|---|
| `SB_PORT` | 3040 | Local port. The bind address is always 127.0.0.1 |
| `SB_CLAUDE_DIR` | `<HOME>/.claude` | Where Claude Code keeps transcripts and the registry |
| `SB_CLAUDE_BIN` | `<HOME>/.local/bin/claude` | The binary to launch |
| `SB_CWD` | `<HOME>` | `<LAUNCH_DIR>`: folder new sessions start in, and the project folder that is always watched |
| `SB_CLAUDE_ARGS` | empty | Extra flags for every launch, space separated (a test instance passes a cheap model) |
| `SB_DATA` | `<HOME>/.local/share/switchboard` | Database folder |
| `SB_RUN` | `$XDG_RUNTIME_DIR/switchboard` | Sockets, exit records, launch configs |
| `SB_UNIT_PREFIX` | `switchboard-s` | Name prefix of session units |
| `SB_IDLE_MIN` | 30 | Minutes before an idle session here is stopped |
| `SB_TERMINAL` | `Terminal` on macOS, else the first installed of `konsole`, `gnome-terminal`, `kitty`, `alacritty`, `xterm` | Terminal for "Open in terminal" |
| `SB_TAKEOVER_SCOPE` | empty | If set, only sessions whose folder starts with this path can be taken over. A test instance sets it to its scratch folder so it can never close a real terminal session |
| `SB_PUBLIC_ORIGIN` | empty | `https://<PUBLIC_HOST>`. Turns on public access and passkey sign-in. The passkey RP ID is its hostname; the cookie is `__Host-sb` when it is https |
| `SB_FLEET_CMD` | empty | A command of the owner's that prints what their other agent systems and timed jobs did (section 11, Fleet). Run without a shell. Empty: no Fleet screen |

The daemon itself runs under a supervisor that restarts it (reference: a systemd user unit with `Restart=always`, `ExecStart=<node> server/main.ts`, and a `PATH` that contains the runtime and `claude`).

## 4. Contracts with Claude Code

Observed on 2.1.288. Verify with 4.9.

### 4.1 Files Claude Code keeps

**Transcripts**: `<CLAUDE_DIR>/projects/<slug>/<session-id>.jsonl`

- `<slug>` is the folder the session was launched in, with every character that is not a letter or digit replaced by `-` (`/srv/ann` becomes `-srv-ann`).
- `<session-id>` is a lower-case UUID.
- One JSON object per line, appended as the session runs. A line can be half written when you read it: consume only complete lines. A file can also be rewritten or deleted: if its size drops below your offset, start over; if it is gone, forget it.
- Claude keys its project memory by launch folder. Launch new sessions from the same folder the owner's terminal sessions use, or they will not share memory.

**Live registry**: `<CLAUDE_DIR>/sessions/<pid>.json`, one file per running Claude process (terminal, background or headless).

| Field | Meaning |
|---|---|
| `pid` | Process id |
| `sessionId` | The session it holds |
| `cwd` | Launch folder |
| `kind` | `interactive` or `background` |
| `entrypoint` | `cli` for the terminal UI, `sdk-cli` for headless |
| `status` | `idle`, `busy`, `waiting` (needs an answer), `shell` |
| `name`, `nameSource` | Display name and how it was derived (`derived` = automatic) |
| `procStart` | Process start time (Linux: `/proc/<pid>/stat` field 22) |
| `startedAt` | Start time in milliseconds |

- A row can outlive its process. Treat a row as live only if the pid exists and its start time equals `procStart`.
- Files named `<pid>.<hash>.key` sit next to the rows and hold secrets. Never open them.

### 4.2 Transcript entries

Every entry may carry: `type`, `uuid`, `parentUuid`, `logicalParentUuid`, `timestamp` (ISO), `sessionId`, `cwd`, `entrypoint`, `version`, `isSidechain`, `isMeta`, `isCompactSummary`, `isApiErrorMessage`, `origin.kind`, `promptSource`, and `message` (`id`, `role`, `model`, `content`).

| `type` | Use |
|---|---|
| `user` | A prompt, a tool result, or a turn the harness injected. `message.content` is a string or a list of blocks (`text`, `image`, `tool_result`) |
| `assistant` | One or more blocks: `text`, `thinking`, `tool_use` (`id`, `name`, `input`). `message.id` identifies the API message; several entries can share it |
| `system` | By `subtype`: `compact_boundary`, `away_summary`, `local_command`, `informational`, `model_refusal_fallback`, `api_error`. Text is in `content` |
| `attachment` | `attachment.type = queued_command` is a message typed while Claude was working (`prompt`, `commandMode`) |
| `ai-title`, `custom-title`, `agent-name` | Titles (`aiTitle`, `customTitle`, `agentName`). Not part of the message chain |

Skip entries with `isSidechain` (subagent traffic).

**Classifying user text** (after removing `<system-reminder>…</system-reminder>` blocks):

| Starts with | Show as |
|---|---|
| `<task-notification>` | Note "background task", text from its `<summary>` or `<status>` |
| `<command-name>` or `<command-message>` | Note "command": name plus `<command-args>` |
| `<local-command-stdout>` or `<local-command-stderr>` | Note "output" (strip ANSI codes) |
| `<local-command-caveat>` | Nothing |
| `<bash-input>` | Note "command", prefixed with `!` |
| `<bash-stdout>` or `<bash-stderr>` | Note "output" |
| `This session is being continued from a previous conversation` | Folded note "summary" |
| `[Request interrupted by user` | Note "interrupted" |
| anything else | A prompt the owner typed |

Also: `isMeta` user entries are hidden unless `origin.kind` is `peer` (a message from another session); `isCompactSummary` is the folded summary; `origin.kind = task-notification` is a background task note; an assistant entry with `isApiErrorMessage` or model `<synthetic>` is an error note.

**Tool results** arrive later as `tool_result` blocks inside a `user` entry and attach to the earlier `tool_use` with the same `tool_use_id`.

**Which branch to show.** The chain is a tree, not a list:

- Parallel tool results each point back at their own `tool_use`, so siblings are normal.
- When the owner rewinds and resends in the terminal, a new message is appended whose parent is an older message. Everything after that older message is an abandoned branch.
- Rule used: keep entries in file order with their file position. A new message (assistant, or user that is not only tool results) whose parent sits before the current latest message is a fork: rebuild the shown list as the ancestors of the new message, plus non-message entries hanging off them. Any other new message continues the tip. A parent that is null or not in this file counts as a continuation.
- A `compact_boundary` continues from the latest message on screen. Do not follow its `logicalParentUuid`: Claude can re-parent that entry under the summary that follows, which makes the parent walk loop.

**Background tasks per session** (so take over can warn before stopping them):

- A launch is a `tool_use` named `Bash` with `input.run_in_background = true`, or named `Agent` or `Task` unless `run_in_background` is false. Its result text contains `Command running in background with ID: <id>` or `agentId: <id>`.
- A task is finished when a later user or attachment text contains `<task-id><id></task-id>`, or when a `TaskStop`, `KillShell` or `KillBash` call naming it gets its result.
- Text that merely quotes a task id is not a launch. Drop tasks older than a day.

### 4.3 Headless launch

```
<CLAUDE_BIN> -p --input-format stream-json --output-format stream-json --verbose
  --include-partial-messages --replay-user-messages
  --permission-prompt-tool stdio
  (--resume <session-id> | --session-id <new-session-id>
   | --resume <parent-id> --fork-session --session-id <new-session-id> --resume-session-at <entry-uuid>)
  [--name <name>]
  <extra flags from SB_CLAUDE_ARGS>
  [--settings <hook json>]
  <permission flags> [--model <alias>] [--effort <level>]
```

- Run it in the session's folder, with the login environment (section 7.5).
- `--session-id` lets the caller choose the id of a new session. `--name` sets Claude's own title for the session.
- The third form is a branch: the new session's transcript starts as a copy of the parent's entries (same uuids and timestamps, nothing marks them as copies in headless mode) up to and including the entry named, then its own turn; the parent's file is not touched. The copy is written when the first message arrives on stdin, not at startup. `--resume-session-at` exists in print mode only, so a branch is opened in a terminal only once it has a transcript of its own. The parent's title entry is copied too, and the branch's process writes it again each turn: treat those words as the parent's (7.4).
- `--settings` carries every note a session gets, as hooks that print `$SB_LAUNCH_NOTE` (set in the process environment): for a branch, what it is (see below); for a session with a background, the pointer to its file. Claude Code adds a hook's output to the context. A UserPromptSubmit hook prints it once per process, with the first message (its marker is a file of the launch's own in the run dir, `<id>.<gen>.note`, named by `$SB_LAUNCH_NOTE_MARK`, removed with the exit record), and a SessionStart hook with the matcher `compact` prints it again after a compaction. Not `--append-system-prompt`: it reaches only a session's first process (a resumed or forked one never sees it, 2.1.296); not a SessionStart hook at startup: it fires before a fork's first message, and the copy made at that moment drops its output. A branch inherits the whole conversation and, with its first message, Claude Code's notices that the original's background tasks "didn't finish before the previous session ended". The note is there so a branch does not treat the parent's background tasks as its own: the forking launch says those notices describe the original's tasks, still running there; every later launch of the branch says the original goes on separately and that such notices now concern the branch's own earlier process. Both say: do not relaunch, stop, duplicate or take over the original's work, do not message it to stand down, do not repeat its reports, unless the owner asks here; ask the owner when a request would overlap the original's active work.
- `--permission-prompt-tool stdio` makes Claude send anything it must ask a person (multiple-choice questions, plan approval, tool approvals) as a request on stdout instead of failing.
- Permission flags: either `--dangerously-skip-permissions`, or `--allow-dangerously-skip-permissions --permission-mode <auto|acceptEdits|manual>`. The second form starts in a stricter mode but still allows switching to skip-permissions later.
- Effort levels: `low`, `medium`, `high`, `xhigh`, `max`. Model: whatever aliases the installed version offers.
- **The reference defaults every session to skip-permissions. Choose your own default deliberately.** With any other mode, tool approvals arrive as cards (4.7).
- Headless mode skips the folder-trust prompt that the terminal UI shows in a new folder.
- Billing and features are the same as a terminal session: the same settings, memory, MCP servers, skills and hooks load.

### 4.4 Lines written to Claude's stdin

One JSON object per line.

A message (the `uuid` is chosen by the sender and must be a lower-case UUID):

```json
{"type":"user","uuid":"<uuid>","session_id":"","parent_tool_use_id":null,
 "message":{"role":"user","content":[
   {"type":"image","source":{"type":"base64","media_type":"image/png","data":"<base64>"}},
   {"type":"text","text":"..."}]}}
```

A control request (4.6):

```json
{"type":"control_request","request_id":"<uuid>","request":{"subtype":"interrupt"}}
```

An answer to one of Claude's requests (4.7):

```json
{"type":"control_response","response":{"subtype":"success","request_id":"<id from Claude>","response":{"behavior":"allow","updatedInput":{}}}}
```

Closing stdin makes Claude finish and exit cleanly.

### 4.5 Lines read from Claude's stdout

One JSON object per line. The ones used:

| `type` (and `subtype`) | Fields used | Meaning |
|---|---|---|
| `system` / `init` | `model`, `slash_commands`, `permissionMode` | **A turn starts.** Sent at the start of every turn, not only the first |
| `system` / `status` | `permissionMode` | Mode changed (for example back from plan mode after approval) |
| `system` / `background_tasks_changed` | `tasks` (list of `task_id`, `description`, `task_type`) | The full current list of background tasks |
| `user` with `isReplay: true` | `uuid` | Claude has started on the message with this id |
| `stream_event` | `event` (API streaming events: `message_start`, `content_block_start`, `content_block_delta` with `text_delta` or `thinking_delta`, `content_block_stop`) | Live output |
| `control_request` | `request_id`, `request.subtype = can_use_tool`, `request.tool_name`, `request.input` | Claude asks the person something and waits |
| `control_cancel_request` | `request_id` | That request is withdrawn |
| `control_response` | `response.subtype` (`success` or `error`), `response.request_id`, `response.response`, `response.error` | Claude's verdict on a control request you sent |
| `rate_limit_event` | `rate_limit_info` | Plan usage figures |
| `result` | `subtype`, `is_error`, `result` | **The turn ends** |

Behavior to rely on:

- Every turn starts with `system/init` and ends with `result`. A turn can start with no message from you: when a background task finishes, Claude starts one by itself.
- A message written while a turn is running waits and runs as its own turn afterwards.
- The `uuid` you set on an input message becomes the `uuid` of its transcript entry, and comes back in the `isReplay` echo. This is what makes exact-once delivery checkable (section 9).
- An interrupted turn ends with `result` subtype `error_during_execution`. Do not report that one as an error.
- `/clear` sent as a message moves the process to a brand-new conversation id. Block it and offer "New session".
- Slash commands typed as messages work; their printed output appears in the transcript as "output" notes, not as assistant text.

### 4.6 Control requests you can send

| `request` | Effect |
|---|---|
| `{"subtype":"interrupt"}` | Stops the current turn |
| `{"subtype":"set_model","model":"<alias>"}` | Switches model. Omit `model` to return to the default |
| `{"subtype":"apply_flag_settings","settings":{"effortLevel":"<level>"}}` | Switches effort; `null` returns to the default. An unknown level returns success and does nothing, so validate against your own list first |
| `{"subtype":"set_permission_mode","mode":"<mode>"}` | `bypassPermissions`, `auto`, `acceptEdits`, `plan`, or `default`. Claude calls manual approvals `default`. Some models refuse `auto` |
| `{"subtype":"stop_task","task_id":"<id>"}` | Stops one background task |

Each is answered by a `control_response` with your `request_id`. Record a setting as changed only after `success` arrives.

### 4.7 Answering Claude's requests

For a `can_use_tool` request, reply with a `control_response` whose inner `response` is one of:

- `{"behavior":"allow","updatedInput":{…}}`
- `{"behavior":"deny","message":"…"}`

| `tool_name` | What it is | Allow | Deny |
|---|---|---|---|
| `AskUserQuestion` | `input.questions`: list of `question`, `header`, `multiSelect`, `options` (`label`, `description`) | `updatedInput` = the original input plus `answers`: an object mapping each question's text to the chosen label, several labels joined with `, `, or free text | A message saying the question was skipped |
| `ExitPlanMode` | A plan to approve (`input.plan`) | `updatedInput` = the original input | The owner's feedback; Claude keeps planning |
| any other tool | A tool approval, outside skip-permissions mode | `updatedInput` = the original input | A short reason |

Answer each request once. A request can also be withdrawn by Claude (`control_cancel_request`).

### 4.8 Other behavior relied on

- The terminal UI exits cleanly on SIGTERM: it saves, prints a resume hint, and leaves the shell prompt in the tab.
- **There is no lock against two processes resuming the same session.** Preventing that is your job (section 7.6).
- `claude --resume <id>` in a terminal continues a session that was last run headless, and the reverse.
- `claude purge <folder>` removes a project folder's transcripts, memory and history. Use it to clean up after tests.

### 4.9 Probes to run first

Do these in a scratch folder with a cheap model, and purge the folder afterwards.

1. `claude --version`.
2. Pipe one user line (4.4) into the launch command (4.3) with `--session-id <new uuid>`. Expect, in order: `system/init`, a `user` echo with `isReplay` and your uuid, `stream_event` lines, an `assistant` line, `result`; then exit when stdin closes.
3. Confirm `<CLAUDE_DIR>/projects/<slug>/<id>.jsonl` exists and contains an entry whose `uuid` is yours.
4. While a headless process is running, confirm `<CLAUDE_DIR>/sessions/<pid>.json` exists with `entrypoint: sdk-cli` and a `procStart` that matches the process.
5. Keep stdin open, send a second message during the first reply: it must run as a second turn.
6. Send `interrupt` during a long reply: expect `result` with `error_during_execution`.
7. Send `set_model`, `apply_flag_settings` and `set_permission_mode`: expect a `control_response` for each.
8. Ask it to use the question tool, and to plan in plan mode: expect `can_use_tool` requests; answer them as in 4.7.
9. Ask it to start a background shell command and end the turn: expect `background_tasks_changed`, and later a new `system/init` when the task finishes.
10. Start the terminal UI in a scratch folder, leave it idle, send it SIGTERM: it should exit by itself, and the registry should no longer show a live process for that session.
11. Read a real transcript that contains a rewind and a compaction, and check the branch rule in 4.2 shows what the terminal shows.

## 5. Architecture

```
terminal tabs (claude TUI) ---writes---> <CLAUDE_DIR>/projects/<slug>/<id>.jsonl   (transcripts)
        |                                <CLAUDE_DIR>/sessions/<pid>.json          (live registry)
        |                                              |
        |                                      read only, tailed
        |                                              v
        |            +--------------------------- daemon ---------------------------+
        |            | registry watcher   transcript reader   catalog (the list)    |
        |  SIGTERM   | ownership gate (take over, hand back)   engine (runs here)    |
        +<-----------| own database: names, groups, pins, archive, undo, passkeys   |
          take over  | HTTP + WebSocket on 127.0.0.1:<PORT>                         |
                     +-------------+----------------------------------+-------------+
                                   | local socket per session         |
                                   v                                  |
                     shim (detached process, survives the daemon)     |
                                   | stdin / stdout (stream-json)     |
                                   v                                  |
                     claude -p ... --resume <id>                      |
                                                                      |
     browser on the same computer -> http://localhost:<PORT> ---------+
     phone -> https://<PUBLIC_HOST> -> HTTPS front -> 127.0.0.1:<PORT>   (optional)
```

| Module | Job |
|---|---|
| Registry watcher | Reads the live registry on change and every 3 seconds; checks each process is alive |
| Transcript reader | Incremental, format-aware reading of transcripts. The only code that knows Claude's file format; pinned by fixture tests |
| Catalog | Merges transcripts, registry, sessions running here and the owner's metadata into one view per session; keeps open conversations parsed |
| Engine | Launches sessions, talks to their shims, tracks turns, questions, background tasks and live output |
| Ownership | The per-session gate; take over; open in terminal |
| Shim | One per session running here. Owns the Claude process so the daemon can restart freely |
| Database | Own state and the undo log |
| Front door | Who may come in, REST edits, the WebSocket, static files, sign-in |
| Web app | The list, the conversation, the composer |

Start order: registry watcher, engine recovery (reconnect to surviving shims), catalog (load cache, read what was appended, start watching), web server, then a once-a-minute idle check.

## 6. Session shim

A small process, one per session running here, started through the detached launcher. It starts Claude, relays its stdin and stdout over a private socket, and remembers what a reconnecting daemon cannot rebuild.

**Start**: the daemon writes a launch config file (mode 0600) holding `id`, `sock`, `exitFile`, `cwd`, `bin`, `args`, `env`, then starts the shim with that path. The shim reads the file and deletes it at once, because it contains the environment.

Reference launch:

```
systemd-run --user --collect --quiet --unit=<prefix>-<first 8 of id>-<gen>
  --property=KillMode=process --working-directory=<cwd>
  <runtime> <shim> <RUN_DIR>/<id>.<gen>.cfg.json
```

`<gen>` is unique per launch. Socket and exit record are `<RUN_DIR>/<id>.<gen>.sock` and `<RUN_DIR>/<id>.<gen>.exit.json`, so an old shim shutting down can never remove a newer one's socket.

**State the shim keeps**

- A ring of the last 4,000 stdout lines, each with a sequence number.
- `inFlight`: user messages written and not yet answered (plus 1 on each user message written, minus 1 on each `result`).
- `turn`: true from `system/init` to `result`.
- `bgTasks`: the latest `background_tasks_changed` list.
- `pending`: `can_use_tool` requests not yet answered or withdrawn.
- The last 2,000 delivery ids it has written, to drop duplicates.
- The last 4,000 characters of stderr.

**Wire protocol**, one message per line.

Shim to daemon:

| Line | Content |
|---|---|
| `H{…}` | Hello, sent on connect: `id`, `pid`, `shimPid`, `startedAt`, `seq` (latest), `minSeq` (oldest still in the ring), `inFlight`, `turn`, `bgTasks`, `pending` (raw request lines), `exited` |
| `E<seq> <line>` | One raw stdout line from Claude |
| `A{…}` | Receipt for one input: `cid`, `ok`, `inFlight`, and `dup: true` (already written) or `gone: true` (the question it answers is no longer waiting) |
| `X{…}` | Claude exited: `code`, `signal`, `at`, `stderr` |

Daemon to shim:

| Line | Meaning |
|---|---|
| `{"t":"replay","after":<seq>}` | Send every buffered line after that number, then live lines. A client gets nothing until it asks, so replay and live never interleave |
| `{"t":"in","cid":"…","line":"…","user":true|false,"answers":"<request_id>"}` | Write `line` to Claude's stdin. `user` marks a user message (counts toward `inFlight`). `answers` marks a reply to a pending request |
| `{"t":"eof"}` | Close Claude's stdin |
| `{"t":"kill","sig":"SIGTERM"|"SIGKILL"}` | Signal Claude |

Rules:

- The same `cid` twice is acknowledged with `dup` and not written again.
- An answer whose request is not pending is refused with `gone`.
- On exit the shim writes the exit record, removes its socket, sends `X`, and ends 1.5 seconds later.
- On SIGTERM the shim sends Claude SIGTERM and ends within 3 seconds.

## 7. Daemon modules

### 7.1 Registry watcher

Scan the registry folder on a change event (debounced 120 ms) and every 3 seconds (catches processes that died without removing their row). Emit a change with the set of affected session ids only when pid, session, status, name or liveness changed. Offer `holders(sessionId, excludePids)`: the live processes holding a session other than our own.

### 7.2 Incremental reading

- Per transcript file keep a byte offset. Read from the offset in 4 MB chunks, pass each complete line on, and advance the offset only past complete lines.
- Cache per file: path, session id, size, offset and the running metadata, in the database (write at most every 2 seconds). On start, load the cache and read only what was appended since. Only the first start reads every file in full.
- Running metadata per session: `sessionId`, `cwd`, `entrypoint`, `version`, first and last timestamps, last prompt time, last assistant-text time, prompt count, first and last prompt (240 characters), the three titles, and the background task map (4.2).
- Watch the project folder of `<LAUNCH_DIR>`, the folders of sessions created here, and the single transcript file of any live session in a folder you do not watch.

### 7.3 Conversation items

Parse a conversation only while someone is viewing it (keep it 5 minutes after the last viewer leaves). Items:

| Kind | Fields |
|---|---|
| `user` | `text`, `imgs` (the pictures attached, by name), `src` (typed, queued, …) |
| `text` | Assistant text; `mid` (API message id) and `bi` (block number within that message) |
| `think` | Thinking text, shown folded; `mid`, `bi` |
| `tool` | `name`, `summary` (one line), `input` (display form), `result`, `imgs` (the pictures it handed back, by name), `isError`, `done`, `toolId`; `mid`, `bi` |
| `note` | `note` kind (compact, recap, task, interrupt, command, output, peer, info, error, summary) and `text` |

Every item has a stable `key` (the entry uuid, plus `:<block>` when an entry has several blocks) and a time. Display limits: text 60,000 characters, tool input 4,000, tool output 6,000, with a "more characters" marker. Changes are emitted as `append` (new items), `upsert` (a tool card that got its result) or `reset` (the branch changed; resend the page).

**Pictures.** A picture is an `image` block with a base64 `source`, among a user entry's blocks (attached by the owner) or inside a `tool_result` (handed back by a call). Number every picture of an entry in the order it sits there; an item lists the ones a browser may be handed (png, jpeg, gif, webp; never SVG) as `<entry uuid>/<n>`. Keep no picture in memory: remember where each such entry's line sits in the file (byte offset and length; Claude writes entries again after a compaction under the same ids, the first sighting of an id is the one that counts) and read that line again when `GET /api/sessions/<id>/image/<entry uuid>/<n>` asks. Check the id of what was read, answer `404` for anything else, and mark every reply `no-store`.

### 7.4 Catalog: the view per session

| Field | Rule |
|---|---|
| `where` | Running in the engine: `here`. Else a live registry row: `background` if its kind is background, `headless` if its entrypoint is `sdk-cli`, else `terminal`. Else `closed` |
| `status` | Here: `starting`, `stopping`, `waiting` (a pending request), `busy` (a turn running or messages in flight), else `idle`. Elsewhere: the registry's `busy`, `waiting`, else `idle`. During a move: `starting` |
| `title` | The owner's name, else Claude's custom title, else Claude's automatic title, else a non-derived registry name, else for a branch "Branch of" plus its parent's title (its first prompt is the parent's), else the first prompt (80 characters), else "New session". In a branch, a title entry read before the cut entry is the parent's, and so is any later title entry with the same words |
| `branchOf`, `branchAt` | The session this one was branched from and the entry it was cut at (the last one it inherits), from `prefs`; null otherwise |
| `unread` | Not busy, and the last assistant text is newer than both the owner's last look and the install baseline (the moment the database was created, so old sessions do not all show as unread) |
| `automation` | Transcript entrypoint is `sdk-cli`, it was not created here and is not running here. Shown in a collapsed "Other programs" section, only while live, never in "Needs you" |
| `bgTasks` | Here: the engine's list. In a terminal: tasks from the transcript map started since that process began |
| `error` | The message of a failed move, until the session runs somewhere again |
| `model`, `mode`, `baseMode`, `effort`, `asking`, `pid`, `cwd`, `pinned`, `archived`, `groupId`, timestamps | As stored or as reported live |

Push a session's view to every client when it changes (compare with the last one sent; debounce 120 ms). "Needs you" in the UI is: not archived, not automation, and (waiting, or unread and not busy, or has an error).

### 7.5 Engine: sessions running here

- **Start**: refuse if another live process holds the session. Concurrent callers share one launch. Write the config, start the shim, connect to its socket (retry up to 15 seconds), read the hello.
- **Environment**: the login environment, minus every variable whose name starts with `CLAUDE` or `ANTHROPIC` (a parent Claude session's variables include a secret and must not leak into a new session) and minus terminal-only variables (`SHLVL`, `PWD`, `OLDPWD`, `WINDOWID`, `COLORTERM`, terminal-specific ones). Set `TERM` if absent. Side effect to tell the owner: Claude or Anthropic variables set in their shell profile do not apply to sessions started here.
- **Recover** (on daemon start): for each socket in `<RUN_DIR>`, reconnect (newest launch wins if several), take the hello's `inFlight`, `turn`, `bgTasks` and `pending` as truth, ask for replay after the last sequence seen. An exit record without a socket means the session ended while the daemon was down: if it was not a clean exit, keep that as the session's visible error.
- **Events**: handle the lines of 4.5. Replayed lines at or below the hello's `seq` must not change the turn or in-flight counts again. If the ring no longer covers what was missed, drop only the live overlay.
- **Live overlay**: from `stream_event`, keep the block being written (`mid`, block index, kind, text so far) and push it at most about 15 times a second. Clear it on `result`. The client hides the overlay once the transcript delivers an item with the same `mid` and `bi`.
- **Send**: build the user line (4.4), deliver it through the shim, wait up to 8 seconds for the receipt. Outcomes: delivered; refused before anything was written (safe to retry); or uncertain (the connection dropped or timed out, so it may have arrived).
- **Interrupt**, **answer**, **control**: as 4.6 and 4.7. A control request waits up to 10 seconds for Claude's verdict. If the verdict arrives later it is still applied and saved, and the owner is told.
- **Stop**: send `eof`; if Claude has not exited after 20 seconds send SIGTERM; give up 5 seconds later.
- **Idle stop**: once a minute, stop sessions with no activity for `SB_IDLE_MIN` minutes, but never one with a turn running, messages in flight, a pending request, background tasks, or a delivery awaiting its receipt. Check again inside the gate.
- **Unexpected exit**: any exit that was not requested and was not "code 0 with nothing in flight" is shown as an error with the last lines of stderr.

Launch settings per session (stored, used on every launch here and for "Open in terminal"): permission mode, model, effort. A change on a running session is sent to Claude first and stored only after Claude confirms; on a stopped session it is just stored.

### 7.6 Ownership: one process per session

**The gate.** Every action that sends, stops or moves a session runs through one queue per session, start to finish. This orders actions inside Switchboard only. It is a check, not a lock: someone resuming the same session by hand in a terminal at the same moment can still create a second copy, which the list then shows.

**Take over** (terminal to here), inside the gate:

1. Scan the registry fresh.
2. More than one holder: refuse.
3. Holder is `busy` or `waiting`: refuse.
4. It has background tasks: ask first ("taking over stops them"), proceed only when confirmed.
5. Check the pid is alive with the same start time, belongs to the owner, and its command line is Claude.
6. Record the move, send SIGTERM, wait up to 10 seconds for it to exit. If it does not, stop and change nothing else.
7. Start it here with `--resume`.

If step 7 fails, keep the error visible on the session. Nothing is lost: the transcript is intact. "Take over all idle" does this for every terminal session that is idle with no background tasks, and reports what it skipped and why. About 1.5 seconds each in tests.

**Open in terminal** (here to terminal), inside the gate:

1. Refuse while a turn or a background task is running here, or if a terminal already holds it.
2. Stop the copy here.
3. Open a terminal tab in the session's folder running `command claude --resume <id> <the same launch flags>; exec bash`. (`command` bypasses any shell alias that would add its own flags.) All flag values come from allowlists.
4. Hold the gate until the terminal copy appears in the registry, up to 20 seconds, so a message sent meanwhile cannot start a second copy here.
5. If it never appears, show an error that says to look in the terminal before trying again.

### 7.7 Database

```sql
CREATE TABLE meta   (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, sort REAL NOT NULL DEFAULT 0,
                     created_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
CREATE TABLE prefs  (session_id TEXT PRIMARY KEY, name TEXT, group_id TEXT,
                     pinned INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
                     seen_at INTEGER, created_by TEXT, created_at INTEGER, cwd TEXT,
                     model TEXT, effort TEXT, perm_mode TEXT, no_compact INTEGER,
                     context_id TEXT, context_name TEXT, branch_of TEXT, branch_at TEXT);
CREATE TABLE undo   (token TEXT PRIMARY KEY, at INTEGER NOT NULL, label TEXT NOT NULL,
                     ops TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0);
CREATE TABLE files  (path TEXT PRIMARY KEY, session_id TEXT NOT NULL, size INTEGER NOT NULL,
                     mtime REAL NOT NULL, offset INTEGER NOT NULL, meta TEXT NOT NULL);
CREATE TABLE owners (session_id TEXT PRIMARY KEY, state TEXT NOT NULL, detail TEXT,
                     pid INTEGER, at INTEGER NOT NULL);
CREATE TABLE credentials   (id TEXT PRIMARY KEY, public_key BLOB NOT NULL, counter INTEGER NOT NULL,
                            transports TEXT, name TEXT, created_at INTEGER NOT NULL,
                            last_used_at INTEGER, revoked_at INTEGER);
CREATE TABLE pairings      (code_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, used_at INTEGER);
CREATE TABLE auth_sessions (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
                            credential_id TEXT NOT NULL, created_at INTEGER NOT NULL,
                            expires_at INTEGER NOT NULL, last_seen_at INTEGER, ip TEXT, ua TEXT,
                            revoked_at INTEGER);
```

- `prefs.created_by = 'ui'` marks a session created here (it is listed before it has a transcript). Empty `model`, `effort`, `perm_mode` mean default.
- `branch_of` and `branch_at` make a session a branch (4.3): until it has a transcript, every launch of it is the fork launch, so a process that died before writing the copy forks again. A branch row is inserted archived and then restored as the recorded edit, so undoing "Branched" archives the branch (the parent is untouched, and transcripts are Claude's files).
- `owners.state`: `ui` (running here), `takeover` or `handoff` (a move in progress), `error` (a failed move, with its message in `detail`).
- `meta` holds the install baseline and the passkey user handle.
- Deleted groups are kept with `deleted = 1` and their sessions keep the group id, so undoing a delete is exact.

### 7.8 Undo

Every metadata edit runs in one transaction that records, for each row and field it touches, the value before and after, under a random token (kept 7 days). Undo restores only those fields, refuses if any of them changed again since, and returns a new token that redoes it. Marking a session as seen is not an edit and is not undoable.

## 8. Client protocol

### 8.1 WebSocket `/ws`

The upgrade is accepted only with the exact expected `Origin` (and a valid sign-in session on the public hostname). Otherwise answer with a complete `403` response (a bare socket close shows up as a 502 behind some proxies).

Client requests are `{"t":"<action>","id":"<session id>","rid":<number>, …}`. Each gets `{"t":"res","rid":<same>,"ok":true, …}` or `{"t":"res","rid":…,"ok":false,"error":"…","ambiguous":true|false,"confirm":"<question>"}`. `ambiguous` means the message may have arrived. `confirm` means: ask the owner this question and repeat the request with `force: true`.

| Action | Extra fields | Does |
|---|---|---|
| `sub` | `check`: ids of unsent messages | Start viewing a session. Returns the last 300 items, `start`, `total`, the live overlay, pending requests, background tasks, slash commands, `arrived`: which of the checked ids are already in the transcript, and for a branch `cut`: the key of the last item it inherited (the last item shown at or before the cut entry; a tool result entry has no item of its own) |
| `branch` | `newId` (the client chooses it), `at?`: the key of one of Claude's replies | A new session that inherits this one up to `at` (default: the end of the shown path); Claude forks it on its first message (4.3). Refused while a reply is being written (without `at`), at an entry holding a call, at an entry off the shown path, and for an id in use. Returns `undo` |
| `unsub` | | Stop viewing |
| `more` | `before` | An earlier page of 300 items |
| `seen` | | Mark as read |
| `send` | `uuid`, `text`, `images` (up to 8; png, jpeg, gif, webp; about 5 MB each as base64) | Send a message. Starts or resumes the session here if needed. Returns `duplicate: true` if that id is already in the transcript |
| `new` | as `send`, plus `name`, `groupId`, `model`, `effort`, `mode`. The client chooses the session id | Create a session and send its first message. Repeating it with the same ids is safe |
| `interrupt` | | Stop the current reply |
| `stop` | | Stop the process |
| `takeover` | `force` | Section 7.6 |
| `takeoverAll` | | Returns `taken` and `skipped` (with reasons) |
| `terminal` | | Open in terminal |
| `respond` | `requestId`, `response` (4.7) | Answer a question, plan or approval |
| `model`, `effort`, `mode` | the value, or `default` | Change a launch setting. `mode: plan` is a live toggle only and is not stored |
| `stopTask` | `taskId` | Stop one background task |

Server pushes:

| `t` | Sent to | Content |
|---|---|---|
| `hello` | The new client | All session views, groups, plan usage, `via` (local or public), the launch folder, the public origin |
| `session` | Everyone | One session's view, or null when it is gone |
| `items` | Viewers of that session | `append` and `upsert` lists |
| `reset` | Viewers | The branch changed: subscribe again |
| `overlay` | Viewers | The block being streamed, or null |
| `accepted` | Viewers | Claude has started on the message with this `uuid` |
| `interactions` | Viewers | The pending requests |
| `bg` | Viewers | Background tasks |
| `rate` | Everyone | Plan usage |
| `notice` | Everyone | An information or error line (unexpected exit, new device paired, late confirmation) |
| `groups` | Everyone | The group list |

Ping every 30 seconds and drop clients that do not answer (phones sleep without closing).

### 8.2 REST

`GET /api/state` returns sessions, groups and usage. `GET /api/sessions/<id>/image/<entry uuid>/<n>` returns one picture of a conversation (7.3). `GET /api/fleet` returns the Fleet reading (section 11), `?fresh=1` asks for a new one. Every edit is a `POST` with the exact `Origin`, returns `{"ok":true,"undo":"<token>"}`, and is refused when the request is marked cross-site.

| Endpoint | Body |
|---|---|
| `/api/sessions/<id>/name` | `name` (empty clears it) |
| `/api/sessions/<id>/group` | `groupId` or null |
| `/api/sessions/<id>/pin` | `pinned` |
| `/api/sessions/<id>/archive` | `archived` |
| `/api/groups` | `name` (creates; also returns `id`) |
| `/api/groups/order` | `ids` in order |
| `/api/groups/<id>/name` | `name` |
| `/api/groups/<id>/delete` | |
| `/api/undo` | `token` (returns `label` and a `redo` token) |
| `/api/devices`, `/api/devices/pair`, `/api/devices/<id>/remove` | Section 10.3 |

### 8.3 Shapes

Times are milliseconds since the epoch. Session and message ids are lower-case UUIDs. A `?` marks an optional field.

```
SessionView {
  id, title: string
  name: string | null            // the owner's name for it
  claudeTitle, liveName, firstPrompt, lastPrompt: string
  groupId: string | null
  pinned, archived, unread, automation, createdHere, hasTranscript: boolean
  cwd: string
  firstAt, lastAt, lastAsstAt: number
  nPrompts, bgTasks: number
  where:  "here" | "terminal" | "background" | "headless" | "closed"
  status: "busy" | "idle" | "waiting" | "starting" | "stopping" | "closed"
  pid: number | null
  error: string | null
  model: string                  // "" when unknown
  mode, baseMode: string         // "bypassPermissions" | "auto" | "acceptEdits" | "manual" | "plan"
  effort: string                 // "" = default
  asking: string | null          // tool name of the request that is waiting
  branchOf, branchAt: string | null   // a branch: its parent and the entry it was cut at
}

Item {
  key: string
  k: "user" | "text" | "think" | "tool" | "note"
  at: number
  text?: string
  imgs?: string[]                // user, tool: pictures to show, each "<entry uuid>/<n>" (7.3)
  src?: string                   // user: "typed" | "queued" | other
  note?: "compact" | "recap" | "task" | "interrupt" | "command" | "output" | "peer" | "info" | "error" | "summary"
  name?, summary?, input?, result?, toolId?: string    // tool
  isError?, done?: boolean                               // tool
  mid?: string, bi?: number      // assistant items: API message id and block number
}

Overlay     { mid: string, idx: number, kind: "text" | "think" | "tool", text: string, name?: string, done?: boolean }
            // idx is the block number: an Item with the same mid and bi == idx replaces the overlay
Interaction { requestId: string, tool: string, input: object, at: number }
BgTask      { task_id: string, description?: string, task_type?: string }
Group       { id: string, name: string, sort: number }
Image       { media_type: "image/png" | "image/jpeg" | "image/gif" | "image/webp", data: string /* base64 */ }
```

Pushes:

```
{"t":"hello","sessions":[SessionView],"groups":[Group],"rate":object|null,"defaultCwd":string,"via":"local"|"public","publicOrigin":string}
{"t":"session","id":string,"s":SessionView|null}
{"t":"items","id":string,"append":[Item],"upsert":[Item]}
{"t":"reset","id":string}
{"t":"overlay","id":string,"o":Overlay|null}
{"t":"accepted","id":string,"uuid":string}
{"t":"interactions","id":string,"list":[Interaction]}
{"t":"bg","id":string,"tasks":[BgTask]}
{"t":"rate","rate":object|null}
{"t":"notice","id":string|undefined,"level":"info"|"error","text":string}
{"t":"groups","groups":[Group]}
```

`rate` is Claude's `rate_limit_info` object passed through unchanged.

Replies (inside the `res` message, next to `ok`):

```
sub          -> {"items":[Item],"start":number,"total":number,"overlay":Overlay|null,"arrived":[string],
                 "interactions":[Interaction],"bg":[BgTask],"commands":[string],"cut":string|null}
more         -> {"items":[Item],"start":number}
send, new    -> {} or {"duplicate":true}
branch       -> {"undo":string}
takeoverAll  -> {"taken":[string],"skipped":[{"id":string,"title":string,"why":string}]}
all others   -> {}
```

`start` is the index of the first returned item in the whole list; pass it back as `before` to get the page above it.

REST and sign-in bodies. Errors are always `{"error":string}` with status 400 (a refusal the owner can read), 401, 403, 405, 429 or 500.

```
POST /api/devices/pair            {}                            -> {"ok":true,"url":string,"expiresAt":number,"qr":"<svg…>"}
GET  /api/devices                                               -> {"publicOrigin":string,"via":string,
                                                                    "devices":[{"id","name","createdAt","lastUsedAt","activeSessions","lastSeenAt"}]}
POST /api/devices/<id>/remove     {}                            -> {"ok":true}
POST /auth/api/pair/options       {"code":string}               -> {"ceremony":string,"options":<WebAuthn creation options, JSON form>}
POST /auth/api/pair/verify        {"ceremony","response","name"} -> {"ok":true}  + Set-Cookie
POST /auth/api/login/options      {}                            -> {"ceremony":string,"options":<WebAuthn request options, JSON form>}
POST /auth/api/login/verify       {"ceremony","response"}       -> {"ok":true}  + Set-Cookie
POST /auth/api/logout             {}                            -> {"ok":true}  + cookie cleared
POST /api/undo                    {"token":string}              -> {"ok":true,"label":string,"redo":string}
```

`response` is the browser's WebAuthn result in its JSON form (what `startRegistration` and `startAuthentication` of the browser library return). `name` is a device label the page derives from the browser (for example "Pixel 9 Chrome"), cut to 60 characters.

## 9. Message delivery

The goal: a message is never lost silently and never runs twice.

1. The browser gives each message a UUID and keeps it in an outbox that survives reloads (text and ids are stored in the browser; images are not).
2. Before sending, the daemon checks whether that id is already in the conversation. If so it answers `duplicate`. (The reference checks the branch currently shown, not every id in the file. A rebuild should index every entry id it has read, shown or not.)
3. The shim acknowledges each write, and never writes the same id twice (it remembers the last 2,000).
4. Claude echoes the id when it starts on the message (`accepted`), and writes it to the transcript under the same id, which removes it from the outbox.
5. Outbox states: sending, sent (delivered, shown as "queued" while a turn runs), accepted, failed (certainly not sent; retry freely), unknown (may have arrived). A retry always reuses the same id. On subscribe the browser sends its unsent ids and the server says which have arrived.
6. A message whose images were lost in a reload cannot be retried and says so.

This covers every realistic retry. It is not an absolute guarantee. Two cases would run a message twice, both only after the shim has forgotten the id (the session process restarted, or 2,000 later writes):

- a retry of a message that was queued but never reached the transcript;
- in the reference, a retry of a message that did arrive but sits on a branch the owner has since rewound away from (because of the branch-only check in step 2).

For a new session the browser also chooses the session id, so an uncertain first message can be retried as the same session.

## 10. Security

Every session can run anything as the owner, so the server is a remote shell and is built like one.

### 10.1 Who may come in

Bind 127.0.0.1 only. Classify each request by its `Host` header:

| Class | Condition | Trust |
|---|---|---|
| Local | `Host` is `localhost:<PORT>` or `127.0.0.1:<PORT>` and the request carries no proxy headers (client-address, forwarded-for, forwarded-host and similar) | Trusted: it is the owner's machine |
| Public | `Host` equals `<PUBLIC_HOST>` | Only with a valid sign-in session. It does not matter who sent it: the session decides |
| Anything proxied for another host | | 403 |
| Any other `Host` | | 421 (blocks DNS rebinding) |

The reference also has a third class, switched off by default: a private-network proxy that adds an identity header, accepted only when that header names the owner.

- Every write and every WebSocket upgrade must carry the exact expected `Origin`. No CORS headers.
- Without a session, the public hostname serves only: the sign-in page, its scripts, the icons and the app manifest. A page request is redirected to `/auth/?next=<path>`; API calls get 401; the WebSocket gets 403.
- Public responses must carry `Cache-Control: no-store`, `Strict-Transport-Security`, and `X-Robots-Tag: noindex, nofollow`.

### 10.2 Headers on every response

Required on every response, public or local:

```
Content-Security-Policy: default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline';
  font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'
X-Frame-Options: DENY
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
```

Because of this policy the build must not inline fonts or scripts as data URLs (Vite: `assetsInlineLimit: 0`), and the sign-in page loads its passkey helper as a separate same-origin file.

Treat 10.1 and 10.2 as the requirement. The reference falls short of it in three places, none of which exposes data: signed-in JSON API responses on the public hostname carry `no-store` but not the HSTS and no-index headers; a "not found" for a static file on the public hostname carries only the 10.2 set; and the 403 for a refused WebSocket upgrade carries none of them. A rebuild should apply both sets in one place, before routing.

### 10.3 Passkey sign-in (public hostname only)

**Principle**: no passwords. The computer itself is the root of trust: a new device can be added only from the local class, never from the public hostname.

**Settings**

| Setting | Value | Why |
|---|---|---|
| RP ID and expected origin | The hostname and full origin of `<PUBLIC_ORIGIN>`, checked exactly | A passkey made here cannot be used from a look-alike site |
| Attestation | none | No need to prove the make of the device |
| Resident key | required | Sign-in needs no user name |
| User verification | required at registration and at every sign-in | Holding the phone is not enough |
| User handle | One random value, created once, stored in `meta` | Every device is a passkey of the same single account |
| Exclude list at registration | Every stored passkey that is not removed | No second passkey in the same passkey manager |
| Allow list at sign-in | Empty | The device offers whichever passkey it holds |

**Endpoints**

| Endpoint | Open to | Does |
|---|---|---|
| `POST /api/devices/pair` | Local only | Creates a pairing code; returns the link `<PUBLIC_ORIGIN>/auth/?pair=<code>`, its expiry and a QR code |
| `GET /api/devices` | Local, or signed in | Lists devices |
| `POST /api/devices/<id>/remove` | Local, or signed in | Removes the passkey, ends its sessions, closes its connections |
| `POST /auth/api/pair/options` | Public, with a valid code | Returns the registration request and a ceremony id |
| `POST /auth/api/pair/verify` | Public, with a valid code | Verifies, stores the passkey, signs the device in |
| `POST /auth/api/login/options` | Public | Returns a challenge and a ceremony id |
| `POST /auth/api/login/verify` | Public | Verifies and sets the cookie |
| `POST /auth/api/logout` | Public | Ends the session and closes its connections; never rate limited |

**Rules**

- Pairing code: 128 random bits, valid 10 minutes, single use. Store only its SHA-256, in the database so a restart does not void a code that is waiting to be scanned. Put it in the query string, not after `#`: some QR scanners and reused tabs drop the fragment.
- Ceremony (one registration or sign-in attempt): the challenge is kept on the server under a random id, valid 5 minutes, single use even when it fails, bound to its kind and, for registration, to the pairing code that allowed it. Cap how many can be open (reference: 500).
- On `pair/verify`: check challenge, origin, RP ID and user verification, then consume the code and store the passkey (id, public key, counter, transports, device name). Do both in one database transaction. (The reference does them back to back without one; a crash exactly between them would use up the code without saving a passkey.)
- On `login/verify`: look the passkey up by id, refuse if unknown or removed, verify, store the new counter.
- Session: a random 256-bit token in a cookie that is `HttpOnly`, `Secure`, `SameSite=Strict`, `Path=/`, 30 days, named with the `__Host-` prefix. Store only its SHA-256, with expiry, address and browser.
- Revocation is immediate: every HTTP request looks the session up; every WebSocket command re-checks it, including commands that waited in a session's queue; removing a device or signing out closes its sockets with close code 4401, which the app answers by going to the sign-in page. Sweep once a minute for expired ones.
- Rate limit the sign-in endpoints per client address (reference: 30 per 15 minutes, table capped at 10,000 addresses). Limit request bodies (64 KB).
- Announce every new pairing on all open screens and in the log, so an unexpected one stands out.
- Log one line per sign-in step with status and address, never codes or tokens.
- The sign-in page is a plain page outside the app bundle, so it can be served without a session. It shows "Add this device" when the address carries a pairing code and "Sign in" otherwise. Its `next` parameter may only be a path on the same site.

**To know before relying on it**

- A signed-in session is shell access as the owner. Removing a device stops further access; it cannot undo what already ran.
- If a device's passkey manager syncs, the same passkey exists on the owner's other devices in that account, so that account is part of what protects the server.
- On the computer that runs the daemon, use `http://localhost:<PORT>`, not the public hostname. A desktop browser asked to sign in with no passkey shows its own "use a phone" QR code, which is not the pairing code and will not work for a first device.

## 11. Web app

- **Sidebar**: search; "Needs you"; "Recent" (the eight sessions with the latest activity, newest first and flat, each with its group's tag; never an archived one or another program's run; nothing folded, so it is the same after weeks away); the owner's groups (drag a session onto a group); ungrouped; "Other programs" (collapsed); archived; sessions older than 14 days folded per group (an old parent stays while a branch of it is recent). A branch sits indented under its parent when both are in the section, with a small branch glyph (also where it shows flat: search, Needs you, archived); families are ordered by their newest member, pinned first: the pinned ones (with their branches) sit above a hairline, each with its pin in the accent colour. "Take over all idle". "New session". Plan usage at the top. A panel for phones and other devices.
- **Session header**: title (click to rename), status line (state, where, model, effort, permission mode, and for a branch a chip with its parent's title that opens the parent), background tasks with Stop, group picker, Take over or Stop, and a menu: model, effort, permissions, plan mode, branch from now (disabled while a reply is being written), open in new window, open in terminal, pin, archive, move to group, copy resume command, copy session id.
- **Conversation**: markdown replies (sanitized), tool cards that open to show input and output, pictures (the owner's as a row of small frames in the message; those a call handed back folded into one count on the call's line, so a conversation full of screenshots still reads as one; either opens full screen), folded thinking, notes, the reply streaming live, cards for questions, plans and approvals, and unsent messages with their delivery state. A pointer resting on one of Claude's replies (a tap, on a touch screen) offers "Branch from here", except on a reply whose entry also holds a call. In a branch, the items up to `cut` fold into one line, "Carried over from <parent>" (a toggle to read them, with a rule where the branch starts; the parent's title opens the parent); before the branch's first message the line has no toggle and the empty conversation says that the first message is where it parts from the parent. Keep the view pinned to the bottom unless the owner scrolled up; load earlier pages when scrolling to the top.
- **Composer**: Enter sends, Shift+Enter is a new line, Esc interrupts, images by paste, drop or button, a slash-command list while typing `/` (taken from Claude's own `init` event), a draft kept per session.
- **New session form**: first message, optional name and group, and the three launch settings (remembered for next time).
- **Notifications** when a session finishes or needs an answer while the owner is looking elsewhere (only while a tab or app window is open).
- **Fleet** (optional, read-only): one screen for what the owner's other agent systems and timed jobs did, fed by a command of their own so that nothing about those systems lives in this code. The command prints one JSON document, times in milliseconds since 1970: `since` (from when its history is complete; nothing is claimed about the time before), `lanes` (each `name`, `note`, `marks`, `next`) and `waiting` (each `label`, `count`, `since`, `url`, `items`). A mark is one run of a `job`, or `n` runs of something that runs too often to list: `start`, `end`, `state` (`ok` for a run that did its work, `failed`, `waiting` for one whose result waits on the owner, `running`, `skipped` for one that ended without a result: skipped, cancelled, stopped on a question), `key` (what tells the job from every other where the name shown may not; defaults to the name), `note`, `row` (0 to 2, to stack kinds inside a lane), `url` (http or https only: opens the owner's own tool) and `context` (an id the context command knows: opens a chat about it). `next` holds the scheduled runs (`at`, `job`, `key`). A run dated more than five minutes ahead of the daemon's clock is refused. The daemon runs the command without a shell with a hard time limit, at most once a minute (every 20 seconds on request), counting failed tries, one run for everyone waiting; it checks every field, drops a link that is not plain web and an id that is not a plain token, and refuses the whole document when it is malformed or over the limits (12 lanes, 2,000 marks a lane) instead of cutting it short. A failed reading keeps the last good one with its own time and a failed flag; with none yet, the screen says it could not be read and shows nothing. So the command must exit non-zero when one of its sources cannot be read, and bucket what would exceed the limits. The daemon adds one lane of its own: per half hour, how many of the owner's sessions (not other programs' runs) wrote a reply, a session's subagents counted as the session. The screen says in words what failed in the chosen range (24 hours, 3 days, 7 days), per lane and job: how often, the latest failure's own note, and what the record shows after it (a later run that did its work and has ended, a run under way, only runs that ended without a result, or nothing: it was the job's latest run), with its next scheduled time. It never infers a pass from the absence of a failure, from a skipped or cancelled run, or from a timer having fired: the command has to show a run that worked. Then what waits on the owner, then the strip (lanes over one time axis, nights shaded, now marked, the scheduled hours hatched), a list of a picked lane's runs in words (the keyboard and screen-reader route: marks are not tab stops), and the coming runs. The list shows one entry with two counts: jobs not seen to work since they failed, and what waits.
- Installable as an app (web manifest, icons, service worker).

## 12. Build order and checks

Build in this order; each step is usable on its own.

| Step | Build | It works when |
|---|---|---|
| 1 | Probes (4.9) | Every probe behaves as described on your Claude Code version |
| 2 | Registry watcher, incremental reader, catalog, WebSocket `hello` and `session` | The list matches the terminal tabs: start, use and close a terminal session and watch its row change within a second |
| 3 | Conversation items, `sub`, `more`, live tail | A terminal session's conversation appears and follows along; a rewind hides the abandoned branch; a compaction does not lose history |
| 4 | Shim and engine: `new`, `send`, streaming, `interrupt`, `stop`, recover | A new session answers; text streams; Esc stops it; restarting the daemon in the middle of a reply loses nothing and the session still shows as working |
| 5 | Delivery (section 9) | Cutting the connection mid-send leaves the message "unknown"; retrying never runs it twice |
| 6 | Ownership | Take over an idle terminal session and it remembers its conversation; open it back in a terminal; a busy session is refused; one with background tasks asks first |
| 7 | Metadata and undo | Rename, group, pin, archive; undo restores exactly; undo after a later change refuses |
| 8 | Questions, plan approval, approvals, background tasks, launch settings | Each card works once; a second answer is refused; a background task finishing starts a turn that shows as working; a refused setting change saves nothing |
| 9 | Idle stop | An idle session stops after the limit and resumes on the next message; one with a background task is left alone |
| 10 | Public access and passkeys | With a virtual authenticator: pair, sign in, reuse of a pairing code refused, sign out and device removal close open windows. Without a session every path except the sign-in page refuses |
| 11 | Branching | Tell a session two words in two turns, then a third turn with a tool call. Branch from now and ask for the words: both come back, the parent's file is byte-identical, the branch's inherited items are the parent's with the same keys. Branch from the first reply: only the first word comes back. A cut at the call, at an unknown entry and onto an id in use are refused with nothing written. Undo archives the branch and redo restores it. A search for words said only in the parent finds the parent, not the branches |

**Test safely**: run a second instance with its own port, data folder, run folder, launch folder (a scratch folder), unit prefix, a cheap model in `SB_CLAUDE_ARGS`, a stand-in terminal, and `SB_TAKEOVER_SCOPE` set to the scratch folder. Never test against the owner's real sessions. Purge the scratch project afterwards.

Passkeys can be tested without a real domain: give the test instance `SB_PUBLIC_ORIGIN=http://<made-up-host>:<port>`, start Chrome with `--host-resolver-rules="MAP <made-up-host> 127.0.0.1"` and `--unsafely-treat-insecure-origin-as-secure=<that origin>`, and add a virtual authenticator through the DevTools protocol (`WebAuthn.addVirtualAuthenticator` with `protocol: ctap2`, `transport: internal`, `hasResidentKey`, `hasUserVerification`, `isUserVerified`).

## 13. Lessons that cost time

- **Two copies of one session** is the main hazard. Claude does not prevent it. Check the registry before every launch, hold the gate across every move, and identify a process by pid plus start time, never pid alone.
- **Taking over kills background work.** A terminal session's background tasks die with its process. Detect them from the transcript and ask first.
- **Fork detection by parent links alone is wrong.** Parallel tool results and compaction boundaries make it report forks that are not there, or loop. Use file position as in 4.2.
- **The shim, not the daemon, must count turns.** After a reconnect the daemon cannot tell from a partial replay how many messages are still unanswered or which questions are still open.
- **One socket name per launch.** With a fixed name, an old shim shutting down removed the socket of its replacement.
- **A dropped connection is not a failed send.** Treat it as unknown and retry under the same id.
- **Read a setting inside the gate, at the moment it is used.** Reading it when the request arrives lets a change queued just before be ignored.
- **A bare refused WebSocket upgrade** is reported by some proxies as a server error. Send a full 403.
- **Pairing links**: carry the code in the query string, store codes in the database, and tell the owner plainly which QR code to scan.
- **Do not inline assets** under a strict Content Security Policy.
