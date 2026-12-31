# Working on Switchboard

For any coding agent, or person, changing this repository. What the app does and every setting: `README.md`.

## Commands

Node 24 or later. The server runs its TypeScript as it is; only the page is built.

```bash
npm ci
npm run typecheck                         # server and tests
npx tsc --noEmit -p web/tsconfig.json     # the page
npm run build                             # the page, into web/dist
npm test                                  # no network, no model calls, no .env
npm run test:brain                        # the model policy, its resolver, the installer
npm audit --audit-level=low
```

All of them pass before a change is done. Run them with no `SB_*` variables of your own set. On Linux the council's tests need `bwrap`.
Never test against a running instance or a real home folder: tests make their own temporary folders and stand-ins for the
`claude`, `agy` and `codex` commands (`test/provider-fixtures.ts`).

## Where things are

| Folder | What it holds |
|---|---|
| `server/` | The daemon: HTTP and WebSocket (`http.ts`), sessions (`engine.ts`), the three providers (`provider.ts`), workers and tool servers (`crew.ts`), settings (`config.ts`), what differs by system (`platform.ts`), isolated judges and reviews (`isolated-runner.ts`) |
| `shim/` | The process that holds one session, so a daemon restart never stops a reply |
| `scripts/` | Setup, the rule sheet writers, `fresh-review.mjs`, and the MCP servers (`boss-mcp`, `codex-mcp`, `council-mcp`, `google-mcp`, `asana-mcp`), which share `scripts/lib/` |
| `brain/` | The starter rules, constitution and model policy. Works on its own; no domain playbooks |
| `gemini/`, `codex/` | The head of the rule sheet each of those bosses gets |
| `web/` | The page (React, Vite, Tailwind) |
| `test/` | Node's own test runner, one file per subject |

## Rules

- No new dependency without a strong reason. Node's built-ins come first.
- Every optional part is off until its `SB_*` setting is there. A new setting gets a note in `server/config.ts` and a line in `README.md`.
- Limits fail closed. A worker gets no tool servers, a review only reads, and a subscription run never falls back to an API key. A change to any of these comes with a test that tries to get past it.
- Model names and efforts for `brain/` live in `brain/fleet/model-policy.json` only.
- What `gemini/tools.md`, `codex/tools.md` and the tool descriptions promise is tested in `test/model-surface.test.ts`. Change both together.
- No Unicode em dash (U+2014) anywhere: code, comments, tests or docs.
- Nothing private in a tracked file: no names, handles, e-mail addresses, home folder paths, host names, client data, keys or tokens. Examples use `example.com` and `/absolute/path/to/`.

## Before a commit

`MANIFEST.sha256` lists every tracked file but itself. Write it last, with every new file added to git first, and check it:

```bash
git ls-files | grep -vx MANIFEST.sha256 | LC_ALL=C sort | tr '\n' '\0' | xargs -0 sha256sum > MANIFEST.sha256
sha256sum --quiet -c MANIFEST.sha256
```
