# Getting Started with Switchboard

Switchboard is a free, MIT-licensed multi-agent harness you run on your own machine. It is built to handle complex multi-agent workloads while giving newcomers a clean on-ramp into real agent orchestration, without having to wire a harness together from scratch.

## Why run a multi-provider harness

Most people hit the same wall once they move past single-prompt chat: one flagship subscription runs hot fast, every small question burns the same expensive model, and a single model ends up grading its own work.

Switchboard approaches that with three ideas:

- **Approachable orchestration out of the box.** Run Claude, Gemini or Codex as the boss of any chat, spin up isolated Claude coding workers beside a Gemini chat, call a 3-seat council (Claude, OpenAI Codex, Gemini) when you are stuck on a hard decision, and load a starter `brain/` of standing rules, a Layer-0 constitution, and a model policy in one setup flow.
- **Stack entry-level subscriptions instead of one top-tier plan.** Rather than paying around $200/mo for a single provider's highest tier, many operators stack base subscriptions across Claude, Gemini, and ChatGPT/Codex (often around $60 to $80/mo combined, depending on current provider pricing and your workload). Auto-routing keeps routine messages off heavy tiers, three bosses let you split work across quota pools, and automatic subscription fallback rolls a Claude chat onto Codex if Claude hits a usage-limit window mid-task.
- **Cross-family checks instead of one model checking itself.** With the bundled `codex` MCP server turned on (`SB_CODEX_MCP=1`, which `npm run setup` offers), Codex reviews code and checks facts independently of the coding worker; without it, Gemini chats fall back to a fresh, read-only Claude Opus pass with none of the coder's history. (Installing and signing in to the `codex` CLI alone powers Codex chats, subscription quota fallback and the 3-seat council.) With one provider only, the check still comes from a fresh, isolated session that never saw the work being done.

Keep in mind that auto-routing, reviews, and the 3-seat council are optional capabilities with their own call overhead, and actual quota mileage depends on your workload and each provider's current plan limits.

## First 5 minutes

