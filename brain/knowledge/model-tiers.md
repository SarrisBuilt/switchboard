# Model Tiers and Effort Routing

Why the fleet routes models and efforts the way it does. The VALUES live in one
place only, `fleet/model-policy.json`, read through
`fleet/lib/resolve-policy.mjs`. Never restate values elsewhere; resolve them (all
paths here are from the `brain/` folder):

```bash
node fleet/lib/resolve-policy.mjs table                       # stages and overrides
node fleet/lib/resolve-policy.mjs table --agents              # one row per registry agent
node fleet/lib/resolve-policy.mjs stage <stage> [--fleet <fleet>]
node fleet/lib/resolve-policy.mjs agent <registry name>
```

Principle: one model family is the boss (orchestrates, verifies, composes,
executes, final say). A second family has a seat at the table for the thinking
stages and reports back. Any agent assigning a model or effort to a spawned agent
reads this file first and states the chosen stage and why.

## 1. Hierarchy stage policy

Every multi-agent run maps its agents onto these stages.

| Stage | Role and rationale |
|---|---|
| orchestrator | Dispatcher. Loads the constitution and project context, writes the brief, spawns the team in order, waits, files what the reporter returns. The work is routing and waiting, so it does not need the most expensive seat. Always Claude: it hosts the session. |
| strategist | Sets rubric, hypotheses, and the evaluation bar before specialists run. A thinking stage on the second family, through a relay, with a Claude twin. |
| specialist | One lens each. Thinking only: reads its slice, writes findings, reports back; never files, never changes anything. The lenses are the largest share of a run's model use, and a second family here feeds the verifier independent work. Relay and twin. |
| retrieval | Fact-finder. Reads sources for another stage and writes a facts file: facts only, never recommendations. Claude, no relay, no twin. |
| triage | Sanity gate, dedupe, prioritize. Chooses what the verifier looks at, not what ships. The brief is its only context. Relay and twin. |
| verifier | Adversarial skeptic that tries to refute findings before they reach the reporter: ONE pass over triage's draft, by a different model family from the specialists it checks. Never downgraded for external-facing, high-risk, or audit work. |
| reporter | Composes the one deliverable from the verified set. |
| executor | Applies approved changes and writes code. Switchboard's coding workers run on this stage. |
| smoke | The cheapest route, for checking that the plumbing works. |

Effort levels are low, medium, high, xhigh and max. Codex efforts differ per
model: the policy lists what each accepts under `providers.codex.models`, limited
to what the bridge passes.

## 2. Relays, twins, and fallback

- A stage on Codex cannot be spawned as a Claude Code subagent directly. The
  orchestrator spawns a RELAY: a small Claude subagent (the stage's `relay` model
  and effort) that passes the task word for word to Codex with the stage's model
  and effort, and returns Codex's receipt.
- Every such stage also has a TWIN: a native Claude agent at the stage's
  `claude_fallback` (or an override's `twin`), given the same role text.
- **Quota:** check the Codex plan window before a run. Past the limit you set, run
  the twins for the whole run and say so in its closing note.
- **Inside a run:** a relay receipt that starts with `ESCALATE` is re-run as its
  twin.
- **Sessions:** a Codex stage cannot host a session either. A run hosted on such a
  stage uses its `session_fallback` stage, which must be Claude
  (`node fleet/lib/resolve-policy.mjs session <cadence>`).

## 3. Mechanical tiers (not hierarchy stages)

Standalone mechanical work stays on the cheap ladder. Do not promote it to stage
models; matching the model to the job is the rule. Resolve a tier with
`node fleet/lib/resolve-policy.mjs mechanical <tier>`.

| Job | Tier |
|---|---|
| Classification, routing, short labels | classifier |
| Code and file locators, bulk per-file or per-row passes | locator |
| Structured extraction, formatting | extractor |
| `chat_progress`: how a quiet chat ended (done, waiting, stalled), in one line | extractor, which lists the job |
| `chat_router`: rates one message, to pick the model and effort that answer it | chat_router |
| `chat_filer`: files a new chat in one of the groups you have | chat_filer |

A caller asks for its job by name. A tier named after the job wins; otherwise the
tier that lists the job under `jobs` answers. The last three are what Switchboard
asks for. The router and the filer have a tier of their own because a wrong pick
costs more than the call: they run one model up from the classifier, at low effort,
since a person waits on the router. Give a job its own tier to tune it without
moving the others.

## 4. Temperature

Effort is the tuning knob on the Claude 5 family. Its API rejects sampling
parameters (temperature, top_p, top_k), so never add one to such a call.

## 5. How to apply the policy, per surface

- **Headless runs:** resolve the cadence with `session <cadence>` and pass its
  model and effort to the CLI. Do not hardcode flags in timers or callers.
- **Workflow scripts:** pass both model and effort on every spawned agent, taken
  from the resolver. A Codex stage gets its relay's alias and effort, and a prompt
  that makes one bridge call with the resolved Codex model and effort.
- **Subagent definitions (`.claude/agents/*.md`):** pin `model:` and `effort:` in
  frontmatter. Unpinned fields inherit the session's.
- **Direct API code:** read the policy, or an environment override, rather than a
  literal model id.
- **Switchboard:** set `SB_POLICY_RESOLVER` to the resolver's absolute path; its
  new coding workers then get the `executor` stage's model and effort. Set
  `SB_ROUTER_CMD`, `SB_PROGRESS_CMD` and `SB_FILING_CMD` to
  `node <resolver> mechanical <job>` for the three chat jobs above.

## 6. Verification ladder

- **LIGHT** (a mechanical tier): spot-check figures on internal-only output.
- **STANDARD** (a mid-tier model): routine runner output.
- **THOROUGH** (the verifier stage): forced for anything external-facing,
  high-risk, or an audit. Never downgraded.

## 7. Escalation and deviation

- A cheaper agent that hits its depth limit returns `ESCALATE: <reason>` rather
  than guessing; the orchestrator re-runs that brief one stage up.
- A standing deviation is an override in `fleet/model-policy.json` (fleet or
  agent). When it departs from the doctrine it needs the rule id in `ack` and a
  `reason`; the resolver refuses it otherwise. A one-off deviation on a run is
  stated, with its reason, in the run's output. Silent downgrades are failures.

## 8. Changing the policy

1. Edit `fleet/model-policy.json`. An agent needs a row in
   `fleet/agents/registry.json`, and its fleet needs an entry under `fleets`.
2. Run `node fleet/lib/resolve-policy.mjs validate`: errors must be empty.
   Until they are, the resolver gives no routes at all.
3. Run `node --test fleet/tests/resolve-policy.test.mjs`. Its shipped-policy cases
   pin the stages this brain documents; change them on purpose, with the
   policy.
