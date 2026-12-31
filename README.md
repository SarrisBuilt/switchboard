# Switchboard

A free, MIT-licensed multi-agent chat harness for Claude Code, Gemini and OpenAI Codex: names, groups, live
status, isolated coding workers, cross-family reviews, and moving a session between a terminal
tab and here. New chats can be run by Claude, by Gemini or by Codex, chosen with one switch. Any one of
the three is enough to run it standalone.

Built to handle complex multi-agent workloads while giving newcomers an approachable way to dip
into real harness orchestration. Rather than paying around $200/mo for one provider's top tier,
you can stack entry-level subscriptions across Claude, Gemini, and ChatGPT/Codex (often around
$60 to $80/mo combined, depending on current provider pricing and workload), route routine prompts
to lighter tiers, split heavy work across providers, and roll over to Codex automatically when a
Claude limit window fills.

**New here?** Start with [docs/getting-started.md](docs/getting-started.md) for a plain map of
where every file lives, how to connect your own private knowledge files (playbooks), and how to
tune Switchboard for entry-level plans.

What sets it apart:

- **Three bosses, one list.** Every chat is run by Claude, Gemini or Codex and keeps its boss. Show one boss's
  chats with **All | Gemini | Claude | Codex** above the list, in whatever names you gave them.
- **One provider is enough.** With only Claude, only Gemini or only Codex installed you still get full
  orchestration and an independent, read-only review of the work. See Starting with one provider below.
- **Auto-pick for all three.** An optional lightweight judge rates each message; Claude chats step down to a fitted
  model and effort, Gemini chats pick a thinking level, Codex chats a reasoning effort.
- **Multi-provider checks and fallback.** Claude coding workers run beside Gemini chats, Codex (or a fresh
  read-only Claude Opus pass) reviews work independently, a 3-seat council advises on hard calls, and Claude
  quota limits automatically continue on Codex.
- **Tap-to-answer decisions.** A reply that ends in lettered options gets a button for each.
- **Voice that knows when to stop.** Talk, be read to, leave with "I'm done", and open a locked phone for a few
  minutes with a spoken passcode.
- **A starter brain in the box.** Standing rules, a constitution and a model policy for every boss, in `brain/`.
- **A locked phone is a limited phone.** Any chat Claude or Gemini runs works from it, with a short list of tools, until it is unlocked.

Clone it with `git clone https://github.com/SarrisBuilt/switchboard.git`.

http://localhost:3040/ (loopback only until you set a public or tailnet address)

"The owner" below is the one person who uses it. Every setting is an environment variable
(`SB_*`), and every optional part is off until its setting is there.

## Set up

Runs on **macOS**, **Linux** (with or without systemd) and **Windows through WSL2**, with Node 24 or later.

    npm ci
    npm run setup
    npm start

`npm run setup` looks for the command line tools, offers to install the missing ones with their
makers' own commands and to sign you in, offers to put the bundled brain (`brain/`) to use, writes `.env`
and builds the page. It asks before every install, sign-in and build, and running it again keeps what is there.
Your own `~/.claude/CLAUDE.md` is never overwritten: the new rules are written beside it.
`npm run setup -- --check` only reports what is on this computer; `npm run setup -- --dry-run` shows
what setup would do. Neither changes anything.

By hand instead: install and sign in to at least one of `claude`, `agy` (Google's tool, for Gemini-run
chats) and `codex` (signed in with a ChatGPT plan: Codex-run chats, reviews, quota fallback and council); then

    npm ci && npm run build
    npm start                           # the same as: node server/main.ts

**Settings** come from the environment, or from a `.env` file at the top of this folder: `KEY=VALUE`
lines, `#` comments, quotes where a value needs them. What the environment already has wins.
`SB_NO_DOTENV=1` leaves the file unread (`npm test` sets it, so your settings never reach a test).

### Starting with one provider

Any one of the three tools runs Switchboard on its own. Setup finds which one you have and, when it is not
Claude, sets `SB_DEFAULT_BOSS` so the first chat already goes to it. Whichever it is, the boss orchestrates on its
own subagents and never reviews its own work in the chat that wrote it: plan checks, code reviews and fact checks
go to a fresh, isolated, read-only pass with none of the chat's history (`scripts/fresh-review.mjs`).

