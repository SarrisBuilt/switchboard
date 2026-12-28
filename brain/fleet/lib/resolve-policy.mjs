#!/usr/bin/env node
// The one resolver for agent model and effort routing.
//
// fleet/model-policy.json holds stage defaults (`stages`) plus optional
// overrides per fleet (`fleets.<fleet>.stages.<stage>`) and per agent
// (`agents.<agent-id>`). Every agent resolves three slots:
//   main   the engine that does the stage's work (claude, codex or gemini)
//   relay  the Claude subagent that hands a codex or gemini stage to its engine
//   twin   the Claude fallback for such a stage (quota or ESCALATE)
// Each slot is a whole tuple {provider, model, alias, effort}: an override that
// sets a slot replaces that tuple, never single fields. Resolution per slot:
// agent, then fleet stage, then stage default.
//
// validate() blocks anything that would fail at run time (errors) and flags
// departures from the operator's doctrine (warnings, by rule id). A doctrine warning
// raised by an override is an error unless that override acknowledges the rule
// id in `ack` and gives a `reason`: departures are allowed, silently never.
//
// Consumers: interactive sessions (rules/CLAUDE.template.md points here),
// Switchboard (SB_POLICY_RESOLVER runs `stage executor`; SB_ROUTER_CMD,
// SB_PROGRESS_CMD and SB_FILING_CMD run `mechanical <job>`), and any runner or
// agent-definition builder of your own.
//
// Policy versions 1, 2 and 3 are read. Gemini can hold a thinking stage only
// when the policy carries providers.gemini.models; there it is a doctrine
// departure (thinking-on-gemini, ack plus reason), as it is on the verifier or
// reporter (gemini-verifier, gemini-composer). The orchestrator and executor
// cannot run on it at all (structural). Image and video engines can hold only
// the optional `media` stage.
// audit() checks a built set of agent definitions against its own routing. A
// set built with exact model ids (manifest modelIds "exact") is compared by id;
// an older one may name the alias of the configured model.
// mechanical <tier|job> resolves the model, alias, effort and live shadow of a
// job outside the hierarchy (classifiers, extractors, locators, and the jobs
// Switchboard asks for: chat_router, chat_progress, chat_filer).
// CLI: node resolve-policy.mjs version | audit --gen <dir> [--role-dir d] [--legacy] [--exact-ids] | agent <id> | all [--fleet f]
//      | stage <stage> [--fleet f] | session <cadence> [--fleet f] | validate | capabilities | fleets | table [--fleet f] [--agents]
//      | mechanical <tier|job>
//      [--policy file] [--registry file]
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const RESOLVER_VERSION = 4;
const FLEET_DIR = resolve(import.meta.dirname, '..');
export const DEFAULT_POLICY = resolve(FLEET_DIR, 'model-policy.json');
export const DEFAULT_REGISTRY = resolve(FLEET_DIR, 'agents', 'registry.json');

// What an object holds under a name that comes from a policy, a registry or the
// command line. By own names only: "toString" is in every object, and is no
// stage, fleet, agent or model.
const own = (o, name) => (o != null && Object.hasOwn(o, name) ? o[name] : undefined);

const HIERARCHY = ['orchestrator', 'strategist', 'specialist', 'triage', 'verifier', 'reporter', 'executor', 'smoke'];
const THINKING = new Set(['strategist', 'specialist', 'triage']);
const CLAUDE_MODELS = {
  'claude-opus-5': 'opus', 'claude-opus-5-5': 'opus', 'claude-opus-5-6': 'opus', 'claude-fable-5-1': 'fable',
  'claude-sonnet-5-6': 'sonnet', 'claude-sonnet-5-5': 'sonnet', 'claude-sonnet-5': 'sonnet', 'claude-haiku-4-5': 'haiku', 'claude-haiku-4-5-20251001': 'haiku',
};
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// Codex models and the efforts each accepts: policy providers.codex.models
// (copied from the Codex CLI model cache) intersected with providers.codex.efforts
// (what the bridge passes). A v1 policy has neither table: v1 rule, low..xhigh
// everywhere and max only on gpt-5.6 models.
const V1_CODEX_MODELS = ['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5'];
function codexEfforts(policy, model) {
  const bridge = policy.providers?.codex?.efforts ?? ['low', 'medium', 'high', 'xhigh'];
  const table = policy.providers?.codex?.models;
  if (table && typeof table === 'object') return Array.isArray(own(table, model)) ? table[model].filter((e) => bridge.includes(e)) : null;
  if (!V1_CODEX_MODELS.includes(model)) return null;
  return model.startsWith('gpt-5.6') ? [...bridge, 'max'] : bridge.filter((e) => e !== 'max');
}
// Gemini models and the thinking levels each accepts: policy
// providers.gemini.models. No table, no Gemini (older policies stay as they were).
function geminiEfforts(policy, model) {
  const table = policy.providers?.gemini?.models;
  if (!table || typeof table !== 'object' || Array.isArray(table)) return null;
  return Array.isArray(own(table, model)) ? table[model].filter((e) => ['low', 'medium', 'high'].includes(e)) : null;
}
// Engines that run a stage through a Claude relay and have a Claude twin.
const RELAYED = new Set(['codex', 'gemini']);
const MEDIA = { 'nano-banana': 'image', veo: 'video', kling: 'video' };
// `retrieval` is a stage a policy may carry but need not: it is deliberately NOT
// in HIERARCHY, so a generation published before it existed still passes the
// missing-stage check (audit() validates the policy a generation carries with
// THIS resolver). It has no doctrine rule: a Claude fact-finder with no relay
// and no twin.
const STAGES = [...HIERARCHY, 'retrieval', 'media'];
export function mediaLevels(policy, provider, model) {
  const table = own(policy.providers, provider)?.models;
  return Object.hasOwn(MEDIA, provider) && table && typeof table === 'object' && !Array.isArray(table)
    && Object.hasOwn(table, model) && Array.isArray(table[model]) ? table[model] : null;
}
// A fleet's contract is the shared text its agent definitions build on. This
// brain ships none, so a fleet that names none has a contract only once
// agents/_common.md exists: a file that is not there is never pointed to.
const COMMON_CONTRACT = 'agents/_common.md';
export function fleetKind(policy, fleet) {
  const f = own(policy.fleets, fleet);
  const contract = f?.contract ?? (existsSync(resolve(FLEET_DIR, COMMON_CONTRACT)) ? COMMON_CONTRACT : null);
  return { kind: f?.kind ?? 'standard', overlay: f?.overlay ?? 'standard', ...(contract ? { contract } : {}) };
}
const mediaTools = (provider) => own(MEDIA, provider) === 'image' ? 'Read, mcp__fleet-engines__media_image'
  : 'Read, mcp__fleet-engines__media_video, mcp__fleet-engines__media_result';
