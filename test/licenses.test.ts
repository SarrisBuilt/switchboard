// The web build carries the licenses of what is in it (vite.config.ts, scripts/copy-webauthn.mjs), and the server hands them out
// to anybody the sign-in page is handed to. Built for real, into a folder of its own.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { packageLicense } from '../vite.config.ts';

const REPO = path.resolve(import.meta.dirname, '..'), dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-licenses-'))), dist = path.join(dir, 'dist');
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const run = (...args: string[]) => execFileSync(process.execPath, args, { cwd: REPO, stdio: 'pipe' });
run('scripts/copy-webauthn.mjs'); // as `npm run build` does, first
run('node_modules/vite/bin/vite.js', 'build', '--outDir', dist, '--logLevel', 'error');
const built = (f: string) => fs.readFileSync(path.join(dist, f), 'utf8'), LIST = 'THIRD-PARTY-LICENSES.txt';
const GRANT = /Permission is hereby granted, free of charge/, DASH = String.fromCharCode(0x2014);

test('every library and font in the build is in the list, with its version and its whole license', () => {
  const list = built(LIST), parts = new Map(list.split(/^={80}\n(?=\S+ \d)/m).slice(1).map((p) => [p.split(' ')[0], p]));
  const mit = ['@simplewebauthn/browser', 'marked', 'react', 'react-dom', 'rolldown', 'scheduler', 'tailwindcss', 'vite'], ofl = ['@fontsource-variable/inter', '@fontsource/jetbrains-mono'];
  assert.deepEqual([...parts.keys()], [...ofl, '@simplewebauthn/browser', 'dompurify', ...mit.slice(1)]);
  for (const [name, part] of parts) {
    const at = path.join(REPO, 'node_modules', name);
    assert.ok(part.startsWith(`${name} ${JSON.parse(fs.readFileSync(path.join(at, 'package.json'), 'utf8')).version}\n`), name);
    assert.match(part, /copyright|\(c\)/i, name);
    if (name !== 'vite') for (const f of fs.readdirSync(at).filter((x) => /^(licen[sc]e|notice|copying)/i.test(x))) assert.ok(part.includes(fs.readFileSync(path.join(at, f), 'utf8').trim()), `${name}: all of ${f}`);
  }
  for (const name of mit) { assert.match(parts.get(name)!, GRANT, name); assert.match(parts.get(name)!, /Copyright \(c\)/, name); }
  for (const name of ofl) assert.match(parts.get(name)!, /SIL OPEN FONT LICENSE/i, name);
  assert.match(parts.get('dompurify')!, /\(c\) Cure53[\s\S]*Apache License[\s\S]*Mozilla Public License/, 'the holder is named only in its source');
  // DOMPurify is not under MIT, and a helper inside it is: that one brings the whole MIT text, right after its own notice.
  const [, helper] = /^--- Included in it, under the MIT License ---\n\n([\s\S]*?)\n\n--- LICENSE ---$/m.exec(parts.get('dompurify')!)!;
  assert.match(helper, /^\/\*! regenerator-runtime -- Copyright \(c\) 2014-present, Facebook, Inc\. -- license \(MIT\): \S+ \*\/\n\nPermission is hereby granted, free of charge/);
  const react = fs.readFileSync(path.join(REPO, 'node_modules/react/LICENSE'), 'utf8');
  assert.equal(helper.slice(helper.indexOf('Permission')), react.slice(react.indexOf('Permission')).trim(), 'word for word');
  assert.match(parts.get('react-dom')!, /Modernizr [^\n]* \| MIT/, 'one that names only its license is there too');
  for (const [name, part] of parts) if (/\bMIT\b/.test(part)) for (const words of [GRANT, /THE SOFTWARE IS PROVIDED "AS IS"/]) assert.match(part, words, `${name} names MIT and has its text`);
});

test('every script and style sheet of the build says where the list is; the sign-in library has its license in it', () => {
  const assets = fs.readdirSync(path.join(dist, 'assets')).filter((f) => /\.(js|css)$/.test(f));
  assert.deepEqual(assets.map((f) => path.extname(f)).sort(), ['.css', '.js']);
  for (const f of assets) assert.ok(built(`assets/${f}`).startsWith(`/*! Third-party licenses: see /${LIST} */\n`), f);
  const lib = built('auth/webauthn.js'), [head] = lib.split('*/', 1);
  assert.match(head, /^\/\*!\n@simplewebauthn\/browser \d/);
  assert.ok(head.includes(fs.readFileSync(path.join(REPO, 'node_modules/@simplewebauthn/browser/LICENSE.md'), 'utf8').trim()));
  assert.match(lib, /SimpleWebAuthnBrowser/);
  for (const f of [LIST, 'auth/webauthn.js', ...assets.map((a) => `assets/${a}`)]) {
    assert.ok(!built(f).includes(DASH), `${f}: no long dash`);
    assert.ok(!built(f).includes(REPO) && !built(f).includes(os.homedir() + path.sep), `${f}: nothing of the computer it was built on`);
  }
});

