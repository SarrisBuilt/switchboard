// The sign-in page is plain HTML (outside the app bundle, so it can be served without a
// session); it loads the passkey browser library from this copy, which starts with that library's license.
import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve(import.meta.dirname, '..');
const from = path.join(root, 'node_modules/@simplewebauthn/browser');
const license = fs.readFileSync(path.join(from, 'LICENSE.md'), 'utf8').trim(), { name, version } = JSON.parse(fs.readFileSync(path.join(from, 'package.json'), 'utf8'));
if (!/copyright/i.test(license) || license.includes('*/')) throw new Error(`The license of ${name} is not one that can go into a comment.`);
fs.writeFileSync(path.join(root, 'web/public/auth/webauthn.js'), `/*!\n${name} ${version}\n\n${license}\n*/\n${fs.readFileSync(path.join(from, 'dist/bundle/index.umd.min.js'), 'utf8')}`);
