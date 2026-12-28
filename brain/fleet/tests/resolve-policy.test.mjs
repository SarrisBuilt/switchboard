// Resolver unit tests. The fixtures are frozen, generic policies and registries,
// so edits to the shipped policy never break the behavioral cases; the shipped
// policy and registry have a block of their own at the end.
//   node --test fleet/tests/resolve-policy.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, readFileSync, readdirSync, existsSync, realpathSync, mkdtempSync, writeFileSync, rmSync, openSync, closeSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolveAgent, resolveStage, resolveSession, validate, RESOLVER_VERSION,
  fleetKind, mediaLevels, structuralFindings,
} from '../lib/resolve-policy.mjs';

// Only Node built-ins; fs/child_process support fixtures and CLI integration.
const read = (name) => JSON.parse(readFileSync(new URL(`fixtures/${name}`, import.meta.url), 'utf8'));
const live = read('model-policy.json');
const previous = read('model-policy.v1.json');
const registry = read('registry.json');
const copy = (value) => structuredClone(value);
const policy = () => copy(live);
const agent = (stage, fleet = 'alpha') => {
  const found = registry.agents.find((a) => a.stage === stage && a.fleet === fleet);
  assert.ok(found, `fixture needs a ${fleet}/${stage} agent`);
  return found;
};
const main = (p, stage) => {
  const s = p.stages[stage];
  return { provider: s.provider ?? 'claude', model: s.model, alias: s.alias, effort: s.effort };
};
const support = (tuple) => ({ provider: 'claude', ...copy(tuple) });
function noErrors(p, r = registry) {
  const result = validate(p, r);
  assert.deepEqual(result.errors, []);
  return result;
}
function hasError(p, r = registry, predicate = () => true) {
  const result = validate(p, r);
  assert.ok(result.errors.some(predicate), `expected matching validation error; got ${JSON.stringify(result)}`);
  return result;
}
function setAt(p, level, stage, entry, r = registry) {
  if (level === 'stage') {
    const { main: m, relay, twin, ...metadata } = entry;
    Object.assign(p.stages[stage], copy(m), metadata);
    if (relay) p.stages[stage].relay = copy(relay);
    if (twin) p.stages[stage].claude_fallback = copy(twin);
    return `stages.${stage}`;
  }
  if (level === 'fleet') {
    p.fleets.alpha.stages[stage] = entry;
    return `fleets.alpha.stages.${stage}`;
  }
  // No executor/orchestrator agents in the live registry: move one local fixture.
  let a = r.agents.find((x) => x.stage === stage && x.fleet === 'alpha');
  if (!a) { a = r.agents[0]; a.stage = stage; }
  p.agents[a.name] = entry;
  return `agents.${a.name}`;
}

// Defaults, normalization, and public result shape.
test('defaults: both policy versions validate cleanly', () => {
  assert.deepEqual(noErrors(policy()).warnings, []);
  assert.deepEqual(noErrors(copy(previous)).warnings, []);
});
for (const a of registry.agents) {
  test(`defaults: ${a.name} resolves identically in v1 and v2`, () => {
    const p = policy();
    const actual = resolveAgent(p, registry, a.name);
    assert.equal(actual.agent, a.name);
    assert.equal(actual.fleet, a.fleet);
    assert.equal(actual.stage, a.stage);
    assert.deepEqual(actual.main, main(p, a.stage));
    // A Claude main has no relay or twin, so those slots have no source.
    const claude = actual.main.provider === 'claude';
    assert.deepEqual(actual.source, { main: 'stage', relay: claude ? null : 'stage', twin: claude ? null : 'stage' });
    assert.deepEqual(actual.reasons, []);
    if (['strategist', 'specialist', 'triage'].includes(a.stage)) {
      assert.equal(actual.main.provider, 'codex');
      assert.deepEqual(actual.relay, support(p.stages[a.stage].relay));
      assert.deepEqual(actual.twin, support(p.stages[a.stage].claude_fallback));
    } else {
      assert.equal(actual.main.provider, 'claude');
      assert.equal(actual.relay, null);
      assert.equal(actual.twin, null);
    }
    assert.deepEqual(actual, resolveAgent(copy(previous), registry, a.name));
  });
}
for (const stage of Object.keys(live.stages)) {
  test(`defaults: stage ${stage} has the specified support slots`, () => {
    const p = policy();
    const actual = resolveStage(p, stage);
    assert.deepEqual(actual.main, main(p, stage));
    const codex = ['strategist', 'specialist', 'triage'].includes(stage);
    assert.deepEqual(actual.relay, codex ? support(p.stages[stage].relay) : null);
    assert.deepEqual(actual.twin, codex ? support(p.stages[stage].claude_fallback) : null);
  });
}

// Each slot independently follows agent > fleet > stage.
for (const slot of ['main', 'relay', 'twin']) {
  test(`precedence: ${slot} uses agent over fleet over stage`, () => {
    const p = policy();
    const a = agent('specialist');
    const base = slot === 'main' ? main(p, a.stage)
      : support(p.stages[a.stage][slot === 'twin' ? 'claude_fallback' : slot]);
    const fleetValue = { ...base, effort: 'medium' };
    const agentValue = { ...base, effort: 'high' };
    p.fleets.alpha.stages.specialist = { [slot]: fleetValue };
    p.agents[a.name] = { [slot]: agentValue };
    let r = resolveAgent(p, registry, a.name);
    assert.deepEqual(r[slot], agentValue);
    assert.equal(r.source[slot], 'agent');
    delete p.agents[a.name];
    r = resolveAgent(p, registry, a.name);
    assert.deepEqual(r[slot], fleetValue);
    assert.equal(r.source[slot], 'fleet');
    delete p.fleets.alpha.stages.specialist;
    r = resolveAgent(p, registry, a.name);
    assert.deepEqual(r[slot], base);
    assert.equal(r.source[slot], 'stage');
    noErrors(p);
  });
  for (const level of ['agent', 'fleet']) {
    test(`whole tuple: ${level} ${slot} without effort is an error`, () => {
      const p = policy();
      const tuple = slot === 'main' ? main(p, 'specialist') : copy(p.stages.specialist.relay);
      delete tuple.effort;
      setAt(p, level, 'specialist', { [slot]: tuple });
      hasError(p);
      assert.equal(resolveAgent(p, registry, agent('specialist').name)[slot].effort, undefined);
    });
  }
}
test('precedence: main-only override preserves inherited relay and twin', () => {
  const p = policy();
  const a = agent('specialist');
  p.fleets.alpha.stages.specialist = { relay: { ...p.stages.specialist.relay, effort: 'medium' } };
  const inherited = resolveAgent(p, registry, a.name);
  p.agents[a.name] = { main: { ...main(p, 'specialist'), effort: 'high' } };
  const r = resolveAgent(p, registry, a.name);
  assert.deepEqual(r.relay, inherited.relay);
  assert.deepEqual(r.twin, inherited.twin);
  assert.deepEqual(r.source, { main: 'agent', relay: 'fleet', twin: 'stage' });
  noErrors(p);
});
test('precedence: fleet override reaches only its own fleet and stage', () => {
  const p = policy();
  p.fleets.alpha.stages.specialist = { main: { ...main(p, 'specialist'), effort: 'low' } };
  for (const a of registry.agents) {
    const r = resolveAgent(p, registry, a.name);
    const affected = a.fleet === 'alpha' && a.stage === 'specialist';
    assert.deepEqual(r.main, affected ? p.fleets.alpha.stages.specialist.main : main(p, a.stage));
    assert.equal(r.source.main, affected ? 'fleet' : 'stage');
  }
  noErrors(p);
});
test('provider change: Codex to Claude drops relay and twin', () => {
  const p = policy();
  const a = agent('specialist');
  p.agents[a.name] = { main: main(p, 'reporter'), ack: ['thinking-on-claude'], reason: 'Quota fallback' };
  const r = resolveAgent(p, registry, a.name);
  assert.equal(r.main.provider, 'claude');
  assert.equal(r.relay, null);
  assert.equal(r.twin, null);
  noErrors(p);
});
for (const missing of ['relay', 'twin', 'both']) {
  test(`provider change: Claude to Codex without ${missing} is an error`, () => {
    const p = policy();
    const a = agent('reporter');
    const o = { main: main(p, 'specialist'), ack: ['codex-composer'], reason: 'Controlled experiment' };
    if (missing === 'relay') o.twin = copy(p.stages.specialist.claude_fallback);
    if (missing === 'twin') o.relay = copy(p.stages.specialist.relay);
    p.agents[a.name] = o;
    hasError(p);
  });
}
test('precedence: agent Codex main retains stage support through a Claude fleet main', () => {
  const p = policy();
  const a = agent('specialist');
  p.fleets.alpha.stages.specialist = {
    main: main(p, 'reporter'), ack: ['thinking-on-claude'], reason: 'Fleet fallback',
  };
  p.agents[a.name] = { main: main(p, 'specialist') };
  const r = resolveAgent(p, registry, a.name);
  assert.deepEqual(r.relay, support(p.stages.specialist.relay));
  assert.deepEqual(r.twin, support(p.stages.specialist.claude_fallback));
  assert.deepEqual(r.source, { main: 'agent', relay: 'stage', twin: 'stage' });
  noErrors(p);
});

