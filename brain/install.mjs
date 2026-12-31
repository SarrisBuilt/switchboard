#!/usr/bin/env node
// Puts the starter brain to use, without touching what you have:
//   node install.mjs ["Your Name"]   backs up ~/.claude/CLAUDE.md, writes the filled-in rules beside it as
//                                    CLAUDE.switchboard-brain.md, and adds the engineering rules you do not have yet
//   node install.mjs --undo          removes the engineering rules the first one added, as long as you have not changed them
// What it added is on record in ~/.claude/switchboard-brain.added, one "<sha256>  <file name>" a line. It never follows a
// symlink: where one stands in for a folder or file it works on, it stops before it changes anything.
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, copyFileSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const RULES = ['lean-code.md', 'db-tables.md', 'concurrency-locks.md', 'ai-providers.md'];
const ROOT = import.meta.dirname;
const { O_RDONLY, O_CREAT, O_EXCL, O_WRONLY, O_NOFOLLOW, COPYFILE_EXCL } = constants;

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
/** What is at this path itself, a symlink not followed; null when nothing is. */
const at = (path) => lstatSync(path, { throwIfNoEntry: false }) ?? null;
const read = (path) => readFileSync(path, { flag: O_RDONLY | O_NOFOLLOW });
/** A file that must not be there yet, not even as a symlink. */
const create = (path, data, mode) => writeFileSync(path, data, { flag: O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, mode });
/** The whole file or none of it: written aside, then moved into place. */
function replace(path, data, mode) {
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try { create(tmp, data, mode); renameSync(tmp, path); } finally { rmSync(tmp, { force: true }); }
}

const places = (home) => {
  const dir = join(home, '.claude');
  return { dir, rules: join(dir, 'rules'), own: join(dir, 'CLAUDE.md'), out: join(dir, 'CLAUDE.switchboard-brain.md'), ledger: join(dir, 'switchboard-brain.added') };
};
/** Throws unless each path is nothing yet, or a real folder or file. */
function check(dirs, files) {
  for (const [paths, right, what] of [[dirs, 'isDirectory', 'a folder'], [files, 'isFile', 'a regular file']]) {
    for (const path of paths) {
      const s = at(path);
      if (s?.isSymbolicLink()) throw new Error(`${path} is a symlink. Nothing was changed: put ${what} there, or set up the rules by hand.`);
      if (s && !s[right]()) throw new Error(`${path} is not ${what}. Nothing was changed.`);
    }
  }
}
/** The record as file name -> sha256. A line that is not one of ours is no permission to touch anything. */
function recorded(ledger) {
  const m = new Map();
  if (at(ledger)) for (const line of read(ledger).toString('utf8').split('\n')) {
    const [, hash, file] = /^([0-9a-f]{64})  (.+)$/.exec(line) ?? [];
    if (RULES.includes(file)) m.set(file, hash);
  }
  return m;
}
const writeLedger = (path, entries) => replace(path, [...entries].map(([file, hash]) => `${hash}  ${file}\n`).join(''), 0o600);

/** `saveLedger` is a parameter so that a test can make it fail. */
export function install(home, name, say = () => {}, saveLedger = writeLedger) {
  if (/\s/.test(ROOT)) throw new Error(`Move Switchboard to a path with no spaces first: ${ROOT}`);
  if (ROOT.includes('#')) say('Warning: Claude Code will not load the constitution from a path with a # in it.');
  const p = places(home), target = (f) => join(p.rules, f);
  check([p.dir, p.rules], [p.own, p.out, p.ledger, ...RULES.map(target)]);
  const entries = recorded(p.ledger);
  // Functions, so that nothing in a path or a name is read as a replacement pattern.
  const text = readFileSync(join(ROOT, 'rules', 'CLAUDE.template.md'), 'utf8').replaceAll('<BRAIN_ROOT>', () => ROOT).replaceAll('<OPERATOR>', () => name || 'the operator');
  mkdirSync(p.rules, { recursive: true });

  // The rule files and their record go together: without a record nothing would know they are ours to remove.
  const made = [], notes = [];
  try {
    for (const f of RULES) {
      if (at(target(f))) { notes.push(`Kept ${target(f)}`); continue; }
      const data = readFileSync(join(ROOT, 'rules', f));
      try { create(target(f), data, 0o644); } catch (e) { if (e.code !== 'EEXIST') made.push(f); throw e; } // cut short, it may have left a part
      made.push(f);
      entries.set(f, sha256(data));
      notes.push(`Added ${target(f)}`);
    }
    if (made.length) saveLedger(p.ledger, entries);
  } catch (e) {
    for (const f of made) try { unlinkSync(target(f)); } catch (x) { if (x.code !== 'ENOENT') say(`Could not take back ${target(f)}: ${x.message}`); }
    throw new Error(`The rule files could not be added, so none were: ${e.message}`);
  }
  for (const n of notes) say(n);

  if (at(p.own)) {
    const backup = `${p.own}.bak-${new Date().toISOString().replace(/\D/g, '')}`;
    copyFileSync(p.own, backup, COPYFILE_EXCL);
    say(`Backed up ${p.own} to ${backup}`);
  }
  replace(p.out, text, 0o644);
  say(`Wrote ${p.out}`);
}

/**
 * Makes the written rules the ones in use, for somebody who has no CLAUDE.md. Taking the name and finding it free are one step, so a
 * file or link that turned up meanwhile is never replaced: that throws EEXIST, and both stay as they are. `link` is a parameter so
 * that a test can stand in for a disk without hard links.
 */
export function activate(home, link = linkSync) {
  const { own, out } = places(home);
  try { link(out, own); } catch (e) {
    if (!['EXDEV', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP'].includes(e.code)) throw e;
    const data = read(out), fd = openSync(own, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, data); } catch (x) { rmSync(own, { force: true }); throw x; } finally { closeSync(fd); } // cut short, it left a part: ours, since it was opened as new
  }
  unlinkSync(out);
}

export function undo(home, say = () => {}) {
  const p = places(home);
  check([p.dir, p.rules], [p.own, p.ledger]);
  const entries = recorded(p.ledger);
  if (!entries.size) say('No rule files on record: nothing removed.');
  for (const [f, hash] of entries) {
    const path = join(p.rules, f), s = at(path);
    if (!s) say(`Already gone: ${path}`);
    else if (!s.isFile()) say(`Kept ${path}: it was replaced by something that is not a regular file.`);
    else if (sha256(read(path)) !== hash) say(`Kept ${path}: it was changed since it was added.`);
    else { unlinkSync(path); say(`Removed ${path}`); }
  }
  rmSync(p.ledger, { force: true }); // what was kept is yours from here on
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  const [arg, ...rest] = process.argv.slice(2);
  try {
    if (rest.length || (arg?.startsWith('-') && arg !== '--undo')) throw new Error('usage: node install.mjs ["Your Name"] | --undo');
    if (arg === '--undo') undo(homedir(), console.log); else install(homedir(), arg, console.log);
  } catch (e) { console.error(e.message); process.exit(1); }
}
