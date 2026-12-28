# Switchboard

One front end for every Claude Code session on this computer: names, groups, live status,
chat, and moving a session between a terminal tab and here. New chats can be run by Claude or by
Gemini, chosen with one switch.

http://localhost:3040/ (loopback only until you set a public or tailnet address)

"The owner" below is the one person who uses it. Every setting is an environment variable
(`SB_*`), and every optional part is off until its setting is there.

## Set up

Needs Linux with a systemd user session, Node 24 or later, and the `claude` command installed and
signed in. Optional: `agy` (Google's tool, for Gemini-run chats), `codex` signed in with a ChatGPT
plan (quota fallback and council), `bwrap` (council) and `flock`.

    npm ci && npm run build
    node server/main.ts                 # or a systemd user service with this as ExecStart

The two bosses:

| Setting | Default | What it does |
|---|---|---|
| `SB_CLAUDE_NAME`, `SB_GEMINI_NAME` | `Claude`, `Gemini` | What each boss is called: on the switch, on the badges (their initials), in the chatting groups, and by voice |
| `SB_CLAUDE_HEARD`, `SB_GEMINI_HEARD` | built in for the default names | Other spellings speech to text gives those names, `clod cloud*`. One ending in `*` counts only with a pause after it |
| `SB_GEMINI_BIN`, `SB_GEMINI_MODEL` | `~/.local/bin/agy`, `gemini-4-neon-high` | The tool and model that run a Gemini chat |
| `SB_GEMINI_RULES` | `~/.config/switchboard/gemini-rules.md` | The rule sheet a Gemini chat is given. Write it with `node scripts/gemini-rules.mjs`: it joins `gemini/boss.md`, `gemini/tools.md` and your `~/.claude/CLAUDE.md`. The health panel shows when it is out of date and rewrites it |
| `SB_CLAUDE_BRIDGE` | empty | An MCP server script that lets the Gemini boss hand Claude a short piece of code. Workers need no bridge |
| `SB_WORKER_MODEL`, `SB_WORKER_EFFORT` | `opus`, `high` | What a worker chat runs on |
| `SB_POLICY_RESOLVER` | empty | A script that decides that instead: `node <script> stage executor` prints `{"main":{"provider":"claude","alias":"opus","effort":"high"}}`. [`agent-brain-core`](https://github.com/SarrisBuilt/agent-brain-core) has one ready: `/absolute/path/to/agent-brain-core/fleet/lib/resolve-policy.mjs`. Asked when a new worker is created: when it is set and missing or failing, no new worker is created. Existing workers keep their saved model and effort |

Models that read chats on their own. Each command prints `{"model":"sonnet","effort":"low"}` and is
run without a shell; empty = off:

| Setting | What it turns on |
|---|---|
| `SB_ROUTER_CMD` | Auto-pick: a judge picks the model and effort for each message (`server/router.ts`; never above Opus at xhigh, see `CEILING`) |
| `SB_PROGRESS_CMD` | Left unfinished: how a quiet chat ended |
| `SB_FILING_CMD` | New chats filed in your groups. `SB_FILING_SKIP` names groups never offered, `A\|B` |

A command with no spaces inside its JSON works as is: `SB_ROUTER_CMD=echo {"model":"sonnet","effort":"low"}`.

Google Workspace and Asana, for a chat Gemini runs. Each signs in from its own file:

| Setting | Default | What it does |
|---|---|---|
| `SB_GOOGLE_CLIENT_SECRET`, `SB_GOOGLE_TOKEN` | `client_secret.json`, `gmail_token.json` in `~/.config/switchboard/google` | OAuth client and token. No tool sends mail; drafts are saved as plain text and HTML together |
| `SB_GCAL_OWNER` | empty (`primary`) | Your calendar address: the only calendar written |
| `SB_GCAL_CALENDARS` | primary and US holidays | The calendars listed, JSON `[{"id","summary","accessRole","busyOnly"}]` |
| `SB_GCAL_PROTECTED` | empty | Words found in an address (`employer.example`). Such a calendar only ever shows busy blocks and is never written, and an invitation from or with such a guest is never touched. A full address works too. Set `SB_GCAL_OWNER` with it: without it, or when your own address matches, your own calendar is closed the same way |
| `SB_TZ` | this computer's | Time zone for a time given without one |
| `SB_ASANA_PAT_FILE` or `SB_ASANA_ENV` | `~/.config/switchboard/asana.env` | The token: a file holding only it, or an `ASANA_PAT=` line |
| `SB_GOOGLE_MCP`, `SB_ASANA_MCP` | the scripts here | Empty turns one off |

Hooks of your own. Unset, or naming a file that is not there, they do nothing:

| Setting | What it does |
|---|---|
| `SB_PERSONA_HOOK` | An executable that gives the chats a personality. The contract is at the top of `server/persona.ts`. The Swear button shows only with it |
| `SB_ROUTINE_SCRIPT`, `SB_ROUTINE_DIR` | A script to run once a reply has been heard to its end (`server/afterspeech.ts`) |
| `SB_LOCKED_MCP`, `SB_LOCKED_ROUTINES` | The only tool servers a chat started on a locked phone gets (a Claude `--mcp-config` file), and a text of routines for it |

Away from this computer: `SB_PUBLIC_ORIGIN` (a public address, with passkeys; needs HTTPS in front) or
`SB_TAILNET_HOST` with `SB_OWNER`. Unset, only this computer gets in. The rest of the settings are in
`server/config.ts`, each with a note.

## Required Brain Files (Dependency)

Switchboard runs the chats; the rules and the model policy they follow live outside it. For full
dual-boss operation it depends on [`agent-brain-core`](https://github.com/SarrisBuilt/agent-brain-core)
(MIT), a small starter set with no domain content. Clone it anywhere on this computer whose path has
no spaces. Without it Switchboard still starts, with the limits noted below.

**Standing rules (`~/.claude/CLAUDE.md`).** Both bosses work from this one file. Claude chats read it
natively. For Gemini chats, `node scripts/gemini-rules.mjs` (or System health -> Refresh) joins
`gemini/boss.md`, `gemini/tools.md` and `~/.claude/CLAUDE.md` into
`~/.config/switchboard/gemini-rules.md`, and puts the constitution in place of its
`@/absolute/path/to/agent-brain-core/fleet/constitution.md` line.

1. Back up your own file first, if you have one:

       [ -e ~/.claude/CLAUDE.md ] && cp ~/.claude/CLAUDE.md ~/.claude/CLAUDE.md.bak

2. Fill in `rules/CLAUDE.template.md` from agent-brain-core as its README says. With a file of your
   own already there, merge the sections you want into it; never copy the template over it.
3. Write the rule sheet, here and again after every change to the rules, then check it:

       node scripts/gemini-rules.mjs
       node scripts/gemini-rules.mjs --check

Without a `~/.claude/CLAUDE.md`, Claude runs with its default behavior, and the Gemini sheet holds only
`gemini/boss.md` and `gemini/tools.md` with `(none written yet)` where your rules would be.

**Worker model policy (`SB_POLICY_RESOLVER`).** Point it at
`/absolute/path/to/agent-brain-core/fleet/lib/resolve-policy.mjs` and restart Switchboard. It is asked
when a new worker is created: the worker gets the model and effort of the `executor` stage of
`fleet/model-policy.json` there, and keeps them.

- Unset: new workers get `SB_WORKER_MODEL` and `SB_WORKER_EFFORT`.
- Set, but missing or failing: creating a worker fails closed. Switchboard refuses to create new workers
  and says so; it never falls back to those two settings.
- Existing workers are not affected either way: follow-ups and retries run on the model and effort saved
  when the worker was created.

## How it works

- **Daemon** (`server/`, Node 24, runs as `switchboard.service`, a systemd user unit).
- **Reading**: transcripts in `~/.claude/projects/<folder>/*.jsonl` (read-only, tailed
  by byte offset) and Claude's live registry `~/.claude/sessions/<pid>.json` (never the
  `.key` files). `server/transcript.ts` is the only code that knows Claude's file format;
  `test/transcript.test.ts` pins it.
- **Running**: a session started or taken over here runs as
  `claude -p --input-format stream-json --output-format stream-json ... --dangerously-skip-permissions`
  inside a shim (`shim/shim.mjs`) that is its own transient unit (`switchboard-s-*`), so a
  daemon restart never stops a reply. Sessions launch from `~` (Claude keys memory by folder)
  with the same environment a terminal tab gets. Idle ones stop after 30 minutes; the next
  message resumes them.
- **Bosses**: the master switch at the top of the list decides who runs every chat made from then on.
  Claude-run chats are orange, Gemini-run ones blue, and a chat keeps its boss for good. Gemini
  chats run through Google's `agy acp` (`server/provider.ts`) and get tools of their own: saved
  setups, up to six Claude workers that open in a drawer beside the chat, and heartbeats
  (`server/crew.ts`, `scripts/boss-mcp.mjs`). Said aloud, a boss's name sends the words to a chat of
  that boss, and one sentence can call both (`web/src/called.ts`).
- **Workers**: a worker is Claude with coding tools only (files, search, web, subagents, plan mode, Bash)
  and no tool servers at all. Every launch is checked and refused if a flag or variable would widen it
  (`server/worker-policy.ts`), and the sandbox chip on a worker's header lists what it may use. This limits Claude's tools and tool
  servers only: Bash still runs as you, with your files and processes, not in an OS sandbox. A worker
  started under older limits says so and takes no new work until it has restarted. A turn cut
  off by a temporary provider or network error is tried again by itself, at most 3 times, after 15, 30
  and 60 seconds; Retry now and Cancel are in the drawer and the health panel. A turn that ends with
  background tasks still running settles first: the boss hears of it when they are done, or after 10
  minutes, when they are asked to stop. One you or its boss stop meanwhile is reported as stopped, with
  its work unfinished. A question a worker waits on is passed to its boss once. Long
  replies are cut, with the path of the whole transcript.
- **Council**: three seats (Claude Fable, OpenAI Astra, Gemini Neon) answer one brief alone, with no
  tools, under either boss; the boss rules (`scripts/council-mcp.mjs`).
- **Delivery**: a worker's result and a heartbeat are written to the database before they are sent and
  retried until they are in the chat (`server/effects.ts`). Every message Switchboard itself writes is
  on record as such, so none is ever read as the owner's. In the conversation each is a card that says
  what happened and opens the chat it came from (`web/src/origins.ts`).
- **Own state**: `~/.local/share/switchboard/switchboard.sqlite` (names, groups, pins,
  archive, read markers, undo log). Nothing is written into Claude's files; a name set
  here reaches Claude as `--name` the next time this daemon launches the session.
- **Search**: the search box filters the list by title at once and, a moment later, shows
  what the words match inside conversations (prompts, replies, tool one-liners). The index
  is `search.sqlite` beside the main database (SQLite FTS5, `server/search.ts`), a cache
  that rebuilds itself when deleted. A hit opens the session at that message.
- **Attached files**: the paperclip (or paste, or drop) takes any file. Pictures up to 5 MB
  go inside the message; anything else is uploaded at once (`POST /api/sessions/<id>/files`,
  25 MB each, 2 GB in all) to `~/.local/share/switchboard/files/<session>/<file id>/<name>`,
  and the message carries one `[Attached file: ...]` line per file, so Claude or Codex opens
  it with its own tools. The conversation turns those lines back into cards that download
  the file (`GET /api/files/...`, always a download). `server/files.ts`, `test/files.test.ts`.
  Files are never deleted automatically.
- **Voice**: the mic in the message box (shown when `SB_VOICE_KEY_FILE`, default
  `~/.config/switchboard/elevenlabs.env`, holds `ELEVENLABS_API_KEY=` and a voice is set). Tap, speak, and it sends
  when you pause (1.8 s quiet after speech; tap to send now, x to cancel). The recording is
  written down by ElevenLabs (`POST /api/voice/transcribe`), sent with a one-line note saying it
  came by voice, and when the turn that answers it ends (the daemon broadcasts `turn` with the
  message ids and Claude's final text) that text is read aloud: markdown, code and tables taken
  out, cut near 700 characters (`speakable` in `server/voice.ts`). `POST /api/voice/speak` returns
  a single-use id kept 5 minutes; `GET /api/voice/audio/<id>` streams the mp3 as it is made.
  Voice per device under Phone and other devices. A headset tap (media play) starts talking and
  pause stops a reply, while the app is in front. Speaking again always wins over a reply.
  In a phone app that passes headset taps on, 2 taps send what is being said or hush a reply, and 3 open
  a new chat that listens. A push-to-talk key of your own on this computer can ask `/api/voice/viewing`
  which chat is open and who runs it, and `/api/voice/route` which chat each part of what was said is for
  and who answers it.
  Keep talking (the loop button beside the mic, per device): after each reply has been read the
  mic opens again by itself in the same chat. Mute/Unmute (shown while keep talking is on) shuts
  the mic and keeps it shut, nothing sent, replies still read; Unmute or a tap on the mic listens
  again. In keep talking 30 s without speech mutes (10 s ends a single recording). No voice is
  built in: `SB_CLAUDE_VOICE_ID` and `SB_GEMINI_VOICE_ID` give each boss one (either stands in for
  the other), and `SB_VOICES` offers more, a JSON list of
  `{"id","name","note","model","tag","settings"}` where `tag` is a spoken-style direction.
  Home-screen button: the installed app's shortcut "Talk" (manifest `shortcuts`) opens
  `/talk`, which goes to the chat last spoken to (a new one if it is gone), turns keep talking
  on and opens the mic without a tap (an installed app may play and record without one).
  `server/voice.ts`, `web/src/voice.ts`, `test/voice.test.ts`.
- **Alerts**: a device that switches them on (Phone and other devices) is told when a
  session finishes, needs an answer or stops with an error, also with the app closed. Web
  Push from `server/push.ts` (standard library only), shown by `web/public/sw.js`. The text
  is encrypted for that one browser; a device that signs out or is removed gets no more.
- **Background at start**: with `SB_CONTEXT_CMD` set to a command of your own (`list` prints
  `{"label":"Client","items":[{"id","name"}]}`, `get <id>` prints text), New session offers
  that list. The pick is fixed for the session. Its text is saved under `context/` beside
  the database and rewritten at every launch, and Claude is told to print it before its
  first answer, so it arrives as something Claude read, not as instructions
  (`server/context.ts`). The command may also answer `name <id>` for things the list does
  not offer (one task, one ticket): a link `#/new?context=<id>` then opens New with that
  attached, or the session already started with it. Opening the link starts nothing.
  A task board can link each of its tasks this way (`task:<id>`). A link opened on this computer for
  such an id may also name the chat's boss.
- **Phone app** (optional, not included): an Android WebView of this site that offers the page
  `window.SwitchboardPhone` can forward the phone's message alerts, hold the mic button, and say when
  the phone is locked (`server/inbox.ts`, `web/src/store.ts`). While it is locked, only chats started
  locked can be seen or opened, and they get only the tools in `SB_LOCKED_MCP`. `SB_ANDROID_PACKAGE`
  and `SB_ANDROID_CERT_SHA256` let the app sign in with the same passkeys.
  With the app closed, its background service can keep the **phone link** open: a long poll on
  `GET /api/link`, answered with `POST /api/link/answer`, both signed in as that phone. The header
  `X-Switchboard-Link-Caps` names what the app answers there (`messages,contacts,reply,sms,here,...`); a
  request it did not name goes to its open page or is refused. Each request carries how long it is
  good for and is handed over once, and a reply or text whose answer never came is reported as
  unclear, never sent again. A command of your own on this computer reads and replies through
  `/api/inbox`. The messages are written down in `test/fixtures/link-protocol.json`.
- **Titles**: a session started here gets its title from Claude after its first reply (the
  `generate_session_title` request Claude's own SDK uses; Claude saves it in the transcript).
  Until then, and for a session nobody named, the list shows a short form of the first prompt:
  a link by its site, a path by its file name.
- **Branching**: Branch from now (session menu) or Branch from here on one of Claude's replies
  makes a new session that knows everything said up to that point and then goes its own way;
  the first session is untouched. Claude copies the history when the branch's first message is
  sent (`--fork-session --resume-session-at`), so an unused branch costs nothing. The branch
  sits indented under its parent in the list, its header links back, and the inherited part
  folds into one line in its conversation. Undo archives the branch. Every launch of a branch
  tells Claude what it is, so a branch does not treat the parent's background tasks as its own.
- **Usage**: the line at the bottom of the list shows the plan limits Claude last reported
  (5-hour, weekly, and the weekly per-model one where the plan has it), kept across restarts
  with the time of each reading. It opens a panel with the reset times, the week's tokens by
  model (counted from every transcript under `~/.claude/projects`, subagents included, each
  reply once) and, with `SB_USAGE_CMD` set to a command of your own, what your other tools
  have used. The command prints
  `{"items":[{"name":"Codex","note":"weekly limit","used":12,"limit":100,"unit":"%","resets":1791600000}]}`:
  `used` of `limit` in `unit` (`%` for a percentage), `resets` as seconds since 1970 or a date,
  and `error` in place of the numbers for a tool that could not be read. It is run without a
  shell, at most every 5 minutes, and nothing it prints is logged (`server/usage.ts`).
- **System health**: the line above Usage says how the hub itself is doing: what is wrong, or
  how much is working and waiting. Its panel lists every problem (a delivery that keeps
  failing, a chat whose process stopped, a move that failed, a chat on Codex, a part of the
  hub that failed three times in a row, a Gemini rule sheet that is missing or older than
  `~/.claude/CLAUDE.md` and `gemini/`), what still has to be delivered with a Retry now, and each part's
  state. Refresh rewrites the rule sheet; Inspect shows it whole, and line by line what a Refresh would
  change. Pushed live, and never sent to a locked phone (`server/health.ts`, `server/gemini-rules.ts`).
- **Fleet**: with `SB_FLEET_CMD` set to a command of your own, the list gets a Fleet entry
  (how many jobs are failing, how much waits on you) and a screen behind it: what your other
  agent systems and timed jobs did in the last 7 days. What failed and what waits on you come
  first, in words; under them one strip of lanes over a shared time axis, your own sessions
  first (counted per half hour from the transcripts), with what is scheduled ahead of now. A
  lane name or a mark lists that lane's runs in words. The command prints one JSON document:
  lanes of marks (`ok`, `failed`, `waiting`, `running`, or `skipped` for a run that ended
  without a result; a mark may stand for several runs), each with an optional link into your
  own tool and an optional id your context command knows, for a chat about it; the next
  scheduled runs; what waits on you. A failure is called passed only on a later run on record
  that did its work. The contract is at the top of `server/fleet.ts`. The command is run without a shell, at most once a minute,
  and nothing it prints is logged. Its document is checked field by field and refused whole
  when it is malformed or over the limits, never cut short. When a reading fails the last
  good one stays, marked with its age, so a command that cannot read one of its sources
  should exit non-zero rather than print less. The screen only reads.
- **Views**: the list has three. All is by group; Active is what needs you, what is in play and the
  last 24 hours; Recent is every session by day. With nothing open, a wide screen shows what needs you
  and why, health problems and what is running now, each only when there is any.
- **Tool calls**: an edit opens as a line-by-line diff, with the raw input one click away; inputs,
  results and replies can be copied; Failures shows only the calls that failed.
- **Look**: the flask in the corner bubbles while any session is working and pulses red while
  the page reconnects. Sessions that need you sit in a tray of their own at the top, their state
  on a coloured pill and, under the title, what they need. Below it, Recent lists the sessions with the
  latest activity, newest first, 15 at a time, each with its group's tag. Each group has a letter in a colour of its own, chosen by the group's place
  among all groups ever made (`n` in `server/db.ts`), so reordering, renaming or deleting groups
  never repaints one; a session's header carries its group's colour. The thin bars under the
  usage line are the same percentages as the words. Motion stops under `prefers-reduced-motion`.
- **Take over**: only when the terminal copy is idle. It checks the pid, start time and
  owner, sends SIGTERM, waits for exit, then resumes here. **Open in terminal** does the
  reverse in a new terminal tab (`SB_TERMINAL`, `konsole` by default).
- **Security**: every session can run anything, so the server binds 127.0.0.1, checks the
  Host header, requires an exact Origin on every write and on the WebSocket, and refuses
  proxied requests unless they carry the owner's Tailscale login (tailnet is off until
  `SB_TAILNET_HOST` and `SB_OWNER` are set) or, on the public address, a passkey session (off until
  `SB_PUBLIC_ORIGIN` is set).

## Commands

    npm run build        # web UI into web/dist (the daemon serves it)
    npm test             # transcript adapter, pairing, search, grouping, branch placement, alert, background and usage fixtures
    npm run typecheck     # the server; the page: npx tsc --noEmit -p web/tsconfig.json
    systemctl --user restart switchboard   # sessions keep running
    journalctl --user -u switchboard -f
    systemctl --user list-units 'switchboard-s-*'   # sessions running here

A test instance runs beside the real one with its own port, data, run dir, folder and
model: see `SB_*` variables in `server/config.ts`.

## Subscription fallback

Sessions launched here automatically continue through the official `codex app-server`
when Claude returns a subscription `usage_limit_reached` error. Codex must already be
signed in with ChatGPT (`codex login`); the fallback rejects API-key authentication.
Ordinary throttling, network errors, authentication failures and user interruptions do
not trigger a provider change. A chat with active Claude background tasks pauses with
an explanation instead of starting a second agent over the same work.

The session shim owns the switch, so replies and approval requests survive a daemon
restart. The conversation stays under the same Switchboard id, with a separate Codex
thread id. Its merged transcript and routing state live under `provider/` in `SB_DATA`;
Claude's native transcript is never edited. Handoffs include the visible conversation,
completed tool results and the current request; very long histories include the beginning
and recent work plus the path to the complete journal. An ambiguous process failure is
shown for reconciliation, never automatically replayed.

The header identifies Codex and offers **Try Claude next message**. The next ordinary
message after Claude's reported reset tries Claude with the Codex conversation included;
success restores the usual Claude dependency, while another quota failure resumes Codex.
If Claude supplies no machine-readable reset, the retry cooldown is 30 minutes. No
background polling or automatic API spending is involved.

Configured Claude MCP tools are supplied directly to Codex where their transports are
supported, excluding the two provider bridges. A tool with its own OAuth connection may
need a separate Codex sign-in. Skip-permissions sessions retain that mode; other modes
use Codex sandboxing and human approval requests (Claude's automatic permission judgment
is not available during fallback). Claude-only settings and slash commands return when
Claude does. Mixed-provider conversations stay in the web app; opening their original
Claude session in a terminal would omit the Codex part of the history.

`SB_CODEX_BIN` overrides the Codex executable, `SB_CODEX_MODEL` optionally chooses the
fallback model, and `SB_QUOTA_FALLBACK=0` prevents new quota-triggered switches. Existing
idle shims from before this release upgrade on their next message; busy shims finish
their current turn first.

Verification:

    npm test                              # fixture coverage, no model calls
    node scripts/smoke-fallback-app.mjs    # isolated app, shims, approvals, restart and return
    node scripts/smoke-fallback.mjs        # one tiny real Codex subscription turn

## Portable Rig Coverage

This repository needs one companion for full dual-boss operation, and sits beside two optional,
client-agnostic build kits:

1. **Switchboard (`switchboard-kit`)** - Dual-boss chat harness (Claude and Gemini via `agy acp`),
   auto-router, Codex fallback, isolated workers in a drawer, 3-seat council, Google Workspace and Asana MCP
   servers, voice routing, locked-phone isolation, and optional passkeys.
2. **Agent Brain Core ([`agent-brain-core`](https://github.com/SarrisBuilt/agent-brain-core))** - The
   required brain files: standing rules, constitution, and the worker model policy. Point
   `SB_POLICY_RESOLVER` at `agent-brain-core/fleet/lib/resolve-policy.mjs` (as an absolute path). See
   Required Brain Files above.
3. **Ads Fleet (`ads-fleet-kit`, optional)** - Multi-agent paid-media research and optimization engine
   (Google Ads end to end, LinkedIn review pipeline, Meta defs, Postgres data layer, file-backed
   board, DataForSEO research, and Claude/Codex bridge). Point `SB_CLAUDE_BRIDGE` here if you want
   Gemini boss chats to run short one-shot Claude code calls alongside worker chats. It carries a
   policy sheet of its own: to route worker models from that one instead, point `SB_POLICY_RESOLVER`
   at `ads-fleet/fleet/lib/resolve-policy.mjs`. Only one resolver is used at a time.
4. **Marketing Portal (`marketing-portal-kit`, optional)** - Standalone Next.js portal and optimization
   engine for Google Ads, GA4, and LinkedIn Ads with approve/apply/undo and filing APIs.

**Not included in this kit:** personal home-control scripts (lights, music, fan, pantry), CRM or
invoicing apps, native mobile wrapper APKs (`window.SwitchboardPhone` is the browser bridge
contract), and live API keys or OAuth tokens. All external accounts (`claude`, `agy`, `codex`,
Google OAuth, Asana PAT, ElevenLabs) must be configured locally by the operator.

## License

MIT License. See `LICENSE`.