Requires Node 24 or later on macOS, Linux, or Windows (WSL2). Clone to a path with no spaces and no `#` (Claude Code's `@` file import needs a clean path):

```bash
git clone https://github.com/SarrisBuilt/switchboard.git
cd switchboard
npm ci
npm run setup
npm start
```

Setup asks before each thing it does. If you have no `~/.claude/CLAUDE.md` yet, it can make the starter rules yours right away; it never replaces one you have. It also offers automatic routing, progress checks and filing through the bundled model policy, and Codex as a tool for Claude and Gemini chats. On Linux, install `bubblewrap` when it says the council needs it. The settings it writes, and the others worth knowing, are listed in `.env.example`.

Open `http://localhost:3040/`.

1. **Pick a boss.** Use the **New chats go to** switch at the bottom of the sidebar to choose Claude, Gemini or Codex for new chats. With only one of them installed, setup has already pointed the switch at it. Every chat keeps the boss it started with.
2. **Start your first chat.** Click **New**, pick a working folder if you want one other than `~`, and send a prompt.
3. **Open the built-in Guide any time.** On desktop, the home screen shows your live resolved file paths in a dismissible **Files & knowledge** card. On any screen size, click **Guide** in the sidebar to see the same paths and jump straight to **Inspect / Refresh Gemini rules** or **Codex rules**.

## Starting with one provider

You do not need all three. Any one of `claude`, `agy` (Gemini) or `codex` runs Switchboard on its own, and each keeps full orchestration (the boss plans, hands stages to its own subagents, and writes the result) plus an independent review: a fresh, read-only session with none of the chat's history, started by `scripts/fresh-review.mjs`.

| You have | New chats go to | Code is written by | Plans, code and facts are checked by |
|---|---|---|---|
| Only Claude Code | Claude | Claude and its subagents | a fresh Claude Opus pass |
| Only Gemini (`agy`) | Gemini (`SB_DEFAULT_BOSS=gemini`, set by setup) | Gemini and its subagents | a fresh Gemini Neon pass |
| Only Codex | Codex (`SB_DEFAULT_BOSS=codex`, set by setup) | Codex and its subagents | a fresh Codex Astra pass |

You can run that review yourself, too:

```bash
git diff | node scripts/fresh-review.mjs --provider auto --kind code --cwd .
```

It may read the files in that folder and nothing else, on all three tools; a link that leads out of it is refused. If it reaches for more, it is stopped and you get no review, never a doubtful one.

**What a second provider adds.** Claude brings isolated coding workers to Gemini chats, terminal sessions, and counsel for Codex chats (`SB_CLAUDE_BRIDGE`). Codex brings reviews by another model family, and carries a Claude chat on when Claude's limit is used up. Gemini brings a boss with worker chats and heartbeats. **With all three** the council has every seat filled. Install another one any time and run `npm run setup` again; what is there is kept.

## Where your files live

Switchboard keeps its own state separate from Claude Code's transcripts and from your personal rules. Everything lives in four places:

| Location | What lives there | Notes |
|---|---|---|
| `<switchboard>/` (this repo) | App code, `.env`, and the bundled starter `brain/` (`brain/fleet/constitution.md`, `brain/fleet/model-policy.json`, `brain/rules/`, `brain/knowledge/`) | Keep `.env` untracked. If you customize `brain/`, copy it to a private folder first (see below). |
| `~/.claude/` | Your standing rules (`CLAUDE.md`, `rules/*.md`), Claude Code session transcripts (`projects/<folder>/*.jsonl`), and Claude Code memory (`projects/<folder>/memory/`) | Switchboard reads transcripts read-only and never edits Claude's native files. |
| `~/.config/switchboard/` | Stitched rule sheets for Gemini and Codex chats (`gemini-rules.md`, `codex-rules.md`), plus optional OAuth/API files (`google/`, `asana.env`) | Rebuild them with `node scripts/gemini-rules.mjs` and `node scripts/codex-rules.mjs` (or **System health -> Refresh**) after editing `CLAUDE.md` or your constitution. |
| `~/.local/share/switchboard/` (or `SB_DATA`) | Switchboard's own state: `switchboard.sqlite` (names, groups, pins, undo log), `search.sqlite` (rebuilt if deleted), `files/` (chat attachments), `context/`, and `provider/` (Codex fallback journals) | Safe to back up as one folder. |

## How to add your own knowledge files (playbooks)

The bundled `brain/` intentionally ships with zero domain playbooks and zero private data. Your own standards, project guides, style rules, and technical playbooks stay in a private folder or private git repository of your own, wired in so Claude, Gemini and Codex all read the right file before producing output.

### Step 1: Keep customizations outside the public clone

Create a private folder (or private git repo) outside your `switchboard/` checkout, for example `~/my-agent-brain/`:

- Put your playbooks in `~/my-agent-brain/playbooks/` (one focused Markdown file per topic, such as `migrations.md`, `code-review.md`, or `release-checklist.md`).
- Copy `switchboard/brain/` into `~/my-agent-brain/brain/` if you plan to edit `constitution.md` or `model-policy.json`. That way `git pull` on `switchboard` never conflicts with your setup, and you never risk committing personal paths or task signals to a public fork.
- If you install from that private copy, run its own installer (`node ~/my-agent-brain/brain/install.mjs "Your Name"`) so every path embedded in the standing rules (the resolver commands, `knowledge/_manifest.md`, guardrail paths, and the final `@/.../constitution.md` import) points at your private copy instead of the public clone. If you already had `~/.claude/CLAUDE.md`, merge those updated paths over from `~/.claude/CLAUDE.switchboard-brain.md`.

### Step 2: Register each playbook in Section 8 of `constitution.md`

Open Section 8 (**KNOWLEDGE TRIGGERS**) of your active `constitution.md` (`~/my-agent-brain/brain/fleet/constitution.md`, or the bundled copy if you have not copied `brain/` yet) and add one row per playbook using its absolute path:

```markdown
| Task signal | Read first |
|---|---|
| Assigning models or effort to spawned agents; building any multi-agent run | `knowledge/model-tiers.md` |
| Reviewing or writing a database migration | `/home/you/my-agent-brain/playbooks/migrations.md` |
| Writing release notes or changelogs | `/home/you/my-agent-brain/playbooks/release-notes.md` |
```

Optionally list the same files in `knowledge/_manifest.md` so you have a one-line index of everything your agents can load.

### Step 3: Make sure `~/.claude/CLAUDE.md` imports your active constitution

Your `~/.claude/CLAUDE.md` should include one standalone import line pointing to your active `constitution.md`:

```markdown
@/home/you/my-agent-brain/brain/fleet/constitution.md
```

- **Claude chats** read `~/.claude/CLAUDE.md` and follow `@/absolute/path` imports natively.
- **Gemini chats** do not read `~/.claude/CLAUDE.md` directly. Instead, Switchboard stitches `gemini/boss.md`, `gemini/tools.md`, `~/.claude/CLAUDE.md`, and every `@/absolute/path` import inside it into `~/.config/switchboard/gemini-rules.md`.
- **Codex chats** get the same, from `codex/boss.md` and `codex/tools.md`, in `~/.config/switchboard/codex-rules.md`.

If you moved `brain/` to a private copy, make sure you ran `node ~/my-agent-brain/brain/install.mjs "Your Name"` (and merged every relocated resolver, manifest, guardrail, and constitution path into `~/.claude/CLAUDE.md`), and update `SB_POLICY_RESOLVER`, `SB_ROUTER_CMD`, `SB_PROGRESS_CMD`, and `SB_FILING_CMD` in `.env` to point at that private copy's `fleet/lib/resolve-policy.mjs` too.

### Step 4: Refresh the rule sheets

After any edit to `~/.claude/CLAUDE.md`, your `constitution.md`, `gemini/*.md` or `codex/*.md`, rebuild the sheets of the bosses you use:

```bash
node scripts/gemini-rules.mjs
node scripts/gemini-rules.mjs --check
node scripts/codex-rules.mjs
node scripts/codex-rules.mjs --check
```

You can also click **Inspect / Refresh Gemini rules** (or **Codex rules**) from the **Guide** card or **System health** in the web UI. System health automatically flags when a sheet on disk is older than its sources, or missing while its boss has the switch.

### Optional: Per-session background (`SB_CONTEXT_CMD`)

Section 8 triggers are for reusable playbooks that apply across chats. If you also want to attach per-project, per-ticket, or per-customer background when starting a single chat, set `SB_CONTEXT_CMD` in `.env` (documented in `README.md` under **Background at start**).

## Tuning for entry-level plans

Different parts of Switchboard control different models, so it helps to know which knob touches what:

1. **Per-message chat routing (`SB_ROUTER_CMD` + `server/router.ts`).** Turn on `SB_ROUTER_CMD` in `.env` (setup offers it; it uses `resolve-policy.mjs mechanical chat_router`) so a lightweight judge rates each message before it goes out. On Claude chats, `server/router.ts` steps routine ratings down (`opus` work to `sonnet`, `fable` work to `opus`, capped at Opus `xhigh`) instead of running every turn on your heaviest model. On Gemini chats, it picks a thinking level (`low`, `medium`, `high`, or `xhigh`) while keeping the model fixed so prompt caching holds; Codex chats get a reasoning effort the same way. The judge itself runs on whichever tool you have: name one with `SB_JUDGE_PROVIDER`, or leave it and an installed one stands in when Claude is not there. Anything you pick manually in the composer stays fixed.
2. **Coding workers and background readers (`model-policy.json`).** Your active `fleet/model-policy.json` sets the model and effort for new coding workers (`stages.executor`, read via `SB_POLICY_RESOLVER`) and for Switchboard's mechanical jobs (`mechanical.chat_router`, `mechanical.chat_progress`, `mechanical.chat_filer`). If your entry-level plan has tight limits on top-end models, adjust `stages.executor` or the mechanical tiers in your copy of `model-policy.json` (or set `SB_WORKER_MODEL` / `SB_WORKER_EFFORT` when not using a policy resolver), then validate before restarting:

```bash
node /path/to/your/brain/fleet/lib/resolve-policy.mjs validate
node /path/to/your/brain/fleet/lib/resolve-policy.mjs stage executor
```

3. **Automatic quota fallback and optional Codex reviews.** Sign in to the `codex` CLI with `codex login` (ChatGPT subscription; API-key auth is rejected by design). That CLI sign-in enables both the 3-seat council and automatic quota fallback: when Claude returns a subscription `usage_limit_reached` error, Switchboard continues that same chat through `codex app-server` and switches back to Claude after the reset window. To also get Codex code reviews and fact checks inside Claude and Gemini chats, set `SB_CODEX_MCP=1`: it adds the bundled `scripts/codex-mcp.mjs` with `codex_status`, `codex_review`, `codex_second_opinion` and `codex_run`, all on the same ChatGPT sign-in and held to the chat's folder. If you already have a `codex` MCP server of your own, yours is kept and the bundled one stays out. Without either, Gemini chats use a fresh, read-only Claude Opus pass (`node scripts/fresh-review.mjs --provider claude`), or a fresh Gemini pass when Claude is not installed.

## Next reading

- [README.md](../README.md): full reference for `SB_*` settings, Tailscale access, council, and security.
- [brain/README.md](../brain/README.md): installer details, undo steps, and policy resolver verification commands.
