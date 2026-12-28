# General Operating Guardrails

General-purpose guardrails distilled from real production failure modes. Adopt what fits your setup, and keep notes about particular projects or machines in a separate private folder.

---

## 1. Executive Reporting and Operator Workflow

- **One thing at a time:** report and resolve one blocking topic per message; parallel multi-topic walls of text burn attention.
- **Scan layers first:** any digest, summary, or status note is a scan layer with one short line per item; put deep tables and supporting evidence in an appendix.
- **Self-contained decisions:** when the operator must choose, never send them off to inspect another file first. Carry the minimum verified facts, lettered options, recommendation, and what stays on hold inside 150 words.
- **Do not hand the operator bulk labeling work:** have a strong model draft the proposed answer key and surface only small, flagged low-confidence spot-checks.
- **Lists over cards for bulk approvals:** present repetitive multi-item approvals (dependency bumps, label changes, batch actions) as compact selectable lists with one apply action, not tall individual cards or two-step approve-then-apply queues.
- **Setup questions move fast:** when the operator asks how to set something up, stop stacking doc lookups once the path is clear; state the concrete steps directly.
- **Literal code docs:** when asked for a doc containing N code blocks, deliver exactly N headings with one code block each; no intro, tables, or extra commentary.
- **Cleared items stay cleared:** items the operator explicitly dismissed or cleared off a task board stay cleared; a later request to rank or organize is a report, never permission to reopen cleared items.
- **Automatic means build the guard:** when asked to automate a workflow, do not silently turn the operator into a manual approval gate. Build a real safety guardrail (cap, dry-run threshold, rollback), or present the safety trade-off before building.
- **Time is not a gate:** if the only reason a task has not run is waiting for a scheduled day or timer, run it on demand when asked rather than citing the schedule.
- **Failed automated runs surface immediately:** every failed scheduled run must reach the operator directly, be diagnosed, fixed, and re-run, never silently buried in a log channel.
- **Think strategically beyond inventory:** when asked for ideas, go past listing what exists; size what it could become and propose cohesive program-level initiatives.

---

## 2. Multi-Agent Hierarchy, Model Routing, and Cost Hygiene

- **No flat agent pools:** any multi-perspective analytical work uses the 4-layer hierarchy (Orchestrator -> Strategist -> Parallel Specialists -> Triage + Adversarial Verifier + Reporter).
- **One verifier after triage:** run a single high-effort adversarial verifier (different model family from specialists) over the triaged set that would actually ship, never one verifier per specialist over raw un-triaged findings.
- **Models come from the policy resolver only:** never hardcode model names or reasoning efforts in prompts or scripts. Resolve through `fleet/lib/resolve-policy.mjs`.
- **Keep mechanical work cheap:** routing, classification, file location, and bulk per-row extraction stay on mechanical tiers; routine operational tasks stay on mid-tier models rather than flagship models.
- **Session cost hygiene:** run long jobs in the background (wait reactively, never poll in tight loops), clear context between unrelated projects, and downshift models for routine shell and admin tasks.
- **Isolate coding workers:** code-writing workers get code tools only (read, edit, write, search, shell in a scoped working copy), with no access to live business tool servers, email, calendar, or production credentials.
- **A council must conclude:** multi-model councils end with one clear ruling stated first, why it won, and one line on what was set aside.

---

## 3. Investigation, Evidence, and Claim Validation

- **Neutral investigation stance:** collect evidence before analyzing, including data that could disprove the starting hypothesis. Check mundane explanations first: monitoring gaps, small samples, seasonality, mismatched date windows or denominators, and other people's edits.
- **Data before caveats:** before flagging a risk or disputing a number the operator quotes, pull the live data in the exact same view, date window, and granularity first.
- **Task status is not proof:** a ticket marked DONE is not evidence the change is live; verify directly on the running system, database, or change history before claiming work is complete.
- **Read live state before describing:** before describing, comparing, or building against live configuration, settings, or documents, fetch the live state and last-modified timestamp; never trust an older snapshot.
- **Verify after every interrupt:** an interrupted or rejected tool call may have already executed side effects; inspect actual system state before reporting nothing changed.
- **Verify every deliverable pointer:** before calling a document ready to send, open every file, tab, link, and attachment it cites and confirm counts and references match.
- **Re-validate after shortening:** simplifying or shortening prose frequently drops the qualifiers (window, filter, denominator) that made a claim true. Re-run claim verification after every rewrite (`guardrails/CLAIM-CHECK-PATTERN.md`).
- **Flag target mismatches first:** if the page, system, or deliverable named in a prompt conflicts with the latest decision or task brief, flag the mismatch in one line before drafting.
- **Finished draft leads:** when checking a near-final deliverable against an earlier transcript or doc, let the settled draft lead; fix real contradictions and stop, do not pull stale dropped points back in.

---

## 4. Engineering, Databases, Testing, and Operational Safety

- **Never run a destructive migration or shadow-database command against a live database:** never point a migration tool's shadow database at a live connection string, and never run a reset or force-push schema command (for example Prisma's `migrate reset` or `db push --force-reset`) against production. Always run schema tests against a disposable local container.
- **Every mutation ships with full parity (including undo):** never ship an apply or delete path without its matching undo path and before-state snapshot.
- **Test suites must fake every outbound channel:** before running any fixture, smoke, or acceptance suite on a server with a live `.env`, verify the test harness stubs or blocks every outbound channel configured in the environment (email, webhooks, chat alerts, third-party APIs, billing) so test fixtures never fire into real channels.
- **Secrets never touch command lines or chat:** never pass API keys or tokens as CLI arguments (visible in process lists), never print secret values into logs or chat, and keep credentials strictly in mode-600 environment files or encrypted stores.
- **Never probe unknown scripts by running them:** even `--help` can execute side effects if a script lacks argument parsing. Read the source first.
- **Kill by saved PID, never by name pattern:** a pattern such as `node server.js` matches every service on the host that looks like it; track and terminate only the exact PID you started.
- **Never run an operator's personal OAuth login through a multi-tenant connect flow:** check the provider's token-invalidation rules first; signing in again with a narrower scope set can revoke tokens other services depend on.
- **Never show made-up data to real users:** a failed live data pull on a real surface must show an honest "live data unavailable" state, never generated sample numbers.
- **Separate internal diagnostics from user-facing surfaces:** internal run write-ups and operator diagnostics stay on operator-only tools, never linked or exposed in anything outside users can open.
