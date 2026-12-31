// Optional: a personality for the chats, from a hook of the owner's own (SB_PERSONA_HOOK), and the switch on the page
// that tells it whether swearing is welcome. No hook, no personality and no switch.
//
// The hook is an executable file, run without a shell for every message to a chat Gemini or Codex runs. It reads
// {"session_id", "hook_event_name": "SessionStart" | "UserPromptSubmit"} on stdin and prints what to tell the chat, or
// nothing. In its environment: SB_BOSS (gemini or codex), SB_BOSS_NAME, SB_SWEAR_FILE (a file holding `on` or `off`). That is the
// shape of a Claude Code hook, so the same script can serve Claude-run chats from ~/.claude/settings.json.
// No imports from config.ts: provider.ts runs this inside a session's own process.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PERSONA_HOOK = process.env.SB_PERSONA_HOOK || '';
export const SWEAR_FILE = process.env.SB_SWEAR_FILE || path.join(os.homedir(), '.config', 'switchboard', 'swear');

/** Is there a hook to run? A path that names nothing counts as none. */
export const hasPersona = (hook = PERSONA_HOOK): boolean => !!hook && fs.existsSync(hook);

export type Persona = { hook: string; name: string; swearFile: string; boss?: 'gemini' | 'codex' }; // boss: gemini when it does not say
/** What the hook says for this message; '' when there is none, or it fails: no personality is better than no answer. */
export function personaNote(p: Persona | undefined, sid: string, fresh: boolean, env: Record<string, string>): string {
  if (!p || !hasPersona(p.hook)) return '';
  try {
    return execFileSync(p.hook, [], { input: JSON.stringify({ session_id: sid, hook_event_name: fresh ? 'SessionStart' : 'UserPromptSubmit' }),
      env: { ...env, SB_BOSS: p.boss ?? 'gemini', SB_BOSS_NAME: p.name, SB_SWEAR_FILE: p.swearFile }, encoding: 'utf8', timeout: 5000, stdio: ['pipe', 'pipe', 'ignore'] }).trim();
  } catch { return ''; }
}

/** Whether swearing is on: only when the file says so. */
export const swearOn = (): boolean => { try { return fs.readFileSync(SWEAR_FILE, 'utf8').trim() === 'on'; } catch { return false; } };
/** Flip the switch (the page's Swear button); the hook reads it with the next message. */
export function setSwear(on: boolean): boolean {
  fs.mkdirSync(path.dirname(SWEAR_FILE), { recursive: true });
  fs.writeFileSync(SWEAR_FILE, on ? 'on\n' : 'off\n');
  return swearOn();
}