| Only | Who does the work | Who reviews it |
|---|---|---|
| Claude Code | Claude chats, their subagents and terminal sessions | a fresh Claude Opus pass: `node scripts/fresh-review.mjs --provider claude` |
| Gemini (`agy`) | Gemini chats, which write code themselves or on Gemini subagents | a fresh Gemini Neon pass at `xhigh`: `node scripts/fresh-review.mjs --provider gemini` |
| Codex | Codex chats, which write code themselves or on Codex subagents | a fresh Codex Astra pass at `xhigh`: `node scripts/fresh-review.mjs --provider codex` |

What a second or third one adds:

- **Claude**: isolated coding workers beside a Gemini chat, terminal sessions, and counsel for a Codex chat (through
  `SB_CLAUDE_BRIDGE`).
- **Codex**: reviews and fact checks by another model family, and Claude chats that carry on when a Claude limit is used up.
- **Gemini**: a boss with worker chats and heartbeats, and one that answers a locked phone (Claude does too; Codex cannot).
- **All three**: the full council. With fewer, the seats whose tool is missing are named as empty.

The small judges (auto-pick, the progress reading, the filer) need no Claude either: where their own tool is not
installed, one that is stands in, on a small model. `SB_JUDGE_PROVIDER` names one for good. A judge or a review on
Claude needs a Claude.ai sign-in, one on Codex a ChatGPT sign-in: with an API key alone, neither starts.

`scripts/fresh-review.mjs` takes what to review from `--file` or stdin:

    node scripts/fresh-review.mjs --provider <claude|gemini|codex|auto> [--kind plan|code|fact|review] [--cwd <folder>]
         [--model <model>] [--effort <effort>] [--file <prompt file>] [--timeout <seconds>] [--json]

It prints the findings and ends with 0. Anything else is no review: the tool is not installed, it ran out of
time, or it reached for something other than reading and was stopped. It runs on the tool's own subscription
sign-in, never on an API key, with none of your tool servers and no settings of yours.

All three can read inside `--cwd` and nowhere else, with every link followed to where it leads: Claude's Read, Grep and
Glob pass a hook first, Codex has no shell and reads through a small read-only server that ships here
(`scripts/lib/review-fs-mcp.mjs`), and Gemini's `read_file` passes a gate. A `.env` inside that folder can be read, so
point `--cwd` at what should be looked at.