// Hard blocks.
for (const provider of ['gemini', 'kling', 'unknown']) {
  for (const level of ['stage', 'fleet', 'agent']) {
    test(`blocks: ${provider} provider at ${level}`, () => {
      const p = policy();
      setAt(p, level, 'specialist', { main: { ...main(p, 'specialist'), provider } });
      hasError(p);
    });
  }
}
for (const level of ['stage', 'fleet', 'agent']) {
  for (const [label, stage, change] of [
    ['bad Claude effort', 'reporter', { effort: 'ultra' }],
    ['unknown Claude model', 'reporter', { model: 'claude-not-a-model' }],
    ['unknown Codex model', 'specialist', { model: 'gpt-not-a-model' }],
    ['bad Codex effort', 'specialist', { effort: 'ultra' }],
  ]) {
    test(`blocks: ${label} at ${level}`, () => {
      const p = policy();
      setAt(p, level, stage, { main: { ...main(p, stage), ...change } });
      const rule = label.includes('model') ? 'unknown-model'
        : stage === 'reporter' ? 'claude-effort' : 'codex-effort';
      hasError(p, registry, (e) => e.rule === rule);
    });
  }
}
test('blocks: Codex effort must occur in the model table', () => {
  const p = policy();
  p.providers.codex.models['gpt-6-astra'] = ['low', 'medium', 'high'];
  hasError(p);
});
test('blocks: Codex effort must also occur in bridge efforts', () => {
  const p = policy();
  p.providers.codex.efforts = ['low', 'medium', 'high'];
  hasError(p);
});
test('v2 permits Astra max when both model and bridge allow it', () => {
  const p = policy();
  p.stages.specialist.effort = 'max';
  noErrors(p);
});
for (const model of Object.keys(live.providers.codex.models)) {
  test(`v1 effort fallback: max on ${model}`, () => {
    const p = policy();
    p.version = 1;
    delete p.providers.codex.models;
    p.stages.specialist.model = model;
    p.stages.specialist.effort = 'max';
    p.stages.specialist.ack = ['codex-not-astra'];
    p.stages.specialist.reason = 'Legacy model experiment';
    if (model.startsWith('gpt-5.6-')) noErrors(p);
    else hasError(p, registry, (e) => /effort/i.test(e.message));
  });
}
for (const version of [0, 4, '2', null]) {
  test(`blocks: unsupported version ${JSON.stringify(version)}`, () => {
    const p = policy(); p.version = version; hasError(p);
  });
}
test('blocks: unknown agent override', () => {
  const p = policy(); p.agents['missing-agent'] = { main: main(p, 'reporter') }; hasError(p);
});
test('blocks: resolving an unknown agent throws', () => {
  assert.throws(() => resolveAgent(policy(), registry, 'missing-agent'), /unknown agent/i);
});
test('blocks: unknown fleet with an agent override', () => {
  const p = policy(); const r = copy(registry);
  r.agents[0].fleet = 'missing-fleet';
  p.agents[r.agents[0].name] = { main: main(p, 'strategist') };
  hasError(p, r);
});
test('blocks: a fleet override cannot rescue a registry fleet absent from policy.fleets', () => {
  const p = policy();
  delete p.fleets.alpha;
  p.fleets.beta.stages.specialist = { main: main(p, 'specialist') };
  hasError(p);
});
test('blocks: unknown stage in fleet override', () => {
  const p = policy(); p.fleets.alpha.stages.missing = { main: main(p, 'reporter') }; hasError(p);
});
test('blocks: unknown hierarchy stage default', () => {
  const p = policy(); p.stages.missing = copy(p.stages.reporter); hasError(p);
});
test('blocks: unknown registry stage', () => {
  const r = copy(registry); r.agents[0].stage = 'missing'; hasError(policy(), r);
});
test('blocks: unknown cadence stage', () => {
  const p = policy(); p.cadences.weekly = 'missing'; hasError(p);
});
test('blocks: resolving an unknown stage throws', () => {
  assert.throws(() => resolveStage(policy(), 'missing'), /unknown stage/i);
});
for (const level of ['agent', 'fleet']) {
  test(`blocks: unknown ${level} override key`, () => {
    const p = policy(); setAt(p, level, 'specialist', { typo: true }); hasError(p);
  });
}
test('blocks: duplicate registry name', () => {
  const r = copy(registry); r.agents.push(copy(r.agents[0])); hasError(policy(), r);
});
test('blocks: registry agent needs fleet or platform', () => {
  const r = copy(registry); delete r.agents[0].fleet; delete r.agents[0].platform; hasError(policy(), r);
});
test('registry platform supplies fleet when explicit fleet is absent', () => {
  const p = policy(); const r = copy(registry); delete r.agents[0].fleet;
  assert.equal(resolveAgent(p, r, r.agents[0].name).fleet, registry.agents[0].fleet);
  noErrors(p, r);
});
for (const level of ['stage', 'fleet', 'agent']) {
  test(`blocks: orchestrator on Codex is not ackable at ${level}`, () => {
    const p = policy(); const r = copy(registry);
    setAt(p, level, 'orchestrator', {
      main: main(p, 'specialist'), relay: copy(p.stages.specialist.relay),
      twin: copy(p.stages.specialist.claude_fallback),
      ack: ['orchestrator-not-claude'], reason: 'Attempted exception',
    }, r);
    const result = hasError(p, r, (e) => e.rule === 'orchestrator-not-claude');
    assert.ok(!result.warnings.some((w) => w.rule === 'orchestrator-not-claude'));
  });
}

