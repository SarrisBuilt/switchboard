// The buttons under a question in a chat: which options a reply offers and when it is the open question
// (web/src/decision-options.ts), and the door they answer through (server/http.ts POST /api/sessions/<id>/answer).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { parseDecisionOptions, openDecision } from '../web/src/decision-options.ts';
import { Conversation, MetaAcc } from '../server/transcript.ts';
import { openQuestion, oneAtATime } from '../server/answer.ts';

const YES_NO = ['Shall I build it?', '', '**Recommend:** B, because it can wait.', '', '- **A. Yes, build the draft.** It takes `a minute`.', '- **B. No, skip it.** See [the plan](https://x.test).'].join('\n');

test('a Yes/No question: letters, labels, details and the recommended one', () => {
  assert.deepEqual(parseDecisionOptions(YES_NO), { recommend: 'B', options: [
    { letter: 'A', label: 'Yes, build the draft', detail: 'It takes a minute.' }, { letter: 'B', label: 'No, skip it', detail: 'See the plan.' }] });
});

test('no recommendation, or one for a letter that is not there, is null', () => {
  assert.equal(parseDecisionOptions('**A.** Keep it. Free.\n**B.** Drop it.')!.recommend, null);
  assert.equal(parseDecisionOptions(YES_NO.replace('** B,', '** C,'))!.recommend, null);
});

test('one option, code, a repeated letter and malformed lines make no question', () => {
  assert.equal(parseDecisionOptions('- **A. Only one.** x'), null);
  assert.equal(parseDecisionOptions('```\n- **A. One.**\n- **B. Two.**\n```'), null);
  assert.equal(parseDecisionOptions('- **A. One.**\n- **A. Again.**'), null);
  assert.equal(parseDecisionOptions('- A. One\n- **B Two**\n- **I. Nine.**\n- **C. Three.** x\ntext **D. Four.**'), null);
  assert.equal(parseDecisionOptions(''), null);
});

const opt = (letter: string, label: string, detail: string) => ({ letter, label, detail });
const FIXTURES: { what: string; text: string; recommend?: string | null; options: ReturnType<typeof opt>[] | null }[] = [
  { what: 'legacy "A." and "B)"', text: '**A. Keep it.** Costs nothing.\n**B)** Drop it. Saves time.', recommend: null,
    options: [opt('A', 'Keep it', 'Costs nothing.'), opt('B', 'Drop it', 'Saves time.')] },
  { what: 'a tag between the letter and the dot', recommend: 'A',
    text: 'How should this go out?\n\n- **A (recommend).** I draft a note to Sam; you send it.\n- **B.** You write it yourself.\n- **C.** Leave it. Nothing goes out.',
    options: [opt('A', 'I draft a note to Sam; you send it', ''), opt('B', 'You write it yourself', ''), opt('C', 'Leave it', 'Nothing goes out.')] },
  { what: 'a tag and a label in the bold part', text: '- **A. Wait.** x\n- **B (Recommended). Go now.** y', recommend: 'B', options: [opt('A', 'Wait', 'x'), opt('B', 'Go now', 'y')] },
  { what: '(Recommended) in the label', text: '- **A. Add free automatic rule scores (Recommended).** Runs nightly.\n- **B. Skip it.** Nothing changes.', recommend: 'A',
    options: [opt('A', 'Add free automatic rule scores (Recommended)', 'Runs nightly.'), opt('B', 'Skip it', 'Nothing changes.')] },
  { what: 'an explicit Recommend line wins over a marked option', text: '**Recommend:** B\n\n- **A. One (Recommended).** x\n- **B. Two.** y', recommend: 'B', options: [opt('A', 'One (Recommended)', 'x'), opt('B', 'Two', 'y')] },
  { what: 'two marked options and no Recommend line', text: '- **A. One (Recommended).** x\n- **B (recommended).** Two.', recommend: null, options: [opt('A', 'One (Recommended)', 'x'), opt('B', 'Two', '')] },
  { what: 'prose that recommends something, in the text or in a detail', text: 'I recommend checking this.\n- **A. One.** I recommend checking this first.\n- **B. Two.** y', recommend: null,
    options: [opt('A', 'One', 'I recommend checking this first.'), opt('B', 'Two', 'y')] },
  { what: 'a lowercase letter is no option', text: '- **a.** nope\n- **B. Two.** y\n- **C. Three.** z', recommend: null, options: [opt('B', 'Two', 'y'), opt('C', 'Three', 'z')] },
  { what: '"not recommended" marks nothing and stays in the label', text: '- **A.** Keep it.\n- **B (not recommended).** Delete.', recommend: null,
    options: [opt('A', 'Keep it', ''), opt('B', '(not recommended) Delete', '')] },
  { what: 'a recommendation with a condition marks nothing either', text: '- **A (recommended only after approval). Ship it.** x\n- **B. Wait.** y', recommend: null,
    options: [opt('A', '(recommended only after approval) Ship it', 'x'), opt('B', 'Wait', 'y')] },
  { what: 'a condition in the tag stays in the label', text: '- **A (requires downtime).** Deploy now. Ten minutes.\n- **B (recommend).** Deploy tonight.', recommend: 'B',
    options: [opt('A', '(requires downtime) Deploy now', 'Ten minutes.'), opt('B', 'Deploy tonight', '')] },
  { what: 'an explicit letter that is not on offer: no fallback to a marked one', text: '**Recommend:** C\n\n- **A (recommend).** One.\n- **B.** Two.', recommend: null, options: [opt('A', 'One', ''), opt('B', 'Two', '')] },
  ...['```\n**Recommend:** B\n```', '**Recommend:**\n```\nx\n```\nB is the old one.', 'Do not recommend B.', 'Do not Recommend B.', "I don't **Recommend** B.", 'Never Recommend: B', '**Not Recommended:** B'].map((s) => (
    { what: `no recommendation in ${JSON.stringify(s)}`, text: `${s}\n\n- **A (recommend).** One.\n- **B.** Two.`, recommend: 'A', options: [opt('A', 'One', ''), opt('B', 'Two', '')] })),
  { what: 'a real Recommend line after a negated one', text: 'Do not Recommend A.\n**Recommend:** B\n- **A (recommend).** One.\n- **B.** Two.', recommend: 'B', options: [opt('A', 'One', ''), opt('B', 'Two', '')] },
  { what: 'only lowercase letters', text: '- **a.** nope\n- **b (recommend).** nope', options: null },
];

