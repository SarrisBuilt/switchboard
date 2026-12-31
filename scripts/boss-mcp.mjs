#!/usr/bin/env node
// The boss tools of a chat Gemini runs: saved setups and their "when to use" notes, worker chats,
// and a heartbeat. A thin adapter over the hub's /api/crew route on loopback (server/http.ts crewCall), which does the
// checking: the chat id and token given to this process at launch prove which chat is calling, and the hub refuses a
// worker or a chat Claude runs. MCP over stdio, one JSON-RPC message per line. Given to Gemini-run chats only.

import readline from 'node:readline';

const MAX_TEXT = 60_000; // characters of one answer
const { SB_URL = '', SB_SESSION = '', SB_TOKEN = '' } = process.env;

const TOOLS = [
  { name: 'list_setups', description: 'The owner\'s saved setups (name, who runs it, model, effort and a "when to use" note) and the workers you can start. Read it before handing work off, and pick by the notes.',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'start_worker', description: 'Start a worker: a real chat the owner can open, talk to and stop. Only Claude can be a worker, and it writes code and nothing else: never start one for a review, which goes to codex_review or to the fresh read-only pass your rule sheet names. Its model comes from the hub\'s own settings. It has no MCP servers at all (no Codex, council or connectors) and only coding tools: files, search, web, subagents, plan mode, and Bash for building and testing; no Artifact, PushNotification, Cron, Workflow or Skill. Give the whole task: the worker knows nothing of this chat and cannot reach your tools, so put what it needs in the task. You get a note in this chat when it finishes its turn, so carry on or end your turn; never poll. At most 6 workers per chat.',
    inputSchema: { type: 'object', required: ['who', 'task'], properties: {
      who: { type: 'string', enum: ['claude'], description: 'claude = writes code.' },
      task: { type: 'string', description: 'The full brief: what to build or fix, the folder and files, what done looks like, what not to touch.' },
      title: { type: 'string', maxLength: 100, description: 'A short name for the worker chat.' },
      setup: { type: 'string', maxLength: 60, description: 'Optional: the name of one of the owner\'s Claude setups, for its extra instruction. The model still comes from the hub\'s own settings.' } } } },
  { name: 'message_worker', description: 'Send a follow-up to one of this chat\'s workers, in its own conversation. A note arrives here when it finishes that turn.',
    inputSchema: { type: 'object', required: ['id', 'text'], properties: { id: { type: 'string' }, text: { type: 'string' } } } },
  { name: 'list_workers', description: 'This chat\'s workers: status, background tasks, what each waits for, and its last reply (last_reply_truncated says if it was cut; transcript_path has all of it). settling: its turn ended, its finish note waits for background tasks. retrying: a temporary error, tried again by itself.',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'stop_worker', description: 'Stop a worker\'s current turn and its background tasks. Says which stop requests went through and which failed. The worker chat stays, ready for a new message.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } },
  { name: 'set_heartbeat', description: 'Only when the owner asks for it: a recurring nudge into this chat that keeps a long job moving. It always has an end. One per chat; setting it again replaces it. Clear it as soon as the work is finished.',
    inputSchema: { type: 'object', required: ['every_minutes', 'prompt', 'hours'], properties: {
      every_minutes: { type: 'integer', minimum: 5, maximum: 720 },
      prompt: { type: 'string', maxLength: 2000, description: 'What to do on each beat.' },
      hours: { type: 'number', exclusiveMinimum: 0, maximum: 12, description: 'How long it runs before it ends by itself.' } } } },
  { name: 'clear_heartbeat', description: 'End this chat\'s heartbeat.', inputSchema: { type: 'object', properties: {} } },
];

async function call(tool, args) {
  // The hub accepts a write only with its own origin and host (http.ts): the loopback address this process was given.
  const r = await fetch(`${SB_URL}/api/crew`, { method: 'POST', headers: { 'content-type': 'application/json', origin: SB_URL },
    body: JSON.stringify({ sid: SB_SESSION, token: SB_TOKEN, tool, args }), signal: AbortSignal.timeout(120_000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error(j.error || `The hub answered ${r.status}.`);
  return j.result;
}

const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');

readline.createInterface({ input: process.stdin }).on('line', (raw) => void handle(raw));
async function handle(raw) {
  let m;
  try { m = JSON.parse(raw); } catch { return; }
  if (m.id === undefined) return; // notifications need no answer
  if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'crew', version: '1.0.0' } } });
  if (m.method === 'tools/list') return send({ id: m.id, result: { tools: TOOLS } });
  if (m.method === 'tools/call') {
    try {
      if (!TOOLS.some((t) => t.name === m.params?.name)) throw new Error('No such tool.');
      const result = await call(m.params.name, m.params?.arguments ?? {});
      // The spacing goes first, and never a part of the answer: cut JSON cannot be read. The hub keeps list_workers under the limit without it.
      const text = [JSON.stringify(result, null, 1), JSON.stringify(result)].find((s) => s.length <= MAX_TEXT)
        ?? JSON.stringify({ truncated: true, error: `Tool output exceeded ${MAX_TEXT} characters.` });
      return send({ id: m.id, result: { content: [{ type: 'text', text }] } });
    } catch (e) {
      return send({ id: m.id, result: { content: [{ type: 'text', text: String(e.message || e).slice(0, 600) }], isError: true } });
    }
  }
  if (m.method === 'ping') return send({ id: m.id, result: {} });
  send({ id: m.id, error: { code: -32601, message: 'Method not found' } });
}