// Doctrine and acknowledgment provenance.
const departures = [
  ['codex-verifier', 'verifier', 'specialist'],
  ['codex-composer', 'reporter', 'specialist'],
  ['codex-composer', 'executor', 'specialist'],
  ['verifier-not-max', 'verifier', 'reporter'],
  ['thinking-on-claude', 'strategist', 'reporter'],
  ['thinking-on-claude', 'specialist', 'reporter'],
  ['thinking-on-claude', 'triage', 'reporter'],
  ['codex-not-astra', 'specialist', 'specialist', { model: 'gpt-5.6-sol' }],
  ['haiku-on-stage', 'reporter', 'smoke'],
];
for (const [rule, stage, template, changes = {}] of departures) {
  for (const level of ['stage', 'fleet', 'agent']) {
    for (const mode of ['no ack', 'empty reason', 'whitespace reason', 'ack and reason']) {
      test(`doctrine: ${rule}/${stage} at ${level}: ${mode}`, () => {
        const p = policy(); const r = copy(registry);
        const entry = { main: { ...main(p, template), ...changes } };
        if (entry.main.provider === 'codex') {
          entry.relay = copy(p.stages.specialist.relay);
          entry.twin = copy(p.stages.specialist.claude_fallback);
        }
        if (mode !== 'no ack') entry.ack = [rule];
        entry.reason = mode === 'empty reason' ? '' : mode === 'whitespace reason' ? ' \t\n ' : 'Approved routing experiment';
        const where = setAt(p, level, stage, entry, r);
        // Keep host routing valid so these cases isolate doctrine acknowledgment.
        if (['reporter', 'executor'].includes(stage) && entry.main.provider === 'codex' && level !== 'agent') {
          p.stages[stage].session_fallback = 'orchestrator';
          for (const s of Object.values(p.stages)) {
            if (s.session_fallback === stage) s.session_fallback = 'orchestrator';
          }
        }
        const result = validate(p, r);
        if (mode === 'ack and reason') {
          assert.deepEqual(result.errors, []);
          assert.ok(result.warnings.length > 0);
          for (const w of result.warnings) {
            assert.equal(w.rule, rule);
            assert.equal(w.level, where);
            assert.equal(w.reason, entry.reason);
          }
        } else {
          assert.ok(result.errors.some((e) => e.rule === rule && e.level === where), JSON.stringify(result));
          assert.ok(!result.warnings.some((w) => w.rule === rule));
        }
      });
    }
  }
}
test('doctrine: an agent main cannot borrow fleet acknowledgment and reason', () => {
  const p = policy(); const a = agent('specialist');
  p.fleets.alpha.stages.specialist = {
    main: main(p, 'reporter'), ack: ['thinking-on-claude'], reason: 'Fleet exception',
  };
  p.agents[a.name] = { main: main(p, 'reporter') };
  hasError(p, registry, (e) => e.rule === 'thinking-on-claude' && e.level === `agents.${a.name}`);
});
test('doctrine: relay and twin changes do not change main acknowledgment provenance', () => {
  const p = policy(); const a = agent('specialist');
  p.fleets.alpha.stages.specialist = {
    main: { ...main(p, 'specialist'), model: 'gpt-5.6-sol' },
    ack: ['codex-not-astra'], reason: 'Fleet main exception',
  };
  p.agents[a.name] = { relay: copy(p.stages.smoke), reason: 'Agent relay change' };
  const result = noErrors(p);
  const w = result.warnings.find((x) => x.where === a.name && x.rule === 'codex-not-astra');
  assert.ok(w);
  assert.equal(w.level, 'fleets.alpha.stages.specialist');
  assert.equal(w.reason, 'Fleet main exception');
});
test('doctrine: Haiku in support slots raises no main-slot doctrine warning', () => {
  const p = policy(); const a = agent('specialist');
  p.agents[a.name] = { relay: main(p, 'smoke'), twin: main(p, 'smoke') };
  assert.deepEqual(noErrors(p).warnings, []);
});

// Session routing.
for (const cadence of Object.keys(live.cadences)) {
  test(`session: ${cadence} resolves to Claude in every fleet`, () => {
    const p = policy();
    for (const fleet of Object.keys(p.fleets)) {
      const actual = resolveSession(p, cadence, fleet);
      const stage = p.cadences[cadence];
      const expectedStage = p.stages[stage].provider === 'codex' ? p.stages[stage].session_fallback : stage;
      assert.equal(actual.stage, stage);
      assert.equal(actual.sessionStage, expectedStage);
      assert.equal(actual.fleet, fleet);
      assert.equal(actual.cadence, cadence);
      assert.equal(resolveStage(p, expectedStage, fleet).main.provider, 'claude');
      for (const key of ['model', 'alias', 'effort']) assert.equal(actual[key], p.stages[expectedStage][key]);
    }
  });
}
test('session: unknown cadence defaults to executor', () => {
  const result = resolveSession(policy(), 'unlisted');
  assert.equal(result.stage, 'executor');
  assert.equal(result.sessionStage, 'executor');
});
test('session: Codex host honors the explicit fallback and its fleet override', () => {
  const p = policy(); p.stages.specialist.session_fallback = 'reporter';
  p.fleets.beta.stages.reporter = { main: { ...main(p, 'reporter'), effort: 'medium' } };
  const result = resolveSession(p, 'research', 'beta');
  assert.equal(result.sessionStage, 'reporter');
  assert.equal(result.effort, 'medium');
  assert.equal(result.source, 'fleet');
  assert.equal(resolveSession(p, 'research', 'alpha').effort, p.stages.reporter.effort);
  noErrors(p);
});
for (const fallback of [undefined, 'missing-stage', 'strategist']) {
  test(`session: invalid fallback ${String(fallback)} throws and blocks validation`, () => {
    const p = policy();
    if (fallback === undefined) delete p.stages.specialist.session_fallback;
    else p.stages.specialist.session_fallback = fallback;
    assert.throws(() => resolveSession(p, 'research'), /host session/i);
    hasError(p, registry, (e) => e.rule === 'host-session-not-claude');
  });
}
test('session: fleet fallback made Codex cannot host even with doctrine ack', () => {
  const p = policy();
  p.fleets.beta.stages.executor = {
    main: main(p, 'specialist'), relay: copy(p.stages.specialist.relay),
    twin: copy(p.stages.specialist.claude_fallback), ack: ['codex-composer'], reason: 'Composer experiment',
  };
  assert.throws(() => resolveSession(p, 'research', 'beta'), /must be Claude/i);
  hasError(p, registry, (e) => e.rule === 'host-session-not-claude');
});

