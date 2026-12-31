#!/usr/bin/env node
// The only way a Codex review reads anything (server/isolated-runner.ts): two read-only tools over stdio, both held to the one
// folder named by REVIEW_ROOT. Codex's own shell is off in a review: its sandbox stops writing, not reading elsewhere.
//
// The folder may change while it is read, and a path looked at first and opened after can lead somewhere else by then. So the
// folder is held open, and every step from it is one name, opened inside the folder already open and never through a link. A link
// is read, and its target walked the same way from where it stands: it cannot get above the top either.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ToolError, int, serve, str } from './mcp-stdio.mjs';

const MAX_BYTES = 16 << 20, MAX_CHARS = 100_000, MAX_FILES = 2000, MAX_LINKS = 16, MAX_DEPTH = 64;
const SKIP = new Set(['.git', 'node_modules']);
// NONBLOCK: a pipe has no end to wait for.
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK, O_DIRECTORY } = fs.constants, FILE = O_RDONLY | O_NOFOLLOW | O_NONBLOCK, DIR = FILE | O_DIRECTORY;
/**
 * For the folders above the top: opened to go through, never to be read, so one that lets people pass and not look will do. Linux
 * calls that O_PATH and macOS O_SEARCH; Node names neither. With DIRECTORY and NOFOLLOW, both still refuse a link. DIR where there is no such thing.
 */
const PASS = (() => {
  const { platform, arch } = process, { O_PATH = 0o10000000, O_SEARCH = 0x40000000 } = fs.constants;
  // The number is the same on these; a few others have one of their own.
  const mode = platform === 'linux' && ['x64', 'ia32', 'arm', 'arm64', 'ppc64', 's390x', 'riscv64', 'loong64'].includes(arch) ? O_PATH : platform === 'darwin' ? O_SEARCH : 0;
  const flags = mode | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK;
  try { fs.closeSync(fs.openSync('/', flags)); return mode ? flags : DIR; } catch { return DIR; }
})();
/** Linux can name what is inside an open folder: /proc/self/fd/<n>/<name>. Elsewhere this process stands in the folder for as long as it takes (at). */
const ANCHORED = process.platform === 'linux' && fs.existsSync('/proc/self/fd');

// An open file or folder is { fd, path }. The path is what it is called; where there is no /proc it also leads back there.
// `o`, for all below: rootFd, the top held open by the caller (else it is opened for the one call); and for tests anchored, and
// onStep, told 'before' and 'after' each name is opened, with the name (onRootStep: the same for the names that lead to the top).
const anchored = (o) => o.anchored ?? ANCHORED;
const outside = () => new ToolError('That is outside the folder under review.');
/** What of the path `p` comes after `root`, or null when it is not in there: by its words alone. */
const below = (root, p) => (p === root ? '' : p.startsWith(root.endsWith('/') ? root : `${root}/`) ? p.slice(root.length) : null);
const names = (p) => p.split('/').filter((n) => n !== '' && n !== '.');

/** Runs `fn` with a path to `name` in an open folder that no change of names can turn elsewhere. */
function at(dir, name, o, fn) {
  if (anchored(o)) return fn(`/proc/self/fd/${dir.fd}/${name}`);
  // The working folder is a folder, not a path: once it is known to be the open one, it stays that one.
  const was = process.cwd();
  process.chdir(dir.path);
  try {
    const here = fs.statSync('.', { bigint: true }), open = fs.fstatSync(dir.fd, { bigint: true });
    if (here.dev !== open.dev || here.ino !== open.ino) throw outside();
    return fn(`./${name}`);
  } finally { process.chdir(was); }
}

