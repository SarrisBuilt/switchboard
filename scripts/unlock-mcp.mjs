#!/usr/bin/env node
// One tool for a chat that answers the locked phone: ask the owner for their voice passcode, so that what they asked for is
// done as soon as they have said it (server/http.ts request-unlock). It opens nothing by itself. Name it "phone" in the file
// SB_LOCKED_MCP points at, beside whatever else a locked phone may use:
//   { "mcpServers": { "phone": { "command": "node", "args": ["/absolute/path/to/scripts/unlock-mcp.mjs"] } } }
// The hub hands SB_LOCKED_URL, SB_LOCKED_SID and SB_LOCKED_TOKEN to a locked process only.
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

const TOOL = { name: 'request_unlock', description: 'When the owner asks for something that needs the full set of tools (files, commands, email, anything not offered here), call this. Switchboard asks them to say their passcode and carries out the request once the phone is unlocked.',
  inputSchema: { type: 'object', additionalProperties: false, properties: { reason: { type: 'string', maxLength: 160, description: 'What it is needed for, in a few words.' } }, required: ['reason'] } };
const NOT = 'Tell the owner to unlock the phone and ask again.';

/** Asks the hub, and says in one line what came of it. `off` calls it off. */
export async function askUnlock(why, { SB_LOCKED_URL: url, SB_LOCKED_SID: sid, SB_LOCKED_TOKEN: token } = process.env, off = new AbortController().signal) {
  const reason = typeof why === 'string' ? why.trim() : '';
  if (!reason || reason.length > 160 || /[\x00-\x1f\x7f]/.test(reason)) return { text: 'NOT ASKED: give a reason in one line of at most 160 characters.', isError: true };
  if (!url || !sid || !token) return { text: `NOT ASKED: this chat cannot ask for the passcode. ${NOT}`, isError: true };
  try {
    const r = await fetch(`${url}/api/locked/request-unlock`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sid, token, reason }), redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(5_000), off]) });
    const j = await r.json().catch(() => ({}));
    if (r.ok && typeof j.message === 'string') return { text: j.message };
    return { text: `NOT ASKED: ${j.error || `The hub answered ${r.status}.`} ${NOT}`, isError: true };
  } catch { return { text: `NOT ASKED: the hub did not answer. ${NOT}`, isError: true }; }
}

const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
const asking = new Map(); // by call: one called off must not land in the turn after it
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) readline.createInterface({ input: process.stdin }).on('line', async (raw) => {
  let m;
  try { m = JSON.parse(raw); } catch { return; }
  if (m?.method === 'notifications/cancelled') { asking.get(m.params?.requestId)?.abort(); return; }
  if (m?.id === undefined) return;
  if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'phone', version: '1.0.0' } } });
  if (m.method === 'tools/list') return send({ id: m.id, result: { tools: [TOOL] } });
  if (m.method === 'ping') return send({ id: m.id, result: {} });
  if (m.method !== 'tools/call') return send({ id: m.id, error: { code: -32601, message: 'Method not found' } });
  if (m.params?.name !== TOOL.name) return send({ id: m.id, result: { content: [{ type: 'text', text: 'No such tool.' }], isError: true } });
  const off = new AbortController();
  asking.set(m.id, off);
  const { text, isError } = await askUnlock(m.params.arguments?.reason, process.env, off.signal);
  asking.delete(m.id);
  if (!off.signal.aborted) send({ id: m.id, result: { content: [{ type: 'text', text }], ...(isError ? { isError } : {}) } });
});
