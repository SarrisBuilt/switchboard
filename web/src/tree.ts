// Where each session sits in a list: a branch under its parent when both are there. Pure, so test/ can pin it.
type Node = { id: string; branchOf: string | null; pinned: boolean; lastAt: number };

/**
 * The sessions in the order they are shown, each with its depth: a branch is indented under its
 * parent when both are in the list (else it stands on its own); pinned ones first, then each
 * family by its newest member, so a parent is not sunk by its age while a branch of it is at work.
 */
export function tree<T extends Node>(xs: T[]): { s: T; depth: number }[] {
  const ids = new Set(xs.map((s) => s.id));
  const kids = new Map<string, T[]>();
  const under = (s: T) => !!s.branchOf && s.branchOf !== s.id && ids.has(s.branchOf);
  for (const s of xs) {
    if (!under(s)) continue;
    if (!kids.has(s.branchOf!)) kids.set(s.branchOf!, []);
    kids.get(s.branchOf!)!.push(s);
  }
  const newest = (s: T, seen = new Set<string>()): number => {
    if (seen.has(s.id)) return 0; // a loop (hand-edited data) ends here
    seen.add(s.id);
    return Math.max(s.lastAt, ...(kids.get(s.id) ?? []).map((k) => newest(k, seen)));
  };
  const order = (a: T, b: T) => Number(b.pinned) - Number(a.pinned) || newest(b) - newest(a);
  const out: { s: T; depth: number }[] = [];
  const placed = new Set<string>();
  const walk = (s: T, depth: number) => {
    if (placed.has(s.id)) return;
    placed.add(s.id);
    out.push({ s, depth });
    for (const k of [...(kids.get(s.id) ?? [])].sort(order)) walk(k, depth + 1);
  };
  for (const s of xs.filter((s) => !under(s)).sort(order)) walk(s, 0);
  for (const s of xs) walk(s, 0); // members of a loop have no root: they follow, flat
  return out;
}