test('tagged options and an inline recommendation', () => {
  for (const f of FIXTURES) assert.deepEqual(parseDecisionOptions(f.text), f.options && { recommend: f.recommend, options: f.options }, f.what);
});

test('the open question in a chat is the one the server finds in its transcript, by the same id', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-open-')), file = path.join(dir, 't.jsonl');
  /** A chat of these entries, read both ways: by the page from its items, by the server from the file. */
  const read = (...entries: [who: 'user' | 'assistant', content: any, uuid?: string][]) => {
    const conv = new Conversation(() => undefined);
    let parentUuid: string | null = null;
    const lines = entries.map(([type, content, uuid = randomUUID()]) => { const e = { type, uuid, parentUuid, timestamp: '2026-12-26T12:00:00Z', message: { id: uuid, role: type, content } }; parentUuid = uuid; conv.consume(e); return JSON.stringify(e); });
    fs.writeFileSync(file, lines.join('\n') + '\n');
    const page = openDecision(conv.list), server = openQuestion(file);
    assert.deepEqual(page && { ref: page.ref, recommend: page.recommend, options: page.options }, server && { ref: server.ref, recommend: server.recommend, options: server.options });
    return page && [page.key, page.ref];
  };
  const say = (...texts: string[]) => texts.map((text) => ({ type: 'text', text }));
  const r1 = randomUUID(), r2 = randomUUID(), ask: ['assistant', any, string] = ['assistant', say(YES_NO), r1];
  assert.deepEqual(read(['user', 'go'], ask), [r1, r1], 'an item\'s key is its entry\'s id');
  assert.equal(read(ask, ['user', 'B']), null, 'answered');
  assert.deepEqual(read(['assistant', [{ type: 'thinking', thinking: 'hm' }, ...say(YES_NO)], r1]), [`${r1}:1`, r1], 'an entry of several blocks numbers its items');
  assert.deepEqual(read(['assistant', say('Go?\n- **A. Yes.** x', '- **B. No.** y'), r1]), [`${r1}:1`, r1], 'options split over two blocks are one question');
  assert.deepEqual(read(['assistant', say(YES_NO, 'Take your time.'), r1]), [`${r1}:1`, r1], 'the buttons go under its last text');
  assert.equal(read(['assistant', say('- **A. Yes.**'), r1], ['assistant', say('- **B. No.**'), r2]), null, 'but two entries are not');
  assert.deepEqual(read(ask, ['assistant', say('One more thing.')]), [r1, r1], 'a later line without options leaves it open');
  assert.deepEqual(read(ask, ['assistant', [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }]], ['user', [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }]], ['assistant', say('Waiting for your call.')]), [r1, r1]);
  assert.deepEqual(read(ask, ['assistant', say(YES_NO), r2]), [r2, r2], 'a newer question takes its place');
  assert.equal(read(ask, ['assistant', say(YES_NO), 'no-id']), null, 'also one that cannot be answered');
  assert.deepEqual(read(ask, ['user', 'B'], ['assistant', say('Done.')]), null);
  assert.equal(openDecision([]), null);
  fs.rmSync(dir, { recursive: true });
});

