import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// One token per build, baked into the bundle as __SB_BUILD__ and written beside it as build.json. The daemon
// reads build.json (server/build.ts) and tells open pages when it changes, so they can reload (web/src/reload.ts).
function buildToken(build: string): Plugin {
  return {
    name: 'sb-build-token',
    apply: 'build',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'build.json', source: JSON.stringify({ build }) });
    },
  };
}

// What is in the build without a module of its own to tell: the sign-in page's library (scripts/copy-webauthn.mjs), what the style
// sheet takes in, and the few lines Vite and Rolldown add to every bundle.
const UNSEEN = ['@simplewebauthn/browser', '@fontsource-variable/inter', '@fontsource/jetbrains-mono', 'tailwindcss', 'vite', 'rolldown'];

// What the MIT license grants and disclaims, whoever the copyright is of.
const MIT = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

/**
 * What the package in `dir` asks to be passed on with it: every license file it has. Throws when it has none. `notices`: the ones
 * in its source. One of somebody else's code under MIT, in a package that is not, gets the MIT text its own files do not have.
 */
export function packageLicense(dir: string, notices: Iterable<string> = []): string {
  const { name, version, license } = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const texts = fs.readdirSync(dir, { withFileTypes: true }).filter((f) => f.isFile() && /^(licen[sc]e|notice|copying)/i.test(f.name)).map((f) => f.name).sort()
    .map((f) => ({ f, text: fs.readFileSync(path.join(dir, f), 'utf8').trim() })).filter(({ text }) => text);
  if (!texts.some(({ f }) => !/^notice/i.test(f))) throw new Error(`${name} goes into the build, and there is no license text in ${dir}.`);
  // Vite's file goes on with the licenses of what Vite itself is built from: none of that is in here.
  const own = (text: string) => (name === 'vite' ? text.split(/^# Licenses of bundled dependencies/m)[0].trim() : text);
  // The font license begins with the same words: MIT's go on with "of this software".
  const granted = texts.some(({ text }) => /Permission is hereby granted, free of charge, to any person obtaining a copy of this software/.test(text.replace(/\s+/g, ' ')));
  const all = [...new Set(notices)], bare = granted ? [] : all.filter((n) => /\bMIT\b/.test(n));
  return [`${name} ${version}`, `License: ${typeof license === 'string' ? license : 'see below'}`, ...all.filter((n) => !bare.includes(n)),
    ...(bare.length ? ['--- Included in it, under the MIT License ---', ...bare, MIT] : []), ...texts.map(({ f, text }) => `--- ${f} ---\n\n${own(text)}`)].join('\n\n');
}

/** Writes THIRD-PARTY-LICENSES.txt beside the build, and a line that names it at the top of every script and style sheet. */
function thirdPartyLicenses(): Plugin {
  return {
    name: 'sb-third-party-licenses',
    apply: 'build',
    enforce: 'post',
    generateBundle: {
      order: 'post', // the style sheet is only there once Vite's own step has run
      handler(_options, bundle) {
        const found = new Map(UNSEEN.map((name) => [path.resolve(import.meta.dirname, 'node_modules', name), new Set<string>()]));
        for (const id of this.getModuleIds()) {
          const dir = /^.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+/.exec(id.replace(/^\0/, ''))?.[0];
          if (!dir) continue;
          const notices = found.get(path.resolve(dir)) ?? new Set<string>();
          found.set(path.resolve(dir), notices);
          // Some name their copyright holder only at the top of the source, which is not in the build.
          for (const [c] of (this.getModuleInfo(id)?.code ?? '').matchAll(/\/\*[\s\S]*?\*\//g)) if (/@license|copyright/i.test(c) || /\b(MIT|BSD|ISC|Apache|MPL)\b/.test(c)) notices.add(c);
        }
        const texts = [...found].map(([dir, notices]) => packageLicense(dir, notices)).sort();
        this.emitFile({ type: 'asset', fileName: 'THIRD-PARTY-LICENSES.txt', source: `This web build contains the third-party software and fonts below, each under its own license.\n\n${texts.map((t) => `${'='.repeat(80)}\n${t}\n`).join('\n')}` });
        const line = '/*! Third-party licenses: see /THIRD-PARTY-LICENSES.txt */\n';
        for (const out of Object.values(bundle)) {
          if (out.type === 'chunk') out.code = line + out.code;
          else if (out.fileName.endsWith('.css')) out.source = line + (typeof out.source === 'string' ? out.source : Buffer.from(out.source).toString('utf8'));
        }
      },
    },
  };
}

// The daemon serves web/dist; there is no dev proxy (the daemon only accepts its own origin).
export default defineConfig(({ command }) => {
  const build = command === 'build' ? `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}` : 'dev';
  return {
    root: 'web',
    plugins: [react(), tailwindcss(), buildToken(build), thirdPartyLicenses()],
    define: { __SB_BUILD__: JSON.stringify(build) },
    // No inlined assets: the CSP allows fonts and scripts from 'self' only.
    build: { outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 1500, assetsInlineLimit: 0 },
  };
});
