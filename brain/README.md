# Switchboard's Starter Brain

A minimal, domain-neutral brain for disciplined multi-agent work: standing rules, a Layer-0 constitution, and one policy that decides which model runs which job. Switchboard uses it whichever boss runs a chat (Claude, Gemini or Codex), and it works on its own with Claude Code.

Codex is optional: without it, the rules send its reviews and fact checks to a fresh, read-only Claude Opus session.

It holds zero client data, zero domain playbooks, and zero credentials. Keep your own playbooks in a separate private repository ([docs/getting-started.md](../docs/getting-started.md) walks through the full file map and how to connect private playbooks; `knowledge/_manifest.md` is the short index).

Paths on this page are relative to this folder, `brain/`, unless they start with `/` or `~`.

## What is inside

| Path | What it is |
|---|---|
| `install.mjs` | Puts the rules in place without touching yours, and takes back what it added |
| `rules/CLAUDE.template.md` | Standing rules for `~/.claude/CLAUDE.md`: bottom-line-first reporting, decision cards, the agent hierarchy, plan check and review gate, council, plain writing, safe edits, undo, untrusted data. Imports the constitution |
| `rules/DUAL-BOSS-OVERLAY.template.md` | Role split for a harness other than Switchboard, where a non-Claude boss leads and Claude writes code only |
| `rules/lean-code.md`, `rules/db-tables.md`, `rules/concurrency-locks.md`, `rules/ai-providers.md` | Engineering rules: minimal code, Postgres tables built for their reads, locks/leases/shared queues that hold under real concurrency, and provider-agnostic app AI rules (subscriptions + BYOK API keys, model choice, fail-closed CLI isolation) |
| `guardrails/OPERATING-GUARDRAILS.md` | Operating lessons: reporting, agent cost, evidence, databases, testing, safety |
| `guardrails/CLAIM-CHECK-PATTERN.md` | An independent fact check before a document goes out, with a verifier prompt |
| `fleet/constitution.md` | Layer 0: the short rule set every agent loads |
| `fleet/model-policy.json` | Models and efforts per stage and per mechanical job. The only place they are written |
| `fleet/lib/resolve-policy.mjs` | The resolver that reads and validates the policy. No dependencies |
| `fleet/agents/registry.json` | Agents the policy can route by name; two examples |
| `fleet/tests/resolve-policy.test.mjs` | Resolver tests, with fixtures in `fleet/tests/fixtures/` |
| `tests/install.test.mjs` | Installer tests |
| `knowledge/model-tiers.md` | Why the policy is shaped this way |

## Install

Needs Node 22 or later (Switchboard needs 24). Keep Switchboard at a path with no spaces, because the constitution import cannot follow one, and no `#`, because Claude Code cuts an import path there.

**1. Write the rules, without touching what you have.** Put your name in the quotes:

```bash
node /absolute/path/to/switchboard/brain/install.mjs "Your Name"
```

It backs up your `~/.claude/CLAUDE.md`, writes the filled-in template beside it as `~/.claude/CLAUDE.switchboard-brain.md`, and copies `lean-code.md`, `db-tables.md`, `concurrency-locks.md` and `ai-providers.md` to `~/.claude/rules/`. A rule file you already have is left alone; the ones it adds are listed, each with its checksum, in `~/.claude/switchboard-brain.added`. If that list cannot be written, the new rule files are taken back.

It never follows a symlink. When `~/.claude`, its `rules` folder, or a file it works on is one, as in some dotfile setups, it stops with an error before it changes anything: then fill in `rules/CLAUDE.template.md` and copy the rule files by hand.

**2. Put them to use.**

- **No `~/.claude/CLAUDE.md` yet:** say yes when `npm run setup` offers to activate them, or by hand: `mv -n ~/.claude/CLAUDE.switchboard-brain.md ~/.claude/CLAUDE.md`
- **You already have one:** open both and copy over the sections you want. Take the last line, the `@/absolute/path/to/switchboard/brain/fleet/constitution.md` import, as it is and alone on its line.

**3. Fit the policy to your accounts.** Edit the models in `fleet/model-policy.json` to ones you can use, then run the checks under Verify. Your edits live in this clone: keep them on a branch of your own, or copy this folder elsewhere, install from the copy, and point the settings below at it.

