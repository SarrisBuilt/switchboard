import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import crypto from 'node:crypto';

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

// The daemon serves web/dist; there is no dev proxy (the daemon only accepts its own origin).
export default defineConfig(({ command }) => {
  const build = command === 'build' ? `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}` : 'dev';
  return {
    root: 'web',
    plugins: [react(), tailwindcss(), buildToken(build)],
    define: { __SB_BUILD__: JSON.stringify(build) },
    // No inlined assets: the CSP allows fonts and scripts from 'self' only.
    build: { outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 1500, assetsInlineLimit: 0 },
  };
});