// Explicit paths keep CLI tests entirely in this folder.
const cwd = fileURLToPath(new URL('.', import.meta.url));
function cli(command, policyPath = fileURLToPath(new URL('fixtures/model-policy.json', import.meta.url))) {
  // File-backed stdio also works in environments where child-process pipes fail.
  const dir = mkdtempSync(join(tmpdir(), 'resolver-cli-'));
  const stdout = openSync(`${dir}/stdout`, 'w');
  const stderr = openSync(`${dir}/stderr`, 'w');
  try {
    const result = spawnSync(process.execPath,
      [fileURLToPath(new URL('../lib/resolve-policy.mjs', import.meta.url)), command,
        '--policy', policyPath, '--registry', fileURLToPath(new URL('fixtures/registry.json', import.meta.url))],
      { cwd, stdio: ['ignore', stdout, stderr] });
    return { ...result, stdout: readFileSync(`${dir}/stdout`, 'utf8'), stderr: readFileSync(`${dir}/stderr`, 'utf8') };
  } finally {
    closeSync(stdout);
    closeSync(stderr);
    rmSync(dir, { recursive: true, force: true });
  }
}
test('CLI: validate live policy exits 0 with JSON', () => {
  const result = cli('validate');
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { errors: [], warnings: [] });
});
test('CLI: validate broken policy exits 1 with JSON', () => {
  const dir = mkdtempSync(join(tmpdir(), 'resolver-test-'));
  try {
    const path = `${dir}/broken-policy.json`;
    const p = policy(); p.version = 99;
    writeFileSync(path, JSON.stringify(p));
    const result = cli('validate', path);
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.ok(JSON.parse(result.stdout).errors.length > 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('CLI: version prints the resolver version', () => {
  const result = cli('version');
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${RESOLVER_VERSION}\n`);
});

// ---- Alias must match the model, and audit() checks that built defs implement their routing.
import { audit, resolveAll } from '../lib/resolve-policy.mjs';

test('alias-mismatch: a Claude alias naming another family is refused in every slot', () => {
  const cases = [
    ['main', (p) => { p.agents['alpha-verifier'] = { main: { provider: 'claude', model: 'claude-opus-5', alias: 'haiku', effort: 'max' }, reason: 't' }; }],
    ['relay', (p) => { p.agents['alpha-correctness'] = { relay: { model: 'claude-sonnet-5', alias: 'opus', effort: 'low' }, reason: 't' }; }],
    ['twin', (p) => { p.agents['alpha-correctness'] = { twin: { model: 'claude-opus-5', alias: 'sonnet', effort: 'xhigh' }, reason: 't' }; }],
  ];
  for (const [slot, edit] of cases) {
    const p = policy(); edit(p);
    const { errors } = validate(p, registry);
    assert.ok(errors.some((e) => e.rule === 'alias-mismatch' && e.where.endsWith(slot)), `${slot}: ${JSON.stringify(errors)}`);
  }
});

// A correct generation, synthesized from the routing the way a definition builder writes it.
function synth(p) {
  const files = new Map();
  const fmx = (name, model, effort, tools) => `---\nname: ${name}\ndescription: x\ntools: ${tools}\nmodel: ${model}\neffort: ${effort}\n---\nbody\n`;
  for (const r of resolveAll(p, registry)) {
    if (r.main.provider === 'codex') {
      files.set(`${r.agent}.md`, fmx(r.agent, r.relay.alias, r.relay.effort, 'mcp__codex__codex_run, mcp__codex__codex_result') + `   model: "${r.main.model}"\n   effort: "${r.main.effort}"\n`);
      files.set(`${r.agent}.codex.md`, 'role');
      files.set(`${r.agent}-claude.md`, fmx(`${r.agent}-claude`, r.twin.alias, r.twin.effort, 'Read'));
    } else if (r.main.provider === 'gemini') {
      files.set(`${r.agent}.md`, fmx(r.agent, r.relay.alias, r.relay.effort, 'mcp__fleet-engines__gemini_run, mcp__fleet-engines__gemini_result') + `   model: "${r.main.model}"\n   thinking: "${r.main.effort}"\n`);
      files.set(`${r.agent}.gemini.md`, 'role');
      files.set(`${r.agent}-claude.md`, fmx(`${r.agent}-claude`, r.twin.alias, r.twin.effort, 'Read'));
    } else files.set(`${r.agent}.md`, fmx(r.agent, r.main.alias, r.main.effort, 'Read'));
  }
  return files;
}

test('audit: a generation that implements its routing passes', () => {
  assert.deepEqual(audit(policy(), registry, synth(policy())), []);
});

test('audit: each kind of drift is caught', () => {
  const p = policy();
  const drift = [
    ['missing def', (f) => f.delete('alpha-verifier.md'), /alpha-verifier: no def/],
    ['wrong name', (f) => f.set('alpha-triage.md', f.get('alpha-triage.md').replace('name: alpha-triage', 'name: alpha-reporter')), /names itself alpha-reporter/],
    ['native effort', (f) => f.set('alpha-verifier.md', f.get('alpha-verifier.md').replace('effort: max', 'effort: low')), /alpha-verifier: def runs/],
    ['relay codex effort', (f) => f.set('alpha-correctness.md', f.get('alpha-correctness.md').replace('effort: "xhigh"', 'effort: "low"')), /does not call Codex/],
    ['relay model', (f) => f.set('alpha-correctness.md', f.get('alpha-correctness.md').replace('model: sonnet', 'model: opus')), /relay runs opus/],
    ['missing role file', (f) => f.delete('alpha-correctness.codex.md'), /role file missing/],
    ['twin effort', (f) => f.set('alpha-correctness-claude.md', f.get('alpha-correctness-claude.md').replace('effort: xhigh', 'effort: low')), /twin is/],
    ['stale twin', (f) => f.set('alpha-verifier-claude.md', 'x'), /stale twin/],
    ['native where relay routed', (f) => f.set('alpha-correctness.md', f.get('alpha-correctness.md').replace(/tools: .*/, 'tools: Read')), /not a relay/],
  ];
  for (const [label, edit, re] of drift) {
    const files = synth(p); edit(files);
    const errors = audit(p, registry, files);
    assert.ok(errors.some((e) => re.test(e)), `${label}: ${JSON.stringify(errors)}`);
  }
});

test('audit: a routing change without a rebuild is caught', () => {
  const built = synth(policy());
  const p = policy();
  p.agents['alpha-verifier'] = { main: { provider: 'claude', model: 'claude-opus-5', effort: 'high' }, ack: ['verifier-not-max'], reason: 'test' };
  assert.ok(audit(p, registry, built).some((e) => /alpha-verifier: def runs opus\/max, routing says opus\/high/.test(e)));
});

// ---- The audit validates the policy with the
// current rules, and checks which role file each relay names.
test('audit: an older generation with a wrong alias fails on the current rules', () => {
  const p = policy();
  p.agents['alpha-verifier'] = { main: { provider: 'claude', model: 'claude-opus-5', alias: 'haiku', effort: 'max' }, reason: 'old laxer build' };
  const errors = audit(p, registry, synth(p));
  assert.ok(errors.some((e) => e.startsWith('policy: [alias-mismatch]')), JSON.stringify(errors));
});

test('audit: relays must name their own generation\'s role file', () => {
  const p = policy();
  const G = '/f/agents/_generations/20260925-120000-abcdef12';
  const withRole = (dir, who = null) => {
    const files = synth(p);
    for (const [k, v] of files) if (k.endsWith('.md') && !k.endsWith('.codex.md') && !k.endsWith('-claude.md') && v.includes('mcp__codex__codex_run'))
      files.set(k, `${v}ROLE FILE: ${dir}/${who ?? k.replace(/\.md$/, '')}.codex.md\n`);
    return files;
  };
  assert.deepEqual(audit(p, registry, withRole(G), { roleDirs: [G] }), []);
  assert.ok(audit(p, registry, withRole('/f/agents/_generations/20260101-000000-00000000'), { roleDirs: [G] }).some((e) => /names role file .*20260101/.test(e)), 'foreign generation');
  assert.ok(audit(p, registry, withRole(G, 'alpha-security'), { roleDirs: [G] }).some((e) => /alpha-correctness: relay names role file .*alpha-security\.codex\.md/.test(e)), 'foreign agent');
  assert.ok(audit(p, registry, synth(p), { roleDirs: [G] }).some((e) => /names role file \(none\)/.test(e)), 'no ROLE FILE line');
  const legacy = withRole('/f/agents/_build');
  assert.ok(audit(p, registry, legacy, { roleDirs: [G] }).length > 0, 'a non-legacy generation may not name _build');
  assert.deepEqual(audit(p, registry, legacy, { roleDirs: [G, '/f/agents/_build'] }), [], 'a legacy generation may');
});

// ---- Gemini as a stage engine The frozen
// fixtures have no providers.gemini.models table, so Gemini exists only in
// policies that add one (withGemini); without it every Gemini tuple is unknown.
import { capabilities, doctrineFindings } from '../lib/resolve-policy.mjs';
const GEMINI_MODELS = { 'gemini-3.8-flash': ['low', 'medium', 'high'], 'gemini-3.5-flash-lite': ['low', 'medium', 'high'] };
const withGemini = () => { const p = policy(); p.providers.gemini = { ...(p.providers.gemini ?? {}), models: copy(GEMINI_MODELS) }; return p; };
const gem = (model = 'gemini-3.8-flash', effort = 'high') => ({ provider: 'gemini', model, alias: null, effort });
const onAgent = (p, name, entry) => { p.agents[name] = entry; return name; };

test('gemini: no models table, no Gemini (unknown model at every level)', () => {
  for (const level of ['stage', 'fleet', 'agent']) {
    const p = policy();
    setAt(p, level, 'specialist', { main: gem(), ack: ['thinking-on-gemini'], reason: 't' });
    hasError(p, registry, (e) => e.rule === 'unknown-model');
  }
});
test('gemini: capabilities list Gemini only from the table', () => {
  assert.deepEqual(capabilities(policy()).gemini.models, []);
  assert.deepEqual(capabilities(withGemini()).gemini.models.map((m) => m.id), ['gemini-3.8-flash', 'gemini-3.5-flash-lite']);
});
test('gemini: a specialist on Gemini with the ack and a reason validates, with a warning', () => {
  const p = withGemini();
  const name = agent('specialist').name;
  onAgent(p, name, { main: gem(), ack: ['thinking-on-gemini'], reason: 'test Gemini on this lens' });
  const { warnings } = noErrors(p);
  assert.ok(warnings.some((w) => w.rule === 'thinking-on-gemini' && w.where === name));
  const r = resolveAgent(p, registry, name);
  assert.equal(r.main.provider, 'gemini');
  assert.deepEqual(r.relay, support(p.stages.specialist.relay), 'relay comes from the stage default');
  assert.deepEqual(r.twin, support(p.stages.specialist.claude_fallback), 'twin comes from the stage default');
});
test('gemini: a thinking stage on Gemini without the ack is refused', () => {
  for (const stage of ['strategist', 'specialist', 'triage']) {
    const p = withGemini();
    setAt(p, 'agent', stage, { main: gem(), reason: 'no ack' });
    hasError(p, registry, (e) => e.rule === 'thinking-on-gemini');
  }
});
test('gemini: unknown model and bad thinking level are refused', () => {
  let p = withGemini();
  onAgent(p, agent('specialist').name, { main: gem('gemini-3.1-pro-preview'), ack: ['thinking-on-gemini'], reason: 't' });
  hasError(p, registry, (e) => e.rule === 'unknown-model');
  p = withGemini();
  onAgent(p, agent('specialist').name, { main: gem('gemini-3.8-flash', 'xhigh'), ack: ['thinking-on-gemini'], reason: 't' });
  hasError(p, registry, (e) => e.rule === 'gemini-effort');
});
test('gemini: verifier and reporter are ackable departures, like Codex there', () => {
  for (const [stage, rule] of [['verifier', 'gemini-verifier'], ['reporter', 'gemini-composer']]) {
    let p = withGemini();
    setAt(p, 'agent', stage, { main: gem(), relay: { model: 'claude-sonnet-5', alias: 'sonnet', effort: 'low' }, twin: { model: 'claude-opus-5', alias: 'opus', effort: 'max' }, reason: 'no ack' });
    hasError(p, registry, (e) => e.rule === rule);
    p = withGemini();
    const where = setAt(p, 'agent', stage, { main: gem(), relay: { model: 'claude-sonnet-5', alias: 'sonnet', effort: 'low' }, twin: { model: 'claude-opus-5', alias: 'opus', effort: 'max' }, ack: [rule], reason: 'the operator tried it' });
    const { warnings } = noErrors(p);
    assert.ok(warnings.some((w) => w.rule === rule), `${stage}: ${where}`);
  }
});
test('gemini: never the executor or the orchestrator, ack or not', () => {
  let p = withGemini();
  setAt(p, 'agent', 'executor', { main: gem(), relay: { model: 'claude-sonnet-5', alias: 'sonnet', effort: 'low' }, twin: { model: 'claude-opus-5', alias: 'opus', effort: 'high' }, ack: ['codex-composer', 'gemini-executor'], reason: 't' });
  hasError(p, registry, (e) => e.rule === 'gemini-executor');
  p = withGemini();
  setAt(p, 'stage', 'orchestrator', { main: gem(), relay: { model: 'claude-sonnet-5', alias: 'sonnet', effort: 'low' }, twin: { model: 'claude-opus-5', alias: 'opus', effort: 'high' }, ack: ['orchestrator-not-claude'], reason: 't' });
  hasError(p, registry, (e) => e.rule === 'orchestrator-not-claude');
});
test('gemini: a Gemini stage needs a Claude relay and twin', () => {
  let p = withGemini();
  p.stages.verifier = { ...p.stages.verifier, provider: 'gemini', model: 'gemini-3.8-flash', alias: null, effort: 'high', ack: ['gemini-verifier'], reason: 't' };
  delete p.stages.verifier.relay; delete p.stages.verifier.claude_fallback;
  hasError(p, registry, (e) => e.rule === 'gemini-needs-relay');
  hasError(p, registry, (e) => e.rule === 'gemini-needs-twin');
  p = withGemini();
  onAgent(p, agent('specialist').name, { main: gem(), relay: gem(), ack: ['thinking-on-gemini'], reason: 't' });
  hasError(p, registry, (e) => e.rule === 'relay-not-claude');
});
test('media: a provider without a model table is unavailable', () => {
  for (const provider of ['kling', 'veo', 'nano-banana']) {
    const p = withGemini();
    onAgent(p, agent('specialist').name, { main: { provider, model: 'x', alias: null, effort: 'high' }, reason: 't' });
    hasError(p, registry, (e) => e.rule === 'unknown-model');
  }
});
test('gemini: doctrine findings name the Gemini departure and its ack', () => {
  const p = withGemini();
  const name = agent('specialist').name;
  onAgent(p, name, { main: gem(), ack: ['thinking-on-gemini'], reason: 'r' });
  const f = doctrineFindings(p, registry).find((x) => x.where === name && x.rule === 'thinking-on-gemini');
  assert.ok(f && f.acked && f.level === `agents.${name}`);
});
test('gemini: a host session never runs on Gemini (falls back like Codex)', () => {
  const p = withGemini();
  p.stages.specialist = { ...p.stages.specialist, provider: 'gemini', model: 'gemini-3.8-flash', alias: null, effort: 'high', ack: ['thinking-on-gemini'], reason: 't' };
  const s = resolveSession(p, 'research', 'alpha');
  assert.equal(s.main?.provider ?? s.provider ?? 'claude', 'claude');
});
test('audit: a Gemini relay generation passes, and Gemini drift is caught', () => {
  const p = withGemini();
  const name = agent('specialist').name;
  onAgent(p, name, { main: gem(), ack: ['thinking-on-gemini'], reason: 'r' });
  assert.deepEqual(audit(p, registry, synth(p)), []);
  const cases = [
    ['codex relay for a Gemini agent', (f) => f.set(`${name}.md`, f.get(`${name}.md`).replace('mcp__fleet-engines__gemini_run, mcp__fleet-engines__gemini_result', 'mcp__codex__codex_run, mcp__codex__codex_result')), /relays to Codex/],
    ['thinking level drift', (f) => f.set(`${name}.md`, f.get(`${name}.md`).replace('thinking: "high"', 'thinking: "low"')), /does not call Gemini/],
    ['role file missing', (f) => f.delete(`${name}.gemini.md`), /role file missing/],
    ['twin missing', (f) => f.delete(`${name}-claude.md`), /twin missing/],
  ];
  for (const [label, edit, re] of cases) {
    const files = synth(p); edit(files);
    assert.ok(audit(p, registry, files).some((e) => re.test(e)), label);
  }
  const G = '/f/agents/_generations/20260926-000000-00000000';
  const files = synth(p);
  files.set(`${name}.md`, files.get(`${name}.md`) + `ROLE FILE: ${G}/${name}.gemini.md\n`);
  const roleErrs = audit(p, registry, files, { roleDirs: [G] }).filter((e) => e.startsWith(`${name}:`));
  assert.deepEqual(roleErrs, [], 'a Gemini relay names its own generation\'s .gemini.md role file');
});

// Fleet metadata and optional media never change older routes.
const mediaPolicy = () => read('media-policy.json');
const mediaRegistry = read('media-registry.json');
test('v4: standard defaults and explicit pipeline fleet metadata', () => {
  assert.equal(RESOLVER_VERSION, 4);
  assert.deepEqual(fleetKind(policy(), 'alpha'), { kind: 'standard', overlay: 'standard', contract: 'agents/_common.md' });
  // Beta names no contract, so it has one only where the file itself exists.
  const common = existsSync(new URL('../agents/_common.md', import.meta.url));
  assert.deepEqual(fleetKind(policy(), 'beta'), { kind: 'standard', overlay: 'standard', ...(common ? { contract: 'agents/_common.md' } : {}) });
  assert.deepEqual(fleetKind(mediaPolicy(), 'content'), { kind: 'pipeline', overlay: 'none', contract: 'agents/_common-pipeline.md' });
  const p = policy(); p.version = 3;
  noErrors(p);
});
for (const [field, value, rule] of [
  ['surprise', true, 'fleet-key'], ['kind', 'other', 'fleet-kind'], ['kind', null, 'fleet-kind'],
  ['overlay', null, 'fleet-overlay'], ['overlay', '../standard', 'fleet-overlay'], ['overlay', '', 'fleet-overlay'],
  ['contract', 'agents/_common.md', 'fleet-contract'],
]) test(`fleet: rejects ${field} ${JSON.stringify(value)}`, () => {
  const p = mediaPolicy(); p.fleets.content[field] = value;
  hasError(p, mediaRegistry, (e) => e.rule === rule);
});
for (const field of ['overlay', 'contract']) test(`fleet: pipeline requires ${field}`, () => {
  const p = mediaPolicy(); delete p.fleets.content[field];
  hasError(p, mediaRegistry, (e) => e.rule === `fleet-${field}`);
});
for (const field of ['overlay', 'contract']) test(`fleet: standard cannot replace ${field}`, () => {
  const p = policy(); p.fleets.alpha[field] = 'none';
  hasError(p, registry, (e) => e.rule === `fleet-${field}`);
});
for (const id of ['x', '-bad', 'UPPER', 'a'.repeat(32)]) test(`fleet: refuses id ${id}`, () => {
  const p = policy(); p.fleets[id] = { stages: {} };
  hasError(p, registry, (e) => e.rule === 'fleet-key');
});
test('fleet: CLI exposes the normalized map', () => {
  const r = cli('fleets');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), Object.fromEntries(Object.keys(live.fleets).map((f) => [f, fleetKind(live, f)])));
});
test('media: optional stage and model tables drive capabilities', () => {
  const p = mediaPolicy();
  assert.ok(capabilities(p).stages.includes('media'));
  assert.ok(!capabilities(policy()).stages.includes('media'));
  assert.deepEqual(capabilities(policy()).media, []);
  assert.deepEqual(capabilities(p).media.map(({ id, kind }) => [id, kind]), [['nano-banana', 'image'], ['veo', 'video'], ['kling', 'video']]);
  for (const provider of capabilities(p).media) for (const model of provider.models) {
    assert.deepEqual(model.levels, mediaLevels(p, provider.id, model.id));
  }
  delete p.providers.veo.models;
  assert.ok(!capabilities(p).media.some((m) => m.id === 'veo'));
  delete p.stages.media;
  hasError(p, mediaRegistry, (e) => e.rule === 'unknown-stage');
  noErrors(p, registry);
});
for (const [provider, model, quality] of [
  ['nano-banana', 'gemini-3.1-flash-image', '0.5K'], ['nano-banana', 'gemini-3-pro-image', '4K'],
  ['nano-banana', 'gemini-3.1-flash-lite-image', '1K'], ['kling', 'kling-3.0-turbo', '720p'],
  ['kling', 'kling-3.0', '1080p'], ['veo', 'veo-3.1-generate-preview', '1080p'],
  ['veo', 'veo-3.1-lite-generate-preview', '720p'], ['veo', 'veo-3.1-fast-generate-preview', '1080p'],
]) test(`media: ${provider} ${model} ${quality} resolves and audits as an operator`, () => {
  const p = mediaPolicy(); Object.assign(p.stages.media, { provider, model, effort: quality });
  const r = { agents: [copy(mediaRegistry.agents.find((a) => a.stage === 'media'))] };
  assert.deepEqual(noErrors(p, r).warnings, []);
  const route = resolveAgent(p, r, r.agents[0].name);
  assert.equal(route.twin, null);
  assert.equal(route.relay.model, 'claude-sonnet-5');
  assert.deepEqual(doctrineFindings(p, r).filter((f) => f.where === route.agent), []);
  const tools = provider === 'nano-banana' ? 'Read, mcp__fleet-engines__media_image' : 'Read, mcp__fleet-engines__media_video, mcp__fleet-engines__media_result';
  const body = `---\nname: ${route.agent}\nmodel: claude-sonnet-5\neffort: medium\ntools: ${tools}\n---\n### MEDIA OPERATOR (binding)\nMEDIA ENGINE: ${provider} ${model} ${quality}\n`;
  const files = new Map([[`${route.agent}.md`, body]]);
  assert.deepEqual(audit(p, r, files), []);
  for (const [label, wrong] of [
    ['name', body.replace(`name: ${route.agent}`, 'name: wrong')],
    ['model', body.replace('model: claude-sonnet-5', 'model: sonnet')],
    ['effort', body.replace('effort: medium', 'effort: high')],
    ['tools', body.replace(`tools: ${tools}`, `tools: ${tools}, Write`)],
    ['engine', body.replace(`MEDIA ENGINE: ${provider}`, 'MEDIA ENGINE: wrong')],
    ['duplicate', body + `MEDIA ENGINE: ${provider} ${model} ${quality}\n`],
    ['missing', body.replace(/^MEDIA ENGINE:.*\n/m, '')],
  ]) assert.ok(audit(p, r, new Map([[`${route.agent}.md`, wrong]])).length, label);
  for (const suffix of ['-claude.md', '.codex.md', '.gemini.md', '.other.md']) {
    assert.ok(audit(p, r, new Map([...files, [route.agent + suffix, 'stale']])).length, suffix);
  }
});
for (const [label, change, rule] of [
  ['text main', (p) => Object.assign(p.stages.media, main(p, 'verifier')), 'media-stage-engine'],
  ['wrong stage', (p) => Object.assign(p.stages.specialist, p.stages.media), 'media-engine-stage'],
  ['operator absent', (p) => delete p.stages.media.relay, 'media-needs-operator'],
  ['stage twin', (p) => p.stages.media.claude_fallback = p.stages.media.relay, 'media-no-twin'],
  ['fleet twin', (p) => p.fleets.content.stages.media = { twin: support(p.stages.media.relay) }, 'media-no-twin'],
  ['agent twin', (p) => p.agents['content-stills'] = { twin: support(p.stages.media.relay) }, 'media-no-twin'],
  ['operator provider', (p) => p.stages.media.relay.provider = 'codex', 'relay-not-claude'],
  ['cadence', (p) => p.cadences.images = 'media', 'media-cadence'],
  ['model', (p) => p.stages.media.model = 'unknown', 'unknown-model'],
  ['quality', (p) => p.stages.media.effort = 'high', 'media-quality'],
  ['missing table', (p) => delete p.providers['nano-banana'].models, 'unknown-model'],
]) test(`media: ${label} is structural even with acknowledgements`, () => {
  const p = mediaPolicy(); change(p);
  p.stages.media.ack = [rule]; p.stages.media.reason = 'cannot override structure';
  hasError(p, mediaRegistry, (e) => e.rule === rule);
  assert.ok(structuralFindings(p, mediaRegistry).some((e) => e.rule === rule));
});
test('media: agent main and operator override inherit independently', () => {
  const p = mediaPolicy();
  p.fleets.content.stages.media = { main: { provider: 'veo', model: 'veo-3.1-generate-preview', effort: '720p' } };
  p.agents['content-stills'] = { main: { provider: 'kling', model: 'kling-3.0', effort: '1080p' }, relay: { provider: 'claude', model: 'claude-opus-5', effort: 'high' } };
  noErrors(p, mediaRegistry);
  const r = resolveAgent(p, mediaRegistry, 'content-stills');
  assert.equal(r.main.provider, 'kling'); assert.equal(r.relay.model, 'claude-opus-5'); assert.equal(r.twin, null);
});

// These are read-only compatibility gates on the local fleet policy, not build inputs.
const LIVE_FLEET = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
test('live: policy and registry still validate unchanged', () => {
  noErrors(JSON.parse(readFileSync(`${LIVE_FLEET}/model-policy.json`, 'utf8')), JSON.parse(readFileSync(`${LIVE_FLEET}/agents/registry.json`, 'utf8')));
});
if (existsSync(`${LIVE_FLEET}/agents/_generations`)) {
  for (const entry of readdirSync(`${LIVE_FLEET}/agents/_generations`, { withFileTypes: true })) {
    const gen = `${LIVE_FLEET}/agents/_generations/${entry.name}`;
    if (!entry.isDirectory() || entry.name.startsWith('legacy-') || !existsSync(`${gen}/inputs`)) continue;
    test(`live: generation ${entry.name} audits with v4`, () => {
      const p = JSON.parse(readFileSync(`${gen}/inputs/model-policy.json`, 'utf8'));
      const r = JSON.parse(readFileSync(`${gen}/inputs/registry.json`, 'utf8'));
      const m = JSON.parse(readFileSync(`${gen}/manifest.json`, 'utf8'));
      const files = new Map(readdirSync(gen).filter((f) => f.endsWith('.md')).map((f) => [f, readFileSync(`${gen}/${f}`, 'utf8')]));
      assert.deepEqual(audit(p, r, files, { roleDirs: [realpathSync(gen)], exactIds: m.modelIds === 'exact' }), []);
    });
  }
}

// ---- The policy and registry this repository ships, through the command line
// as other tools call it (no --policy, no --registry).
const shipped = JSON.parse(readFileSync(`${LIVE_FLEET}/model-policy.json`, 'utf8'));
const shippedRegistry = JSON.parse(readFileSync(`${LIVE_FLEET}/agents/registry.json`, 'utf8'));
const shippedCli = (args, script = `${LIVE_FLEET}/lib/resolve-policy.mjs`) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
const PUBLISHED = ['orchestrator', 'strategist', 'specialist', 'retrieval', 'verifier', 'triage', 'reporter', 'executor', 'smoke'];

test('shipped: exactly the documented stages, no errors and no departures', () => {
  assert.deepEqual(Object.keys(shipped.stages).sort(), [...PUBLISHED].sort());
  const r = shippedCli(['validate']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { errors: [], warnings: [] });
});
for (const stage of PUBLISHED) test(`shipped: stage ${stage} resolves from the command line`, () => {
  const r = shippedCli(['stage', stage]);
  assert.equal(r.status, 0, r.stderr);
  const got = JSON.parse(r.stdout);
  assert.equal(got.stage, stage);
  assert.deepEqual(got.main, main(shipped, stage));
  const codex = ['strategist', 'specialist', 'triage'].includes(stage);
  assert.equal(got.main.provider, codex ? 'codex' : 'claude');
  for (const slot of ['relay', 'twin']) assert.equal(got[slot]?.provider ?? null, codex ? 'claude' : null);
});
test('shipped: the executor has the shape Switchboard reads', () => {
  const { main: m } = JSON.parse(shippedCli(['stage', 'executor']).stdout);
  assert.equal(m.provider, 'claude');
  assert.ok(['opus', 'sonnet', 'haiku', 'fable'].includes(m.alias));
  assert.ok(['low', 'medium', 'high', 'xhigh', 'max'].includes(m.effort));
});
test('shipped: every cadence, agent and mechanical tier resolves', () => {
  for (const [args, names] of [['session', Object.keys(shipped.cadences)], ['agent', shippedRegistry.agents.map((a) => a.name)], ['mechanical', Object.keys(shipped.mechanical)]]) {
    assert.ok(names.length, args);
    for (const name of names) { const r = shippedCli([args, name]); assert.equal(r.status, 0, `${args} ${name}: ${r.stderr}`); }
  }
  const table = shippedCli(['table']);
  assert.equal(table.status, 0, table.stderr);
  for (const stage of PUBLISHED) assert.ok(table.stdout.includes(`| ${stage} |`), stage);
});
test('session: a policy with no fleets still has its run hosts checked', () => {
  const p = policy(); p.fleets = {};
  noErrors(p, { agents: [] });
  delete p.stages.specialist.session_fallback;
  hasError(p, { agents: [] }, (e) => e.rule === 'host-session-not-claude');
});
test('CLI: the three chat jobs Switchboard asks for, in the JSON it reads', () => {
  const want = { chat_router: ['chat_router', 'low'], chat_progress: ['extractor', 'medium'], chat_filer: ['chat_filer', 'low'] };
  for (const [job, [tier, effort]] of Object.entries(want)) {
    const r = shippedCli(['mechanical', job]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { job, tier, model: 'claude-sonnet-5-6', alias: 'sonnet', effort, shadow: null });
  }
  assert.equal(shippedCli(['mechanical', 'nope']).status, 1);
});

test('validate: a mechanical tier needs a known model, its own alias and a real effort; no effort is the default', () => {
  const rules = (tier) => validate({ ...shipped, mechanical: { ...shipped.mechanical, chat_router: tier } }, shippedRegistry).errors.map((e) => `${e.rule} ${e.where}`);
  const ok = { model: 'claude-sonnet-5-6', alias: 'sonnet', effort: 'low' };
  for (const tier of [ok, { model: ok.model }, { ...ok, effort: null }]) assert.deepEqual(rules(tier), []);
  assert.deepEqual(rules({ ...ok, alias: 'haiku' }), ['alias-mismatch mechanical.chat_router']);
  assert.deepEqual(rules({ ...ok, model: 'nope' }), ['unknown-model mechanical.chat_router']);
  assert.deepEqual(rules({ ...ok, effort: 'huge' }), ['claude-effort mechanical.chat_router']);
  assert.deepEqual(rules({ alias: 'sonnet' }), ['tuple-incomplete mechanical.chat_router']);
});

test('a mechanical shadow needs a known model, an effort it takes and a real end; a bad one gives no route', () => {
  const dir = mkdtempSync(join(tmpdir(), 'resolver-shadow-'));
  try {
    const file = join(dir, 'policy.json'), ok = { model: 'claude-haiku-4-5', effort: 'low', until: '2999-01-31T12:00:00Z' };
    const cli = (shadow, ...args) => { const p = copy(shipped); p.mechanical.chat_router.shadow = shadow; writeFileSync(file, JSON.stringify(p)); return shippedCli([...args, '--policy', file]); };
    for (const s of [ok, { ...ok, effort: null }, { model: ok.model }, { ...ok, until: null }, { ...ok, until: '2026-02-28' }, { ...ok, until: '2026-10-07T12:00:00-04:00' }, { model: 'gpt-6-astra', effort: 'xhigh', until: ok.until }, null]) {
      const v = cli(s, 'validate'); assert.equal(v.status, 0, `${JSON.stringify(s)}: ${v.stdout}`);
    }
    assert.deepEqual(JSON.parse(cli(ok, 'mechanical', 'chat_router').stdout).shadow, { ...ok, until: '2999-01-31T12:00:00.000Z' });
    const bad = {
      'unknown-model': [{ ...ok, model: 'nope' }, { ...ok, model: 'toString' }, { ...ok, model: 7 }, { effort: 'low', until: ok.until }],
      'shadow-effort': [{ ...ok, effort: 'huge' }, { ...ok, effort: '' }, { model: 'gpt-5.5', effort: 'max', until: ok.until }],
      'shadow-until': ['not-a-date', '', '2026', '2026-02-31T00:00:00Z', '2026-13-01', '2026-01-31T25:00:00Z', 1767225600000, true].map((until) => ({ ...ok, until })),
      'shadow-shape': ['claude-haiku-4-5', [], true],
    };
    for (const [rule, list] of Object.entries(bad)) for (const s of list) {
      const what = JSON.stringify(s), v = cli(s, 'validate'), r = cli(s, 'mechanical', 'chat_router');
      assert.equal(v.status, 1, what);
      assert.deepEqual(JSON.parse(v.stdout).errors.map((e) => [e.rule, e.where]), [[rule, 'mechanical.chat_router.shadow']], what);
      assert.notEqual(r.status, 0, what); assert.equal(r.stdout, '', what); assert.match(r.stderr, new RegExp(`\\[${rule}\\]`), what);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a model named like something every object has is unknown, and gives no route', () => {
  const dir = mkdtempSync(join(tmpdir(), 'resolver-inherited-'));
  try {
    const file = join(dir, 'policy.json'), shadow = { effort: 'low', until: '2999-01-31T12:00:00Z' };
    const places = { // where the name goes, and what that place is called in an error
      'stages.executor.main': (p, model) => { p.stages.executor = { model, effort: 'high' }; },
      'stages.verifier.main': (p, model) => { p.stages.verifier = { model, alias: 'opus', effort: 'max' }; },
      'stages.specialist.main': (p, model) => { p.stages.specialist.model = model; }, // codex
      'stages.specialist.relay': (p, model) => { p.stages.specialist.relay = { model, effort: 'low' }; },
      'stages.triage.main': (p, model) => { p.providers.gemini = { models: { 'gemini-x': ['high'] } }; Object.assign(p.stages.triage, { provider: 'gemini', model }); },
      'fleets.core.stages.executor.main': (p, model) => { p.fleets.core.stages.executor = { main: { provider: 'claude', model, effort: 'high' } }; },
      'mechanical.chat_router': (p, model) => { p.mechanical.chat_router = { model, effort: 'low' }; },
      'mechanical.chat_router.shadow': (p, model) => { p.mechanical.chat_router.shadow = { ...shadow, model }; },
    };
    for (const model of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) for (const [where, put] of Object.entries(places)) {
      const p = copy(shipped); put(p, model); writeFileSync(file, JSON.stringify(p));
      const what = `${model} at ${where}`, v = shippedCli(['validate', '--policy', file]);
      assert.equal(v.status, 1, what);
      assert.ok(JSON.parse(v.stdout).errors.some((e) => e.rule === 'unknown-model' && e.where === where), `${what}: ${v.stdout}`);
      for (const args of [['stage', 'executor'], ['mechanical', 'chat_router'], ['table']]) {
        const r = shippedCli([...args, '--policy', file]);
        assert.notEqual(r.status, 0, `${what}: ${args}`); assert.equal(r.stdout, '', `${what}: ${args}`); assert.match(r.stderr, /\[unknown-model\]/, `${what}: ${args}`);
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stages, cadences, fleets, agents and tiers go by their own names only: what every object has is not one of them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'resolver-names-'));
  try {
    const file = join(dir, 'policy.json'), regFile = join(dir, 'registry.json');
    for (const name of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
      // Asked for by name: refused in words, with nothing on stdout.
      for (const [args, why] of [[['stage', name], /unknown stage/], [['agent', name], /unknown agent/], [['mechanical', name], /no mechanical tier/],
        ...[['stage', 'executor'], ['session', 'build'], ['all'], ['table'], ['table', '--agents']].map((c) => [[...c, '--fleet', name], /unknown fleet/])]) {
        const r = shippedCli(args);
        assert.notEqual(r.status, 0, `${args}`); assert.equal(r.stdout, '', `${args}`); assert.match(r.stderr, why, `${args}`); assert.doesNotMatch(r.stderr, /native code/, `${args}`);
      }
      assert.throws(() => resolveStage(shipped, name), /unknown stage/);
      assert.equal(resolveSession(shipped, name).stage, 'executor', 'an unknown cadence, like any other');
      assert.deepEqual(resolveStage(shipped, 'executor', name).main, resolveStage(shipped, 'executor').main);
      // Written in the policy or the registry: it does not validate, and gives no route.
      const agent = { ...shippedRegistry.agents[0], name: 'odd' };
      for (const [what, rule, where, change] of [
        ['a cadence\'s stage', 'unknown-stage', 'cadences.build', (p) => { p.cadences.build = name; }],
        ['a fleet\'s stage', 'unknown-stage', `fleets.core.stages.${name}`, (p) => { p.fleets.core.stages = JSON.parse(`{"${name}":{}}`); }],
        ['an override\'s agent', 'unknown-agent', `agents.${name}`, (p) => { p.agents = JSON.parse(`{"${name}":{}}`); }],
        ['a session fallback', 'host-session-not-claude', 'cadences.build', (p) => { p.cadences.build = 'strategist'; p.stages.strategist.session_fallback = name; }],
        ['an agent\'s stage', 'unknown-stage', 'registry odd', (p, r) => { r.agents.push({ ...agent, stage: name }); }],
        ['an agent\'s fleet', 'unknown-fleet', 'registry odd', (p, r) => { r.agents.push({ ...agent, fleet: name }); }],
      ]) {
        const p = copy(shipped), reg = copy(shippedRegistry); change(p, reg);
        writeFileSync(file, JSON.stringify(p)); writeFileSync(regFile, JSON.stringify(reg));
        const from = ['--policy', file, '--registry', regFile], v = shippedCli(['validate', ...from]);
        assert.equal(v.status, 1, `${what}: ${name}`);
        assert.ok(JSON.parse(v.stdout).errors.some((e) => e.rule === rule && e.where === where), `${what}: ${name}: ${v.stdout}`);
        for (const args of [['session', 'build'], ['stage', 'executor'], ['all']]) { const r = shippedCli([...args, ...from]); assert.notEqual(r.status, 0, `${what}: ${name}: ${args}`); assert.equal(r.stdout, '', `${what}: ${name}: ${args}`); }
      }
      // An agent may carry the name: it gets its stage's own route, not an override out of nowhere.
      const reg = { agents: [{ ...agent, name }] };
      assert.deepEqual(validate(shipped, reg).errors, []);
      assert.equal(resolveAgent(shipped, reg, name).source.main, 'stage');
    }
    const typo = shippedCli(['stage', 'executor', '--fleet', 'cora']);
    assert.notEqual(typo.status, 0); assert.match(typo.stderr, /unknown fleet: cora/);
    assert.equal(shippedCli(['stage', 'executor', '--fleet', 'core']).status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI: no route is printed from a policy that does not validate', () => {
  const dir = mkdtempSync(join(tmpdir(), 'resolver-invalid-'));
  try {
    const file = join(dir, 'policy.json');
    const routes = [['stage', 'executor'], ['stage', 'smoke'], ['agent', shippedRegistry.agents[0].name], ['all'], ['session', 'build'], ['table'], ['table', '--agents'], ['mechanical', 'locator'],
      ['mechanical', 'chat_router'], ['mechanical', 'chat_progress'], ['mechanical', 'chat_filer']];
    writeFileSync(file, JSON.stringify(shipped));
    for (const args of routes) {
      const r = shippedCli([...args, '--policy', file]);
      assert.equal(r.status, 0, `${args}: ${r.stderr}`);
      assert.ok(r.stdout.trim(), `${args}: a valid policy prints its route`);
    }
    const bad = copy(shipped); bad.stages.executor.alias = 'haiku'; // the model stays an Opus one
    writeFileSync(file, JSON.stringify(bad));
    for (const args of routes) {
      const r = shippedCli([...args, '--policy', file]);
      assert.notEqual(r.status, 0, `${args}`);
      assert.equal(r.stdout, '', `${args}`);
      assert.match(r.stderr, /\[alias-mismatch\] stages\.executor\.main: alias haiku does not match/);
    }
    // validate itself still reports in full, as JSON.
    const v = shippedCli(['validate', '--policy', file]);
    assert.equal(v.status, 1);
    assert.ok(JSON.parse(v.stdout).errors.some((e) => e.rule === 'alias-mismatch'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('CLI: works from a folder with a space and a # in its path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'resolver path #'));
  try {
    cpSync(`${LIVE_FLEET}/lib`, `${dir}/lib`, { recursive: true });
    cpSync(`${LIVE_FLEET}/model-policy.json`, `${dir}/model-policy.json`);
    cpSync(`${LIVE_FLEET}/agents/registry.json`, `${dir}/agents/registry.json`);
    const r = shippedCli(['stage', 'executor'], `${dir}/lib/resolve-policy.mjs`);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).main, main(shipped, 'executor'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
