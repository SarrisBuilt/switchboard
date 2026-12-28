// Chats started on the locked phone: no built-in tools, only the listed MCP servers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFlags, lockedFlags } from '../server/launch.ts';

test('a locked launch has no built-in tools, only the listed servers, and never skips permissions', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'locked-')), 'mcp.json');
  fs.writeFileSync(f, JSON.stringify({ mcpServers: { hue: {}, music: {}, 'bad name;rm': {} } }));
  const flags = lockedFlags(f);
  assert.deepEqual(flags, ['--permission-mode', 'manual', '--tools', '', '--strict-mcp-config', '--mcp-config', f, '--allowedTools', 'mcp__hue,mcp__music']);
  assert.deepEqual(lockedFlags('/nonexistent/x.json'), ['--permission-mode', 'manual', '--tools', '', '--strict-mcp-config']);
  const all = execFlags({ model: 'sonnet', effort: null, mode: 'locked' });
  assert.ok(!all.some((a) => /skip-permissions/.test(a)));
  assert.ok(all.includes('--tools') && all.includes('--strict-mcp-config'));
});
