// The sidebar's "Show: All | Gemini | Claude" (the names are the owner's setting, called.ts): which chats belong to the boss picked. A layer over the list's own views and
// search, never in place of them. Pure, so test/ can pin it.
import type { Boss } from './called.ts';

export type BossFilter = 'all' | Boss;
type Chat = { provider?: string; workerOf: string | null };

/**
 * Is this chat with the boss picked? A worker counts as its boss's chat, whoever runs it, so what a Gemini chat's worker
 * asks shows under Gemini. `allSessions` is every chat there is, never a filtered list: the boss's chat has to be found.
 */
export function matchesBossFilter(s: Chat, filter: BossFilter, allSessions: Record<string, Chat>): boolean {
  if (filter === 'all') return true;
  const owner = (s.workerOf && allSessions[s.workerOf]) || s;
  return (owner.provider === 'gemini' ? 'gemini' : 'claude') === filter;
}

/** How many listed chats each choice has: never the archived ones or other programs' runs. */
export function bossFilterCounts(listed: (Chat & { archived: boolean; automation: boolean })[], allSessions: Record<string, Chat>): Record<BossFilter, number> {
  const mine = listed.filter((s) => !s.archived && !s.automation);
  const gemini = mine.filter((s) => matchesBossFilter(s, 'gemini', allSessions)).length;
  return { all: mine.length, gemini, claude: mine.length - gemini };
}
