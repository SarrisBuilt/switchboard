// An Edit call as the two texts it swaps, so its card can show a diff. Pure, so test/ can pin it.
export type ParsedEdit = { filePath: string | null; oldText: string; newText: string; replaceAll: boolean };

/** Null for any other tool, and for an input that is not a whole edit as JSON (server/transcript.ts sends a very long one as plain text). */
export function parseEditTool(name: string | undefined, input: string | undefined): ParsedEdit | null {
  if (name !== 'Edit' || !input) return null;
  let o: any;
  try { o = JSON.parse(input); } catch { return null; }
  if (typeof o?.old_string !== 'string' || typeof o.new_string !== 'string') return null;
  return { filePath: (typeof o.file_path === 'string' && o.file_path.trim()) || null, oldText: o.old_string, newText: o.new_string, replaceAll: o.replace_all === true };
}

/** True when oldText and newText actually differ, yet the normalized line diff reports zero line changes (for example trailing newline or CRLF changes). */
export function isNewlineOnlyEdit(edit: ParsedEdit, diff: { fallback: boolean; added: number; removed: number }): boolean {
  return !diff.fallback && diff.added === 0 && diff.removed === 0 && edit.oldText !== edit.newText;
}