const SLOTS = ['main', 'relay', 'twin'];
const OVERRIDE_KEYS = new Set([...SLOTS, 'reason', 'ack', 'setBy', 'setAt']);

// What an editor may offer, from the same tables validate() checks: Claude
// models (with the alias each belongs to) and efforts, and every Codex model
// with the efforts it accepts through the bridge. Order is stable.
export function capabilities(policy) {
  const codexModels = policy.providers?.codex?.models && typeof policy.providers.codex.models === 'object'
    ? Object.keys(policy.providers.codex.models) : V1_CODEX_MODELS;
  return {
    stages: STAGES.filter((s) => HIERARCHY.includes(s) || own(policy.stages, s)),
    thinking: [...THINKING],
    claude: { models: Object.entries(CLAUDE_MODELS).map(([id, alias]) => ({ id, alias })), efforts: [...CLAUDE_EFFORTS] },
    codex: { models: codexModels.map((id) => ({ id, efforts: codexEfforts(policy, id) ?? [] })).filter((m) => m.efforts.length) },
    gemini: { models: Object.keys(policy.providers?.gemini?.models ?? {}).map((id) => ({ id, efforts: geminiEfforts(policy, id) ?? [] })).filter((m) => m.efforts.length) },
    media: Object.entries(MEDIA).filter(([id]) => {
      const t = policy.providers?.[id]?.models;
      return t && typeof t === 'object' && !Array.isArray(t);
    }).map(([id, kind]) => ({ id, kind, models: Object.keys(policy.providers[id].models)
      .map((model) => ({ id: model, levels: mediaLevels(policy, id, model) ?? [] })).filter((m) => m.levels.length) })),
  };
}

// Mechanical tiers: jobs outside the hierarchy read their model here. A tier
// named after the job wins over a tier that lists the job in its `jobs`; the
// tier's shadow (a second model run silently on the same input for a
// comparison) applies until its `until` instant and is null after it.
export function resolveMechanical(policy, name, now = new Date()) {
  const m = policy.mechanical ?? {};
  let key = own(m, name) !== undefined ? name : null;
  if (!key) for (const [k, t] of Object.entries(m)) if (Array.isArray(t?.jobs) && t.jobs.includes(name)) { key = k; break; }
  if (!key) throw new Error(`no mechanical tier for ${name}`);
  const t = m[key];
  if (typeof t?.model !== 'string' || !t.model) throw new Error(`mechanical.${key} has no model`);
  const effort = t.effort == null ? null : String(t.effort);
  if (effort != null && !CLAUDE_EFFORTS.includes(effort)) throw new Error(`mechanical.${key} effort ${effort} is not one of ${CLAUDE_EFFORTS.join(', ')}`);
  const s = t.shadow;
  const until = s?.until ? Date.parse(s.until) : NaN;
  const shadow = s && typeof s.model === 'string' && Number.isFinite(until) && now.getTime() < until
    ? { model: s.model, effort: s.effort == null ? null : String(s.effort), until: new Date(until).toISOString() }
    : null;
  return { job: name, tier: key, model: t.model, alias: t.alias ?? aliasOf(t.model), effort, shadow };
}

export function loadPolicy(file = DEFAULT_POLICY) { return JSON.parse(readFileSync(file, 'utf8')); }
export function loadRegistry(file = DEFAULT_REGISTRY) { return JSON.parse(readFileSync(file, 'utf8')); }

const aliasOf = (model) => own(CLAUDE_MODELS, model) ?? null;

// A v1 stage entry (flat fields, claude_fallback) as slots.
function stageSlots(entry) {
  if (!entry) return null;
  const main = { provider: entry.provider ?? 'claude', model: entry.model, alias: entry.alias ?? aliasOf(entry.model), effort: entry.effort };
  const t = (x) => (x ? { provider: x.provider ?? 'claude', model: x.model, alias: x.alias ?? aliasOf(x.model), effort: x.effort } : null);
  return { main, relay: t(entry.relay), twin: t(entry.claude_fallback), session_fallback: entry.session_fallback ?? null, reason: entry.reason ?? null, ack: entry.ack ?? [] };
}

