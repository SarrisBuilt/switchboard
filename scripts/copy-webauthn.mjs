// The sign-in page is plain HTML (outside the app bundle, so it can be served without a
// session); it loads the passkey browser library from this copy.
import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve(import.meta.dirname, '..');
const src = path.join(root, 'node_modules/@simplewebauthn/browser/dist/bundle/index.umd.min.js');
fs.copyFileSync(src, path.join(root, 'web/public/auth/webauthn.js'));
