// Saved setups: the launch choices used together, under a name, with an extra instruction and a note on when to use it
// (server/crew.ts). The new-chat form lists the ones of the current boss; a Gemini boss reads the notes before it hands work off.
import { useEffect, useRef, useState } from 'react';
import { useStore, saveSetup, deleteSetup, toast, MODELS, EFFORTS, MODES, codexEfforts, type Setup } from './store';
import { Modal } from './ui';
import { BOSSES, fullNameOf, nameOf } from './called';
import { RulesModal } from './RulesModal';
import { isSetupDirty, type SetupDraft } from './setup-draft';

const FIELD = 'w-full min-w-0 rounded-md border border-line bg-bg px-1.5 py-1 text-xs text-ink max-md:py-2';
const LABEL = 'flex min-w-0 flex-col gap-0.5 text-[11px] text-mute';
const BTN = 'rounded-md border border-line px-2 py-1 text-xs hover:bg-sunk disabled:opacity-40';
const SAVE_TIMEOUT_MS = 15_000;

/** `boss`: who a new setup is for, until picked otherwise. */
export function SetupsPanel({ boss, onClose }: { boss: Setup['boss']; onClose: () => void }) {
  const all = useStore((s) => s.setups);
  const fams = useStore((s) => s.gemini);
  const codexModels = useStore((s) => s.codexModels);
  const router = useStore((s) => s.router);
  const [edit, setEdit] = useState<SetupDraft | null>(null);
  const [initial, setInitial] = useState<SetupDraft | null>(null); // the form as it was opened
  const [confirmDiscard, setConfirmDiscard] = useState(false); // leaving was asked for with changes not saved
  const [saving, setSaving] = useState(false);
  const saveCtl = useRef<AbortController | null>(null);
  const saveSeq = useRef(0);
  const phoneLocked = useStore((s) => s.phoneLocked);
  const [preview, setPreview] = useState(false); // closes itself when the phone locks
  const [sure, setSure] = useState<string | null>(null); // a delete is asked twice: it cannot be undone
  useEffect(() => () => { saveSeq.current++; saveCtl.current?.abort(); }, []);
  const famName = (id: string | null) => fams.find((f) => f.id === id)?.name ?? id ?? 'default';
  const levels = edit?.boss === 'gemini' ? fams.find((f) => f.id === edit.model)?.efforts ?? fams[0]?.efforts ?? [] : edit?.boss === 'codex' ? codexEfforts(edit.model === 'auto' ? null : edit.model, codexModels) : EFFORTS;
  const dirty = !!edit && !!initial && isSetupDirty(initial, edit);
  const cancelInFlightSave = (reason?: string) => {
    saveSeq.current++;
    saveCtl.current?.abort();
    saveCtl.current = null;
    setSaving(false);
    if (reason) toast(reason, { level: 'error' });
  };
  const put = (patch: Partial<SetupDraft>) => { setConfirmDiscard(false); setEdit((e) => e && { ...e, ...patch }); };
  const openForm = (d: SetupDraft) => { cancelInFlightSave(); setSure(null); setConfirmDiscard(false); setInitial(d); setEdit(d); };
  const toList = () => { cancelInFlightSave(); setSure(null); setConfirmDiscard(false); setEdit(null); };
  /** May the form go away? If a save is running, abort it first; if changes remain, ask before discarding. */
  const mayLeave = () => {
    if (saving) { cancelInFlightSave('Save cancelled. Your changes are still here.'); return false; }
    if (dirty) setConfirmDiscard(true);
    return !dirty;
  };
  const save = async () => {
    if (!edit || saving) return;
    const seq = ++saveSeq.current;
    const ctl = new AbortController();
    saveCtl.current = ctl;
    let timedOut = false;
    const timer = window.setTimeout(() => { timedOut = true; ctl.abort(); }, SAVE_TIMEOUT_MS);
    setSaving(true);
    try {
      const ok = await saveSetup(edit, ctl.signal);
      if (saveSeq.current !== seq) return;
      if (timedOut) { toast('Save timed out. Your changes are still here.', { level: 'error' }); return; }
      if (ok) toList();
    } finally {
      clearTimeout(timer);
      if (saveSeq.current === seq) { saveCtl.current = null; setSaving(false); }
    }
  };

  if (edit) return (
    <>
    <Modal title={edit.id ? 'Edit setup' : 'New setup'} onClose={onClose} guardClose={mayLeave}>
      <form onSubmit={(ev) => { ev.preventDefault(); void save(); }} className="space-y-2">
      <fieldset disabled={saving} className="grid min-w-0 grid-cols-2 gap-x-3 gap-y-2">
        <label className={`${LABEL} col-span-2`}>Name
          <input required maxLength={60} value={edit.name ?? ''} onChange={(e) => put({ name: e.target.value })} placeholder="Quick answers, Deep think, Coder" className={FIELD} />
        </label>
        <label className={LABEL}>Runs on
          <select value={edit.boss} onChange={(e) => put({ boss: e.target.value as Setup['boss'], model: null, effort: null, ...(e.target.value !== 'claude' && edit.mode === 'auto' ? { mode: 'manual' } : {}) })} className={FIELD}>
            {BOSSES.map((b) => <option key={b} value={b}>{fullNameOf(b)}</option>)}
          </select>
        </label>
        <label className={LABEL}>Permissions
          <select value={edit.mode ?? 'bypassPermissions'} onChange={(e) => put({ mode: e.target.value })} className={FIELD}>
            {MODES.filter(([k]) => edit.boss === 'claude' || k !== 'auto').map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </select>
        </label>
        <label className={LABEL}>Model
          <select value={edit.model ?? ''} onChange={(e) => put({ model: e.target.value || null, ...(edit.boss === 'codex' && edit.effort && !codexEfforts(e.target.value === 'auto' ? null : e.target.value, codexModels).includes(edit.effort) ? { effort: null } : {}) })} className={FIELD}>
            <option value="">Default</option>
            {edit.boss === 'gemini' ? fams.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)
              : edit.boss === 'codex' ? <>
                <option value="auto">Auto</option>
                {edit.model && edit.model !== 'auto' && !codexModels.some((m) => m.id === edit.model) && <option value={edit.model}>{edit.model}</option>}
                {codexModels.map((m) => <option key={m.id} value={m.id}>{m.id}</option>)}
              </>
              : <>{router && <option value="auto">Auto</option>}{MODELS.map((m) => <option key={m} value={m}>{m}</option>)}</>}
          </select>
        </label>
        <label className={LABEL}>Effort
          <select value={edit.effort ?? ''} onChange={(e) => put({ effort: e.target.value || null })} className={FIELD}>
            <option value="">Default</option>
            {levels.map((x) => <option key={x} value={x}>{x}</option>)}
          </select>
        </label>
        <label className={`${LABEL} col-span-2`}>When to use ({nameOf('gemini')} reads this before handing work off)
          <textarea rows={2} maxLength={600} value={edit.notes ?? ''} onChange={(e) => put({ notes: e.target.value })} placeholder="Use for quick questions and small lookups." className={FIELD} />
        </label>
        <label className={`${LABEL} col-span-2`}>Extra instruction (optional; added after your standing rules, which still win)
          <textarea rows={4} maxLength={4000} value={edit.prompt ?? ''} onChange={(e) => put({ prompt: e.target.value })} className={FIELD} />
        </label>
        {edit.boss === 'claude' && <p className="col-span-2 text-[11px] text-faint">When {nameOf('gemini')} starts a {nameOf('claude')} worker with this setup, the note and the extra instruction are used. The worker's model and effort always come from the server's settings.</p>}
        {!phoneLocked && (edit.boss !== 'claude' || !!edit.prompt?.trim()) && <div className="col-span-2"><button type="button" onClick={() => setPreview(true)} className={BTN}>Preview rules</button></div>}
      </fieldset>
      {confirmDiscard && dirty && !saving && (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-lg border border-warn/40 bg-warn-soft px-3 py-2 text-xs text-warn-ink">
          <span className="mr-auto">You have unsaved changes.</span>
          {/* Focused, so it is scrolled into view on a small screen and the keys stay with it. */}
          <button type="button" autoFocus onClick={() => setConfirmDiscard(false)} className="rounded-md border border-warn/40 px-2 py-1 font-bold">Keep editing</button>
          <button type="button" onClick={toList} className="rounded-md border border-warn/40 px-2 py-1">Discard changes</button>
        </div>
      )}
      <div className="mt-1 flex flex-wrap items-center gap-2 border-t border-line pt-3">
        <span role="status" className="mr-auto text-[11px] text-mute">{saving ? 'Saving…' : dirty ? 'Unsaved changes' : ''}</span>
        {dirty && !saving && <button type="button" onClick={() => { setConfirmDiscard(false); setEdit(initial); }} className={BTN} title="Put the form back to how it was opened">Discard</button>}
        <button type="button" onClick={() => { if (saving) cancelInFlightSave('Save cancelled. Your changes are still here.'); else if (mayLeave()) toList(); }} className={BTN}>{saving ? 'Cancel save' : 'Cancel'}</button>
        <button type="submit" disabled={saving || (edit.id ? !dirty : !edit.name?.trim())} className="go rounded-md px-3 py-1 text-xs font-bold disabled:opacity-40">Save</button>
      </div>
      </form>
    </Modal>
    {/* Beside the form's dialog, not in it: React passes a dialog's close event on to the dialogs around it. */}
    {preview && <RulesModal extra={{ name: edit.name || 'This setup', boss: edit.boss, text: edit.prompt ?? '' }} onClose={() => setPreview(false)} />}
    </>
  );

  return (
    <Modal title="Saved setups" onClose={onClose}>
      <p className="mb-3 text-xs text-mute">A setup is the choices you use together, under a name. Pick one when you start a chat. An open chat is never changed by editing its setup.</p>
      {all.length === 0 && <p className="mb-3 text-xs text-faint">None yet.</p>}
      <ul className="mb-3 space-y-2">
        {all.map((s) => (
          <li key={s.id} className="rounded-lg border border-line bg-bg p-2.5">
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <div className="truncate font-bold">{s.name}</div>
                <div className="truncate text-xs text-mute">{s.boss === 'gemini' ? `${fullNameOf('gemini')} · ${famName(s.model)}` : `${fullNameOf(s.boss)} · ${s.model ?? 'default'}`}{s.effort ? ` · ${s.effort}` : ''}{s.prompt ? ' · has an extra instruction' : ''}</div>
              </div>
              <button onClick={() => openForm(s)} className={BTN}>Edit</button>
              <button onClick={() => { if (sure === s.id) { setSure(null); void deleteSetup(s.id); } else setSure(s.id); }} className={BTN} aria-label={`${sure === s.id ? 'Really delete' : 'Delete'} ${s.name}`}>{sure === s.id ? 'Really delete' : 'Delete'}</button>
              {sure === s.id && <button onClick={() => setSure(null)} className={BTN} aria-label={`Keep ${s.name}`}>Cancel</button>}
            </div>
            {s.notes && <div className="mt-1 text-xs text-mute">{s.notes}</div>}
          </li>
        ))}
      </ul>
      <button onClick={() => openForm({ name: '', boss, model: null, effort: null, mode: null, prompt: '', notes: '' })} className={BTN}>New setup</button>
    </Modal>
  );
}
