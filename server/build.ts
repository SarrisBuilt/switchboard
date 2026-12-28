// Which web build is on disk: the token vite.config.ts writes to build.json, or for a build made before that,
// a hash of index.html. Pages compare it with the token baked into their own bundle and reload when it moves.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function readBuild(webDist: string): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(webDist, 'build.json'), 'utf8')) as { build?: unknown };
    if (typeof parsed.build === 'string' && parsed.build) return parsed.build;
  } catch { /* absent or half written: fall back to index.html */ }
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(path.join(webDist, 'index.html'))).digest('hex').slice(0, 16);
  } catch {
    return null;
  }
}