/** One name inside an open folder, opened. A link is not followed: that fails, as openSync fails. */
function step(dir, name, flags, o) {
  if (!name || name === '.' || name === '..' || /[/\0]/.test(name) || (name.includes('\\') && !o.toTop)) throw new ToolError('A name with a backslash or a null character in it is refused. Put / between names.');
  o.onStep?.('before', name);
  const next = { fd: at(dir, name, o, (p) => fs.openSync(p, flags)), path: path.join(dir.path, name) };
  try { o.onStep?.('after', name); } catch (e) { fs.closeSync(next.fd); throw e; }
  return next;
}

/**
 * The top itself, opened: { fd, path }, for the caller to close. Its real path is walked from / one name at a time too: a folder above
 * it that has become a link since the path was asked for would lead to another top. Only the top itself has to be readable.
 */
export function openRoot(folder, o = {}) {
  const parts = names(fs.realpathSync(folder)), how = { ...o, onStep: o.onRootStep, toTop: true }; // toTop: these names are the disk's own, a backslash and all
  let cur = { fd: fs.openSync('/', parts.length ? PASS : DIR), path: '/' };
  try {
    for (const [i, name] of parts.entries()) { const next = step(cur, name, i < parts.length - 1 ? PASS : DIR, how); fs.closeSync(cur.fd); cur = next; }
    return cur;
  } catch (e) {
    fs.closeSync(cur.fd);
    if (e instanceof ToolError || e.code === 'ELOOP' || e.code === 'ENOTDIR') throw new ToolError('The folder under review could not be opened: it is not a folder, or the way to it changed.');
    throw e;
  }
}

/** Walks from `folder` to `asked` and hands what is there, open, to `use`, with the top. Everything it opened is closed again. */
function reach(folder, asked, flags, o, use) {
  if (asked.split(/[\\/]/).includes('..')) throw new ToolError('A path with .. is refused. Give the path from the top of the folder under review.');
  const open = [o.rootFd === undefined ? openRoot(folder, o) : { fd: o.rootFd, path: folder }]; // the folders from the top down to where it stands
  const root = open[0].path, up = () => fs.closeSync(open.pop().fd);
  try {
    // Refused before `asked` is looked for: what is out there is not told.
    const rest = below(root, path.resolve(root, asked));
    if (rest === null) throw outside();
    let todo = names(rest), links = 0;
    while (todo.length) {
      const dir = open.at(-1), name = todo.shift();
      if (name === '..') { // only a link's target has one
        if (open.length === 1) throw outside();
        up(); continue;
      }
      try { open.push(step(dir, name, todo.length ? DIR : flags, o)); continue; } catch (e) { if (e.code !== 'ELOOP' && e.code !== 'ENOTDIR') throw e; }
      let to = at(dir, name, o, (p) => (fs.lstatSync(p).isSymbolicLink() ? fs.readlinkSync(p) : null));
      if (to === null) throw new ToolError(todo.length ? `There is no ${asked} in the folder under review.` : `${asked} is not a folder.`);
      if (++links > MAX_LINKS) throw new ToolError(`${asked} goes through too many links.`);
      if (to.startsWith('/')) {
        to = below(root, to);
        if (to === null) throw outside();
        while (open.length > 1) up();
      }
      todo = [...names(to), ...todo];
    }
    return use(open.at(-1), open[0]);
  } catch (e) {
    if (e instanceof ToolError || !e?.code) throw e;
    throw new ToolError(e.code === 'ENOENT' ? `There is no ${asked} in the folder under review.` : `${asked} could not be opened.`);
  } finally {
    while (open.length > 1) up();
    if (o.rootFd === undefined) up();
  }
}