### Undo

- **Engineering rules:** this removes the files the install added, as long as they are still as it left them. One you have edited or replaced since is kept and named, and is yours from then on. A `lean-code.md`, `db-tables.md`, `concurrency-locks.md` or `ai-providers.md` that was yours before is not on the list and stays.

```bash
node /absolute/path/to/switchboard/brain/install.mjs --undo
```

- **Standing rules:** if you had a `~/.claude/CLAUDE.md` before, copy the backup from step 1 back over it (the oldest `CLAUDE.md.bak-` file if you ran the step more than once). Edits you made since the install are not in it. If you had none, delete `~/.claude/CLAUDE.md`.

## Connect Switchboard

**Standing rules.** Claude chats read `~/.claude/CLAUDE.md` by themselves. Gemini chats get a rule sheet that joins `gemini/boss.md` and `gemini/tools.md` (at the top of this repository) with your `~/.claude/CLAUDE.md`, and replaces the constitution's import line with the constitution itself. Codex chats get the same from `codex/boss.md` and `codex/tools.md`. Write the sheet after every change to any of them:

```bash
cd /absolute/path/to/switchboard
node scripts/gemini-rules.mjs
node scripts/gemini-rules.mjs --check
node scripts/codex-rules.mjs           # the same for Codex chats, with the same --check
```

System health -> Refresh in the app does the same. When the import names a file that is not there, the sheet is not written and the old one stays.

**Models.** Switchboard has four hooks into the policy. Set them in the environment it starts with, as absolute paths, and restart it:

```bash
SB_POLICY_RESOLVER=/absolute/path/to/switchboard/brain/fleet/lib/resolve-policy.mjs
SB_ROUTER_CMD=node /absolute/path/to/switchboard/brain/fleet/lib/resolve-policy.mjs mechanical chat_router
SB_PROGRESS_CMD=node /absolute/path/to/switchboard/brain/fleet/lib/resolve-policy.mjs mechanical chat_progress
SB_FILING_CMD=node /absolute/path/to/switchboard/brain/fleet/lib/resolve-policy.mjs mechanical chat_filer
```

The lines are environment values, as in a systemd `EnvironmentFile`; in a shell, put the last three values in quotes. The first is a script path. The other three are commands, split at their spaces and run without a shell, so a path in them may hold no space; write `node` with its full path when the service does not have it on its `PATH`.

| Hook | What it decides | Set, but missing or failing |
|---|---|---|
| `SB_POLICY_RESOLVER` | Model and effort of each new coding worker | No new worker is created |
| `SB_ROUTER_CMD` | The judge that picks model and effort for each message | The message still goes out, on what the chat runs or a safe floor |
| `SB_PROGRESS_CMD` | The reader that says how a quiet chat ended | The chat is not judged, and is tried again later |
| `SB_FILING_CMD` | The reader that files a new chat in a group | The chat stays where it is, and is tried again later |

Left out, the last three features are off. For the workers:

- **Set and working:** each new coding worker gets the model and effort of the policy's `executor` stage, read when it is created.
- **Not set:** new workers get `SB_WORKER_MODEL` and `SB_WORKER_EFFORT` (`opus` and `high` by default).
- **Set, but missing or failing:** Switchboard refuses to create new workers, and never falls back to those two settings. A policy that does not validate counts as failing: the resolver prints the errors and no route.
- **Workers that already exist** keep the model and effort they were created with, for follow-ups and retries too.

## Verify

From this folder:

```bash
node fleet/lib/resolve-policy.mjs validate          # errors and warnings must be empty
node fleet/lib/resolve-policy.mjs table             # every stage, with relays and fallbacks
node fleet/lib/resolve-policy.mjs stage executor    # what Switchboard asks for: workers, then its three chat jobs
node fleet/lib/resolve-policy.mjs mechanical chat_router
node fleet/lib/resolve-policy.mjs mechanical chat_progress
node fleet/lib/resolve-policy.mjs mechanical chat_filer
node --test fleet/tests/resolve-policy.test.mjs tests/install.test.mjs   # or `npm run test:brain` one folder up
```

`MANIFEST.sha256` and the MIT `LICENSE` at the top of the repository cover this folder too.
