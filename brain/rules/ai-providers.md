# App AI rules: any provider, sub or API key, pick the model

Applies to all new apps and all existing apps (personal and open-source). Scheduled fleet runs keep their own routing rule (`fleet/model-policy.json` via `resolve-policy.mjs`) and are not covered here.

## 1. Any provider by default

Every app with general AI capabilities (text, vision, analysis, classification, extraction, structured output, web-assisted search or scouting) MUST work regardless of provider, configured cleanly through `.env`:

- **BYOK HTTP API keys (plain `fetch`, zero vendor SDKs):**
  - `gemini` (`GEMINI_API_KEY`)
  - `openai` (`OPENAI_API_KEY`)
  - `anthropic` (`ANTHROPIC_API_KEY`)
  - `openai-compatible` (`AI_BASE_URL`, optional `AI_API_KEY`, `AI_MODEL` for Ollama, LM Studio, OpenRouter, vLLM, or any OpenAI-compatible server)
- **Logged-in subscription CLIs (explicit opt-in):**
  - `agy` (Google Antigravity CLI)
  - `claude` (Claude Code CLI)
  - `codex` (OpenAI Codex CLI)

Do not add single-vendor SDK packages when plain `fetch` and CLI adapters cover all providers.

## 2. Subscriptions AND API keys

Every general AI feature MUST support both subscription CLIs and BYOK API keys, not one or the other.

- Setups with only an API key, only a subscription CLI, or both must all work cleanly.
- When both a subscription CLI and an API key are configured, let the user choose between them explicitly via `.env` (`AI_PROVIDER` / `AI_MODE`) and, in interactive apps where practical, a Settings or run-level switch.
- A subscription run must never silently fall back to or bill an API key.
- Inside a Section 4 vendor-exclusive exception, support both that vendor's subscription CLI and its BYOK API key whenever both can perform the capability (for example, `agy` subscription OR `GEMINI_API_KEY` for a Gemini-exclusive image model). Only when the vendor genuinely exposes a single auth route for that capability (for example, an API-key-only video or voice endpoint) may that step support only that route, and it must document that limit clearly.

## 3. Model choice wherever possible

Never hardcode an unchangeable model whenever multiple models can serve the task.

- **Config level (every app, interactive or headless):** support `AI_MODEL` as the default model for the active provider (plus per-job overrides such as `AI_PLAN_MODEL`/`AI_SCOUT_MODEL` when an app has distinct jobs) and `AI_MODELS` (comma-separated list of additional models, merged with the provider's curated defaults and bounded to a sane cap). Validate every configured or requested model name (reject control characters, reject leading `-` for CLI providers, reject `Orchestrator` models on `agy`).
- **UI level (every interactive app where model choice applies):** expose a model picker in the UI (run panel or Settings, persisted cleanly) backed by the active provider's configured model list and defaulting to `AI_MODEL`.
- **Inside vendor-exclusive features too:** when an excepted vendor offers multiple models for that capability (for example, standard vs pro image models), allow choosing among them via `.env` and UI whenever the app is interactive and multiple models can serve the capability.
- **When model choice may be omitted:** omit a UI picker only when the app has no interactive UI (headless cron or worker) or when a vendor-exclusive capability genuinely exposes only a single fixed model. For a single fixed model, document that limit; still allow an `.env` override when the vendor uses versioned model IDs.

## 4. Sole exception: vendor-exclusive capabilities

An app or feature may force a specific provider ONLY when it genuinely requires a model or capability exclusive to that vendor with no portable equivalent (for example, a vendor-exclusive image editing model, video generation model, or voice synthesis endpoint).

- **Isolate the lock to that capability alone:** never lock the whole app to one provider because one feature needs it. General text, consultation, analysis, classification, or prompt-prep steps in the same app MUST still allow any provider (subscription or API key) and user-selected models.
- **Dual auth inside the exception:** as in Section 2, support both the vendor's subscription CLI and its BYOK API key whenever both can run the exclusive capability.

## 5. All new apps and all existing apps

- **All new apps:** ship fully compliant from day one. Do not build single-provider first with a plan to generalize later.
- **All existing apps:** every existing personal and open-source app with AI is in scope and carries an explicit migration obligation (no silent grandfathering). Maintain an inventory of non-compliant existing apps for retrofit, and whenever an existing app's AI layer is touched or open-sourced, bring it into full compliance unless the operator explicitly waives a specific legacy path.
- **One codebase for personal and OSS:** because the same repository supports subscriptions, API keys, and model selection, run one repo for personal and open-source deployments rather than maintaining a forked personal copy.

## 6. Non-negotiable guardrails for subscription CLIs

- **Explicit opt-in only:** never auto-enable a CLI just because it exists on `PATH`. Require explicit `.env` opt-in (`AI_PROVIDER=agy|claude|codex` or an explicit CLI toggle when paired with an API key).
- **Strip API keys from child env and verify subscription auth (fail closed):** pass an explicit allowlist of non-secret env vars (`HOME`, `PATH`, `USER`, `LOGNAME`, `LANG`, `TERM`, `TMPDIR`, `XDG_*` named individually, plus `CODEX_HOME` for Codex), AND verify before sending a prompt that the CLI's active sign-in under `HOME`/`CODEX_HOME` is a subscription session rather than persistent API-key billing (for example, `agy` subscription tier + Gemini-only subscription models, `claude` Claude.ai subscription sign-in, `codex` ChatGPT subscription auth). Abort before sending the prompt if the auth route is API-backed or cannot be established.
- **Verified fail-closed isolation (tools, MCPs, hooks, user rules):** disable built-in tools, MCP servers, personal hooks, and user `CLAUDE.md`/`AGENTS.md`/rules before execution, verify every required control works on the installed CLI version, and fail closed (abort the run) if any required control cannot be enforced or if any disallowed tool/MCP event fires:
  - `agy`: spawn `acp --include-default-customizations=false` with `mcpServers: []` in `session/new`, install and self-test a deny-all `PreToolUse` hook (abort before sending the prompt if the self-test fails), reject/cancel every ACP permission request, and kill the run on any `tool_call`/`tool_call_update` in progress or completed.
  - `claude`: `--tools "" --setting-sources "" --safe-mode --strict-mcp-config --mcp-config '{"mcpServers":{}}' --no-session-persistence --disable-slash-commands --permission-mode dontAsk --permission-prompts none`, and kill the run on any unexpected `tool_use` block (only `StructuredOutput` when `--json-schema` is used).
  - `codex`: `--ephemeral --ignore-user-config --ignore-rules --disable shell_tool --disable unified_exec --disable apps --disable browser_use --disable computer_use --disable image_generation --disable multi_agent --sandbox read-only -c web_search="disabled" -c 'mcp_servers={}'`, and kill the run on any item type other than `agent_message`, `reasoning`, or notice `error`.
- **Bounded lifecycle:** isolated temp job folder, process-group `SIGTERM`/`SIGKILL` cleanup (including startup orphan recovery), live output size cap, and honest UI/README billing copy ("billing not tracked here" rather than promising guaranteed $0).