/** Every file below `subdir`, by its path from `root`: a folder's own files, then its folders. Links are not followed and not shown. */
export function listFiles(root, subdir = '.', o = {}) {
  const out = [];
  let more = false;
  reach(root, subdir, DIR, o, (start, top) => {
    const visit = (dir, depth) => {
      let entries;
      try { entries = at(dir, '', o, (p) => fs.readdirSync(p, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1)); } catch { return; /* not readable */ }
      const dirs = [];
      for (const e of entries) {
        if (SKIP.has(e.name) || e.isSymbolicLink()) continue;
        if (e.isDirectory()) dirs.push(e.name);
        else if (e.isFile()) {
          if (out.length >= MAX_FILES) { more = true; return; }
          out.push(path.relative(top.path, path.join(dir.path, e.name)));
        }
      }
      for (const name of dirs) {
        if (more || depth >= MAX_DEPTH) { more = true; return; }
        let next;
        // Gone, closed to us, or no folder any more: a link that took its place is not followed.
        try { next = step(dir, name, DIR, o); } catch (e) { if (e instanceof ToolError || ['ELOOP', 'ENOTDIR', 'EACCES', 'EPERM', 'ENOENT'].includes(e.code)) continue; throw e; }
        try { visit(next, depth + 1); } finally { fs.closeSync(next.fd); }
      }
    };
    visit(start, 0);
  });
  return `${out.join('\n') || '(no files)'}${more ? `\n[There is more than these ${out.length}. Name a subdir to see the rest.]` : ''}`;
}

/** A text file's lines, each with its number, from `start` to `end`, both counted in. */
export function readFile(root, asked, start = 1, end = Infinity, o = {}) {
  const raw = reach(root, asked, FILE, o, ({ fd }) => {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new ToolError(`${asked} is not a file.`);
    if (st.size > MAX_BYTES) throw new ToolError(`${asked} is over ${MAX_BYTES >> 20} MB.`);
    return fs.readFileSync(fd);
  });
  if (raw.subarray(0, 8000).includes(0)) throw new ToolError(`${asked} is not a text file.`);
  const lines = raw.toString('utf8').split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (end < start) throw new ToolError('end_line comes before start_line.');
  if (start > Math.max(1, lines.length)) throw new ToolError(`${asked} has ${lines.length} lines.`);
  let out = '', n = start;
  for (const last = Math.min(end, lines.length); n <= last; n++) {
    const line = `${n}\t${lines[n - 1]}\n`;
    if (out.length + line.length > MAX_CHARS) {
      if (out) return `${out}[Cut here: ${lines.length} lines in all. Go on with start_line ${n}.]`;
      return `${line.slice(0, MAX_CHARS)}\n[Line ${n} is cut here: it is ${lines[n - 1].length} characters long. ${lines.length} lines in all.]`;
    }
    out += line;
  }
  return out || '(empty)';
}

const TOOLS = [
  { name: 'list_files', description: 'The files in the folder under review, by path from its top. Leaves out .git, node_modules, links, and what is in a folder with a backslash in its name.', annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: { subdir: { type: 'string', description: 'Only the files below this folder.' } }, additionalProperties: false } },
  { name: 'read_file', description: 'A text file in the folder under review, with line numbers. A long one is cut, and says where to go on.', annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'The path from the top of the folder.' }, start_line: { type: 'integer', minimum: 1 }, end_line: { type: 'integer', minimum: 1 } }, required: ['path'], additionalProperties: false } },
];

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  if (!process.env.REVIEW_ROOT) { console.error('REVIEW_ROOT is not set.'); process.exit(1); }
  const { fd: rootFd, path: root } = openRoot(process.env.REVIEW_ROOT), held = { rootFd }; // for as long as this runs. When it cannot be had, it ends here
  // Whoever starts this names the real path. When it leads elsewhere by now, that is another folder than the one meant.
  if (root !== process.env.REVIEW_ROOT) { console.error('REVIEW_ROOT is not a real path, or the way to it changed.'); process.exit(1); }
  serve({ name: 'review_fs', tools: TOOLS, call: (tool, a) => (tool === 'list_files' ? listFiles(root, str(a, 'subdir') ?? '.', held)
    : readFile(root, str(a, 'path', { required: true }), int(a, 'start_line', 1, 1, 1e9), int(a, 'end_line', Infinity, 1, 1e9), held)) });
}
