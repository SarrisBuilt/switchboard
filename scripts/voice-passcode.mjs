#!/usr/bin/env node
// The spoken passcode for the locked phone (server/voice-passcode.ts), from the box itself. The phrase is read from stdin,
// never from the command line, where `ps` and the shell's history would show it. A running server notices within 10 s and
// locks again whatever the last passcode had open.
//   voice-passcode status | set [--ttl <minutes>] | clear
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';

const fail = (why) => { console.error(why); process.exit(1); };
const USAGE = 'usage: voice-passcode status | set [--ttl <minutes 1-60>] | clear   (set reads the phrase from stdin)';
// Understood before the database is opened. What is wrong is not repeated: it may be the phrase itself.
const [cmd, ...rest] = process.argv.slice(2);
if (!['status', 'set', 'clear'].includes(cmd) || !(rest.length === 0 || (cmd === 'set' && rest.length === 2 && rest[0] === '--ttl' && /^\d{1,2}$/.test(rest[1])))) fail(USAGE);
const { clearPasscode, setPasscode, status } = await import('../server/voice-passcode.ts');

/** The first line of stdin; typed in a terminal, it is not shown. */
async function phrase() {
  const tty = process.stdin.isTTY;
  if (tty) process.stderr.write('Passcode (not shown): ');
  const rl = createInterface({ input: process.stdin, output: new Writable({ write: (_c, _e, done) => done() }), terminal: !!tty });
  const line = await new Promise((done) => { rl.once('line', done); rl.once('close', () => done('')); });
  rl.close();
  if (tty) process.stderr.write('\n');
  return line;
}

try {
  if (cmd === 'set') await setPasscode(await phrase(), rest.length ? Number(rest[1]) : 10);
  if (cmd === 'clear') clearPasscode();
} catch (e) { fail(e.message); }
const s = status();
console.log(s.configured ? `Configured: unlocks for ${s.ttlMin} min.` : 'Not set.');
process.exit(0);
