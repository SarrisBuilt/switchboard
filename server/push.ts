// Web Push: alerts that reach a device while the app is closed. The message is encrypted for
// the one browser that subscribed (RFC 8291), so the push service in between sees only its
// size and timing. Standard library only; test/push.test.ts pins the encryption to the RFC's
// own example.
import crypto from 'node:crypto';
import { config } from './config.ts';
import { meta, pushDb, type PushSub } from './db.ts';
import { stillValid } from './auth.ts';
import { UserError } from './engine.ts';

// How long a push service keeps an alert for a device that is offline. Short on purpose: a
// late "finished" is noise, and a device removed meanwhile gets nothing older than this.
const TTL_SEC = 600;
// The only hosts the daemon will ever POST to: the push services browsers hand out.
const SERVICES = ['googleapis.com', 'google.com', 'push.services.mozilla.com', 'notify.windows.com', 'push.apple.com'];

const b64 = (s: string) => Buffer.from(s, 'base64url');

// The key that tells a push service these messages come from this instance (VAPID, RFC 8292).
// Made once; a browser's subscription is bound to it. If the stored key cannot be read, alerts
// are off (no key is offered to browsers) and everything else runs: never replaced silently,
// since that would orphan every device's subscription.
let vapidKey: crypto.KeyObject | null = null;
/** What a browser subscribes with (the uncompressed P-256 point, base64url). Empty = alerts unavailable. */
export let publicKey = '';
try {
  if (!meta.get('vapid_key')) {
    meta.set('vapid_key', JSON.stringify(crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' })));
  }
  const jwk = JSON.parse(meta.get('vapid_key')!) as { x: string; y: string };
  vapidKey = crypto.createPrivateKey({ key: jwk, format: 'jwk' });
  publicKey = Buffer.concat([Buffer.from([4]), b64(jwk.x), b64(jwk.y)]).toString('base64url');
} catch {
  console.error('push alerts are off: the stored key (meta.vapid_key) could not be read');
}

/** The Authorization header for one push service: a 12 hour ES256 token naming it as audience. */
export function vapidHeader(endpoint: string, now = Date.now()): string {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const sub = config.publicOrigin || 'mailto:owner@localhost.invalid';
  const body = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub })}`;
  const sig = crypto.sign('sha256', Buffer.from(body), { key: vapidKey!, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `vapid t=${body}.${sig}, k=${publicKey}`;
}

/**
 * One aes128gcm record readable only by the subscribed browser (RFC 8291). `fixed` pins the
 * sender key and salt, which are otherwise fresh per message: only the RFC's example uses it.
 */
export function encrypt(payload: Buffer, p256dh: Buffer, auth: Buffer, fixed?: { priv: Buffer; salt: Buffer }): Buffer {
  const ecdh = crypto.createECDH('prime256v1');
  if (fixed) ecdh.setPrivateKey(fixed.priv); else ecdh.generateKeys();
  const sender = ecdh.getPublicKey();
  const salt = fixed?.salt ?? crypto.randomBytes(16);
  const hkdf = (ikm: Buffer, s: Buffer, info: Buffer | string, n: number) => Buffer.from(crypto.hkdfSync('sha256', ikm, s, info, n));
  const ikm = hkdf(ecdh.computeSecret(p256dh), auth, Buffer.concat([Buffer.from('WebPush: info\0'), p256dh, sender]), 32);
  const cipher = crypto.createCipheriv('aes-128-gcm', hkdf(ikm, salt, 'Content-Encoding: aes128gcm\0', 16), hkdf(ikm, salt, 'Content-Encoding: nonce\0', 12));
  // 0x02 after the text marks the last (here: only) record.
  const sealed = Buffer.concat([cipher.update(payload), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()]);
  const head = Buffer.alloc(21);
  salt.copy(head);
  head.writeUInt32BE(4096, 16);
  head[20] = sender.length;
  return Buffer.concat([head, sender, sealed]);
}

/** A subscription as the browser reports it, checked: a known push service over https and well-formed keys. */
export function checkSub(body: any): { endpoint: string; p256dh: string; auth: string } {
  let u: URL;
  try { u = new URL(String(body?.endpoint ?? '')); } catch { throw new UserError('Bad push subscription'); }
  const known = SERVICES.some((s) => u.hostname === s || u.hostname.endsWith(`.${s}`));
  if (u.protocol !== 'https:' || u.port || u.username || u.password || !known) {
    throw new UserError(`This browser's push service (${u.hostname}) is not one Switchboard sends to.`);
  }
  const p256dh = b64(String(body?.keys?.p256dh ?? ''));
  const auth = b64(String(body?.keys?.auth ?? ''));
  if (p256dh.length !== 65 || p256dh[0] !== 4 || auth.length !== 16) throw new UserError('Bad push subscription');
  return { endpoint: u.href, p256dh: p256dh.toString('base64url'), auth: auth.toString('base64url') };
}

export type Alert = { id?: string; title: string; body: string };

/** Send one alert to one subscription. Returns the push service's status (201 = accepted), 0 when it could not be reached. */
async function post(sub: PushSub, alert: Alert): Promise<number> {
  try {
    const res = await fetch(sub.endpoint, {
      method: 'POST',
      redirect: 'error', // never follow a push service somewhere else
      signal: AbortSignal.timeout(10_000),
      headers: {
        TTL: String(TTL_SEC), Urgency: 'high', 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream',
        Authorization: vapidHeader(sub.endpoint),
        // A newer alert for the same session replaces one still waiting for an offline device.
        ...(alert.id ? { Topic: alert.id.replaceAll('-', '').slice(0, 32) } : {}),
      },
      body: new Uint8Array(encrypt(Buffer.from(JSON.stringify(alert)), b64(sub.p256dh), b64(sub.auth))),
    });
    // The browser dropped this subscription: it will never work again.
    if (res.status === 404 || res.status === 410) pushDb.remove(sub.endpoint);
    return res.status;
  } catch {
    return 0;
  }
}

/** A subscription made over the public hostname is only as good as the sign-in that made it. */
const allowed = (sub: PushSub) => !sub.auth_session_id || stillValid({ id: sub.auth_session_id, credentialId: '', expiresAt: 0 });

/** Tell every device that asked for alerts. Never logs titles or endpoints. */
export async function alertAll(alert: Alert) {
  const subs = pushDb.all().filter((sub) => {
    if (allowed(sub)) return true;
    pushDb.remove(sub.endpoint); // signed out, expired or its device was removed
    return false;
  });
  if (!subs.length) return;
  const codes = await Promise.all(subs.map((sub) => post(sub, { ...alert, title: alert.title.slice(0, 120) })));
  const failed = codes.filter((c) => c !== 201);
  console.log(`push "${alert.body}" to ${subs.length} device${subs.length > 1 ? 's' : ''}${failed.length ? `, not accepted: ${failed.join(' ')}` : ''}`);
}

/** A test alert to one stored subscription; the push service's answer is the result. */
export async function testAlert(endpoint: string): Promise<number> {
  const sub = pushDb.all().find((s) => s.endpoint === endpoint);
  if (!sub || !allowed(sub)) throw new UserError('Alerts are not switched on for this device.');
  return post(sub, { title: 'Switchboard', body: 'Test alert: this device is set up.' });
}