function overrideSlot(o, slot) {
  const x = o?.[slot];
  if (!x) return null;
  return { provider: x.provider ?? 'claude', model: x.model, alias: x.alias ?? aliasOf(x.model), effort: x.effort };
}

function fleetOfAgent(a) { return a.fleet ?? (a.platform ? String(a.platform).toLowerCase() : null); }

// Resolve every slot on its own through agent, fleet stage and stage default.
// A Claude main needs no relay or twin, so both drop out at the END only: a
// fleet that puts a stage on Claude must not strip the relay and twin an agent
// that moves back to Codex inherits from the stage default.
function resolveSlots(policy, stage, fleet, agentId) {
  const base = stageSlots(own(policy.stages, stage));
  if (!base) throw new Error(`unknown stage: ${stage}`);
  const fo = fleet ? own(own(policy.fleets, fleet)?.stages, stage) : null;
  const ao = agentId ? own(policy.agents, agentId) : null;
  const levels = {
    agent: ao && { ack: ao.ack ?? [], reason: ao.reason ?? '', level: `agents.${agentId}` },
    fleet: fo && { ack: fo.ack ?? [], reason: fo.reason ?? '', level: `fleets.${fleet}.stages.${stage}` },
    stage: { ack: base.ack, reason: base.reason ?? '', level: `stages.${stage}` },
  };
  const out = { stage, fleet: fleet ?? null, session_fallback: base.session_fallback, source: {}, reasons: [], acks: {} };
  for (const slot of SLOTS) {
    const a = overrideSlot(ao, slot), f = overrideSlot(fo, slot);
    const src = a ? 'agent' : f ? 'fleet' : 'stage';
    out[slot] = a ?? f ?? base[slot];
    out.source[slot] = src;
    out.acks[slot] = levels[src];
  }
  if (out.main?.provider === 'claude') {
    for (const slot of ['relay', 'twin']) { out[slot] = null; out.source[slot] = null; out.acks[slot] = null; }
  }
  // Reasons of the override levels that still shape this route.
  const used = new Set(Object.values(out.source).filter(Boolean));
  if (used.has('fleet') && fo?.reason) out.reasons.push({ level: levels.fleet.level, reason: fo.reason });
  if (used.has('agent') && ao?.reason) out.reasons.push({ level: levels.agent.level, reason: ao.reason });
  return out;
}

export function resolveStage(policy, stage, fleet) { return resolveSlots(policy, stage, fleet ?? null, null); }

export function resolveAgent(policy, registry, id) {
  const a = (registry.agents || []).find((x) => x.name === id);
  if (!a) throw new Error(`unknown agent: ${id}`);
  return { agent: id, label: a.label, ...resolveSlots(policy, a.stage, fleetOfAgent(a), id) };
}

export function resolveAll(policy, registry, fleet) {
  return (registry.agents || []).filter((a) => !fleet || fleetOfAgent(a) === fleet).map((a) => resolveAgent(policy, registry, a.name));
}

// The claude -p host session for a cadence. A codex stage cannot host a
// session, so it runs as its session_fallback stage, which must be Claude.
export function resolveSession(policy, cadence, fleet = null) {
  const stage = own(policy.cadences, cadence) ?? 'executor';
  let r = resolveStage(policy, stage, fleet);
  let sessionStage = stage;
  if (r.main?.provider !== 'claude') {
    if (!r.session_fallback) throw new Error(`host session for ${cadence}: stage ${stage} resolves to ${r.main?.provider} and has no session_fallback`);
    sessionStage = r.session_fallback;
    if (!own(policy.stages, sessionStage)) throw new Error(`host session for ${cadence}: session_fallback ${sessionStage} is not a stage`);
    r = resolveStage(policy, sessionStage, fleet);
  }
  if (r.main?.provider !== 'claude') throw new Error(`host session for ${cadence} resolves to ${r.main?.provider} (stage ${sessionStage}); a session must be Claude`);
  return { cadence, fleet, stage, sessionStage, model: r.main.model, alias: r.main.alias, effort: r.main.effort, source: r.source.main };
}

