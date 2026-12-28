// Phone access: pair a device (only from the computer), see paired devices, remove one.
import { useEffect, useState } from 'react';
import { useStore, loadDevices, pairDevice, removeDevice, signOutHere, setAlerts, testAlert, toast, loadVoicePasscode, saveVoicePasscode, clearVoicePasscode, type Device, type VoicePasscode } from './store';
import { Modal, ConfirmModal, ago } from './ui';
import { useVoice, setVoice, preview } from './voice';
import { nameOf } from './called';

export function DevicesPanel({ onClose }: { onClose: () => void }) {
  const via = useStore((s) => s.via);
  const alerts = useStore((s) => s.alerts);
  const [data, setData] = useState<{ publicOrigin: string; devices: Device[] } | null>(null);
  const [pair, setPair] = useState<{ url: string; expiresAt: number; qr: string } | null>(null);
  const [now, setNow] = useState(Date.now());
  const [removing, setRemoving] = useState<Device | null>(null);
  const refresh = async () => setData(await loadDevices());
  useEffect(() => { refresh(); }, []);
  useEffect(() => {
    if (!pair) return;
    const t = setInterval(() => { setNow(Date.now()); refresh(); }, 2000);
    return () => clearInterval(t);
  }, [pair]);
  const left = pair ? Math.max(0, Math.round((pair.expiresAt - now) / 1000)) : 0;
  const host = data?.publicOrigin ? new URL(data.publicOrigin).host : '';

  return (
    <>
    <Modal title="Phone and other devices" onClose={onClose}>
      <div className="mb-4 rounded-lg border border-line bg-bg p-3">
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <div className="font-bold">Alerts on this device</div>
            <div className="text-xs text-mute">
              {alerts === null ? 'This browser cannot show alerts while the app is closed.' : 'When a session finishes or needs an answer, also with the app closed.'}
            </div>
          </div>
          {alerts !== null && (
            <button onClick={() => setAlerts(alerts !== 'on')} aria-pressed={alerts === 'on'} className={`shrink-0 rounded-md px-3 py-1 text-xs font-bold ${alerts === 'on' ? 'go' : 'border border-line hover:bg-sunk'}`}>
              {alerts === 'on' ? 'On' : 'Off'}
            </button>
          )}
        </div>
        {alerts === 'on' && <button onClick={testAlert} className="mt-2 text-xs text-accent-ink underline">Send a test alert</button>}
      </div>
      <VoicePick />
      <PasscodePick />
      {!data ? <div className="text-faint">Loading…</div> : !data.publicOrigin ? (
        <div className="text-xs text-mute">Access from other devices is off on this instance.</div>
      ) : (
        <>
          <div className="mb-4 text-xs leading-relaxed text-mute">
            Other devices use <span className="font-bold text-ink">{host}</span> and sign in with a passkey (fingerprint or screen lock). No passwords. A device can only be added from this computer.
          </div>
          {via === 'local' && (
            pair && left > 0 ? (
              <div className="mb-4 rounded-lg border border-line bg-bg p-3 text-center">
                <div className="mx-auto w-56 rounded bg-white p-2"><img alt="Pairing QR code" src={`data:image/svg+xml;utf8,${encodeURIComponent(pair.qr)}`} className="w-full" /></div>
                <div className="mt-2 text-xs text-mute">Scan with the phone's camera, then tap Create passkey. One use, expires in {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}.</div>
                <button
                  onClick={() => navigator.clipboard?.writeText(pair.url).then(() => toast('Link copied. Open it on the new device.'))}
                  className="mt-2 text-xs text-accent-ink underline"
                >
                  Copy the link instead
                </button>
              </div>
            ) : (
              <button onClick={async () => setPair(await pairDevice())} className="mb-4 w-full go rounded-lg px-3 py-2 font-bold">
                Add a device
              </button>
            )
          )}
          <div className="mb-1 text-xs font-bold tracking-wide text-mute uppercase">Paired devices</div>
          {data.devices.length === 0 && <div className="py-2 text-xs text-faint">None yet.</div>}
          {data.devices.map((d) => (
            <div key={d.id} className="flex items-center gap-2 border-t border-line py-2">
              <div className="min-w-0 flex-1">
                <div className="truncate">{d.name ?? 'Device'}</div>
                <div className="text-[11px] text-faint">
                  added {ago(d.createdAt)} ago{d.lastUsedAt ? ` · last sign-in ${ago(d.lastUsedAt)}` : ''}{d.activeSessions ? ` · signed in` : ''}
                </div>
              </div>
              <button
                onClick={() => setRemoving(d)}
                className="rounded-md border border-line px-2 py-1 text-xs hover:bg-sunk"
              >
                Remove
              </button>
            </div>
          ))}
          {via === 'public' && (
            <button onClick={signOutHere} className="mt-4 w-full rounded-lg border border-line px-3 py-2 hover:bg-sunk">Sign out on this device</button>
          )}
        </>
      )}
    </Modal>
    {/* Beside the panel's dialog, not in it: React passes a dialog's close event on to the dialogs around it. */}
    {removing && (
      <ConfirmModal
        title={`Remove ${removing.name ?? 'this device'}?`}
        message="It is signed out everywhere and needs a new pairing to come back."
        confirmLabel="Remove"
        danger
        onConfirm={async () => { await removeDevice(removing.id); await refresh(); }}
        onClose={() => setRemoving(null)}
      />
    )}
    </>
  );
}

