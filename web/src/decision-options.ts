// The lettered options of a question in a reply ("- **A. Yes.** detail"), for the buttons under it. server/answer.ts reads a
// transcript with the same function before it sends a letter. Pure, so test/ can pin it.
export type DecisionOptions = { recommend: string | null; options: { letter: string; label: string; detail: string }[] };

// Letter, an optional tag ("**A (recommend).**"), bold label, the rest of the line.
const OPTION = /^\s*(?:[-*]\s+)?\*\*([A-H])(?:\s*\(([^*)]+)\))?[.)]\s*([^*]*?)\*\*[ \t]*(.*)$/;
/** An option that says itself it is the recommended one: its whole tag, or "(Recommended)" in its label. Any other tag is
 * a condition ("not recommended", "requires downtime"): it marks nothing and stays in the label. */
const PURE = /^\s*recommend(?:ed)?\s*$/i;
const marked = (tag: string | undefined, label: string) => PURE.test(tag ?? '') || /\(\s*recommend(?:ed)?\s*\)/i.test(label);
/** The letter the text itself recommends ("**Recommend:** B", "Recommended: B"); "do not Recommend B" names none. */
const NEGATED = /(?:\b(?:not|never|cannot)|n['\u2019]t)[ \t]+\**$/i;
function explicit(text: string): string | null {
  for (const re of [/\*\*Recommend(?:ed)?:?\*\*:?\s*\**\s*(?:option\s+)?([A-H])\b/gi, /\bRecommend(?:ed)?:?\**\s*\**([A-H])\b/g]) {
    for (const m of text.matchAll(re)) if (!NEGATED.test(text.slice(0, m.index))) return m[1].toUpperCase();
  }
  return null;
}
const plain = (s: string) => s.replace(/\*\*|__|`/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\s+/g, ' ').trim();

/** The options and the recommended letter in one message; null unless it offers two or more letters. */
export function parseDecisionOptions(text: string): DecisionOptions | null {
  const options: DecisionOptions['options'] = [], inline: string[] = [], prose: string[] = [];
  let inCode = false;
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) { inCode = !inCode; prose.push('```'); continue; } // the mark stays, so the lines around a block never join
    if (!inCode) prose.push(line);
    const m = inCode ? null : line.match(OPTION);
    if (!m || options.some((o) => o.letter === m[1])) continue;
    let label = m[3].trim().replace(/[.:]$/, ''), detail = m[4].trim();
    // "**A.** Keep it. Costs nothing.": the first sentence is the label.
    if (!label) { const s = detail.match(/^(.+?[.!?])(\s|$)/); label = (s ? s[1] : detail).replace(/[.:]$/, ''); detail = s ? detail.slice(s[1].length).trim() : ''; }
    if (marked(m[2], label)) inline.push(m[1]);
    if (m[2] && !PURE.test(m[2])) label = `(${m[2].trim()}) ${label}`;
    options.push({ letter: m[1], label: plain(label).slice(0, 120), detail: plain(detail).slice(0, 400) });
  }
  if (options.length < 2) return null;
  const rec = explicit(prose.join('\n'));
  // A Recommend line decides alone, also when its letter is not on offer; only without one does the single marked option count.
  return { recommend: rec ? (options.some((o) => o.letter === rec) ? rec : null) : inline.length === 1 ? inline[0] : null, options };
}

const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export type OpenDecision = DecisionOptions & { key: string; ref: string };

/**
 * The question waiting in a conversation, read as the server does (answer.ts openQuestion): the last reply since the owner's last message that
 * offers options. A later reply without any leaves it open; one with options takes its place, also when it has no id to
 * answer to (then there is none). `ref` is the transcript entry's id: an item's key, without the ":<n>" it gets when its
 * entry holds several blocks (server/transcript.ts toItems), whose texts are read as one. `key`: that entry's last text, where the buttons go.
 */
export function openDecision(items: { key: string; k: string; text?: string }[]): OpenDecision | null {
  let found: OpenDecision | null = null, ref = '', text = '';
  for (const it of items.slice(items.findLastIndex((x) => x.k === 'user') + 1)) {
    if (it.k !== 'text') continue;
    const r = it.key.split(':')[0];
    text = r === ref ? `${text}\n${it.text ?? ''}` : it.text ?? '';
    ref = r;
    const d = parseDecisionOptions(text);
    if (d) found = V4.test(r) ? { ...d, key: it.key, ref: r } : null;
  }
  return found;
}
