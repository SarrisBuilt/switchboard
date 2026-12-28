// What the workspace tool servers (scripts/google-mcp.mjs, scripts/asana-mcp.mjs) share: the stdio JSON-RPC loop
// (one JSON message per line, as boss-mcp.mjs), the secret scrubber every reply and error passes
// through, the one way they call the network, and argument checks.
import readline from 'node:readline';

/**
 * A scrubber for known secrets. add() registers a value with the forms a server may echo it in: URL-encoded (a form
 * body) and JSON-escaped (a quote, backslash or line break inside a JSON error body). Calling it replaces every
 * registered form with [REDACTED], longest first.
 */
export function makeRedactor() {
  const secrets = new Set();
  const redact = (s) => {
    let out = String(s ?? '');
    for (const x of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(x).join('[REDACTED]');
    return out;
  };
  redact.add = (v) => {
    if (typeof v !== 'string' || v.length < 8) return; // a short value would scrub ordinary words
    secrets.add(v);
    secrets.add(encodeURIComponent(v));
    const json = JSON.stringify(v).slice(1, -1);
    secrets.add(json);
    secrets.add(JSON.stringify(json).slice(1, -1)); // escaped twice: a JSON body quoted inside another
  };
  return redact;
}

/** Every string in a value (keys too) scrubbed, before it is turned into JSON, so the JSON stays whole and clean. */
export function redactValue(v, redact) {
  if (typeof v === 'string') return redact(v);
  if (Array.isArray(v)) return v.map((x) => redactValue(x, redact));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [redact(k), redactValue(x, redact)]));
  return v;
}

/** A refusal or a bad argument: its text goes back to the model as the tool's answer. */
export class ToolError extends Error {}

/**
 * One HTTP call with the fences every call here keeps: a 30 s limit and no redirects (a Bearer token never follows a
 * redirect anywhere). as: 'json' (default), 'text', 'bytes' or 'none'. A non-2xx answer throws with its status and a
 * scrubbed slice of its body.
 */
export async function request(fetchImpl, url, { method = 'GET', headers = {}, body, as = 'json', redact = String, label = '' } = {}) {
  let res;
  try {
    res = await fetchImpl(url, { method, headers, body, redirect: 'error', signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    throw new ToolError(redact(`${label || method} could not be reached: ${e?.message || e}`).slice(0, 500));
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    // Scrubbed before it is cut: a cut through a secret would leave its start unrecognised.
    const err = new ToolError(`${label || method} answered ${res.status}: ${redact(text).replace(/\s+/g, ' ').slice(0, 600)}`);
    err.status = res.status;
    throw err;
  }
  if (as === 'none') return null;
  if (as === 'text') return res.text();
  if (as === 'bytes') return Buffer.from(await res.arrayBuffer());
  const text = await res.text();
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw new ToolError(`${label || method} answered with something that is not JSON.`); }
}

/** Only a loopback http base may replace the real API hosts (tests point a server at a local fake). */
export function loopbackBase(v, name) {
  if (!v) return '';
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/.test(v)) throw new Error(`${name} must be http://127.0.0.1:<port>.`);
  return v;
}

// ---- argument checks: each throws a ToolError naming the argument ----

export function str(a, k, { required = false, max = 10_000, empty = false } = {}) {
  const v = a?.[k];
  if (v === undefined || v === null) { if (required) throw new ToolError(`${k} is required.`); return undefined; }
  if (typeof v !== 'string') throw new ToolError(`${k} must be a string.`);
  if (!empty && !v.trim()) { if (required) throw new ToolError(`${k} must not be empty.`); return undefined; }
  if (v.length > max) throw new ToolError(`${k} is longer than ${max} characters.`);
  return v;
}
export function int(a, k, def, min, max) {
  const v = a?.[k];
  if (v === undefined || v === null) return def;
  if (!Number.isInteger(v)) throw new ToolError(`${k} must be a whole number.`);
  return Math.min(max, Math.max(min, v));
}
export function bool(a, k, def) {
  const v = a?.[k];
  if (v === undefined || v === null) return def;
  if (typeof v !== 'boolean') throw new ToolError(`${k} must be true or false.`);
  return v;
}
export function oneOf(a, k, list, def) {
  const v = a?.[k];
  if (v === undefined || v === null) return def;
  if (!list.includes(v)) throw new ToolError(`${k} must be one of: ${list.join(', ')}.`);
  return v;
}
/** An id that goes into a URL path: letters, digits and a few marks only, at most maxLen characters. */
export function id(a, k, { required = true, re = /^[\w.@#:-]+$/, maxLen = 256 } = {}) {
  const v = str(a, k, { required, max: maxLen });
  if (v === undefined) return undefined;
  if (!re.test(v)) throw new ToolError(`${k} is not a valid id.`);
  return v;
}

/** Run fn over items with at most n at once, results in order. */
export async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  const lane = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, lane));
  return out;
}

/**
 * The stdio loop. call(name, args) returns a string or a value shown as JSON; a throw becomes an isError answer.
 * Everything sent back is scrubbed first, value by value. Nothing is cut afterwards: each tool bounds its own output,
 * and a write's undo data always arrives whole.
 */
export function serve({ name, version = '1.0.0', tools, call, redact = String, input = process.stdin, output = process.stdout }) {
  const send = (m) => output.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  const names = new Set(tools.map((t) => t.name));
  readline.createInterface({ input }).on('line', async (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (m?.id === undefined) return; // notifications (notifications/initialized) need no answer
    if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name, version } } });
    if (m.method === 'tools/list') return send({ id: m.id, result: { tools } });
    if (m.method === 'ping') return send({ id: m.id, result: {} });
    if (m.method === 'tools/call') {
      try {
        const tool = m.params?.name;
        if (!names.has(tool)) throw new ToolError(`No such tool: ${String(tool).slice(0, 60)}.`);
        const r = await call(tool, m.params?.arguments ?? {});
        const text = typeof r === 'string' ? redact(r) : JSON.stringify(redactValue(r, redact), null, 1);
        return send({ id: m.id, result: { content: [{ type: 'text', text }] } });
      } catch (e) {
        return send({ id: m.id, result: { content: [{ type: 'text', text: redact(e instanceof ToolError ? e.message : `Failed: ${e?.message || e}`).slice(0, 1500) }], isError: true } });
      }
    }
    send({ id: m.id, error: { code: -32601, message: 'Method not found' } });
  });
}