test('a package with no license text ends the build', () => {
  const at = path.join(dir, 'pkg'); fs.mkdirSync(at); fs.writeFileSync(path.join(at, 'package.json'), '{"name":"bare","version":"1.0.0","license":"MIT"}');
  assert.throws(() => packageLicense(at), /bare goes into the build, and there is no license text/);
  fs.writeFileSync(path.join(at, 'NOTICE'), 'a notice'); fs.writeFileSync(path.join(at, 'LICENSE'), ' \n');
  assert.throws(() => packageLicense(at), /no license text/, 'an empty one, and a notice, are none');
  fs.writeFileSync(path.join(at, 'LICENCE.txt'), 'the terms');
  assert.equal(packageLicense(at, ['/*! (c) A */', '/*! (c) A */']), 'bare 1.0.0\n\nLicense: MIT\n\n/*! (c) A */\n\n--- LICENCE.txt ---\n\nthe terms\n\n--- NOTICE ---\n\na notice');

  // Under other terms, with somebody's MIT code inside: that notice goes with the MIT text, unless the package's files have it already.
  const mixed = path.join(dir, 'mixed'), put = (f: string, text: string) => fs.writeFileSync(path.join(mixed, f), text); fs.mkdirSync(mixed);
  put('package.json', '{"name":"mixed","version":"2.0.0","license":"(MPL-2.0 OR Apache-2.0)"}'); put('LICENSE', 'Apache License'); put('LICENSE-MPL', 'Mozilla Public License');
  const own = '/*! @license mixed | (c) B | Apache license 2.0 */', theirs = '/*! helper -- Copyright (c) C -- license (MIT) */', got = packageLicense(mixed, [theirs, own, theirs]);
  assert.ok(got.startsWith(`mixed 2.0.0\n\nLicense: (MPL-2.0 OR Apache-2.0)\n\n${own}\n\n--- Included in it, under the MIT License ---\n\n${theirs}\n\nPermission is hereby granted, free of charge, to any person`), got);
  assert.ok(got.endsWith('OTHER DEALINGS IN THE\nSOFTWARE.\n\n--- LICENSE ---\n\nApache License\n\n--- LICENSE-MPL ---\n\nMozilla Public License'), got);
  assert.doesNotMatch(packageLicense(mixed, [own]), GRANT, 'nothing under MIT, no MIT text');
  put('LICENSE', 'Permission is hereby granted, free of charge, to any person obtaining a copy of the Font Software');
  assert.match(packageLicense(mixed, [theirs]), /Included in it, under the MIT License/, 'the font license is not it');
  put('LICENSE', 'Permission is hereby granted, free of charge, to any person obtaining\na copy of this software and more');
  assert.doesNotMatch(packageLicense(mixed, [theirs]), /Included in it/);
});

test('the server hands the list out as text, to a phone that is not signed in too', async (t) => {
  const port = await new Promise<number>((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); }); });
  const PUB = 'chat.example.com';
  Object.assign(process.env, { SB_NO_DOTENV: '1', SB_DATA: path.join(dir, 'data'), SB_RUN: path.join(dir, 'run'), SB_PORT: String(port), SB_ROUTER_CMD: '', SB_PUBLIC_ORIGIN: `https://${PUB}` });
  const { config } = await import('../server/config.ts');
  (config as { webDist: string }).webDist = dist;
  const { startServer } = await import('../server/http.ts');
  const catalog = Object.assign(new EventEmitter(), { list: () => [], close() {} }), engine = Object.assign(new EventEmitter(), { rate: null, runtimes: new Map(), lastSlash: [], isSettled: () => true });
  const server = startServer(catalog as any, engine as any, { exclusive: (_: string, fn: () => unknown) => fn() } as any);
  if (!server.listening) await once(server, 'listening');
  t.after(() => server.shutdown(200));
  const get = (at: string, host: string) => new Promise<{ code?: number; type?: string; sniff?: unknown; body: string }>((done, no) => { http.get({ port, host: '127.0.0.1', path: at, headers: { host } }, (res) => { let body = ''; res.setEncoding('utf8').on('data', (d) => { body += d; }).on('end', () => done({ code: res.statusCode, type: res.headers['content-type'], sniff: res.headers['x-content-type-options'], body })); }).on('error', no); });
  for (const host of [`127.0.0.1:${port}`, PUB]) assert.deepEqual(await get(`/${LIST}`, host), { code: 200, type: 'text/plain; charset=utf-8', sniff: 'nosniff', body: built(LIST) }, host);
  const closed = await get('/build.json', PUB);
  assert.ok(closed.code !== 200 && !closed.body.includes('build"'), 'the rest of the build still needs a sign-in');
});
