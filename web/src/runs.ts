// How a conversation's items line up on screen: a stretch of calls between two messages is
// drawn as one line of kinds (6 commands · 4 reads · 1 Codex call). Pure, so test/ can pin it.
type Call = { k: string; name?: string };

/** What a call is grouped under: the tool, or for an MCP tool the server it belongs to (Codex, Gmail, ...). */
export function toolKind(it: Call): string {
  if (it.k === 'think') return 'Thinking';
  const m = (it.name ?? '').match(/^mcp__(?:claude_ai_)?(.+?)__/);
  return m ? (m[1][0].toUpperCase() + m[1].slice(1)).replaceAll('_', ' ') : it.name ?? '';
}

/**
 * The items in order, with each stretch of calls as one array. A stretch is everything
 * between two messages (thinking in between belongs to it); with fewer than two calls it
 * stays as single items, since one call's own line says more than a count.
 */
export function rows<T extends Call>(items: T[]): (T | T[])[] {
  const out: (T | T[])[] = [];
  let run: T[] = [];
  const flush = () => {
    if (run.filter((it) => it.k === 'tool').length > 1) out.push(run); else out.push(...run);
    run = [];
  };
  for (const it of items) {
    if (it.k === 'tool' || it.k === 'think') run.push(it);
    else { flush(); out.push(it); }
  }
  flush();
  return out;
}

/** The kinds in a stretch with their calls, in order of first appearance (so a growing stretch never reshuffles). */
export function kinds<T extends Call>(run: T[]): [string, T[]][] {
  const m = new Map<string, T[]>();
  for (const it of run) {
    const k = toolKind(it);
    if (!m.has(k)) m.set(k, []);
    m.get(k)!.push(it);
  }
  return [...m];
}

// A kind in words, one and many. Anything not listed (an MCP server, a new tool) reads "2 Codex calls".
const WORDS: Record<string, [string, string]> = {
  Bash: ['command', 'commands'], Edit: ['edit', 'edits'], MultiEdit: ['edit', 'edits'], NotebookEdit: ['edit', 'edits'],
  Write: ['write', 'writes'], Read: ['read', 'reads'], Grep: ['search', 'searches'], Glob: ['file search', 'file searches'],
  WebFetch: ['page fetched', 'pages fetched'], WebSearch: ['web search', 'web searches'], Agent: ['agent', 'agents'], Task: ['agent', 'agents'],
  Skill: ['skill', 'skills'], ToolSearch: ['tool lookup', 'tool lookups'], TodoWrite: ['to-do update', 'to-do updates'],
  AskUserQuestion: ['question', 'questions'], Thinking: ['thought', 'thoughts'],
};

/** What a kind's chip says: "4 commands", "1 edit", "2 Codex calls". */
export function kindLabel(kind: string, n: number): string {
  const [one, many] = WORDS[kind] ?? [`${kind} call`, `${kind} calls`];
  return `${n} ${n === 1 ? one : many}`;
}