test('a queued message that is not the owner\'s (isMeta) leaves the question open on the page and on the server; their own words close it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-meta-')), file = path.join(dir, 't.jsonl');
  const ref = randomUUID(), at = '2026-12-26T12:00:00Z';
  const read = (attachment: object) => {
    const es = [
      { type: 'user', uuid: 'u', parentUuid: null, timestamp: at, message: { content: 'go' } },
      { type: 'assistant', uuid: ref, parentUuid: 'u', timestamp: at, message: { id: 'm', content: [{ type: 'text', text: YES_NO }] } },
      { type: 'attachment', uuid: 'q', parentUuid: ref, timestamp: at, attachment: { type: 'queued_command', commandMode: 'prompt', ...attachment } },
    ];
    const conv = new Conversation(() => undefined), acc = new MetaAcc();
    for (const e of es) { conv.consume(e); acc.consume(e); }
    fs.writeFileSync(file, es.map((e) => JSON.stringify(e)).join('\n'));
    return { page: openDecision(conv.list)?.ref, server: openQuestion(file)?.ref, last: conv.list.at(-1)!, prompts: acc.m.nPrompts };
  };
  const peer = read({ isMeta: true, origin: { kind: 'peer' }, prompt: '<agent-message from="x">Done.</agent-message>' });
  assert.deepEqual([peer.page, peer.server, peer.last.k, peer.last.note, peer.prompts], [ref, ref, 'note', 'peer', 1], 'from another session: a note, as when it comes by itself');
  const notice = read({ isMeta: true, prompt: '[Cross-session delivery notice] held' });
  assert.deepEqual([notice.page, notice.server, notice.last.key, notice.prompts], [ref, ref, ref, 1], 'a notice: not shown, as when it comes by itself');
  const own = read({ prompt: 'B' });
  assert.deepEqual([own.page, own.server, own.last.k, own.prompts], [undefined, undefined, 'user', 2]);
  fs.rmSync(dir, { recursive: true });
});

