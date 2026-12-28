// A line by line comparison of two texts, with a ceiling on the work it may take. Pure, so test/ can pin it.
export type DiffLine = { kind: 'same' | 'ins' | 'del'; text: string } | { kind: 'fold'; count: number };
/** fallback: too much changed to line it up, so there are no lines, and the counts are all of the part that differs. */
export type DiffResult = { lines: DiffLine[]; added: number; removed: number; fallback: boolean };

/** The lines of a text without their endings (\n or \r\n). The newline that ends the last line starts no line of its own. */
function split(text: string): string[] {
  if (!text) return [];
  const lines = text.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  if (text.endsWith('\n')) lines.pop();
  return lines;
}

/** Unchanged stretches longer than twice the context (and one) give way to a count, keeping the lines next to each change. */
function fold(lines: DiffLine[], context: number): DiffLine[] {
  const out: DiffLine[] = [];
  for (let i = 0; i < lines.length;) {
    let end = i;
    while (end < lines.length && lines[end].kind === 'same') end++;
    if (end === i) { out.push(lines[i++]); continue; }
    const head = i === 0 ? 0 : context, tail = end === lines.length ? 0 : context; // no change before the first line or after the last
    if (end - i > context * 2 + 1) out.push(...lines.slice(i, i + head), { kind: 'fold', count: end - i - head - tail }, ...lines.slice(end - tail, end));
    else out.push(...lines.slice(i, end));
    i = end;
  }
  return out;
}

export function diffLines(before: string, after: string, { context = 3, maxLines = 4000, maxCells = 600_000 }: { context?: number; maxLines?: number; maxCells?: number } = {}): DiffResult {
  const a = split(before), b = split(after);
  // What both start and end with comes off first: a small edit in a huge file stays a small comparison.
  let from = 0, aEnd = a.length, bEnd = b.length;
  while (from < aEnd && from < bEnd && a[from] === b[from]) from++;
  while (aEnd > from && bEnd > from && a[aEnd - 1] === b[bEnd - 1]) { aEnd--; bEnd--; }
  const aMid = a.slice(from, aEnd), bMid = b.slice(from, bEnd), n = aMid.length, m = bMid.length;
  if (n + m > maxLines || n * m > maxCells) return { lines: [], added: m, removed: n, fallback: true };

  // lcs[i * w + j]: the longest common subsequence of aMid from i on and bMid from j on.
  const w = m + 1, lcs = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    lcs[i * w + j] = aMid[i] === bMid[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
  }
  const same = (text: string): DiffLine => ({ kind: 'same', text });
  const mid: DiffLine[] = [];
  let i = 0, j = 0, added = 0, removed = 0;
  while (i < n || j < m) {
    if (i < n && j < m && aMid[i] === bMid[j]) { mid.push(same(aMid[i])); i++; j++; }
    else if (j === m || (i < n && lcs[(i + 1) * w + j] >= lcs[i * w + j + 1])) { mid.push({ kind: 'del', text: aMid[i++] }); removed++; }
    else { mid.push({ kind: 'ins', text: bMid[j++] }); added++; }
  }
  return { lines: fold([...a.slice(0, from).map(same), ...mid, ...a.slice(aEnd).map(same)], context), added, removed, fallback: false };
}
