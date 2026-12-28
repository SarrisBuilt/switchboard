// Passkey sign-in for the public hostname. No passwords.
//
// - A device can only be added with a one-time pairing code created from the box itself
//   (localhost is the root of trust): 128-bit, 10 minutes, single use, consumed in the same
//   transaction that stores the new passkey.
// - Every WebAuthn ceremony is server-side, single use, 5 minutes, and bound to its kind
//   (and, for registration, to the pairing code that allowed it). Origin, RP ID and user
//   verification are always checked.
// - A sign-in yields a random 256-bit session token in an HttpOnly, SameSite=Strict cookie;
//   only its SHA-256 is stored. Sessions expire after 30 days and can be revoked; removing
//   a device revokes every session it created.
import crypto from 'node:crypto';
import {
  generateRegistrationOptions, verifyRegistrationResponse, generateAuthenticationOptions, verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import { authDb, meta, tx } from './db.ts';
import { config } from './config.ts';
import { UserError } from './engine.ts';

const CEREMONY_TTL = 5 * 60_000;
// Passkey answers come from the site, or from the Android app, whose origin is its signing key's hash.
const appOrigin = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(config.androidCertSha256)
  ? `android:apk-key-hash:${Buffer.from(config.androidCertSha256.replace(/:/g, ''), 'hex').toString('base64url')}` : '';
const origins = appOrigin ? [config.publicOrigin, appOrigin] : [config.publicOrigin];
const PAIR_TTL = 10 * 60_000;
export const SESSION_TTL = 30 * 86400_000;

type Ceremony = { kind: 'login' | 'register'; challenge: string; pairHash?: string; exp: number };
const ceremonies = new Map<string, Ceremony>();
const hits = new Map<string, { n: number; reset: number }>();

const copyBytes = (b: Uint8Array) => { const out = new Uint8Array(new ArrayBuffer(b.length)); out.set(b); return out; };
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const rand = (n: number) => crypto.randomBytes(n).toString('base64url');

function sweep() {
  const now = Date.now();
  for (const [k, c] of ceremonies) if (c.exp < now) ceremonies.delete(k);
  authDb.prunePairings();
  for (const [k, h] of hits) if (h.reset < now) hits.delete(k);
}
setInterval(sweep, 60_000).unref();
// Hard caps so unauthenticated traffic cannot grow memory without bound.
const MAX_CEREMONIES = 500;
function room() {
  sweep();
  if (ceremonies.size >= MAX_CEREMONIES) throw new UserError('Too many sign-in attempts in progress. Try again in a few minutes.');
}

function userId(): Uint8Array<ArrayBuffer> {
  // One owner. A stable user handle keeps all their passkeys under one account.
  let v = meta.get('webauthn_user');
  if (!v) { v = rand(16); meta.set('webauthn_user', v); }
  const bytes = Buffer.from(v, 'base64url');
  const out = new Uint8Array(new ArrayBuffer(bytes.length));
  out.set(bytes);
  return out;
}

/** Local UI only: a link that lets one new device create a passkey within 10 minutes. */
export function createPairing() {
  sweep();
  const code = rand(16);
  const exp = Date.now() + PAIR_TTL;
  // Stored hashed in the database, so a restart does not void a code mid-pairing.
  authDb.addPairing(sha(code), exp);
  // In the query, not after '#': some QR scanners and reused tabs drop the fragment.
  return { url: `${config.publicOrigin}/auth/?pair=${code}`, expiresAt: exp };
}

function takeCeremony(id: unknown, kind: Ceremony['kind']): Ceremony {
  sweep();
  const c = typeof id === 'string' ? ceremonies.get(id) : undefined;
  if (typeof id === 'string') ceremonies.delete(id); // single use, even when it fails
  if (!c || c.kind !== kind || c.exp < Date.now()) throw new UserError('That sign-in attempt expired. Try again.');
  return c;
}

export async function pairOptions(code: unknown) {
  sweep();
  if (typeof code !== 'string' || !authDb.pairingUsable(sha(code))) throw new UserError('This pairing link is used up or expired. Make a new one on the computer.');
  const options = await generateRegistrationOptions({
    rpName: 'Switchboard',
    rpID: config.rpID,
    userName: config.accountName,
    userDisplayName: config.accountName,
    userID: userId(),
    attestationType: 'none',
    excludeCredentials: authDb.credentials().map((c) => ({ id: c.id, transports: c.transports ? JSON.parse(c.transports) : undefined })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  room();
  const id = rand(18);
  ceremonies.set(id, { kind: 'register', challenge: options.challenge, pairHash: sha(code as string), exp: Date.now() + CEREMONY_TTL });
  return { ceremony: id, options };
}

export async function pairVerify(ceremony: unknown, response: any, name: string, client: { ip: string; ua: string }) {
  const c = takeCeremony(ceremony, 'register');
  const v = await verifyRegistrationResponse({
    response, expectedChallenge: c.challenge, expectedOrigin: origins, expectedRPID: config.rpID, requireUserVerification: true,
  }).catch((e) => { throw new UserError(`Passkey not accepted: ${e.message}`); });
  if (!v.verified || !v.registrationInfo) throw new UserError('Passkey not accepted.');
  return storePairing(c.pairHash!, v.registrationInfo.credential, name, client);
}

/** Code, passkey and first session in one transaction: a store that fails leaves the code usable. */
export function storePairing(pairHash: string, cred: { id: string; publicKey: Uint8Array; counter: number; transports?: string[] }, name: string, client: { ip: string; ua: string }) {
  return tx(() => {
    if (!authDb.usePairing(pairHash)) throw new UserError('This pairing link is used up or expired. Make a new one on the computer.');
    authDb.addCredential(cred.id, Buffer.from(cred.publicKey), cred.counter, JSON.stringify(cred.transports ?? []), name.slice(0, 60) || 'Device');
    return newSession(cred.id, client);
  });
}

export async function loginOptions() {
  room();
  const options = await generateAuthenticationOptions({ rpID: config.rpID, userVerification: 'required' });
  const id = rand(18);
  ceremonies.set(id, { kind: 'login', challenge: options.challenge, exp: Date.now() + CEREMONY_TTL });
  return { ceremony: id, options };
}

export async function loginVerify(ceremony: unknown, response: any, client: { ip: string; ua: string }) {
  const c = takeCeremony(ceremony, 'login');
  const cred = typeof response?.id === 'string' ? authDb.credential(response.id) : undefined;
  if (!cred || cred.revoked_at) throw new UserError('This passkey is not registered here (or was removed).');
  const v = await verifyAuthenticationResponse({
    response, expectedChallenge: c.challenge, expectedOrigin: origins, expectedRPID: config.rpID, requireUserVerification: true,
    credential: { id: cred.id, publicKey: copyBytes(cred.public_key), counter: cred.counter, transports: cred.transports ? JSON.parse(cred.transports) : undefined },
  }).catch((e) => { throw new UserError(`Sign-in not accepted: ${e.message}`); });
  if (!v.verified) throw new UserError('Sign-in not accepted.');
  authDb.used(cred.id, v.authenticationInfo.newCounter);
  return newSession(cred.id, client);
}

function newSession(credentialId: string, client: { ip: string; ua: string }) {
  const token = rand(32);
  authDb.addSession(rand(12), sha(token), credentialId, Date.now() + SESSION_TTL, client.ip, client.ua.slice(0, 200));
  return token;
}

export type AuthSession = { id: string; credentialId: string; expiresAt: number };

/** The live session behind a cookie header, or null. */
export function sessionFrom(cookieHeader: string | undefined): AuthSession | null {
  const token = parseCookies(cookieHeader)[config.cookieName];
  if (!token) return null;
  const s = authDb.sessionByHash(sha(token));
  if (!s || s.revoked_at || s.expires_at < Date.now() || s.cred_revoked) return null;
  authDb.seen(s.id);
  return { id: s.id, credentialId: s.credential_id, expiresAt: s.expires_at };
}

/** Still valid? (open sockets re-check this on every message.) */
export function stillValid(s: AuthSession) {
  const row = authDb.sessionById(s.id);
  return !!row && !row.revoked_at && row.expires_at > Date.now() && !row.cred_revoked;
}

/** Ends the session behind this cookie; returns its id so its sockets can be closed. */
export function signOut(cookieHeader: string | undefined): string | null {
  const token = parseCookies(cookieHeader)[config.cookieName];
  if (!token) return null;
  const s = authDb.sessionByHash(sha(token));
  authDb.revokeSessionByHash(sha(token));
  return s?.id ?? null;
}

export function sessionCookie(token: string | null) {
  const secure = config.publicOrigin.startsWith('https:') ? '; Secure' : '';
  if (!token) return `${config.cookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`;
  return `${config.cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL / 1000}${secure}`;
}

export function parseCookies(h: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (h ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

// Sign-in attempts per client address: 30 per 15 minutes (bounded table).
export function limited(ip: string) {
  const now = Date.now();
  const h = hits.get(ip);
  if (!h || h.reset < now) {
    if (hits.size >= 10_000) hits.delete(hits.keys().next().value!);
    hits.set(ip, { n: 1, reset: now + 15 * 60_000 });
    return false;
  }
  h.n += 1;
  return h.n > 30;
}