function checkTuple(policy, t, where, kind, errors) {
  if (!t) return;
  const need = ['provider', 'model', 'effort'];
  for (const k of need) if (!t[k]) errors.push({ rule: 'tuple-incomplete', where, message: `${where}: ${kind} is missing ${k}` });
  if (!t.provider || !t.model || !t.effort) return;
  if (kind !== 'main' && t.provider !== 'claude') errors.push({ rule: `${kind}-not-claude`, where, message: `${where}: the ${kind} runs as a Claude subagent, so it must be a Claude model` });
  if (t.provider === 'claude') {
    if (!Object.hasOwn(CLAUDE_MODELS, t.model)) errors.push({ rule: 'unknown-model', where, message: `${where}: unknown Claude model ${t.model}` });
    // Defs and Workflow calls run on the alias, so an alias that names another
    // family than the model would silently run the wrong model.
    else if (t.alias !== CLAUDE_MODELS[t.model]) errors.push({ rule: 'alias-mismatch', where, message: `${where}: alias ${t.alias} does not match ${t.model} (expected ${CLAUDE_MODELS[t.model]})` });
    if (!CLAUDE_EFFORTS.includes(t.effort)) errors.push({ rule: 'claude-effort', where, message: `${where}: effort ${t.effort} is not a Claude effort` });
  } else if (t.provider === 'codex') {
    const efforts = codexEfforts(policy, t.model);
    if (!efforts) errors.push({ rule: 'unknown-model', where, message: `${where}: unknown Codex model ${t.model}` });
    else if (!efforts.includes(t.effort)) errors.push({ rule: 'codex-effort', where, message: `${where}: effort ${t.effort} is not available on ${t.model} through the bridge (allowed: ${efforts.join(', ')})` });
  } else if (t.provider === 'gemini') {
    const efforts = geminiEfforts(policy, t.model);
    if (!efforts) errors.push({ rule: 'unknown-model', where, message: `${where}: unknown Gemini model ${t.model} (models come from providers.gemini.models)` });
    else if (!efforts.includes(t.effort)) errors.push({ rule: 'gemini-effort', where, message: `${where}: thinking level ${t.effort} is not available on ${t.model} (allowed: ${efforts.join(', ')})` });
  } else if (Object.hasOwn(MEDIA, t.provider)) {
    const levels = mediaLevels(policy, t.provider, t.model);
    if (!levels) errors.push({ rule: 'unknown-model', where, message: `${where}: unknown ${t.provider} model ${t.model} (models come from its provider table)` });
    else if (!levels.includes(t.effort)) errors.push({ rule: 'media-quality', where, message: `${where}: quality ${t.effort} is not available on ${t.model} (allowed: ${levels.join(', ')})` });
  } else {
    errors.push({ rule: 'provider-not-allowed', where, message: `${where}: provider ${t.provider} cannot hold a hierarchy stage` });
  }
}