/** Which voice reads replies aloud on this device (the mic in the message box). */
function VoicePick() {
  const voices = useVoice((v) => v.voices);
  const voice = useVoice((v) => v.voice);
  const phase = useVoice((v) => v.phase);
  if (phase === 'off') return null;
  return (
    <div className="mb-4 rounded-lg border border-line bg-bg p-3">
      <div className="font-bold">Voice on this device</div>
      <div className="mb-2 text-xs text-mute">Reads replies aloud after you talk with the mic in the message box.</div>
      <div className="flex items-center gap-2">
        <select value={voice} onChange={(e) => setVoice(e.target.value)} className="min-w-0 flex-1 rounded-md border border-line bg-bg px-1.5 py-1 text-xs max-md:py-2" aria-label="Voice">
          {voices.map((v) => <option key={v.id} value={v.id}>{v.name}, {v.note}</option>)}
        </select>
        <button onClick={preview} disabled={phase === 'speaking' || phase === 'recording'} className="shrink-0 rounded-md border border-line px-3 py-1 text-xs hover:bg-sunk disabled:opacity-40">Play a sample</button>
      </div>
    </div>
  );
}

const FIELD = 'rounded-md border border-line bg-bg px-1.5 py-1 text-xs max-md:py-2';
const SMALL = 'shrink-0 rounded-md border border-line px-3 py-1 text-xs hover:bg-sunk disabled:opacity-40 max-md:py-2';
/** The passcode they can say to a locked phone. Set here or by scripts/voice-passcode.mjs; it is never shown again. */
function PasscodePick() {
  const byVoice = useStore((s) => s.voiceUntil !== null);
  const configured = useStore((s) => s.voicePasscodeConfigured); // another page may change it
  const [now, setNow] = useState<VoicePasscode | null>(null);
  const [phrase, setPhrase] = useState('');
  const [ttl, setTtl] = useState('10');
  const [busy, setBusy] = useState(false);
  const show = (p: VoicePasscode | null) => { if (p) { setNow(p); if (p.configured) setTtl(String(p.ttlMin)); } };
  useEffect(() => { void loadVoicePasscode().then(show); }, [configured]);
  const change = async (p: Promise<VoicePasscode | null>) => {
    setBusy(true);
    const j = await p;
    setBusy(false);
    if (j) { setPhrase(''); show(j); }
  };
  const min = Number(ttl), ok = phrase.trim().length > 0 && Number.isInteger(min) && min >= 1 && min <= 60;
  return (
    <div className="mb-4 rounded-lg border border-line bg-bg p-3">
      <div className="flex items-center gap-2">
        <div className="flex-1 font-bold">Voice passcode</div>
        <div className="text-xs text-mute">{!now ? '' : now.configured ? `Configured · ${now.ttlMin} min` : 'Not set'}</div>
      </div>
      <div className="mb-2 text-xs text-mute">Say “unlock” and this to your locked phone, and {nameOf('claude')} and {nameOf('gemini')} work as if it were unlocked for that many minutes. Letters and numbers, 4 to 80.</div>
      {byVoice ? <div className="text-xs text-mute">Unlock the phone itself to change this.</div> : (
        <form className="flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (ok && !busy) void change(saveVoicePasscode(phrase, min)); }}>
          <input type="password" autoComplete="off" value={phrase} maxLength={200} onChange={(e) => setPhrase(e.target.value)} placeholder={now?.configured ? 'New passcode' : 'Passcode'} aria-label="Voice passcode" className={`min-w-0 flex-1 ${FIELD}`} />
          <input type="number" min={1} max={60} step={1} value={ttl} onChange={(e) => setTtl(e.target.value)} aria-label="Minutes unlocked" title="Minutes unlocked" className={`w-14 ${FIELD}`} />
          <button type="submit" disabled={!ok || busy} className={SMALL}>Save</button>
          {now?.configured && <button type="button" disabled={busy} onClick={() => void change(clearVoicePasscode())} className={SMALL}>Clear</button>}
        </form>
      )}
    </div>
  );
}
