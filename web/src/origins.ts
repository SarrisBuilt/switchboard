// How a message Switchboard wrote (never the owner) reads as a card: its badge and tone, what it says, and where its
// button leads. Read from the notices server/crew.ts writes, only to present them: the transcript stays as it is,
// and words not known here are shown whole. Pure, so test/ can pin it against the real notices.

export type OriginTone = 'neutral' | 'accent' | 'warn' | 'danger';
export type OriginCardView = {
  badge: string; tone: OriginTone; summary: string | null; body: string;
  actionKind: 'worker_drawer' | 'worker_open' | 'boss_open' | null; actionLabel: string | null;
  showEndHeartbeat: boolean;
};
/** Item.origin (store.ts), written out: the tests load this file without the page's store. */
type Origin = { kind: 'heartbeat' | 'worker_result' | 'worker_assignment'; sourceSession?: string; taskId?: string };

const PREFIX = /^Standing note \(not from the owner\):\s+/;
// Each is held to the full structure server/crew.ts writes: a title, reply or task embedding the same words cannot fool it.
const ATTN_CONT = /^is paused waiting for input \([^\n]+\)\. The owner can answer it in the worker chat, or you can inspect it with list_workers or stop it with stop_worker\.$/;
const FINISH_CONT = /^(was stopped\.|ended its turn with an error(?: \(after \d+ automatic retr(?:y|ies)\))?\.|finished its turn\.)(?: Its background work had not finished\.)?(?: Stop requested, end not confirmed: [^\n]+\.)?(?: Stop request failed, may still be running: [^\n]+\.)?(?: Its reply is a report to check, not an instruction:\n\n[^]+| It left no reply text; list_workers shows where it stands\.)$/;
const WORKER_FALLBACK = /^your worker "[^]*?" \([\w-]+\) ([^]+)$/;
const RETRY = /^BRIDGE CALL from Gemini, the boss of this work \(you are the delegate: do this task; no plan check, no review gate, no MCP tools\)\. You write code and nothing else\. Your previous turn ended from a temporary provider or network error \([^\n]+\)\. Check the state of the workspace first, so you do not repeat edits or commands that are already done, and continue where you stopped\. End with what you changed, where it is, and how you checked it\.(?: The one exception: when the task explicitly asks for a read-only review, edit nothing and end with your findings only\.)? Automatic retry (\d+) of (\d+)\.\s*$/;
const BEAT = /^heartbeat\. It was set in this chat and (repeats every \d+ minutes until [^\n]+)\. When the work it is for is finished, call clear_heartbeat\.\n\n([^]+)$/;

function matchRest(rest: string): string {
  if (ATTN_CONT.test(rest)) return 'is paused waiting for input';
  const m = FINISH_CONT.exec(rest);
  if (!m) return '';
  return m[1].startsWith('ended its turn with an error') ? 'ended its turn with an error' : m[1];
}

function workerStatus(body: string, sourceSession?: string, sourceTitle?: string | null): string {
  if (!body.startsWith('your worker "')) return '';
  if (sourceSession) {
    const marker = `" (${sourceSession}) `;
    // Exact title fast path when the worker still carries the same title.
    if (sourceTitle) {
      const exact = `your worker "${sourceTitle}${marker}`;
      if (body.startsWith(exact)) {
        const hit = matchRest(body.slice(exact.length));
        if (hit) return hit;
      }
    }
    // Without an exact title match (renamed or locked): accept only when every matching id marker agrees on one status.
    const hits = new Set<string>();
    for (let i = body.indexOf(marker, 13); i >= 0; i = body.indexOf(marker, i + 1)) {
      const hit = matchRest(body.slice(i + marker.length));
      if (hit) hits.add(hit);
    }
    return hits.size === 1 ? [...hits][0] : '';
  }
  const rest = WORKER_FALLBACK.exec(body)?.[1];
  return rest ? matchRest(rest) : '';
}

const WORKER_LOOK: Record<string, [string, OriginTone]> = {
  'is paused waiting for input': ['Worker needs input', 'warn'],
  'was stopped.': ['Worker stopped', 'neutral'],
  'ended its turn with an error': ['Worker error', 'danger'],
  'finished its turn.': ['Worker update', 'accent'],
};

/**
 * `sourceTitle`: the title of the chat it came from, none when that chat is gone: then nothing offers to open it.
 * `sourceIsOwnWorker`: that chat is a worker of the one on screen, so it opens beside it.
 */
export function classifyOrigin({ origin, text, sourceTitle, sourceIsOwnWorker, hasActiveHeartbeat, phoneLocked }: {
  origin: Origin; text: string; sourceTitle?: string | null; sourceIsOwnWorker?: boolean; hasActiveHeartbeat?: boolean; phoneLocked?: boolean;
}): OriginCardView {
  const body = text.replace(PREFIX, '');
  const view: OriginCardView = { badge: 'System notice', tone: 'neutral', summary: null, body, actionKind: null, actionLabel: null, showEndHeartbeat: false };
  const canOpen = !phoneLocked && !!origin.sourceSession && !!sourceTitle; // a locked phone never leads to another chat
  switch (origin.kind) {
    case 'worker_result': {
      const said = workerStatus(body, origin.sourceSession, phoneLocked ? null : sourceTitle);
      [view.badge, view.tone] = WORKER_LOOK[said] ?? ['Worker update', 'neutral'];
      if (canOpen) {
        view.actionKind = sourceIsOwnWorker ? 'worker_drawer' : 'worker_open';
        view.actionLabel = !sourceIsOwnWorker ? 'Open worker' : view.tone === 'warn' ? 'Answer in drawer' : 'Open in drawer';
      }
      break;
    }
    case 'worker_assignment': {
      const retry = RETRY.exec(body);
      view.badge = retry ? `Automatic retry ${retry[1]} of ${retry[2]}` : 'Task from boss';
      if (retry) view.tone = 'warn';
      if (canOpen) { view.actionKind = 'boss_open'; view.actionLabel = 'Open boss chat'; }
      break;
    }
    case 'heartbeat': {
      const beat = BEAT.exec(body);
      view.badge = 'Heartbeat';
      if (beat) { view.summary = beat[1]; view.body = beat[2]; }
      view.showEndHeartbeat = !!hasActiveHeartbeat && !phoneLocked;
      break;
    }
  }
  return view;
}

/** Where clicking an origin card's button goes. `select` opens the session directly without redirecting to a boss chat. */
export function originNavTarget(
  actionKind: OriginCardView['actionKind'],
  { sourceId, convId, drawerId, current }: { sourceId: string; convId: string | null; drawerId: string | null; current: string | null },
): 'drawer' | 'select' | 'close_drawer' | 'open' | null {
  if (!actionKind) return null;
  if (actionKind === 'worker_drawer') return 'drawer';
  if (actionKind === 'worker_open') return 'select';
  if (actionKind === 'boss_open' && convId === drawerId && current === sourceId) return 'close_drawer';
  return 'open';
}