const PUB = 'chat.example.com';
test('POST /api/sessions/<id>/answer', async (t) => {
  const port = await new Promise<number>((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); }); });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-answer-'));
  // Set before the server modules load: they read the environment once.
  Object.assign(process.env, { SB_DATA: dir, SB_PORT: String(port), SB_CLAUDE_DIR: path.join(dir, 'claude'), SB_ROUTER_CMD: '', SB_PUBLIC_ORIGIN: `https://${PUB}`, SB_TAILNET_HOST: '' });
  const { startServer } = await import('../server/http.ts');
  const { Ownership } = await import('../server/ownership.ts');
  const { AmbiguousError } = await import('../server/engine.ts');
  const { authDb } = await import('../server/db.ts');
  const auth = await import('../server/auth.ts');
  const { config } = await import('../server/config.ts');
  const id = randomUUID(), file = path.join(dir, 'provider', `${id}.jsonl`), sent: string[] = [];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const say = (type: string, text: string, uuid: string = randomUUID()) => { fs.appendFileSync(file, JSON.stringify({ type, uuid, timestamp: '2026-12-26T12:00:00Z', message: { content: [{ type: 'text', text }] } }) + '\n'); return uuid; };
  const view = { id, title: 'Chat', status: 'idle', where: 'closed', lastAt: Date.now() };
  const catalog = Object.assign(new EventEmitter(), {
    list: () => [view], open() { return null; }, close() {}, conv: async () => null, view: (x: string) => (x === id ? view : null), ids: () => [id], snapshot: async () => null,
    transcriptPath: () => null, touch() {}, addDir() {}, cutFor: () => null, viewing: () => false,
  });
  /** What happens while the chat's process comes up, and after its last check. */
  let starting = async () => {}, written = () => {};
  const runtimes = new Map<string, any>();
  const engine = Object.assign(new EventEmitter(), { rate: null, runtimes, lastSlash: [], noteUser() {}, isSettled: () => true,
    send: async (_: string, m: any, __: unknown, check?: () => void) => { await starting(); check?.(); written(); sent.push(m.text); } });
  const gate = new Ownership({} as any, engine as any);
  let queued = 0;
  const own = { exclusive: (x: string, fn: () => Promise<unknown>) => { queued++; return gate.exclusive(x, fn); } };
  const server = startServer(catalog as any, engine as any, own as any);
  await new Promise<void>((done) => (server.listening ? done() : server.once('listening', () => done())));
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  type Who = { sid?: string; origin?: string; q?: string; cookie?: string };
  const tap = (body: object, { sid = id, origin, q = '', cookie }: Who = {}) => new Promise<[number, any]>((done, fail) => {
    const host = cookie ? PUB : `127.0.0.1:${port}`;
    const r = http.request({ port, host: '127.0.0.1', method: 'POST', path: `/api/sessions/${sid}/answer${q}`, headers: { Host: host, Origin: origin ?? (cookie ? `https://${PUB}` : `http://${host}`), 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) } },
      (res) => { let s = ''; res.on('data', (b) => { s += b; }); res.on('end', () => done([res.statusCode!, JSON.parse(s)])); });
    r.on('error', fail); r.end(JSON.stringify(body));
  });
  /** A signed-in phone, and its page's say on whether it is locked. */
  let n = 0;
  const phone = async () => {
    const hash = String(++n).repeat(64);
    authDb.addPairing(hash, Date.now() + 60_000);
    const cookie = `${config.cookieName}=${auth.storePairing(hash, { id: `phone${n}`, publicKey: new Uint8Array([1, 2, 3]), counter: 0 }, 'Phone', { ip: 'test', ua: 'test' })}`;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: `https://${PUB}`, headers: { host: PUB, cookie } });
    await new Promise((done, fail) => { ws.once('open', done); ws.once('error', fail); });
    t.after(() => ws.close());
    return { cookie, lock: (on: boolean) => command(ws, { t: 'lock', on }) };
  };
  const command = (ws: WebSocket, m: object) => new Promise<any>((done) => { const rid = Math.random(); ws.on('message', (d) => { const r = JSON.parse(String(d)); if (r.t === 'res' && r.rid === rid) done(r); }); ws.send(JSON.stringify({ ...m, rid })); });
  /** Holds the chat's gate until a tap waits at it, then `meanwhile`, then lets go; the tap's answer. */
  const whileWaiting = async (body: object, who: Who, meanwhile: () => unknown) => {
    let letGo = () => {};
    const held = gate.exclusive(id, () => new Promise<void>((r) => { letGo = r; })), was = queued;
    const got = tap(body, who);
    for (const end = Date.now() + 5000; queued === was;) { if (Date.now() > end) throw new Error('it never came to the gate'); await new Promise((r) => setTimeout(r, 5)); }
    await meanwhile(); letGo(); await held;
    return got;
  };
  const record = () => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'answers', 'sent.json'), 'utf8')); } catch { return {}; } };
  const A = (ref: string) => ({ ref, letter: 'A', uuid: randomUUID() });
  const ANSWERED = [409, { ok: false, alreadyAnswered: true, text: 'That question was already answered.' }];
  const nothing = async (what: string, go: () => Promise<void>) => t.test(what, async () => { const was = sent.length; await go(); assert.equal(sent.length, was, 'nothing was delivered'); });

  await nothing('refuses what is no answer, a page of another origin, a locked phone and a chat that is not there', async () => {
    const ref = say('assistant', YES_NO), uuid = randomUUID();
    for (const bad of [{ letter: 'A', uuid }, { ref: 'x', letter: 'A', uuid }, { ref, letter: 'I', uuid }, { ref, letter: ['A'], uuid }, { ref, letter: 'A' }]) assert.equal((await tap(bad))[0], 400);
    assert.equal((await tap(A(ref), { origin: 'http://evil.test' }))[0], 403);
    assert.equal((await tap(A(ref), { q: '?locked=1' }))[0], 403);
    assert.deepEqual(await tap({ ref, letter: 'C', uuid }), [400, { ok: false, text: 'C is not one of the options.' }]);
    assert.deepEqual(await tap(A(ref), { sid: randomUUID() }), [400, { ok: false, text: 'That chat is gone.' }]);
  });
  await t.test('sends one letter, once, whoever taps', async () => {
    const ref = say('assistant', YES_NO), body = A(ref);
    const [x, y] = await Promise.all([tap(body), tap({ ref, letter: 'B', uuid: randomUUID() })]);
    assert.deepEqual([x[0], y[0]].sort(), [200, 409]);
    assert.equal(sent.length, 1);
    const [letter, uuid] = x[0] === 200 ? ['A', body.uuid] : ['B', record()[`${id}:${ref}`].uuid];
    assert.deepEqual(await tap({ ref, letter, uuid }), [200, { ok: true, text: 'Already sent.' }]);
    assert.deepEqual(await tap({ ref, letter: letter === 'A' ? 'B' : 'A', uuid }), [409, { ok: false, alreadyAnswered: true, text: `That question was already answered with ${letter}.` }]);
    assert.equal(sent.length, 1);
  });
  await nothing('their typed reply arrives while it waits at the gate', async () => {
    const ref = say('assistant', YES_NO);
    assert.deepEqual(await whileWaiting(A(ref), {}, () => say('user', 'B, but later')), ANSWERED);
    assert.equal(record()[`${id}:${ref}`], undefined, 'and it is not on record as sent');
  });
  await nothing('a newer question arrives while it waits at the gate, or while the chat\'s process starts', async () => {
    assert.deepEqual(await whileWaiting(A(say('assistant', YES_NO)), {}, () => say('assistant', YES_NO)), ANSWERED);
    starting = async () => { say('assistant', YES_NO); };
    assert.deepEqual(await tap(A(say('assistant', YES_NO))), ANSWERED);
    starting = async () => {};
  });
  await nothing('a message just sent, not in the transcript yet: the chat is at work', async () => {
    const got = await whileWaiting(A(say('assistant', YES_NO)), {}, () => runtimes.set(id, { turn: null, inFlight: 0, userCids: new Set(['x']), conn: {}, pending: new Map(), bgTasks: [] }));
    runtimes.clear();
    assert.deepEqual(got, [400, { ok: false, text: 'That chat is working right now. Try again when it stops.' }]);
  });
  await nothing('the phone locks while it waits at the gate, or while the process starts; unlocked, the same tap goes', async () => {
    const p = await phone(), ref = say('assistant', YES_NO), body = A(ref);
    await p.lock(true); assert.equal((await tap(body, p))[0], 403);
    await p.lock(false);
    assert.deepEqual(await whileWaiting(body, p, () => p.lock(true)), [403, { ok: false, text: 'Unlock your phone to change that.' }]);
    await p.lock(false);
    starting = async () => { await p.lock(true); };
    assert.equal((await tap(body, p))[0], 403);
    starting = async () => {};
    assert.equal(record()[`${id}:${ref}`], undefined);
    await p.lock(false);
    assert.deepEqual(await tap(body, p), [200, { ok: true, text: 'Sent A to Chat.' }]);
    assert.equal(sent.pop(), 'A');
  });
  await nothing('the device is signed out while it waits at the gate, or while another answer goes out', async () => {
    const p = await phone(), q = await phone(), ref = say('assistant', YES_NO);
    await p.lock(false); await q.lock(false);
    assert.deepEqual(await whileWaiting(A(ref), p, () => auth.signOut(p.cookie)), [401, { ok: false, text: 'Sign in first' }]);
    let letGo = () => {}, holding = () => {};
    const has = new Promise<void>((r) => { holding = r; });
    const other = oneAtATime(id, () => new Promise<void>((r) => { letGo = r; holding(); }));
    await has;
    const got = tap(A(ref), q);
    await new Promise((r) => setTimeout(r, 100)); auth.signOut(q.cookie); letGo(); await other;
    assert.deepEqual(await got, [401, { ok: false, text: 'Sign in first' }]);
  });
  await t.test('one that may have arrived is never sent again', async () => {
    const ref = say('assistant', YES_NO), body = A(ref), was = sent.length;
    written = () => { assert.equal(record()[`${id}:${ref}`].uncertain, true, 'on record before it goes'); throw new AmbiguousError('Delivery not confirmed.'); };
    assert.deepEqual(await tap(body), [409, { ok: false, uncertain: true, text: 'Delivery not confirmed. Check the chat before answering again.' }]);
    written = () => {};
    const [code, r] = await tap(body);
    assert.deepEqual([code, r.ok, r.uncertain, sent.length], [409, false, true, was]);
  });
  await t.test('the socket\'s own send checks the question too, when it names one', async () => {
    const old = say('assistant', YES_NO), ref = say('assistant', YES_NO), was = sent.length;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: `http://127.0.0.1:${port}` });
    await new Promise((done) => ws.once('open', done));
    const go = (expectedRef?: unknown) => command(ws, { t: 'send', id, uuid: randomUUID(), text: 'A', expectedRef });
    const no = await go(old);
    assert.deepEqual([no.ok, no.alreadyAnswered, no.error, no.ambiguous], [false, true, 'That question was already answered.', false]);
    assert.equal((await go('x')).ok, false);
    assert.equal(sent.length, was);
    assert.equal((await go(ref)).ok, true);
    assert.equal((await go()).ok, true, 'a plain message names none');
    assert.equal(sent.length, was + 2);
    ws.close();
  });
});
