// Session list, in three views. All: "Needs you" queue, what was left unfinished, the recent ones, groups, ungrouped,
// archived. Active: what is going on now. Recent: every session by time. Search flattens everything.
// "All, Gemini, Claude, Codex" above it (by the names the owner gave them) is a layer over all of them (boss-filter.ts): it decides what is shown, never what the bulk actions touch.
import { Fragment, useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent } from 'react';
import {
  useStore, select, openSession, setQuery, toggleCollapsed, toggleArchived, toggleOlder, rename, moveToGroup, setPinned, setArchived, setDone, setSidebarTab, setBossFilter,
  createGroup, renameGroup, deleteGroup, reorderGroups, setNewDraft, setBoss, takeOverAll, askNotifications, archiveIdle, idleFor, type Session, type Group, type Found, type SidebarTab,
} from './store';
import { Icon, Emblem, GroupTag, BossTag, CrewTag, bossOf, isVoiceGroup, StateWord, StatusDot, WHERE, ago, clock, isTouch, useNow, ConfirmModal, PromptModal } from './ui';
import { fullNameOf, nameOf, type Boss } from './called';
import { rowWord, recent, activeSections, timeBucket, unfinished, leftOf, leftWord, needsYouSummary, type TimeBucket } from './status';
import { Menu, type MenuItem } from './Menu';
import { DevicesPanel } from './Devices';
import { UsagePanel } from './Usage';
import { HealthStrip, HealthPanel } from './Health';
import { GuideModal } from './Guide';
import { planWindows } from './limits';
import { failures, open, waitingTotal } from './tape';
import { tree } from './tree';
import { matchesBossFilter, bossFilterCounts, type BossFilter } from './boss-filter';
import { tucked, crewFlags, crewActive, type CrewFlag } from './drawer';

const OLD = 14 * 86400_000;
const STALE_DAYS = 7;
const LEFT_SHOWN = 6; // the Left unfinished tray shows this many until opened up
const RECENT_STEP = 15; // the All view's Recent section opens with this many and grows by as many
const TIMELINE_STEP = 25; // the same for the Recent view
const TABS: [SidebarTab, string][] = [['all', 'All'], ['active', 'Active'], ['recent', 'Recent']];
const SHOW: BossFilter[] = ['all', 'gemini', 'claude', 'codex'];
const RUNS: Record<Boss, () => string> = {
  gemini: () => ` ${nameOf('claude')} only writes code; Astra reviews it.`,
  claude: () => ' Codex reviews and advises, and takes over while a Claude limit is used up.',
  codex: () => ` ${nameOf('claude')} advises and reviews where it is installed. Not on a locked phone.`,
};
const BUCKETS: Record<TimeBucket, string> = { today: 'Today', yesterday: 'Yesterday', week: 'Last 7 days', older: 'Earlier' };
const MORE = 'px-4 py-1 text-xs text-faint hover:text-ink';
const live = (s: Session) => s.where !== 'closed';
/** The one question the list may be asking, over the page. */
type Ask = { what: 'rename'; group: Group } | { what: 'newGroup'; sid: string } | { what: 'takeOver'; n: number };
const order = (a: Session, b: Session) => Number(b.pinned) - Number(a.pinned) || b.lastAt - a.lastAt;