**Codex in a Gemini-run chat is optional.** There it reviews code and checks facts. When it is not installed, or
its `codex` tool server is not in the chat, the rule sheet sends that work to a fresh, isolated Claude Opus
pass instead: a new session that is told to read only and has none of the coder's chat. Gemini still decides.
It runs through `SB_CLAUDE_BRIDGE` when that is set, else as a new worker, and then only when workers run on
Opus (`SB_WORKER_MODEL`, or the policy's `executor` stage). When neither can run on Opus, Gemini says the
fallback is unavailable; it never reviews on another model instead.

What differs by system, all in `server/platform.ts`:

| | Linux with a systemd user session | Linux without one, WSL2 | macOS |
|---|---|---|---|
| A session's process | a transient user unit | a detached process | a detached process |
| Sockets (`SB_RUN`) | `$XDG_RUNTIME_DIR/switchboard` | the same if there is one, else `/tmp/sb-<uid>` | `sb-<uid>` in the temporary folder, or `/tmp/sb-<uid>` where that path is too long |
| Recognising a process | `/proc` | `/proc` | `ps` |
| Open in terminal (`SB_TERMINAL`) | the first installed of `konsole`, `gnome-terminal`, `kitty`, `alacritty`, `xterm` | the same | `Terminal` (`iTerm` works too) |
| The council's box | `bwrap` | `bwrap` | `sandbox-exec` |

`SB_LAUNCHER=systemd` or `detached` overrides the first row. The run folder must be yours alone (mode
700, not a link), with no folder above it that other users can write to unless it is sticky, as `/tmp` is, and
short: a socket's path has 100 bytes. Without its box the council's Astra and Neon seats do not run.

macOS is supported through those paths and they are covered by tests that run on Linux, but it has
not been tried on a real Mac yet. Check there first: a session, Open in terminal, and the council.

To keep it running in the background, `npm run setup` prints a ready service file at its end: a
`launchd` agent on macOS, a `systemd --user` unit on Linux. Its core is `ExecStart=<node>
<this folder>/server/main.ts`. A service manager must not stop what it started along with it: sessions
under the detached launcher need `KillMode=process` in a systemd unit, `AbandonProcessGroup` in a
`launchd` one.

The three bosses:

| Setting | Default | What it does |
|---|---|---|
| `SB_DEFAULT_BOSS` | `claude` | Who runs new chats (`claude`, `gemini` or `codex`) until the switch on the page is first used |
| `SB_CLAUDE_NAME`, `SB_GEMINI_NAME`, `SB_CODEX_NAME` | `Claude`, `Gemini`, `Codex` | What each boss is called: on the switch, on the badges (their initials), in the chatting groups, and by voice. All three must differ |
| `SB_CLAUDE_HEARD`, `SB_GEMINI_HEARD`, `SB_CODEX_HEARD` | built in for the default names | Other spellings speech to text gives those names, `clod cloud*`. One ending in `*` counts only with a pause after it, and a `-` stands for a space too |
| `SB_GEMINI_BIN`, `SB_GEMINI_MODEL` | `~/.local/bin/agy`, `gemini-4-neon-high` | The tool and model that run a Gemini chat |
| `SB_GEMINI_RULES` | `~/.config/switchboard/gemini-rules.md` | The rule sheet a Gemini chat is given. Write it with `node scripts/gemini-rules.mjs`: it joins `gemini/boss.md`, `gemini/tools.md` and your `~/.claude/CLAUDE.md`. The health panel shows when it is out of date and rewrites it |
| `SB_CODEX_BIN`, `SB_CODEX_MODEL` | `~/.local/bin/codex`, `gpt-6-astra` | The tool and model that run a Codex chat. `SB_CODEX_MODEL` is also what Codex runs on when it stands in for Claude (empty = Codex's own default there) |
| `SB_CODEX_RULES` | `~/.config/switchboard/codex-rules.md` | The rule sheet a Codex chat is given. Write it with `node scripts/codex-rules.mjs`: the same as Gemini's, from `codex/boss.md` and `codex/tools.md` |
| `SB_CLAUDE_BRIDGE` | empty | An MCP server script that lets the Gemini boss hand Claude a short piece of code, and the Codex boss ask Claude for counsel and reviews. Workers need no bridge |
| `SB_WORKER_MODEL`, `SB_WORKER_EFFORT` | `opus`, `high` | What a worker chat runs on |
| `SB_POLICY_RESOLVER` | empty | A script that decides that instead: `node <script> stage executor` prints `{"main":{"provider":"claude","alias":"opus","effort":"high"}}`. The bundled brain has one ready: `/absolute/path/to/switchboard/brain/fleet/lib/resolve-policy.mjs`. Asked when a new worker is created: when it is set and missing or failing, no new worker is created. Existing workers keep their saved model and effort |

Models that read chats on their own. Each command prints `{"model":"sonnet","effort":"low"}` and is run without
a shell; empty = off. A `"provider"` of `claude`, `gemini` or `codex` beside them says whose tool runs it (other
fields are ignored); without one the model's name does:

| Setting | What it turns on |
|---|---|
| `SB_ROUTER_CMD` | Auto-pick: a judge rates each message. A Claude chat gets a model and effort (never above Opus at xhigh, see `CEILING`), a Gemini chat a thinking level, a Codex chat a reasoning effort (`server/router.ts`) |
| `SB_PROGRESS_CMD` | Left unfinished: how a quiet chat ended |
| `SB_FILING_CMD` | New chats filed in your groups. `SB_FILING_SKIP` names groups never offered, `A\|B` |
| `SB_JUDGE_PROVIDER` | Runs all three on one provider's tool: `claude`, `gemini` or `codex`. One named here, or by the policy, is used or nothing is judged: it is never switched in silence. Unset, and the judge's own tool not installed, one that is stands in |

The bundled brain answers all three from its one policy file; the exact lines are under Bundled Starter Brain.
Each is split at its spaces, so no path in it may hold one, and quotes mean nothing. Write `node` with its full
path when the service that runs Switchboard does not have it on its `PATH`. A fixed answer works too:
`SB_ROUTER_CMD=echo {"model":"sonnet","effort":"low"}`.

Google Workspace and Asana, for a chat Gemini or Codex runs. Each signs in from its own file:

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
| `SB_LOCKED_MCP`, `SB_LOCKED_ROUTINES` | The only tool servers a chat has while it answers a locked phone (a Claude `--mcp-config` file), and a text of routines for it |

The spoken passcode has no setting and no default: it is off until you set one (see Locked phone below).

Away from this computer: `SB_PUBLIC_ORIGIN` (a public address, with passkeys; needs HTTPS in front) or
`SB_TAILNET_HOST` with `SB_OWNER`. Unset, only this computer gets in. The rest of the settings are in
`server/config.ts`, each with a note.

## Bundled Starter Brain (`brain/`)

Switchboard runs the chats; the rules and the model policy they follow are in `brain/`, in this same repository.
It is lean and domain-neutral: standing rules, a dual-boss overlay, engineering and system guardrails, a Layer-0
constitution, and the resolver that reads the model policy. It holds no client data and no domain playbooks;
yours stay in a private place of your own. Nothing in it is used until you do the steps below: without them
Switchboard still starts, Claude runs with its default behavior, and the Gemini and Codex sheets hold only their
`boss.md` and `tools.md`. `npm run setup` offers step 1 and the workers' line of step 3 (`SB_POLICY_RESOLVER`), and does
step 2 for each of Gemini's and Codex's tools that is installed. See [docs/getting-started.md](docs/getting-started.md) for the full file map and how to wire your own private knowledge playbooks, and `brain/README.md` for installer and verifier details.

**1. Standing rules.** Every boss works from `~/.claude/CLAUDE.md`. This backs yours up and writes the new
rules beside it, as `~/.claude/CLAUDE.switchboard-brain.md`; it also adds three engineering rules to
`~/.claude/rules/`, only where you have none of that name:

    node /absolute/path/to/switchboard/brain/install.mjs "Your Name"

With no `~/.claude/CLAUDE.md` of your own, make it the one in use. Otherwise open both, copy over the
sections you want, and take its last line, the constitution import, as it is:

    mv -n ~/.claude/CLAUDE.switchboard-brain.md ~/.claude/CLAUDE.md

`node /absolute/path/to/switchboard/brain/install.mjs --undo` removes the rule files it
added. One you have edited since stays, and is named. Where a symlink stands in for `~/.claude` or a file in it that
this works on, it stops before it changes anything.

**2. The Gemini and Codex rule sheets.** Claude chats read `~/.claude/CLAUDE.md` natively. For Gemini chats this joins
`gemini/boss.md`, `gemini/tools.md` and `~/.claude/CLAUDE.md` into `~/.config/switchboard/gemini-rules.md`, and puts
the constitution in place of its `@/absolute/path/to/switchboard/brain/fleet/constitution.md` line. Run it again
after every change to the rules (or System health -> Refresh):

    cd /absolute/path/to/switchboard
    node scripts/gemini-rules.mjs
    node scripts/gemini-rules.mjs --check

For Codex chats `node scripts/codex-rules.mjs` does the same from `codex/boss.md` and `codex/tools.md`, into
`~/.config/switchboard/codex-rules.md`, with the same `--check`.

**3. The model policy.** Fit the models in `brain/fleet/model-policy.json` to your accounts, set these in the
environment Switchboard starts with or in `.env`, and restart it:

    SB_POLICY_RESOLVER=/absolute/path/to/switchboard/brain/fleet/lib/resolve-policy.mjs
    SB_ROUTER_CMD=node /absolute/path/to/switchboard/brain/fleet/lib/resolve-policy.mjs mechanical chat_router
    SB_PROGRESS_CMD=node /absolute/path/to/switchboard/brain/fleet/lib/resolve-policy.mjs mechanical chat_progress
    SB_FILING_CMD=node /absolute/path/to/switchboard/brain/fleet/lib/resolve-policy.mjs mechanical chat_filer

| Setting | What the policy is asked | When it is missing or fails |
|---|---|---|
| `SB_POLICY_RESOLVER` | `stage executor`: a new worker's model and effort | No new worker is created |
| `SB_ROUTER_CMD` | `mechanical chat_router`: the judge behind auto-pick | A Claude chat keeps the model it is on (a spoken message still gets its floor); a Gemini or Codex chat gets a safe level |
| `SB_PROGRESS_CMD` | `mechanical chat_progress`: the reader of quiet chats | The chat is left unjudged and tried again later, a few times |
| `SB_FILING_CMD` | `mechanical chat_filer`: the reader that files new chats | The chat stays where it is and is tried again later, a few times |

The first is a script path, the other three are whole commands. A policy that does not validate counts as
failing for all four: the resolver then prints its errors and no route. About the workers:

- `SB_POLICY_RESOLVER` unset: new workers get `SB_WORKER_MODEL` and `SB_WORKER_EFFORT`.
- Set, but missing or failing: creating a worker fails closed. Switchboard refuses and says so; it never falls
  back to those two settings.
- Existing workers are not affected either way: follow-ups and retries run on the model and effort saved when
  the worker was created.

## How it works

- **Daemon** (`server/`, Node 24, `npm start` or a background service of your own).
- **Reading**: transcripts in `~/.claude/projects/<folder>/*.jsonl` (read-only, tailed
  by byte offset) and Claude's live registry `~/.claude/sessions/<pid>.json` (never the
  `.key` files). `server/transcript.ts` is the only code that knows Claude's file format;
  `test/transcript.test.ts` pins it.
- **Running**: a session started or taken over here runs as
  `claude -p --input-format stream-json --output-format stream-json ... --dangerously-skip-permissions`
  inside a shim (`shim/shim.mjs`) that is its own transient systemd unit (`switchboard-s-*`) or, without
  systemd, its own detached process, so a daemon restart never stops a reply. Sessions launch from `~` (Claude keys memory by folder)
  with the same environment a terminal tab gets. Idle ones stop after 30 minutes; the next
  message resumes them.
- **Bosses**: the switch at the bottom of the list ("New chats go to") decides who runs every chat made from
  then on. Claude-run chats are amber, Gemini-run ones blue, Codex-run ones green, and a chat keeps its boss for good. A message
  that starts a chat and opens with a boss's name goes to that boss, typed or spoken. Gemini
  chats run through Google's `agy acp` (`server/provider.ts`) and get tools of their own: saved
  setups, up to six Claude workers that open in a drawer beside the chat, and heartbeats
  (`server/crew.ts`, `scripts/boss-mcp.mjs`). Codex chats run through `codex app-server` on a ChatGPT sign-in, with
  Claude as counsel where `SB_CLAUDE_BRIDGE` is set; permissions change between replies, there is no plan mode, and a locked
  phone never gets one. A Claude chat that Codex only carries on while a Claude limit is used up is still
  Claude's, and goes back. Said aloud, a boss's name sends the words to a chat of
  that boss, and one sentence can call two or three (`web/src/called.ts`). **All | Gemini | Claude | Codex** above the list
  shows one boss's chats, with their workers, over any view or search; it never changes what a bulk action
  touches (`web/src/boss-filter.ts`).
- **Auto-pick**: with `SB_ROUTER_CMD` set, a judge reads each message with a little of what came before and
  rates it. In a Claude chat that becomes a model and effort. A Gemini chat stays on Neon, so its prompt cache
  holds, and gets a thinking level: `low`, `medium`, `high` or `xhigh`. A Codex chat stays on its model the same
  way and gets a reasoning effort. A one-word approval ("yes", "go ahead")
  never lowers what the chat was running at. When the judge cannot say, a Gemini or Codex chat gets at least `high` for a
  typed message and `medium` for a spoken one. A small spoken command ("turn the lights off", "set a timer") in
  either is known by its words and skips the judge. Anything you pick by hand stays fixed
  (`server/router.ts`).
- **Decision cards**: when a reply asks you something with lettered options, `- **A. Do it.** detail`, each
  option is a button under it, the recommended one marked. A tap sends that letter into the chat, once: a question
  already answered, or replaced by a newer one, takes no second letter, on any screen or after a restart, and
  one that may or may not have arrived is never sent again. It pairs with the decision layout in
  `brain/rules/CLAUDE.template.md` (`web/src/decision-options.ts`, `server/answer.ts`).
- **The line to the page**: one WebSocket, compressed for a slow phone. A page back from sleep asks whether its
  line still works, takes only the answer to that very question, and connects again when none comes; what it
  was sending goes again under the same ids, so nothing arrives twice.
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
  tools, whoever the boss is; the boss rules (`scripts/council-mcp.mjs`). Astra and Neon also run in a box
  that keeps every file read-only but their own (`scripts/lib/council-box.mjs`).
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
  built in: `SB_CLAUDE_VOICE_ID`, `SB_GEMINI_VOICE_ID` and `SB_CODEX_VOICE_ID` give each boss one (any stands in
  for the others), and `SB_VOICES` offers more, a JSON list of
  `{"id","name","note","model","tag","settings"}` where `tag` is a spoken-style direction.
  Home-screen button: the installed app's shortcut "Talk" (manifest `shortcuts`) opens
  `/talk`: a new chat, keep talking on and the mic open without a tap (an installed app may play and record
  without one).
  Leaving: "I'm done", "bye", "close" or "back to music", when that is all you say, ends voice at once. Nothing is
  sent, a reply still on its way stays on screen, and the music goes on. In a phone app, 2 headset taps with
  nothing going on do the same.
  Sounds in a phone app: a soft note twice when the mic can be opened, two rising when it is on, two falling
  when it has closed with something recorded, and two quick high ones when your words have arrived. A line above
  the message box says who is listening, thinking or speaking.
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
  the phone is locked (`server/inbox.ts`, `web/src/store.ts`). `SB_ANDROID_PACKAGE`
  and `SB_ANDROID_CERT_SHA256` let the app sign in with the same passkeys.
  With the app closed, its background service can keep the **phone link** open: a long poll on
  `GET /api/link`, answered with `POST /api/link/answer`, both signed in as that phone. The header
  `X-Switchboard-Link-Caps` names what the app answers there (`messages,contacts,reply,sms,call,status,setting,navigate,open_app,notifications,here`); a
  request it did not name goes to its open page or is refused. Each request carries how long it is
  good for and is handed over once, and a reply or text whose answer never came is reported as
  unclear, never sent again. A command of your own on this computer reads and replies through
  `/api/inbox`, places a call to a number it looked up, and uses the phone's own controls: status, a few
  settings, directions, opening an app, and its notifications. The messages are written down in
  `test/fixtures/link-protocol.json`.
- **Locked phone**: being locked belongs to the phone, not to a chat. While a sign-in's phone is locked, its page
  can read every chat and talk to any Claude or Gemini runs, and changes nothing else. What it says runs in a process with
  only the tools in `SB_LOCKED_MCP`: no commands, files or search. The next message from an unlocked page starts
  the same chat again with everything. A chat that is at work is never swapped under its work, and Codex never
  answers a locked phone, having no way to run without commands: not in a chat it runs, not in one it only stands in
  on, and a new chat for it is refused before anything of it is made.
- **Spoken passcode** (off until you set one): under Phone and other devices, or
  `node scripts/voice-passcode.mjs set [--ttl <minutes>]`, which reads it from stdin. Then "unlock" and the
  passcode, said to a locked phone's page, opens it for that many minutes (10 by default, 60 at most); "lock", Lock
  now, the phone reporting in, or a changed passcode ends it. Only a salted scrypt hash is kept. What you said is
  never stored, logged, shown or sent to a chat here, but like all speech it goes to ElevenLabs to be written down. Three wrong tries from one sign-in, or ten from all, shut it
  for 5 minutes. It works only for a signed-in phone on the public address, and it is a convenience, not a second
  factor: whoever overhears it and holds that phone can use it. `clear` turns it off, `status` says which.
  To let a locked chat ask for it and carry on by itself once you have said it, name the tool
  server `phone` in the `SB_LOCKED_MCP` file:

      { "mcpServers": { "phone": { "command": "node", "args": ["/absolute/path/to/switchboard/scripts/unlock-mcp.mjs"] } } }

  (`server/voice-passcode.ts`, `web/src/spoken.ts`).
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
  failing, a chat whose process stopped, a move that failed, a Claude chat that runs on Codex
  while a Claude limit is used up, a part of the hub that failed three times in a row, a Gemini or Codex rule sheet that
  is missing or older than `~/.claude/CLAUDE.md` and `gemini/` or `codex/`), what still has to be delivered with a Retry now, and each part's
  state. Refresh rewrites that sheet; Inspect shows it whole, and line by line what a Refresh would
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
- **Look**: one dark look on every device, with the accent of whoever runs the open chat. The emblem in the corner
  moves while any session is working and pulses red while the page reconnects. Sessions that need you sit in a tray of their own at the top, their state
  on a coloured pill and, under the title, what they need. Below it, Recent lists the sessions with the
  latest activity, newest first, 15 at a time, each with its group's tag. Each group has a letter in a colour of its own, chosen by the group's place
  among all groups ever made (`n` in `server/db.ts`), so reordering, renaming or deleting groups
  never repaints one; a session's header carries its group's colour. The thin bars under the
  usage line are the same percentages as the words. Motion stops under `prefers-reduced-motion`.
