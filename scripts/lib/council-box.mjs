// The box a council seat runs in (council-mcp.mjs says why): bwrap on Linux, macOS's own sandbox there. Without one a
// seat does not run at all.
import fs from 'node:fs';
import path from 'node:path';
import { findOnPath } from '../../server/platform.ts';

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

/** One string of a Seatbelt profile. */
export function sbpl(s) {
  if (/[\u0000-\u001f\u007f]/.test(s)) throw new Error('A folder with a control character in its name cannot be boxed.');
  return `"${s.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}
/**
 * The macOS profile: every file read-only but for the folders given, and no signal to, or look at, a process outside the
 * box. A later rule wins over an earlier one. Seatbelt compares real paths (/private/tmp, not /tmp): pass those.
 */
export function buildSeatbeltProfile(paths) {
  for (const p of paths) if (!path.isAbsolute(p) || path.normalize(p) === '/') throw new Error(`Not a folder a seat may write to: ${p}`);
  return ['(version 1)', '(allow default)', '(deny file-write*)',
    `(allow file-write* ${paths.map((p) => `(subpath ${sbpl(p)})`).join(' ')} (literal "/dev/null"))`,
    '(deny process-info*)', '(allow process-info* (target same-sandbox))',
    '(deny signal)', '(allow signal (target same-sandbox))'].join('\n');
}

/** The real path, also of a folder that is not there yet (a tool never signed in). */
function real(p) {
  try { return fs.realpathSync(p); } catch { return path.join(fs.realpathSync(path.dirname(p)), path.basename(p)); }
}

/**
 * How to run `bin` boxed: its tool's own folder (`own`) stays writable, and so does `tmp` when `keepTmp` says the caller
 * reads something from it afterwards. Throws when this computer has no box.
 */
export function box({ own, bin, tmp, keepTmp = false }, platform = process.platform, findBwrap = () => findOnPath('bwrap')) {
  if (platform === 'linux') {
    if (!findBwrap()) throw new Error('bwrap is not installed, and this seat only runs inside it. Install bubblewrap (apt install bubblewrap, dnf install bubblewrap).');
    return { cmd: 'bwrap', args: ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', ...(bin.startsWith('/tmp/') ? ['--ro-bind', path.dirname(bin), path.dirname(bin)] : []),
      '--bind-try', own, own, '--unshare-pid', '--dir', '/tmp/seat', '--chdir', '/tmp/seat', '--die-with-parent', ...(keepTmp ? ['--bind', tmp, tmp, '--chdir', tmp] : []), bin], env: {} };
  }
  if (platform === 'darwin') {
    if (!fs.existsSync(SANDBOX_EXEC)) throw new Error(`${SANDBOX_EXEC} is missing, and this seat only runs inside it.`);
    // The system's temporary folder is closed to it, so its own empty folder is the temporary one.
    return { cmd: SANDBOX_EXEC, args: ['-p', buildSeatbeltProfile([real(tmp), real(own)]), bin], env: { TMPDIR: tmp } };
  }
  throw new Error(`There is no box for this seat on ${platform}, and it does not run without one. Linux needs bwrap, macOS has sandbox-exec.`);
}
