// Incremental JSONL reading. Only complete lines are consumed: a partial last line
// (Claude mid-write) stays unread until its newline lands, so offsets never split a record.
import fsp from 'node:fs/promises';

const CHUNK = 4 * 1024 * 1024;

/**
 * Calls onLine for each complete line in [from, to), with where the line sits in the file (byte
 * offset and length). Returns the offset after the last complete line.
 */
export async function readLines(file: string, from: number, onLine: (line: string, at: number, bytes: number) => void, to?: number): Promise<number> {
  const fh = await fsp.open(file, 'r');
  try {
    const end = to ?? (await fh.stat()).size;
    const buf = Buffer.allocUnsafe(CHUNK);
    let pos = from;
    let consumed = from;
    let carry: Buffer = Buffer.alloc(0);
    while (pos < end) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(CHUNK, end - pos), pos);
      if (!bytesRead) break;
      pos += bytesRead;
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
      let start = 0;
      let nl: number;
      while ((nl = data.indexOf(10, start)) !== -1) {
        if (nl > start) onLine(data.toString('utf8', start, nl), consumed, nl - start);
        consumed += nl - start + 1;
        start = nl + 1;
      }
      carry = Buffer.from(data.subarray(start));
    }
    return consumed;
  } finally {
    await fh.close();
  }
}

export function parse(line: string): any {
  try { return JSON.parse(line); } catch { return null; }
}

/** One line again, by where readLines found it. Null when it is no longer there (file gone or shorter, or no record at that place). */
export async function readAt(file: string, at: number, bytes: number): Promise<any> {
  let fh: fsp.FileHandle | undefined;
  try {
    fh = await fsp.open(file, 'r');
    const buf = Buffer.allocUnsafe(bytes);
    for (let got = 0; got < bytes;) {
      const { bytesRead } = await fh.read(buf, got, bytes - got, at + got);
      if (!bytesRead) return null;
      got += bytesRead;
    }
    return parse(buf.toString('utf8'));
  } catch {
    return null;
  } finally {
    await fh?.close();
  }
}