- **Take over**: only when the terminal copy is idle. It checks the pid, start time and
  owner, sends SIGTERM, waits for exit, then resumes here. **Open in terminal** does the
  reverse in a new terminal tab (`SB_TERMINAL`; the default is under Set up).
- **Security**: every session can run anything, so the server binds 127.0.0.1, checks the
  Host header, requires an exact Origin on every write and on the WebSocket, and refuses
  proxied requests unless they carry the owner's Tailscale login (tailnet is off until
  `SB_TAILNET_HOST` and `SB_OWNER` are set) or, on the public address, a passkey session (off until
  `SB_PUBLIC_ORIGIN` is set).

## Commands

    npm run build        # web UI into web/dist (the daemon serves it)
    npm test             # transcript adapter, pairing, search, grouping, branch placement, alert, background and usage fixtures
    npm run test:brain   # the bundled brain: the model policy, its resolver and the installer
    npm run typecheck     # the server; the page: npx tsc --noEmit -p web/tsconfig.json
    npm run setup -- --check               # what is installed, and how sessions run here

As a systemd user service named `switchboard`:

    systemctl --user restart switchboard   # sessions keep running
    journalctl --user -u switchboard -f
    systemctl --user list-units 'switchboard-s-*'   # sessions running here

A test instance runs beside the real one with its own port, data, run dir, folder and
model: see `SB_*` variables in `server/config.ts`.

## Subscription fallback

This is about chats Claude runs. A chat Codex runs as its boss never falls back to anything, and is not in this section.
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

## What is not included

Home-control, music or phone scripts, a CRM, a native phone app (`window.SwitchboardPhone` is the browser bridge
contract), domain playbooks, and live API keys or OAuth tokens. All external accounts (`claude`, `agy`, `codex`,
Google OAuth, Asana PAT, ElevenLabs) are set up locally by the operator.

## License

MIT License. See `LICENSE`. The web build carries the licenses of the libraries and fonts in it: `web/dist/THIRD-PARTY-LICENSES.txt`,
served at `/THIRD-PARTY-LICENSES.txt`.
