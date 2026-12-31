// One shim per session started from Switchboard. It owns the claude process, so the
// daemon can restart (or crash) without killing a reply in progress. Each shim runs as
// its own transient systemd user unit (KillMode=process), or as a detached process where there
// is no systemd: either way, anything the session starts in the background outlives it, like
// it would in a terminal tab.
//
// Wire protocol on a unix socket in the 0700 run dir, one message per line:
//   shim -> daemon   H{hello}  E<seq> <raw claude stdout line>  A{ack}  X{exit}
//   daemon -> shim   {"t":"replay","after":n}  {"t":"in","cid","line","user","answers"}  {"t":"eof"}  {"t":"kill","sig"}
// A client gets live lines only after it asks for replay, so replay and live never interleave.
// The shim is the authority on three things a reconnecting daemon cannot rebuild from a
// partial ring: queued user messages (inFlight), whether a turn is running, and which of
// claude's questions (can_use_tool requests) are still waiting for an answer.
import { ProviderRunner } from '../server/provider.ts';
import net from 'node:net';
import fs from 'node:fs';

const cfgPath = process.argv[2];
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
fs.rmSync(cfgPath, { force: true }); // carries the login environment; not needed once read
const { id, sock, exitFile, cwd, bin, args, env } = cfg;
process.umask(0o077);

const RING_MAX = 4000;
const ring = [];
const live = new Set();
const seen = new Set(); // cids of everything but the owner's messages
const seenOrder = [];
let seq = 0;
let turn = false;
let bgTasks = []; // latest background task list claude reported
const pending = new Map(); // request_id -> raw control_request line
let exited = null;
let stderrTail = '';
const startedAt = Date.now();

const child = new ProviderRunner(cfg);
let inFlight = child.queue.length; // messages an earlier shim of this session took and had not started

const broadcast = (s) => { for (const c of live) c.write(s); };

child.on('line', (line) => {
    if (!line) return;
    seq += 1;
    ring.push([seq, line]);
    if (ring.length > RING_MAX) ring.shift();
    track(line);
    broadcast(`E${seq} ${line}\n`);
});
// Every turn (typed, slash command, or started by a finished background task) opens with
// system/init and closes with result. One result can answer several messages: claude folds a
// message that arrives mid-turn, or several waiting ones, into a single turn and lists them.
// A turn claude started by itself (autonomous) answers none.
function track(line) {
  if (!/"type":"(result|system|control_request|control_cancel_request)"/.test(line)) return;
  let e;
  try { e = JSON.parse(line); } catch { return; }
  if (e.type === 'result') {
    turn = false;
    const n = e.autonomous ? 0 : Array.isArray(e.user_message_uuids) && e.user_message_uuids.length ? e.user_message_uuids.length : 1;
    inFlight = Math.max(0, inFlight - n);
  }
  else if (e.type === 'system' && e.subtype === 'init') turn = true;
  else if (e.type === 'system' && e.subtype === 'background_tasks_changed') bgTasks = Array.isArray(e.tasks) ? e.tasks : [];
  else if (e.type === 'control_request' && e.request?.subtype === 'can_use_tool') pending.set(e.request_id, line);
  else if (e.type === 'control_cancel_request') pending.delete(e.request_id);
}

child.on('stderr', (d) => { stderrTail = (stderrTail + d).slice(-4000); });

function finish(code, signal, why) {
  if (exited) return;
  exited = { code, signal, at: Date.now(), stderr: stderrTail || why || '' };
  try { fs.writeFileSync(exitFile, JSON.stringify({ id, ...exited }), { mode: 0o600 }); } catch { /* run dir gone */ }
  // Free the path first (connections already open stay up long enough to hear the exit).
  try { fs.rmSync(sock, { force: true }); } catch { /* already gone */ }
  broadcast(`X${JSON.stringify(exited)}\n`);
  setTimeout(shutdown, 1500);
}
child.on('exit', (code, signal, why) => finish(code, signal, why));
child.on('error', (err) => finish(null, null, String(err)));

function shutdown() {
  server.close();
  process.exit(0);
}
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => { if (!exited) child.kill('SIGTERM'); setTimeout(() => process.exit(0), 3000).unref(); });
}

function handle(c, line) {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.t === 'replay') {
    for (const [s, l] of ring) if (s > (m.after || 0)) c.write(`E${s} ${l}\n`);
    live.add(c);
    if (exited) c.write(`X${JSON.stringify(exited)}\n`);
  } else if (m.t === 'in' && typeof m.line === 'string' && m.cid) {
    // An answer to a question that is no longer waiting (answered elsewhere, cancelled) is dropped.
    if (m.answers && !pending.has(m.answers)) {
      c.write(`A${JSON.stringify({ cid: m.cid, ok: false, gone: true, inFlight })}\n`);
      return;
    }
    // Same cid twice (a retry after a dropped connection) is acknowledged, never re-sent. For the owner's messages the
    // runner alone decides (provider.ts send): one stopped before it began may be sent again under the same id.
    if (!exited && (m.user || !seen.has(m.cid))) {
      if (m.answers) pending.delete(m.answers);
      if (!m.user) {
        seen.add(m.cid);
        seenOrder.push(m.cid);
        if (seenOrder.length > 2000) seen.delete(seenOrder.shift());
      }
      let added = true;
      try { added = child.send(m.line) !== false; } catch (e) {
        if (!m.user) seen.delete(m.cid);
        c.write(`A${JSON.stringify({ cid: m.cid, ok: false, inFlight })}\n`);
        return;
      }
      // Already taken (a retry): acknowledged, and counted once.
      if (m.user && added) inFlight += 1;
      c.write(`A${JSON.stringify({ cid: m.cid, ok: true, dup: !added, inFlight })}\n`);
    } else {
      c.write(`A${JSON.stringify({ cid: m.cid, ok: !exited, dup: !m.user && seen.has(m.cid), inFlight })}\n`);
    }
  } else if (m.t === 'eof') {
    void child.end();
  } else if (m.t === 'kill') {
    child.kill(m.sig === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM');
  }
}

fs.rmSync(sock, { force: true });
const server = net.createServer((c) => {
  c.setEncoding('utf8');
  c.on('error', () => live.delete(c));
  c.on('close', () => live.delete(c));
  c.write(`H${JSON.stringify({ id, pid: child.pid, shimPid: process.pid, providerFallback: true, shimVersion: 4, workerPolicy: cfg.workerPolicy ?? 0, locked: cfg.fallback.mode === 'locked' || !!cfg.gemini?.locked || !!cfg.codex?.locked, ...child.info(), startedAt, seq, minSeq: ring.length ? ring[0][0] : seq + 1, inFlight, turn, bgTasks, pending: [...pending.values()], exited })}\n`);
  let buf = '';
  c.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const l = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (l) handle(c, l);
    }
  });
});
server.listen(sock);
child.start();