// An ISO 8601 date, or date and time, that is a real day: Date.parse alone
// takes "2026" and turns February 31 into March 3.
function isInstant(v) {
  const m = typeof v === 'string' && /^(\d{4}-\d{2}-\d{2})(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(v);
  if (!m || !Number.isFinite(Date.parse(v))) return false;
  return new Date(`${m[1]}T00:00:00Z`).toISOString().slice(0, 10) === m[1];
}

// A tier's shadow: any model the policy knows, whoever makes it, an effort that
// model takes (or none), and when it ends. Checked also once it is over.
function checkShadow(policy, s, where, errors) {
  const err = (rule, message) => errors.push({ rule, where, message: `${where}: ${message}` });
  if (typeof s !== 'object' || Array.isArray(s)) { err('shadow-shape', 'a shadow is an object with a model'); return; }
  const efforts = typeof s.model !== 'string' ? null : Object.hasOwn(CLAUDE_MODELS, s.model) ? CLAUDE_EFFORTS : codexEfforts(policy, s.model) ?? geminiEfforts(policy, s.model);
  if (!efforts) err('unknown-model', `unknown model ${s.model}`);
  else if (s.effort != null && !efforts.includes(s.effort)) err('shadow-effort', `effort ${s.effort} is not available on ${s.model} (allowed: ${efforts.join(', ')})`);
  if (s.until != null && !isInstant(s.until)) err('shadow-until', `until ${JSON.stringify(s.until)} is not an ISO date or time, such as 2026-01-31T12:00:00Z`);
}

function doctrine(stage, main) {
  const w = [];
  if (!main || stage === 'media') return w;
  if (main.provider === 'codex' && stage === 'verifier') w.push(['codex-verifier', 'Codex never verifies: the verifier is Opus\'s final say and a different family from the Codex specialists']);
  if (main.provider === 'codex' && (stage === 'reporter' || stage === 'executor')) w.push(['codex-composer', 'Codex never composes external-facing text or executes']);
  if (stage === 'verifier' && main.provider === 'claude' && main.effort !== 'max') w.push(['verifier-not-max', 'the verifier runs at max on external-facing, high-risk and audit work']);
  if (THINKING.has(stage) && main.provider === 'claude') w.push(['thinking-on-claude', 'thinking stages run on Codex gpt-6-astra; on Claude this bills the Anthropic API key']);
  if (THINKING.has(stage) && main.provider === 'gemini') w.push(['thinking-on-gemini', 'thinking stages run on Codex gpt-6-astra; on Gemini this bills the AI Studio prepaid credit per token']);
  if (main.provider === 'gemini' && stage === 'verifier') w.push(['gemini-verifier', 'Gemini never verifies by default: the verifier is Opus\'s final say']);
  if (main.provider === 'gemini' && stage === 'reporter') w.push(['gemini-composer', 'Gemini never composes external-facing text by default']);
  if (main.provider === 'codex' && main.model !== 'gpt-6-astra') w.push(['codex-not-astra', 'Codex stages run gpt-6-astra']);
  if (main.provider === 'claude' && main.model === 'claude-haiku-4-5' && stage !== 'smoke') w.push(['haiku-on-stage', 'Haiku is the mechanical tier; hierarchy stages expect a stage model']);
  return w;
}

// Doctrine findings for every route, whether or not the policy has other
// errors (validate() stops at structural errors before it reaches doctrine).
// One entry per rule that fires: {rule, where, level, message, acked, reason},
// level being the container whose ack the rule needs (the effective main's).
// A routing editor can use it to compute the acks a save needs at the
// container it edits, including departures that are already acknowledged.
// Routes that cannot be resolved (an unknown stage) are skipped.
export function doctrineFindings(policy, registry) {
  const routes = [];
  const add = (key, stage, fn) => { try { routes.push({ key, stage, r: fn() }); } catch { /* unresolvable: validate() reports it */ } };
  for (const s of STAGES) if (own(policy.stages, s)) add(`stages.${s}`, s, () => resolveStage(policy, s, null));
  for (const [f, fo] of Object.entries(policy.fleets || {})) for (const s of Object.keys(fo?.stages || {})) add(`fleets.${f}.stages.${s}`, s, () => resolveStage(policy, s, f));
  for (const a of registry.agents || []) add(a.name, a.stage, () => resolveAgent(policy, registry, a.name));
  const out = [];
  for (const { key, stage, r } of routes) {
    for (const [rule, message] of doctrine(stage, r.main)) {
      const a = r.acks.main;
      const acked = !!(a && (a.ack || []).includes(rule) && String(a.reason || '').trim());
      out.push({ rule, where: key, level: a?.level ?? null, message, acked, reason: a?.reason ?? '' });
    }
  }
  return out;
}

export function validate(policy, registry) {
  return checkPolicy(policy, registry, { stopEarly: true, withDoctrine: true });
}

// Every structural finding, without validate()'s stop at the first
// structural error: each override container is checked on its own, then
// every route that resolves and every run host, so an unrelated broken
// override cannot hide a new error. Doctrine is left out (doctrineFindings).
// An editor can compare these before and after a change.
export function structuralFindings(policy, registry) {
  return checkPolicy(policy, registry, { stopEarly: false, withDoctrine: false }).errors;
}

function checkPolicy(policy, registry, { stopEarly, withDoctrine }) {
  const errors = [], warnings = [];
  if (![1, 2, 3].includes(policy.version)) errors.push({ rule: 'version', where: 'version', message: `unsupported policy version ${policy.version}` });
  for (const s of Object.keys(policy.stages || {})) if (!STAGES.includes(s)) errors.push({ rule: 'unknown-stage', where: `stages.${s}`, message: `unknown stage ${s}` });
  for (const s of HIERARCHY) if (!own(policy.stages, s)) errors.push({ rule: 'missing-stage', where: `stages.${s}`, message: `stage ${s} has no default` });
  for (const [c, s] of Object.entries(policy.cadences || {})) if (!own(policy.stages, s)) errors.push({ rule: 'unknown-stage', where: `cadences.${c}`, message: `cadence ${c} maps to unknown stage ${s}` });
  for (const [c, s] of Object.entries(policy.cadences || {})) if (s === 'media') errors.push({ rule: 'media-cadence', where: `cadences.${c}`, message: `cadence ${c} cannot map to media` });
  // Mechanical tiers run on Claude, and may leave the effort to its default.
  for (const [k, t] of Object.entries(policy.mechanical || {})) checkTuple(policy, { provider: 'claude', model: t?.model, alias: t?.alias ?? aliasOf(t?.model), effort: t?.effort ?? 'low' }, `mechanical.${k}`, 'main', errors);
  for (const [k, t] of Object.entries(policy.mechanical || {})) if (t?.shadow != null) checkShadow(policy, t.shadow, `mechanical.${k}.shadow`, errors);
  const fleets = policy.version >= 2 ? Object.keys(policy.fleets || {}) : null;
  // Override maps: known targets, known keys, complete tuples.
  for (const [f, fo] of Object.entries(policy.fleets || {})) {
    const err = (rule, message) => errors.push({ rule, where: `fleets.${f}`, message: `fleets.${f}: ${message}` });
    if (!/^[a-z0-9][a-z0-9-]{1,30}$/.test(f)) err('fleet-key', 'invalid fleet id');
    if (!fo || typeof fo !== 'object' || Array.isArray(fo)) { err('fleet-key', 'fleet entry must be an object'); continue; }
    for (const k of Object.keys(fo)) if (!['label', 'stages', 'kind', 'overlay', 'contract'].includes(k)) err('fleet-key', `unknown key ${k}`);
    const kind = Object.hasOwn(fo, 'kind') ? fo.kind : 'standard';
    if (!['standard', 'pipeline'].includes(kind)) err('fleet-kind', `unknown kind ${kind}`);
    if (kind === 'standard') {
      if (Object.hasOwn(fo, 'overlay') && fo.overlay !== 'standard') err('fleet-overlay', 'standard overlay must be standard');
      if (Object.hasOwn(fo, 'contract') && fo.contract !== COMMON_CONTRACT) err('fleet-contract', `standard contract must be ${COMMON_CONTRACT}`);
    } else if (kind === 'pipeline') {
      if (typeof fo.overlay !== 'string' || !/^[a-z0-9-]{1,40}$/.test(fo.overlay)) err('fleet-overlay', 'pipeline overlay must be none or a plain overlay name');
      if (fo.contract !== 'agents/_common-pipeline.md') err('fleet-contract', 'pipeline contract must be agents/_common-pipeline.md');
    }
    for (const [s, o] of Object.entries(fo?.stages || {})) {
      if (!own(policy.stages, s)) errors.push({ rule: 'unknown-stage', where: `fleets.${f}.stages.${s}`, message: `override for unknown stage ${s}` });
      for (const k of Object.keys(o || {})) if (!OVERRIDE_KEYS.has(k)) errors.push({ rule: 'unknown-key', where: `fleets.${f}.stages.${s}.${k}`, message: `unknown override key ${k}` });
      for (const slot of SLOTS) checkTuple(policy, overrideSlot(o, slot), `fleets.${f}.stages.${s}.${slot}`, slot, errors);
    }
  }
  const agentNames = new Set();
  for (const a of registry.agents || []) {
    if (agentNames.has(a.name)) errors.push({ rule: 'duplicate-agent', where: `registry ${a.name}`, message: `agent ${a.name} appears twice in the registry` });
    agentNames.add(a.name);
    if (!own(policy.stages, a.stage)) errors.push({ rule: 'unknown-stage', where: `registry ${a.name}`, message: `agent ${a.name} has unknown stage ${a.stage}` });
    if (!fleetOfAgent(a)) errors.push({ rule: 'unknown-fleet', where: `registry ${a.name}`, message: `agent ${a.name} has no fleet or platform` });
  }
  for (const [id, o] of Object.entries(policy.agents || {})) {
    if (!agentNames.has(id)) errors.push({ rule: 'unknown-agent', where: `agents.${id}`, message: `override for unknown agent ${id}` });
    for (const k of Object.keys(o || {})) if (!OVERRIDE_KEYS.has(k)) errors.push({ rule: 'unknown-key', where: `agents.${id}.${k}`, message: `unknown override key ${k}` });
    for (const slot of SLOTS) checkTuple(policy, overrideSlot(o, slot), `agents.${id}.${slot}`, slot, errors);
  }
  for (const a of registry.agents || []) {
    const f = fleetOfAgent(a);
    if (fleets && !fleets.includes(f)) errors.push({ rule: 'unknown-fleet', where: `registry ${a.name}`, message: `agent ${a.name} is in fleet ${f}, which the policy does not define` });
  }
  if (stopEarly && errors.length) return { errors, warnings };
  // Effective routes: every stage default and every agent. Without the early
  // stop, a route that cannot be resolved is its own finding.
  const routes = [];
  const add = (key, stage, fn) => {
    if (stopEarly) { routes.push({ key, stage, r: fn() }); return; }
    try { routes.push({ key, stage, r: fn() }); } catch (e) { errors.push({ rule: 'unresolvable', where: key, message: `${key}: ${e.message}` }); }
  };
  for (const s of STAGES) if (own(policy.stages, s)) add(`stages.${s}`, s, () => resolveStage(policy, s, null));
  for (const [f, fo] of Object.entries(policy.fleets || {})) for (const s of Object.keys(fo?.stages || {})) add(`fleets.${f}.stages.${s}`, s, () => resolveStage(policy, s, f));
  for (const a of registry.agents || []) add(a.name, a.stage, () => resolveAgent(policy, registry, a.name));
  for (const { key, stage, r } of routes) {
    checkTuple(policy, r.main, `${key}.main`, 'main', errors);
    const media = Object.hasOwn(MEDIA, r.main?.provider ?? '');
    if (stage === 'media' && !media) errors.push({ rule: 'media-stage-engine', where: key, message: `${key}: media requires a media engine` });
    if (media) {
      if (stage !== 'media') errors.push({ rule: 'media-engine-stage', where: key, message: `${key}: a media engine can only run stage media` });
      if (!r.relay) errors.push({ rule: 'media-needs-operator', where: key, message: `${key}: media needs a Claude operator in the relay slot` });
      if (r.twin) errors.push({ rule: 'media-no-twin', where: key, message: `${key}: media cannot have a twin` });
      checkTuple(policy, r.relay, `${key}.relay`, 'relay', errors);
    }
    // The orchestrator hosts the run's session and routes: Claude, always.
    if (stage === 'orchestrator' && r.main?.provider !== 'claude') errors.push({ rule: 'orchestrator-not-claude', where: key, message: `${key}: the orchestrator hosts the session and routes the run; it must be Claude (not ackable)` });
    if (RELAYED.has(r.main?.provider)) {
      const p = r.main.provider, name = p === 'codex' ? 'Codex' : 'Gemini';
      if (!r.relay) errors.push({ rule: `${p}-needs-relay`, where: key, message: `${key}: a ${name} stage needs a relay` });
      if (!r.twin) errors.push({ rule: `${p}-needs-twin`, where: key, message: `${key}: a ${name} stage needs a Claude twin` });
      checkTuple(policy, r.relay, `${key}.relay`, 'relay', errors);
      checkTuple(policy, r.twin, `${key}.twin`, 'twin', errors);
    }
    // The executor performs mutations with Claude Code's tools; the Gemini loop
    // has none, so Gemini cannot be the executor (not ackable).
    if (stage === 'executor' && r.main?.provider === 'gemini') errors.push({ rule: 'gemini-executor', where: key, message: `${key}: the executor makes changes with Claude Code tools; Gemini cannot run it (not ackable)` });
    if (!withDoctrine) continue;
    for (const [rule, message] of doctrine(stage, r.main)) {
      const a = r.acks.main;
      const acked = a && (a.ack || []).includes(rule) && String(a.reason || '').trim();
      if (acked) warnings.push({ rule, where: key, level: a.level, message, reason: a.reason });
      else errors.push({ rule, where: key, level: a?.level, message: `${message}. A departure needs "${rule}" in ack and a reason at ${a?.level}` });
    }
  }
  for (const c of Object.keys(policy.cadences || {})) {
    for (const f of fleets?.length ? fleets : [null]) {
      try { resolveSession(policy, c, f); } catch (e) { errors.push({ rule: 'host-session-not-claude', where: `cadences.${c}`, message: e.message }); }
    }
  }
  return { errors, warnings };
}

// Markdown snapshot: stage defaults, then every override with its reason; with
// agents=true, one row per registry agent (optionally one fleet).
export function table(policy, registry, fleet, agents = false) {
  const t = (x) => (x ? `${x.provider} ${x.model} · ${x.effort}` : '');
  const lines = [];
  if (agents) {
    lines.push('| Agent | Stage | Main | Twin | Set at |', '|---|---|---|---|---|');
    for (const r of resolveAll(policy, registry, fleet)) lines.push(`| ${r.agent} | ${r.stage} | ${t(r.main)} | ${t(r.twin)} | ${r.source.main} |`);
    return lines.join('\n');
  }
  lines.push('| Stage | Main | Relay (Codex stages) | Twin (fallback) |', '|---|---|---|---|');
  for (const s of STAGES) {
    if (!own(policy.stages, s)) continue;
    const r = resolveStage(policy, s, fleet);
    lines.push(`| ${s} | ${t(r.main)} | ${t(r.relay)} | ${t(r.twin)} |`);
  }
  const ov = [];
  for (const [f, fo] of Object.entries(policy.fleets || {})) for (const [s, o] of Object.entries(fo?.stages || {})) if (!fleet || f === fleet) ov.push(`- fleets.${f}.stages.${s}: ${SLOTS.filter((k) => o[k]).map((k) => `${k} ${t(overrideSlot(o, k))}`).join('; ')}. Reason: ${o.reason || '(none)'}`);
  for (const [id, o] of Object.entries(policy.agents || {})) {
    const a = (registry.agents || []).find((x) => x.name === id);
    if (fleet && a && fleetOfAgent(a) !== fleet) continue;
    ov.push(`- agents.${id}: ${SLOTS.filter((k) => o[k]).map((k) => `${k} ${t(overrideSlot(o, k))}`).join('; ')}. Reason: ${o.reason || '(none)'}`);
  }
  lines.push('', ov.length ? `Overrides (${ov.length}):` : 'Overrides: none.', ...ov);
  return lines.join('\n');
}

// Does a built generation implement its own routing? files: Map of file name
// -> text for the generation's *.md files. Every registry agent needs its def,
// named for the agent. A Codex main is a relay at the relay tuple that calls
// Codex with the main model and effort, with a role file and a twin at the twin
// tuple; a Claude main is a native def at its own model and effort, no twin.
// opts.roleDirs: the folders a relay's ROLE FILE may name (its own generation;
// a legacy generation may also name <agents>/_build). The policy is validated
// with THIS resolver first, so a generation published by an older, laxer
// resolver cannot launch on rules it never met.
export function audit(policy, registry, files, opts = {}) {
  const errors = validate(policy, registry).errors.map((e) => `policy: [${e.rule}] ${e.message}`);
  if (errors.length) return errors;
  const fm = (text) => {
    const m = /^---\n([\s\S]*?)\n---(\n|$)/.exec(text || '');
    const o = {};
    if (m) for (const line of m[1].split('\n')) { const i = line.indexOf(': '); if (i > 0) o[line.slice(0, i)] = line.slice(i + 2).trim(); }
    return o;
  };
  // A def names its model by full id (opts.exactIds: newer generations)
  // or, in older generations, by the alias of the configured model.
  const modelOk = (m, t) => m === t.model || (!opts.exactIds && m === t.alias);
  const want = (t) => (opts.exactIds ? t.model : t.alias);
  for (const r of resolveAll(policy, registry)) {
    const n = r.agent, def = files.get(`${n}.md`);
    if (def == null) { errors.push(`${n}: no def`); continue; }
    const f = fm(def);
    if (f.name !== n) errors.push(`${n}: def names itself ${f.name}`);
    const codexRelay = /mcp__codex__codex_run/.test(f.tools || '');
    const geminiRelay = /mcp__fleet-engines__gemini_run/.test(f.tools || '');
    const relay = codexRelay || geminiRelay;
    if (Object.hasOwn(MEDIA, r.main.provider)) {
      if (f.model !== r.relay.model || f.effort !== r.relay.effort) errors.push(`${n}: operator runs ${f.model}/${f.effort}, routing says ${r.relay.model}/${r.relay.effort}`);
      if (f.tools !== mediaTools(r.main.provider)) errors.push(`${n}: operator tools must be exactly ${mediaTools(r.main.provider)}`);
      const lines = def.split('\n').filter((line) => line.startsWith('MEDIA ENGINE:'));
      if (lines.length !== 1 || lines[0] !== `MEDIA ENGINE: ${r.main.provider} ${r.main.model} ${r.main.effort}`) errors.push(`${n}: operator MEDIA ENGINE line does not match its route`);
      if (files.has(`${n}-claude.md`)) errors.push(`${n}: a media operator has a stale twin`);
      if ([...files.keys()].some((file) => file.startsWith(`${n}.`) && file.endsWith('.md') && file !== `${n}.md`)) errors.push(`${n}: a media operator has a role file`);
    } else if (RELAYED.has(r.main.provider)) {
      const p = r.main.provider, name = p === 'codex' ? 'Codex' : 'Gemini';
      const effortKey = p === 'codex' ? 'effort' : 'thinking';
      if (!relay) errors.push(`${n}: routed to ${name} but the def is not a relay`);
      else if (p === 'codex' ? !codexRelay : !geminiRelay) errors.push(`${n}: routed to ${name} but the def relays to ${codexRelay ? 'Codex' : 'Gemini'}`);
      if (!modelOk(f.model, r.relay) || f.effort !== r.relay.effort) errors.push(`${n}: relay runs ${f.model}/${f.effort}, routing says ${want(r.relay)}/${r.relay.effort}`);
      if (!def.includes(`model: "${r.main.model}"`) || !def.includes(`${effortKey}: "${r.main.effort}"`)) errors.push(`${n}: relay does not call ${name} ${r.main.model}/${r.main.effort}`);
      if (!files.has(`${n}.${p}.md`)) errors.push(`${n}: role file missing`);
      if (opts.roleDirs) {
        const m = /^ROLE FILE: (.+)$/m.exec(def);
        const want = opts.roleDirs.map((d) => `${d}/${n}.${p}.md`);
        if (!m || !want.includes(m[1].trim())) errors.push(`${n}: relay names role file ${m ? m[1].trim() : '(none)'}, expected ${want.join(' or ')}`);
      }
      const tw = files.get(`${n}-claude.md`);
      if (tw == null) errors.push(`${n}: twin missing`);
      else {
        const t = fm(tw);
        if (t.name !== `${n}-claude` || !modelOk(t.model, r.twin) || t.effort !== r.twin.effort) errors.push(`${n}: twin is ${t.name} ${t.model}/${t.effort}, routing says ${n}-claude ${want(r.twin)}/${r.twin.effort}`);
      }
    } else {
      if (relay) errors.push(`${n}: routed to Claude but the def is a relay`);
      if (!modelOk(f.model, r.main) || f.effort !== r.main.effort) errors.push(`${n}: def runs ${f.model}/${f.effort}, routing says ${want(r.main)}/${r.main.effort}`);
      if (files.has(`${n}-claude.md`)) errors.push(`${n}: a Claude agent has a stale twin`);
    }
  }
  return errors;
}

// ---- CLI
function arg(args, name) { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; }
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const cmd = args[0];
  try {
    const gen = cmd === 'audit' ? arg(args, '--gen') : undefined;
    if (cmd === 'audit' && !gen) throw new Error('audit needs --gen <generation dir>');
    const policy = loadPolicy(arg(args, '--policy') ?? (gen ? `${gen}/inputs/model-policy.json` : DEFAULT_POLICY));
    const registry = loadRegistry(arg(args, '--registry') ?? (gen ? `${gen}/inputs/registry.json` : DEFAULT_REGISTRY));
    const fleet = arg(args, '--fleet');
    const out = (x) => process.stdout.write(JSON.stringify(x, null, 2) + '\n');
    if (cmd === 'version') { process.stdout.write(`${RESOLVER_VERSION}\n`); process.exit(0); }
    if (cmd === 'audit') {
      const files = new Map(readdirSync(gen).filter((f) => f.endsWith('.md')).map((f) => [f, readFileSync(`${gen}/${f}`, 'utf8')]));
      // Role files: the generation's own folder (or --role-dir, for a staged
      // build that names its final path); a legacy generation (manifest, or
      // --legacy) may also name <agents>/_build, where an older builder wrote.
      const real = realpathSync(gen);
      let legacy = args.includes('--legacy');
      let exactIds = args.includes('--exact-ids');
      try {
        const m = JSON.parse(readFileSync(`${gen}/manifest.json`, 'utf8'));
        legacy = legacy || m.legacy === true;
        exactIds = exactIds || m.modelIds === 'exact';
      } catch { /* no manifest yet */ }
      const roleDirs = [arg(args, '--role-dir') ?? real];
      if (legacy) roleDirs.push(`${dirname(dirname(real))}/_build`);
      const errors = audit(policy, registry, files, { roleDirs, exactIds });
      out({ gen, errors });
      process.exit(errors.length ? 1 : 0);
    }
    // A route is something a caller runs, so none is printed from a policy that
    // does not validate: the errors go to stderr and stdout stays empty.
    if (['agent', 'all', 'stage', 'session', 'table', 'mechanical'].includes(cmd)) {
      const { errors } = validate(policy, registry);
      if (errors.length) throw new Error(`the policy does not validate, so no route is given:\n${errors.map((e) => `  [${e.rule}] ${e.message}`).join('\n')}`);
      // A fleet nobody defined would quietly get the defaults. Version 1 has no fleets.
      if (fleet !== undefined && policy.version >= 2 && !own(policy.fleets, fleet)) throw new Error(`unknown fleet: ${fleet}`);
    }
    if (cmd === 'agent') out(resolveAgent(policy, registry, args[1]));
    else if (cmd === 'all') out(resolveAll(policy, registry, fleet));
    else if (cmd === 'stage') out(resolveStage(policy, args[1], fleet));
    else if (cmd === 'session') out(resolveSession(policy, args[1], fleet));
    else if (cmd === 'table') process.stdout.write(table(policy, registry, fleet, args.includes('--agents')) + '\n');
    else if (cmd === 'validate') { const v = validate(policy, registry); out(v); process.exit(v.errors.length ? 1 : 0); }
    else if (cmd === 'capabilities') out(capabilities(policy));
    else if (cmd === 'mechanical') out(resolveMechanical(policy, args[1]));
    else if (cmd === 'fleets') out(Object.fromEntries(Object.keys(policy.fleets ?? {}).map((f) => [f, fleetKind(policy, f)])));
    else { process.stderr.write('usage: resolve-policy.mjs version | audit --gen <dir> | agent <id> | all [--fleet f] | stage <s> [--fleet f] | session <cadence> [--fleet f] | validate | capabilities | fleets | table [--fleet f] [--agents] | mechanical <tier|job>\n'); process.exit(2); }
  } catch (e) {
    process.stderr.write(`resolve-policy: ${e.message}\n`);
    process.exit(1);
  }
}