export function Sidebar({ searchRef }: { searchRef: React.RefObject<HTMLInputElement | null> }) {
  const sessions = useStore((s) => s.sessions);
  const groups = useStore((s) => s.groups);
  const query = useStore((s) => s.query);
  const hits = useStore((s) => s.hits);
  const current = useStore((s) => s.current);
  const tab = useStore((s) => s.sidebarTab);
  const only = useStore((s) => s.bossFilter);
  const collapsed = useStore((s) => s.collapsed);
  const showArchived = useStore((s) => s.showArchived);
  const showOlder = useStore((s) => s.showOlder);
  const connected = useStore((s) => s.connected);
  const boss = useStore((s) => s.boss);
  const locked = useStore((s) => s.phoneLocked);
  const rate = useStore((s) => s.rate);
  const fleet = useStore((s) => s.fleet);
  const [addingGroup, setAddingGroup] = useState(false);
  const [devices, setDevices] = useState(false);
  const [usage, setUsage] = useState(false);
  const [healthOpen, setHealthOpen] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [ask, setAsk] = useState<Ask | null>(null);
  // What a locked phone may not do from here is out of sight below; a panel of it that is open closes.
  useEffect(() => { if (locked) { setDevices(false); setHealthOpen(false); setGuideOpen(false); setAsk(null); setAddingGroup(false); } }, [locked]);
  const askGroup = (sid: string) => setAsk({ what: 'newGroup', sid });
  const [recentShown, setRecentShown] = useState(RECENT_STEP);
  const [timelineShown, setTimelineShown] = useState(TIMELINE_STEP);
  // A clock of its own: a plan limit resets, and a day ends, whether or not anything else changes on the page.
  const now = useNow();

  const all = useMemo(() => Object.values(sessions).filter((s) => !s.automation || s.where !== 'closed'), [sessions]);
  // A worker of a chat that is still there lives in that chat (its drawer), not in the lists. Needs you
  // still shows one that asks something, so it is never missed; opening it opens its boss's chat.
  const everyone = useMemo(() => all.filter((s) => !tucked(s, sessions)), [all, sessions]);
  const counts = useMemo(() => bossFilterCounts(everyone, sessions), [everyone, sessions]);
  // From here on only the chats of the boss picked. What acts on many chats at once (below) goes on reading `all`.
  const shownAll = useMemo(() => all.filter((s) => matchesBossFilter(s, only, sessions)), [all, only, sessions]);
  const listed = useMemo(() => everyone.filter((s) => matchesBossFilter(s, only, sessions)), [everyone, only, sessions]);
  const flags = useMemo(() => crewFlags(sessions), [sessions]);
  const activeCrew = useMemo(() => crewActive(sessions), [sessions]);
  const known = useMemo(() => new Set(groups.map((g) => g.id)), [groups]);
  const q = query.trim().toLowerCase();
  const found = useMemo(() => {
    if (!q) return null;
    return Object.values(sessions)
      .filter((s) => matchesBossFilter(s, only, sessions) && [s.title, s.claudeTitle, s.firstPrompt, s.lastPrompt, s.liveName, s.id].some((x) => x?.toLowerCase().includes(q)))
      .sort(order);
  }, [sessions, q, only]);
  const said = useMemo(() => (hits?.sessions ?? []).filter((h) => sessions[h.id] && matchesBossFilter(sessions[h.id], only, sessions)), [hits, only, sessions]);
  const left = useMemo(() => unfinished(listed), [listed]);
  const allRecent = useMemo(() => recent(listed, Infinity), [listed]);
  // The Active view shows each session once, so what is in Needs you (a tucked worker included) leaves the other two.
  const { queue, inPlay, lastDay, count: activeCount } = useMemo(
    () => activeSections(shownAll, listed, { currentId: current, now, crewActive: activeCrew }),
    [shownAll, listed, current, now, activeCrew],
  );
  const byGroup = useMemo(() => {
    const m = new Map<string | null, Session[]>();
    for (const s of listed) {
      if (s.archived || s.automation) continue;
      const k = s.groupId && known.has(s.groupId) ? s.groupId : null;
      if (!m.has(k)) m.set(k, []);
      m.get(k)!.push(s);
    }
    for (const xs of m.values()) xs.sort(order);
    return m;
  }, [listed, known]);
  const archived = useMemo(() => listed.filter((s) => s.archived).sort(order), [listed]);
  // Live sessions run by other programs (fleet runs, scripts): shown, but kept apart.
  const others = useMemo(() => listed.filter((s) => s.automation && !s.archived).sort(order), [listed]);

  // Of every chat, whatever the list shows: a filter never changes what a bulk action would do.
  const idleTerminals = useMemo(() => all.filter((s) => s.where === 'terminal' && s.status === 'idle' && !s.bgTasks && !s.archived).length, [all]);
  const working = useMemo(() => all.filter((s) => s.status === 'busy' && !s.archived).length, [all]);
  const stale = useMemo(() => all.filter((s) => idleFor(s, STALE_DAYS) && s.id !== current).length, [all, current]);
  // The plan limits still running, as Claude last reported them. The panel behind the line has the rest.
  const plan = planWindows(rate, now).filter((w) => !w.reset);
  // The fleet in two numbers: jobs not seen to work since they failed, and what waits on the owner.
  const failing = useMemo(() => (fleet?.tape ? failures(fleet.tape.lanes, 0, Date.now()).filter(open).length : 0), [fleet]);
  const waitingOn = fleet?.tape ? waitingTotal(fleet.tape.waiting) : 0;

  const section = (key: string, title: string, xs: Session[], group?: Group, gi?: number) => {
    const fresh = (s: Session) => s.pinned || live(s) || Date.now() - s.lastAt < OLD || s.id === current;
    const leftTray = key === 'left'; // quiet chats whose work was never finished, the longest forgotten first
    const paged = key === 'recent'; // shown a step at a time, its own buttons below
    const timeline = paged || leftTray || key === 'inplay' || key === 'lastday'; // the list itself is the order, so nothing is folded, nested or pinned up
    // An old parent stays while a branch of it is recent, so the branch has it to sit under. Needs you never hides by age.
    const kept = leftTray ? xs.slice(0, LEFT_SHOWN) : paged ? xs.slice(0, recentShown) : timeline || key === 'queue' ? xs : xs.filter((s) => fresh(s) || xs.some((k) => k.branchOf === s.id && fresh(k)));
    const older = xs.length - kept.length;
    const shown = showOlder[key] ? xs : kept;
    const isCollapsed = collapsed[key] ?? key === 'others';
    const tray = key === 'queue' || leftTray; // what needs the owner sits in a tray of its own at the top
    const rows = isCollapsed ? [] : timeline ? shown.map((s) => ({ s, depth: 0 })) : tree(shown);
    // The pinned ones (and the branches under them) sit above a line; it ends at the first row that is neither.
    const cut = timeline ? 0 : rows.findIndex((r) => !r.depth && !r.s.pinned);
    return (
      <GroupBlock key={key} dropTo={group ? group.id : null} canDrop={!tray && !timeline && !locked} className={tray ? 'mx-1.5 mt-2 border border-line bg-white/[.025] pb-1 shadow-[var(--hi)] [&_[data-sid]]:mx-0' : ''}>
        <div className={`group/h flex items-center gap-1 px-2 pb-1 ${tray ? 'pt-2' : 'pt-3'}`}>
          <button onClick={() => toggleCollapsed(key)} className={`flex min-w-0 flex-1 items-center gap-1 text-left text-xs font-bold hover:text-ink ${key === 'queue' ? 'text-warn-ink' : tray ? 'text-ink' : 'text-mute'}`}>
            <Icon name="chevron" size={12} className={`shrink-0 transition-transform ${isCollapsed ? '' : 'rotate-90'}`} />
            {group && <GroupTag g={group} />}
            <span className="truncate">{title}</span>
            <span className="font-normal text-faint">{xs.length}</span>
          </button>
          {group && !locked && (
            <Menu
              items={[
                { label: 'Rename group', onClick: () => setAsk({ what: 'rename', group }) },
                { label: 'Move up', disabled: gi === 0, onClick: () => move(groups, gi!, -1) },
                { label: 'Move down', disabled: gi === groups.length - 1, onClick: () => move(groups, gi!, 1) },
                'sep',
                { label: 'Delete group', danger: true, hint: 'sessions stay', onClick: () => deleteGroup(group.id) },
              ]}
              trigger={(open) => (
                <button onClick={open} className={`rounded p-0.5 text-faint hover:bg-sunk hover:text-ink ${isTouch() ? '' : 'opacity-0 group-hover/h:opacity-100'}`} aria-label="Group menu">
                  <Icon name="more" size={14} />
                </button>
              )}
            />
          )}
        </div>
        {!isCollapsed && (
          <>
            {rows.map(({ s, depth }, i) => (
              <Fragment key={s.id}>
                {i === cut && cut > 0 && <hr className="mx-3 my-1 border-line" />}
                <Row s={s} depth={depth} active={s.id === current} groups={groups} onNewGroup={askGroup} showTag={tray || timeline} why={leftTray} showSummary={key === 'queue'} crew={flags.get(s.id)} />
              </Fragment>
            ))}
            {!shown.length && <div className="px-4 py-1 text-xs text-faint">{group && !locked ? 'Drag sessions here' : 'Nothing here'}</div>}
            {paged && (older > 0 || recentShown > RECENT_STEP) && (
              <div className="flex flex-wrap">
                {older > 0 && <button onClick={() => setRecentShown(recentShown + RECENT_STEP)} className={MORE}>{moreWord(RECENT_STEP, older)}</button>}
                {recentShown > RECENT_STEP && <button onClick={() => setRecentShown(RECENT_STEP)} className={MORE}>Show fewer</button>}
              </div>
            )}
            {!paged && older > 0 && (
              <button onClick={() => toggleOlder(key)} className={MORE}>
                {showOlder[key] ? (leftTray ? 'Show fewer' : 'Hide older') : `${older} ${leftTray ? 'more' : 'older'}`}
              </button>
            )}
          </>
        )}
      </GroupBlock>
    );
  };

  return (
    <aside className="glass safe-t flex h-full min-h-0 flex-col overflow-hidden max-md:border-0 md:rounded-2xl">
      {devices && !locked && <DevicesPanel onClose={() => setDevices(false)} />}
      {usage && <UsagePanel onClose={() => setUsage(false)} />}
      {healthOpen && !locked && <HealthPanel onClose={() => setHealthOpen(false)} />}
      {guideOpen && !locked && <GuideModal onClose={() => setGuideOpen(false)} />}
      {!locked && ask?.what === 'rename' && (
        <PromptModal title="Rename group" label="Group name" initialValue={ask.group.name} submitLabel="Rename" maxLength={60} onSubmit={async (name) => { await renameGroup(ask.group.id, name); }} onClose={() => setAsk(null)} />
      )}
      {!locked && ask?.what === 'newGroup' && (
        <PromptModal title="New group" label="Group name" submitLabel="Create and move" maxLength={60} onSubmit={async (name) => { const gid = await createGroup(name); if (gid) await moveToGroup(ask.sid, gid); }} onClose={() => setAsk(null)} />
      )}
      {!locked && ask?.what === 'takeOver' && (
        <ConfirmModal
          title={`Take over ${ask.n} idle terminal session${ask.n > 1 ? 's' : ''}?`}
          message="Their terminal tabs drop to a shell prompt; each continues here with its history. Busy ones, ones waiting for an answer, and ones with background tasks stay in the terminal."
          confirmLabel="Take over"
          onConfirm={() => { askNotifications(); void takeOverAll(); }}
          onClose={() => setAsk(null)}
        />
      )}
      <div className="flex items-center gap-2 px-3 pt-3 pb-2">
        <Emblem size={28} live={connected && working > 0} title={!connected ? 'Reconnecting' : working ? `Connected, ${working} working` : 'Connected'} className={connected ? '' : 'pulse text-danger'} />
        <span className="mr-auto truncate font-bold tracking-tight">Switch<span className="font-normal text-mute">board</span></span>
        {!locked && <button onClick={() => setDevices(true)} className="flex items-center gap-1 rounded-lg border border-line px-2 py-1 text-xs text-mute hover:bg-sunk hover:text-ink" title="Phone and other devices" aria-label="Phone and other devices">
          <Icon name="phone" size={13} /> Phone
        </button>}
        <button
          onClick={() => { setNewDraft({ name: '', groupId: null }); select('new'); }}
          className="bright flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-bold"
        >
          <Icon name="plus" size={13} /> New
        </button>
      </div>
      {fleet && !locked && (
        <div className="px-3 pb-2">
          <button
            // The owner's own fleet page when the reading names one (a dashboard, say), else the Fleet screen here.
            onClick={() => (fleet.tape?.home ? window.open(fleet.tape.home, '_blank', 'noopener') : select('fleet'))}
            aria-current={current === 'fleet' ? 'page' : undefined}
            className={`flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-md border px-2 py-1.5 text-left text-xs max-md:py-2 ${current === 'fleet' ? 'border-accent bg-accent-soft' : 'border-line hover:bg-sunk'}`}
            title={fleet.tape?.home ? 'Open the fleet in its own app (new tab)' : 'What your agents and timed jobs did, and what waits on you'}
          >
            <Icon name="lanes" size={13} className="text-mute" /> <span className="font-bold">Fleet</span>
            {!fleet.tape ? <span className="text-faint">could not be read</span> : (
              <>
                {failing > 0 && <span className="rounded-full bg-danger-soft px-1.5 py-px font-bold text-danger-ink">{failing} failing</span>}
                {waitingOn > 0 && <span className="rounded-full bg-warn-soft px-1.5 py-px font-bold text-warn-ink">{waitingOn} waiting</span>}
                {!failing && !waitingOn && <span className="text-faint">nothing failing or waiting</span>}
                {/* A reading that is not current says from when it is. */}
                {(fleet.failed || now - fleet.at > 15 * 60_000) && <span className="ml-auto text-faint">as of {clock(fleet.at)}</span>}
              </>
            )}
          </button>
        </div>
      )}
      {idleTerminals > 0 && !locked && (
        <div className="px-3 pb-2">
          <button
            onClick={() => setAsk({ what: 'takeOver', n: idleTerminals })}
            className="w-full rounded-md border border-line px-2 py-1 text-left text-xs text-mute hover:bg-sunk hover:text-ink"
            title="Moves them here, so you can type to them from this page"
          >
            Take over {idleTerminals} idle terminal{idleTerminals > 1 ? 's' : ''}
          </button>
        </div>
      )}
      <div className="px-3 pb-1">
        <label className="flex items-center gap-2 rounded-xl border border-line bg-bg px-2.5 py-1.5 focus-within:border-accent">
          <Icon name="search" size={14} className="text-faint" />
          <input
            ref={searchRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape') { setQuery(''); e.currentTarget.blur(); } if (e.key === 'Enter' && found?.[0]) { openSession(found[0].id); setQuery(''); } }}
            placeholder="Search sessions"
            className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-faint"
          />
          {!isTouch() && !query && <kbd className="text-[10px] text-faint">Ctrl K</kbd>}
        </label>
      </div>
      {!found && <Tabs tab={tab} count={activeCount} />}
      <BossPills only={only} counts={counts} />
      {/* Keyed by view, so each opens at its top. */}
      <nav key={tab} aria-label="Sessions" className="min-h-0 flex-1 overflow-y-auto pb-6">
        {found ? (
          <div className="pt-2">
            {found.map((s) => <Row key={s.id} s={s} active={s.id === current} groups={groups} onNewGroup={askGroup} showGroup crew={flags.get(s.id)} />)}
            {!found.length && !said.length && !hits?.failed && (!hits && q.length >= 2 ? <div className="px-4 py-3 text-faint">Searching…</div>
              : only !== 'all' ? <NoneOf only={only} what="match that search" /> : <div className="px-4 py-3 text-faint">No match</div>)}
            {hits?.failed && <div className="px-4 py-3 text-xs text-faint">Could not search inside conversations just now. Titles above are still filtered.</div>}
            {hits && said.length > 0 && (
              <>
                <div className="px-3 pt-3 pb-1 text-xs font-bold text-mute">In conversations</div>
                {said.map((h) => <FoundIn key={h.id} h={h} s={sessions[h.id]} q={hits.q} />)}
              </>
            )}
            {hits && hits.indexing > 0 && (
              <div className="px-4 py-2 text-xs text-faint">Still reading {hits.indexing} conversation{hits.indexing > 1 ? 's' : ''}, so this may not be everything yet.</div>
            )}
          </div>
        ) : tab === 'active' ? (
          <div role="tabpanel" id="session-view" aria-labelledby="session-tab-active">
            {queue.length > 0 && section('queue', 'Needs you', queue)}
            {inPlay.length > 0 && section('inplay', 'In play', inPlay)}
            {lastDay.length > 0 && section('lastday', 'Last 24 hours', lastDay)}
            {!activeCount && (only !== 'all' ? <NoneOf only={only} what="were active in the last 24 hours" /> : <div className="px-4 py-3 text-xs text-faint">Nothing active in the last 24 hours. Switch to Recent or All to browse older chats.</div>)}
          </div>
        ) : tab === 'recent' ? (
          <div role="tabpanel" id="session-view" aria-labelledby="session-tab-recent">
            {allRecent.slice(0, timelineShown).map((s, i, xs) => {
              const b = timeBucket(s.lastAt, now);
              return (
                <Fragment key={s.id}>
                  {(!i || timeBucket(xs[i - 1].lastAt, now) !== b) && <div className="sticky top-0 z-10 bg-solid px-3 pt-3 pb-1 text-xs font-bold text-mute">{BUCKETS[b]}</div>}
                  <Row s={s} active={s.id === current} groups={groups} onNewGroup={askGroup} showTag crew={flags.get(s.id)} />
                </Fragment>
              );
            })}
            {allRecent.length > timelineShown && (
              <div className="flex flex-wrap pt-1">
                <button onClick={() => setTimelineShown(timelineShown + TIMELINE_STEP)} className={MORE}>{moreWord(TIMELINE_STEP, allRecent.length - timelineShown)}</button>
                <button onClick={() => setTimelineShown(Infinity)} className={MORE}>Show all</button>
              </div>
            )}
            {!allRecent.length && (only !== 'all' ? <NoneOf only={only} what="here yet" /> : <div className="px-4 py-3 text-xs text-faint">No sessions yet.</div>)}
          </div>
        ) : (
          <div role="tabpanel" id="session-view" aria-labelledby="session-tab-all">
            {queue.length > 0 && section('queue', 'Needs you', queue)}
            {left.length > 0 && section('left', 'Left unfinished', left)}
            {allRecent.length > 0 && section('recent', 'Recent', allRecent)}
            {/* An empty group is still a place to drop a chat, so it goes only while a filter is what emptied it. */}
            {groups.map((g, i) => (only === 'all' || byGroup.has(g.id)) && section(`g:${g.id}`, g.name, byGroup.get(g.id) ?? [], g, i))}
            {(only === 'all' || byGroup.has(null)) && section('ungrouped', groups.length ? 'No group' : 'Sessions', byGroup.get(null) ?? [])}
            {others.length > 0 && section('others', 'Other programs', others)}
            {only !== 'all' && !queue.length && !allRecent.length && !others.length && <NoneOf only={only} what="here yet" />}
            {!locked && <div className="mt-3 px-3">
              {addingGroup ? (
                <input
                  autoFocus
                  placeholder="Group name, Enter to add"
                  className="w-full rounded-md border border-accent bg-bg px-2 py-1 outline-none"
                  onBlur={() => setAddingGroup(false)}
                  onKeyDown={async (e) => {
                    if (e.key === 'Escape') setAddingGroup(false);
                    if (e.key === 'Enter' && e.currentTarget.value.trim()) { await createGroup(e.currentTarget.value.trim()); setAddingGroup(false); }
                  }}
                />
              ) : (
                <button onClick={() => setAddingGroup(true)} className="flex items-center gap-1 text-xs text-faint hover:text-ink">
                  <Icon name="plus" size={12} /> New group
                </button>
              )}
            </div>}
            {stale > 0 && !locked && (
              <button onClick={() => archiveIdle(STALE_DAYS)} className="mt-2 flex items-center gap-1 px-3 py-1 text-xs text-faint hover:text-ink" title="Closed, unpinned sessions with nothing new for a week. One undo brings them all back.">
                <Icon name="archive" size={12} /> Archive {stale} idle over {STALE_DAYS} days
              </button>
            )}
            {archived.length > 0 && (
              <div className="mt-2">
                <button onClick={toggleArchived} className="flex items-center gap-1 px-3 py-1 text-xs text-faint hover:text-ink">
                  <Icon name="archive" size={12} /> {showArchived ? 'Hide' : 'Show'} archived ({archived.length})
                </button>
                {showArchived && archived.map((s) => <Row key={s.id} s={s} active={s.id === current} groups={groups} onNewGroup={askGroup} crew={flags.get(s.id)} />)}
              </div>
            )}
          </div>
        )}
      </nav>
      <div className="safe-b border-t border-line">
        {!locked && (
          <div className="flex">
            {/* The strip shortens to make room, so the two keep to one line on the narrowest phone. */}
            <div className="min-w-0 flex-1"><HealthStrip onOpen={() => setHealthOpen(true)} /></div>
            <button onClick={() => setGuideOpen(true)} className="flex shrink-0 items-center gap-1 border-b border-l border-line px-3 py-1.5 text-[11px] text-mute hover:bg-sunk hover:text-ink" title="Where your rules, knowledge and data live">
              <Icon name="file" size={12} /> Guide
            </button>
          </div>
        )}
        {/* A window and its number never part ways when the line wraps. */}
        <button onClick={() => setUsage(true)} className="flex w-full flex-wrap gap-x-3 gap-y-1 px-3 py-1.5 text-left text-[11px] text-mute hover:bg-sunk hover:text-ink" title="Open usage: reset times, by model, other tools">
          {plan.length ? <span>Claude used:</span> : 'Usage'}
          {plan.map((w) => (
            <span key={w.key} className="whitespace-nowrap">
              {w.short} {w.pct}%
              <span className="mt-px block h-0.5 overflow-hidden rounded-full bg-line">
                <span className={`block h-full ${w.pct >= 100 ? 'bg-danger' : w.pct >= 80 ? 'bg-warn' : 'bg-accent'}`} style={{ width: `${Math.min(100, w.pct > 0 ? Math.max(6, w.pct) : 0)}%` }} />
              </span>
            </span>
          ))}
        </button>
        {!locked && (
          <div className="flex items-center justify-between gap-2 px-3 pt-0.5 pb-2 text-[11px] text-faint">
            <span id="boss-switch">New chats go to</span>
            <div role="radiogroup" aria-labelledby="boss-switch" className="grid grid-cols-3 gap-0.5 rounded-lg border border-line bg-bg p-0.5">
              {(['gemini', 'claude', 'codex'] as const).map((b) => (
                <button key={b} data-boss={b} role="radio" aria-checked={boss === b} onClick={() => boss !== b && setBoss(b)}
                  title={`${fullNameOf(b)} runs every new chat.${RUNS[b]()}`}
                  className="pick min-w-0 truncate rounded-md px-2 py-px max-md:py-1.5">
                  {nameOf(b)}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}

/** "Show 15 more (40 left)"; the last step names what is really there. */
const moreWord = (step: number, left: number) => `Show ${Math.min(step, left)} more (${left} left)`;

/** The three views of the list. One stop for the Tab key; Left, Right, Home and End move between them. */
function Tabs({ tab, count }: { tab: SidebarTab; count: number }) {
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
    const at = TABS.findIndex(([k]) => k === tab), n = TABS.length;
    const to = e.key === 'ArrowLeft' ? (at + n - 1) % n : e.key === 'ArrowRight' ? (at + 1) % n : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : -1;
    if (to < 0) return;
    e.preventDefault();
    setSidebarTab(TABS[to][0]);
    (e.currentTarget.children[to] as HTMLElement).focus();
  };
  return (
    <div className="px-3 pt-1 pb-1">
      <div role="tablist" aria-label="Session view" onKeyDown={onKeyDown} className="grid grid-cols-3 gap-1 rounded-xl border border-line bg-bg p-0.5 text-xs">
        {TABS.map(([k, label]) => (
          <button key={k} id={`session-tab-${k}`} role="tab" aria-selected={tab === k} aria-controls={tab === k ? 'session-view' : undefined} tabIndex={tab === k ? 0 : -1} onClick={() => setSidebarTab(k)}
            className={`flex items-center justify-center gap-1 rounded-[.6rem] px-2 py-1 font-bold transition-colors max-md:py-1.5 ${tab === k ? 'bg-sunk text-ink shadow-[var(--hi)]' : 'text-mute hover:text-ink'}`}>
            {label}
            {k === 'active' && count > 0 && <span className="rounded-full bg-accent-soft px-1.5 text-[11px] text-accent-ink">{count}</span>}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Whose chats the list shows, over whichever view or search is up. The counts are of chats not archived. */
function BossPills({ only, counts }: { only: BossFilter; counts: Record<BossFilter, number> }) {
  return (
    <div role="group" aria-label="Show chats with" className="flex flex-wrap items-center gap-1 px-3 pt-0.5 pb-1.5 text-xs text-faint">
      {SHOW.map((k) => (
        <button key={k} data-boss={k === 'all' ? 'neutral' : k} aria-pressed={only === k} onClick={() => setBossFilter(k)} className="pick flex items-center gap-1 rounded-full px-2 py-0.5 max-md:py-1.5">
          {k !== 'all' && <span aria-hidden="true" className="size-1.5 rounded-full bg-accent opacity-80" />}
          {k === 'all' ? 'All' : nameOf(k)} <span className="text-[11px] tabular-nums opacity-85">{counts[k]}</span>
        </button>
      ))}
    </div>
  );
}

/** The boss filter left nothing to show: says so, and takes it off. */
const NoneOf = ({ only, what }: { only: BossFilter; what: string }) => (
  <div className="flex flex-col items-center gap-3 px-4 py-6 text-center text-xs text-mute">
    <p>No {only === 'all' ? '' : nameOf(only)} chats {what}.</p>
    <button onClick={() => setBossFilter('all')} className="bright rounded-lg px-3 py-1.5 font-bold">Show all chats</button>
  </div>
);

function move(groups: Group[], i: number, d: number) {
  const ids = groups.map((g) => g.id);
  const j = i + d;
  if (j < 0 || j >= ids.length) return;
  [ids[i], ids[j]] = [ids[j], ids[i]];
  reorderGroups(ids);
}

function GroupBlock({ dropTo, canDrop, className = '', children }: { dropTo: string | null; canDrop: boolean; className?: string; children: React.ReactNode }) {
  const [over, setOver] = useState(false);
  const accepts = (e: DragEvent) => canDrop && e.dataTransfer.types.includes('application/x-sb-session');
  return (
    <div
      onDragOver={(e) => { if (accepts(e)) { e.preventDefault(); setOver(true); } }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        setOver(false);
        const id = e.dataTransfer.getData('application/x-sb-session');
        if (id && canDrop) moveToGroup(id, dropTo);
      }}
      className={`rounded-lg ${className} ${over ? 'bg-accent-soft outline-1 outline-accent' : ''}`}
    >
      {children}
    </div>
  );
}

const WHO: Record<string, string> = { user: 'You', tool: 'Tool', heartbeat: 'Heartbeat', worker_result: 'Worker', worker_assignment: 'Brief' };

/** One session the searched words were said in: its best few matches, each opening the session at that message. */
function FoundIn({ h, s, q }: { h: Found; s: Session; q: string }) {
  // Each word is marked on its own: a quoted phrase can run across bold or code in the rendered message.
  const words = q.toLowerCase().replaceAll('"', ' ').split(/\s+/).filter(Boolean);
  return (
    <div className="mx-1.5 mb-1.5">
      <button data-boss={bossOf(s)} onClick={() => openSession(s.id)} className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-sunk/60">
        <BossTag s={s} />
        <span className={`min-w-0 flex-1 truncate ${s.archived ? 'text-mute' : ''}`}>{s.title}</span>
        <span className="shrink-0 text-[11px] text-faint">{h.n} match{h.n > 1 ? 'es' : ''}</span>
      </button>
      {h.hits.map((x) => (
        <button key={x.key} onClick={() => openSession(s.id, { key: x.key, words })} className="block w-full rounded-md py-0.5 pr-2 pl-5 text-left text-xs text-mute hover:bg-sunk/60 hover:text-ink">
          <span className="line-clamp-2 break-words">
            <span className="text-faint">{(x.k === 'text' ? nameOf(bossOf(s)) : WHO[x.k]) ?? ''} · {ago(x.at)}: </span>
            {x.snip.split(/[\x01\x02]/).map((t, i) => (i % 2 ? <mark key={i}>{t}</mark> : t))}
          </span>
        </button>
      ))}
    </div>
  );
}

/** One session. `depth`: how far it sits under the parent it was branched from (0 = on its own). */
/** `onNewGroup`: ask for a new group to move it to (the list holds the one dialog, not each row). */
/** `why`: show under the title what was left unfinished in it (the Left unfinished tray). */
/** `showSummary`: show under the title what it needs from the owner (the Needs you tray). */
/** `crew`: one of its workers needs an answer, is being tried again, or is working (the worker itself stays off the list). */
function Row({ s, active, groups, onNewGroup, showGroup, showTag, why, showSummary, crew, depth = 0 }: { s: Session; active: boolean; groups: Group[]; onNewGroup: (sid: string) => void; showGroup?: boolean; showTag?: boolean; why?: boolean; showSummary?: boolean; crew?: CrewFlag; depth?: number }) {
  const locked = useStore((st) => st.phoneLocked); // then a row only opens its chat
  const [editing, setEditing] = useState(false);
  useEffect(() => { if (locked) setEditing(false); }, [locked]);
  const input = useRef<HTMLInputElement>(null);
  const group = groups.find((g) => g.id === s.groupId);
  const groupName = group?.name;
  const items: MenuItem[] = [
    { label: 'Rename', onClick: () => setEditing(true) },
    {
      label: 'Move to',
      sub: [
        ...groups.map((g) => ({ label: g.name, disabled: g.id === s.groupId, onClick: () => moveToGroup(s.id, g.id) })),
        ...(s.groupId ? [{ label: 'No group', onClick: () => moveToGroup(s.id, null) }] : []),
        { label: 'New group…', onClick: () => onNewGroup(s.id) },
      ],
    },
    { label: s.pinned ? 'Unpin' : 'Pin to top', onClick: () => setPinned(s.id, !s.pinned) },
    { label: s.archived ? 'Restore' : 'Archive', onClick: () => setArchived(s.id, !s.archived) },
    ...(s.automation || s.archived ? [] : [{ label: s.markedDone ? 'Mark not done' : 'Mark done', hint: s.markedDone ? undefined : 'off Left unfinished', onClick: () => setDone(s.id, !s.markedDone) }]),
  ];
  const leftIn = why ? leftOf(s) : null;
  const summary = showSummary ? needsYouSummary(s) : null;
  const word = rowWord(s);
  // What the one line leaves out, for a pointer resting on it.
  const detail = [
    word?.text ?? '',
    s.where !== 'closed' ? WHERE[s.where] : '',
    s.bgTasks ? `${s.bgTasks} background` : '',
    s.liveName && s.where !== 'here' ? s.liveName : '',
    ago(s.lastAt),
  ].filter(Boolean).join(' · ');
  return (
    <div
      data-sid={s.id}
      data-boss={bossOf(s)}
      draggable={!editing && !isTouch() && !locked}
      onDragStart={(e) => { e.dataTransfer.setData('application/x-sb-session', s.id); e.dataTransfer.effectAllowed = 'move'; }}
      onClick={() => !editing && openSession(s.id)}
      // Indented under its parent (the row's own margin is 0.375rem); three levels at most, so the title keeps its room.
      style={depth ? { marginLeft: `${0.375 + Math.min(depth, 3) * 0.875}rem` } : undefined}
      className={`group/r relative mx-1.5 flex min-h-11 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 md:min-h-0 border ${active ? 'border-line bg-sunk shadow-[var(--hi)]' : 'border-transparent hover:bg-sunk/60'}`}
    >
      {active && <span className="absolute top-1.5 bottom-1.5 left-0 w-0.5 rounded bg-accent" />}
      <StatusDot s={s} />
      <BossTag s={s} />
      <div className="min-w-0 flex-1">
        {editing && !locked ? (
          <input
            ref={input}
            autoFocus
            defaultValue={s.name ?? s.title}
            onClick={(e) => e.stopPropagation()}
            onFocus={(e) => e.currentTarget.select()}
            onBlur={() => setEditing(false)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setEditing(false);
              if (e.key === 'Enter') { const v = e.currentTarget.value.trim(); setEditing(false); if (v !== (s.name ?? s.title)) rename(s.id, v === s.claudeTitle ? '' : v); }
            }}
            className="w-full rounded border border-accent bg-bg px-1 outline-none"
          />
        ) : (
          <div className={`truncate ${s.unread ? 'font-bold' : ''} ${s.archived ? 'text-mute' : ''}`} onDoubleClick={(e) => { e.stopPropagation(); setEditing(!locked); }}>
            {s.pinned && <><Icon name="pin" size={12} className="mr-1 inline -translate-y-px text-accent-ink" /><span className="sr-only">Pinned: </span></>}
            {s.branchOf && <><Icon name="branch" size={12} className="mr-1 inline -translate-y-px text-faint" /><span className="sr-only">Branch: </span></>}
            {s.title}
          </div>
        )}
        {summary && <div className="truncate text-[11px] text-mute" title={summary}>{summary}</div>}
        {leftIn && (
          <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-mute" title={leftIn.line}>
            <span className="shrink-0"><StateWord w={leftWord(leftIn.state)} /></span>
            <span className="truncate">{leftIn.line.replace(/^(Left|Needs you): /, '')}</span>
          </div>
        )}
      </div>
      {crew && <CrewTag flag={crew} />}
      {showGroup && groupName && <span className="max-w-24 shrink-0 truncate text-[11px] text-faint">{groupName}</span>}
      {showTag && group && !isVoiceGroup(group) && <><GroupTag g={group} /><span className="sr-only">in {group.name}</span></>}
      <span className="flex shrink-0 items-center gap-1 text-[11px] text-faint" title={detail}>
        {s.where === 'terminal' ? <><Icon name="terminal" size={12} /><span className="sr-only">in a terminal</span></>
          : (s.where === 'background' || s.where === 'headless') && WHERE[s.where]}
        {word ? <StateWord w={word} /> : ago(s.lastAt)}
      </span>
      {!locked && <Menu
        items={items}
        trigger={(open) => (
          <button onClick={open} aria-label="Session menu" className={`shrink-0 rounded p-0.5 text-faint hover:bg-panel hover:text-ink ${isTouch() ? '' : 'opacity-0 group-hover/r:opacity-100'}`}>
            <Icon name="more" size={14} />
          </button>
        )}
      />}
    </div>
  );
}
