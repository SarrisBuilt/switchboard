# Passkey sign-in with device pairing: portable build spec

A self-contained description of one sign-in design, written so that an agent or engineer with no access to the original machine can add it to a web app. Nothing here depends on the original owner's accounts, domain, folders or other tooling.

The design: a private web app that one person owns is reachable on a public hostname. There are no passwords and no user names. Each of the owner's devices holds a passkey, and signing in is a fingerprint or screen lock. A new device can be added only from a place that is already trusted (in the reference, the machine the app runs on), by scanning a one-time code. Removing a device signs it out everywhere at once.

## 0. How to read this

- **Reference implementation**: Node.js 24 running TypeScript directly. About 190 lines for the sign-in module, 45 for its database helpers, 35 for its routes and 90 for the browser script. They are reproduced in the appendices.
- **Sections 4 to 9 are the contract.** Any language or stack that provides the capabilities in section 2 can implement them. The appendices show one way to write it.
- **Section 11 is the acceptance test.** The reference passes all of it.
- **One server process is assumed.** Attempts in progress, the rate table and the list of open connections live in that process's memory. Several processes need a shared store with an atomic "take once" for attempts, and a way to tell every process to close a session's connections.
- Values in angle brackets are yours to choose:

| Placeholder | Meaning | Reference default |
|---|---|---|
| `<APP_NAME>` | The name a passkey prompt shows for the site | the app's name |
| `<ACCOUNT_NAME>` | The account label a passkey manager shows next to the site | the operating-system user the app runs as |
| `<PUBLIC_ORIGIN>` | The public address, `https://<PUBLIC_HOST>` | unset: no public access, sign-in endpoints off |
| `<PUBLIC_HOST>` | Host part of the origin, with the port only when it is not the default | derived |
| `<RP_ID>` | Hostname of the origin, never with a port. A passkey is tied to it | derived |
| `<PORT>` | Local port the app listens on, loopback only | 3040 |
| `<COOKIE>` | Session cookie name | `__Host-sb` on https, `sb` on a plain-http test origin |

Terms used below:

- **Passkey**: a key pair made for one site. The private half stays with the device's passkey manager; the server stores the public half.
- **Ceremony**: one attempt to register or to sign in. The server issues a challenge, the device answers it.
- **Pairing code**: a one-time secret, made in the trusted place, that allows exactly one new device to register.
- **Session**: what a successful sign-in yields. A random token in a cookie.
- **Local** and **public**: the two request classes of section 5.

## 1. What it guarantees

1. Nothing on the public hostname works without a session, except the sign-in page and its files.
2. A session can come only from a passkey registered here, used with fingerprint or screen lock.
3. A passkey can be registered only with a pairing code, and a pairing code can be made only from the local class. A signed-in device cannot add another device: a stolen session could otherwise add one that outlives it.
4. A pairing code works once, for 10 minutes. It is spent only if the passkey is actually stored.
5. Removing a device, signing out or expiry takes effect on the next request and closes open live connections.
6. The database holds nothing that can be replayed: public keys, and SHA-256 hashes of codes and tokens. A code or token exists in the clear only in transit: in the pairing link, and in the cookie.

## 2. Dependencies, generalized

| Capability | Used for | Reference choice | Substitutes |
|---|---|---|---|
| WebAuthn server library | Builds the registration and sign-in requests, verifies what the device sends back | `@simplewebauthn/server` 14 | `py_webauthn` (Python), `go-webauthn/webauthn` (Go), `webauthn-rs` (Rust), `webauthn4j` (Java), `webauthn-ruby` (Ruby), `fido2-net-lib` (.NET). Do not write the verification yourself |
| Browser WebAuthn helper | Turns the server's JSON into the browser call, and the result back into JSON | `@simplewebauthn/browser` 14, its ready-made single-file bundle, served from your own origin | The browser's own `PublicKeyCredential.parseCreationOptionsFromJSON`, `parseRequestOptionsFromJSON` and `toJSON()` where the browsers you need support them; or `@github/webauthn-json`. It must produce the JSON form your server library reads |
| Database with transactions | Passkeys, sessions, pairing codes, one user handle | SQLite through Node's built-in `node:sqlite` | Any SQL database. A key-value store works if it offers an atomic "use once" and a multi-write transaction |
| Secure random numbers and SHA-256 | Codes, tokens, ids, hashes | Node's `crypto` module | Any standard library |
| HTTPS hostname in front of the app | Passkeys need a secure origin, and a stable hostname because a passkey is tied to it | A tunnel service (Cloudflare Tunnel) that forwards the hostname to the loopback port | Any reverse proxy with TLS (Caddy, nginx), a private-network proxy, or TLS inside the app |
| A trusted way in that is not the public hostname | The only place a device can be added | A direct loopback request on the machine the app runs on | An SSH port forward to the loopback port; a server-side command that prints a pairing link (section 13) |
| Proxy marker headers | Telling a forwarded request from a direct local one; the client address for the rate limit | Cloudflare's `CF-Connecting-IP` and `CF-Ray`, plus `X-Forwarded-For`, `X-Forwarded-Host`, `Forwarded` | The headers your proxy adds to every request. It must overwrite the client-address header, never pass a client's own value through |
| QR code generator (optional) | Showing the pairing link to a phone camera | `qrcode` 1.5, rendering SVG | Any generator, or only a link to copy |
| Live connection (only if the app has one) | Section 7.3 applies to it | WebSocket through `ws` 8 | Any reply that stays open (server-sent events, streaming) is a live connection too and needs 7.3. Plain polling needs only the per-request check |

## 3. Configuration

One setting switches everything on: `<PUBLIC_ORIGIN>`. From it the server derives `<PUBLIC_HOST>` (compared with the `Host` header, lower case), `<RP_ID>` (the hostname) and `<COOKIE>` (with the `__Host-` prefix when the origin is https). Unset, the sign-in endpoints do not exist and the public class matches nothing.

The app binds to 127.0.0.1 only. The proxy or tunnel connects to that port.

In the appendix code these are `config.publicOrigin`, `config.publicHost`, `config.rpID`, `config.cookieName`, `config.accountName` and `config.port`.

## 4. Data

```sql
CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);
-- one row is used here: k = 'webauthn_user', v = 16 random bytes, base64url

CREATE TABLE credentials (               -- one row per paired device
  id TEXT PRIMARY KEY,                   -- credential id as the library gives it (base64url)
  public_key BLOB NOT NULL,              -- COSE public key bytes
  counter INTEGER NOT NULL,              -- signature counter from the last sign-in
  transports TEXT,                       -- JSON array, as reported at registration
  name TEXT,                             -- device label, at most 60 characters
  created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER);

CREATE TABLE pairings (
  code_hash TEXT PRIMARY KEY,            -- SHA-256 (hex) of the code; the code itself is never stored
  expires_at INTEGER NOT NULL, used_at INTEGER);

CREATE TABLE auth_sessions (
  id TEXT PRIMARY KEY,                   -- 96 random bits; names the session inside the server
  token_hash TEXT NOT NULL UNIQUE,       -- SHA-256 (hex) of the cookie token
  credential_id TEXT NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, last_seen_at INTEGER,
  ip TEXT, ua TEXT,                      -- client address, browser (first 200 characters)
  revoked_at INTEGER);
```

Times are milliseconds since 1970. Removing is always a `revoked_at` stamp, never a delete.

Kept in memory only:

- **Ceremonies**: random id (144 bits) mapped to `{kind: login or register, challenge, pairing code hash (register only), expiry}`. A restart drops them; the person presses the button again.
- **Rate table**: client address mapped to `{count, window end}`.

Pairing codes are in the database on purpose, so a restart does not void a code that is waiting to be scanned.

## 5. Who may ask for what

Classify every request by its `Host` header before anything else:

| Class | Condition | Trust |
|---|---|---|
| Public | `Host` equals `<PUBLIC_HOST>` | Only with a valid session. It does not matter who sent the request: the session decides |
| Local | `Host` is `localhost:<PORT>` or `127.0.0.1:<PORT>`, and the request carries none of the proxy marker headers | Trusted: it is the machine itself |
| Proxied for any other host | a proxy marker header is present | 403 |
| Any other `Host` | | 421 (blocks DNS rebinding) |

The marker-header rule is what stops a request that came through the proxy from posing as local.

What each class gets:

| Request | Local | Public, signed in | Public, no session |
|---|---|---|---|
| The sign-in page and its files (GET, HEAD) | yes | yes | yes |
| A page of the app (GET, no file extension or `.html`) | yes | yes | 302 to `/auth/?next=<path>` |
| Any other file or API call | yes | yes | 401 `{"error":"Sign in first"}` |
| `/auth/api/*` | not routed | yes | yes |
| Make a pairing code | yes | 400, with the reason | 401 |
| List or remove devices | yes | yes | 401 |
| Live connection | yes | yes | 403 |

Rules for every write (any POST) and for the live connection: the `Origin` header must equal the expected origin of the class exactly (`<PUBLIC_ORIGIN>`, or `http://<Host>` for local). No CORS headers anywhere. Calls under `/api/` marked `Sec-Fetch-Site: cross-site` are refused as well, whatever their method; the `/auth/api/` endpoints rely on the exact origin.

Check the session again after any wait, right before the thing that changes something. The reference re-checks after reading a request body, so a device removed during a slow upload does not get its change in; section 7.3 has the same rule for live connections.

## 6. Endpoints

Endpoint bodies and replies are JSON. An endpoint's refusal is `{"error": "<a sentence the person can act on>"}`. Refusals made before routing (unknown host, proxied for another host, unreadable request line) and replies for missing files are short plain text.

| Endpoint | Open to | Request | Reply |
|---|---|---|---|
| `POST /api/devices/pair` | Local only | `{}` | `{ok, url, expiresAt, qr}`. `url` is `<PUBLIC_ORIGIN>/auth/?pair=<code>`, `qr` is that link as an SVG |
| `GET /api/devices` | Local, or signed in | | `{publicOrigin, via, devices: [{id, name, createdAt, lastUsedAt, activeSessions, lastSeenAt}]}` |
| `POST /api/devices/<id>/remove` | Local, or signed in | `{}` | `{ok}` |
| `POST /auth/api/pair/options` | Public | `{code}` | `{ceremony, options}`: the registration request in WebAuthn JSON form |
| `POST /auth/api/pair/verify` | Public | `{ceremony, response, name}` | `{ok}` and the session cookie |
| `POST /auth/api/login/options` | Public | `{}` | `{ceremony, options}`: the sign-in request in WebAuthn JSON form |
| `POST /auth/api/login/verify` | Public | `{ceremony, response}` | `{ok}` and the session cookie |
| `POST /auth/api/logout` | Public | `{}` | `{ok}` and the cookie cleared |

Order of checks on every `/auth/api/` call: POST or 405; exact `Origin` or 403; logout is handled here and is never rate limited; rate limit or 429; body of at most 64 KB; then the endpoint.

Status codes: 400 for a refusal with a reason (used-up code, expired attempt, passkey not accepted, a pairing code asked for from the public hostname), 401 no session, 403 wrong origin or a cross-site call, 405 wrong method, 429 rate limit, 500 anything unexpected.

## 7. Flows

### 7.1 Pairing a device

1. In the trusted place the owner chooses "Add a device". `POST /api/devices/pair` makes a random 128-bit code, stores only its SHA-256 in `pairings` with a 10 minute expiry, and returns the link and its QR code. The code goes in the query string, not after `#`.
2. The new device opens the link. The sign-in page loads without a session, sees `?pair=`, and shows "Add this device" with one button, "Create passkey".
3. The page posts the code to `pair/options`. The server checks that the code is unused and not expired (it does not spend it yet), builds the registration request (settings in 9.1) and keeps its challenge as a ceremony: 5 minutes, single use, kind `register`, tied to that code's hash.
4. The device's own passkey prompt runs: fingerprint or screen lock, key pair created.
5. The page posts the result, the ceremony id and a device label to `pair/verify`. The server takes the ceremony (it is gone from now on, pass or fail), verifies the answer against its challenge, the exact origin, the RP ID and required user verification.
6. In **one database transaction** the server marks the code used (an update that only matches an unused, unexpired row, and must change exactly one row), stores the passkey, and inserts the first session. If any of the three fails, none is kept and the code still works.
7. The server sets the cookie, announces "New device paired: <label>" on every open screen of the app and writes it to the log. The page removes the code from its address and opens the app.

### 7.2 Signing in

1. A page request on the public hostname without a session is redirected to `/auth/?next=<path>`.
2. "Sign in with passkey": the page asks `login/options`. The server makes a sign-in request with no allow list, so the device offers whichever passkey it holds for this site, and keeps the challenge as a ceremony: 5 minutes, single use, kind `login`.
3. The device's passkey prompt runs and signs the challenge.
4. The page posts it to `login/verify`. The server takes the ceremony, looks the passkey up by the credential id in the response and refuses if it is unknown or removed. It verifies signature, challenge, exact origin, RP ID and required user verification, with the stored public key and counter.
5. The server stores the new counter and the time, inserts a session and sets the cookie. The page goes to `next`.

### 7.3 Checking a session

- **The token**: 256 random bits, base64url. Only its SHA-256 is stored.
- **The cookie**: `<COOKIE>=<token>; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000; Secure`. The `__Host-` prefix requires `Secure`, `Path=/` and no `Domain`. A plain-http test origin drops the prefix and `Secure`.
- **Lifetime**: 30 days from sign-in, fixed. Use does not extend it.
- **Every public request**: hash the cookie token, look the session up together with its passkey. It is valid only if it exists, is not revoked, has not expired, and its passkey is not revoked. `last_seen_at` is written at most once a minute per session.
- **Live connections**: the upgrade needs a valid session, the exact origin and the expected path. The connection remembers its session. Before each incoming command the session is checked again. A command that waits (in a queue, behind a lock, on a file read) is checked once more after each wait, so the last check sits right before the action. Once a minute the server closes connections whose session is no longer valid. All of these closes use code 4401, which the app answers by going to the sign-in page.
- **A refused upgrade** is a complete HTTP reply (status line, `Content-Length: 0`, `Connection: close`, the headers of 9.4). A bare socket close reaches some proxies as a 502.

### 7.4 Signing out

`logout` revokes the session behind the cookie, closes that session's live connections, and clears the cookie (same attributes, empty value, `Max-Age=0`).

### 7.5 Removing a device

Stamp the passkey revoked, stamp all of its sessions revoked, close every live connection that was opened by one of them. Because the session check also looks at the passkey's own stamp, removal holds even if only the first write lands.

## 8. The sign-in page

A plain HTML page with one small script, outside the app's bundle, so it can be served to a visitor with no session. It loads the browser WebAuthn helper as a separate file from the same origin.

- **Two modes.** With `?pair=<code>` in the address: title "Add this device", button "Create passkey". Otherwise: "Sign in with passkey".
- **`next`** is used only if it is a path on the same site: it must match `^/(?!/)[^\s\\]*$` and must not start with `/auth`. Anything else becomes `/`. The server puts only a path in it.
- **After pairing** the page replaces its own address with `/auth/` (the code leaves the history) and then opens `/`.
- **Device label**: from `navigator.userAgentData` (model or platform, plus the browser) where offered, otherwise from the user agent string: iPhone, iPad, Android phone, Mac, Windows PC, Linux PC, Device. It is the client's own claim: trim it to 60 characters and treat it as text to display, nothing more.
- **Messages.** A server refusal is shown as received. A cancelled prompt and a device that holds no passkey for the site report the same browser error, so one message covers both: "No passkey for <APP_NAME> on this device yet, or it was cancelled. If this device is new, pair it first."
- **Hint for first-time visitors**, shown in sign-in mode. A desktop browser asked to sign in with no passkey shows its own "use a phone" QR code. That code only works once a phone already has a passkey, and people scan it in place of the pairing code. Say so on the page, and say where the pairing code is made.
- A browser without WebAuthn gets the button disabled and "This browser does not support passkeys."

## 9. Rules and limits

### 9.1 WebAuthn settings

| Setting | Value | Why |
|---|---|---|
| Expected origin and RP ID | `<PUBLIC_ORIGIN>` and `<RP_ID>`, checked exactly | A passkey made here cannot be used from a look-alike site |
| RP name, user name, display name | `<APP_NAME>`, `<ACCOUNT_NAME>`, `<ACCOUNT_NAME>` | Labels in the passkey prompt and manager |
| User handle | One random 16-byte value, made once, kept in `meta` | Every device is a passkey of the same single account |
| Attestation | none | No need to prove the make of the device |
| Resident key | required | The passkey identifies itself, so sign-in needs no user name |
| User verification | required, at registration and at every sign-in | Holding the device is not enough |
| Exclude list at registration | Every stored passkey that is not removed, with its transports | A passkey manager that already holds one is told not to make a second |
| Allow list at sign-in | empty | See 7.2 |
| Algorithms and timeout | the library's defaults (EdDSA, ES256, RS256; 60 seconds) | |
| Counter | store what each sign-in reports | Synced passkeys usually report 0 every time, which the library accepts; a counter that fails to rise from a non-zero value is refused |

### 9.2 Lifetimes and sizes

| Thing | Size | Lives | Uses |
|---|---|---|---|
| Pairing code | 128 random bits | 10 minutes | one, spent only when the passkey is stored |
| Ceremony | id of 144 random bits, held in memory | 5 minutes | one, even when it fails |
| Session token | 256 random bits | 30 days | until revoked |
| Used or expired pairing rows | | deleted a day after expiry | |

### 9.3 Limits

- **Rate limit**: 30 calls per 15 minutes per client address, across all `/auth/api/` endpoints except logout. The table holds at most 10,000 addresses and drops the oldest when full.
- **Ceremonies in progress**: at most about 500; beyond that new attempts are refused with "Try again in a few minutes".
- **Request body**: 64 KB on the sign-in endpoints.
- **Cleanup**: once a minute, and on each use, drop expired ceremonies, expired rate windows and old pairing rows.

These bound memory against traffic from strangers. They are not what keeps strangers out: sign-in needs a private key registered here, and pairing needs a 128-bit code that lives 10 minutes.

### 9.4 Headers

Decide the headers once per request, before routing, so every reply carries them whatever its status. That includes refusals written straight onto an upgrade socket, and the handshake refusals a WebSocket library sends by itself (the reference takes those over through the library's client-error hook).

On every reply:

```
Content-Security-Policy: default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'   (plus what your app needs)
X-Frame-Options: DENY
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
```

On every reply that is not known to be local, including refused hosts:

```
Cache-Control: no-store
Strict-Transport-Security: max-age=31536000
X-Robots-Tag: noindex, nofollow
```

`no-store` covers static files too: nothing of the app may sit in a shared cache. With a strict policy the sign-in page cannot use inline scripts, which is why the browser helper is a same-origin file (the reference copies it out of the package at build time). Its inline style block needs `style-src 'self' 'unsafe-inline'`, or a stylesheet file.

### 9.5 Log and announcement

- One log line per sign-in call that got as far as being read: `auth <step> <status> from <address> (<browser, 60 characters>)`. Never a code, a token or a challenge. Calls refused earlier (method, origin, rate limit) leave no line, and neither does logout.
- Keep secrets out of every other log as well, the proxy's included: the query string of the pairing link, the `Cookie` header and the `Set-Cookie` header. The reference app writes no access log.
- One log line and one on-screen notice per new pairing, on every open screen of the app, with the device label and how to remove it. An unexpected pairing must stand out.

## 10. When it fails

The message on the device's sign-in page is the actual reason. The log adds the sequence:

| Seen | Meaning |
|---|---|
| No `pair/` lines at all | Nobody pressed "Create passkey" on a pairing page. Usual cause: the wrong QR code was scanned (section 8), or the link was opened and the button never pressed |
| `pair/options 400` | The code was already used or is older than 10 minutes. Make a new one |
| `pair/verify 400` | The device's answer was not accepted, the attempt was older than 5 minutes, or the code got used in the meantime |
| `login/verify 400` | The passkey is not registered here, the device was removed, the attempt was older than 5 minutes, or the signature check failed |
| 429 on the page, no line | Over the rate limit. Wait 15 minutes |

Every attempt works once, even when it fails, and attempts are held in memory, so a restart drops them. In both cases pressing the button again starts a fresh one. An unused pairing link keeps working until its 10 minutes are over, restart or not.

## 11. How to test it

### 11.1 Storage check

One test on the function that stores a pairing (the transaction of 7.1 step 6), against a throwaway database:

1. A fresh code stores a passkey and returns a token that the session lookup accepts. The same code a second time is refused.
2. A second code with a passkey id that is already stored fails, and the code is still usable afterwards.
3. With the session insert forced to fail, neither the passkey nor the spent code remains.

### 11.2 End to end, with a software passkey

Passkeys need https or `localhost`. For a test instance on a made-up plain-http hostname, start the instance with `<PUBLIC_ORIGIN>=http://chat.test.local:<TEST_PORT>` and tell a test browser to accept it. Chrome's developer protocol provides a software authenticator, so no phone and no fingerprint are needed:

```js
const browser = await puppeteer.launch({ args: [
  '--host-resolver-rules=MAP chat.test.local 127.0.0.1',
  '--unsafely-treat-insecure-origin-as-secure=http://chat.test.local:<TEST_PORT>',
] });
const page = await browser.newPage();
const cdp = await page.createCDPSession();
await cdp.send('WebAuthn.enable');
await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
  protocol: 'ctap2', transport: 'internal', hasResidentKey: true,
  hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
} });
```

The pairing link comes from a plain HTTP call to the local address with the local `Origin`. Checks, in order (the reference passes all 20):

1. Signed out, the app page redirects to `/auth/?next=%2F`.
2. Signed out, an API call returns 401.
3. Signing in on a device with no passkey shows the "no passkey or cancelled" message and creates no session.
4. The pairing link has the form `<PUBLIC_ORIGIN>/auth/?pair=<22 characters>`.
5. Asking for a pairing code from the public hostname is refused.
6. The pairing link shows "Add this device".
7. After "Create passkey" the app opens at `/`.
8. The authenticator holds exactly one resident passkey for `<RP_ID>`.
9. The device list shows one device with one active session.
10. The session cookie is `HttpOnly` and `SameSite=Strict`.
11. Signed in, the API call returns 200.
12. Signing out sends the open app page to the sign-in page (close code 4401).
13. The same pairing link again is refused as used up.
14. Signing in with `next=/#/somewhere` lands on that page of the app.
15. Signed in again, the API call returns 200.
16. Signing in with `next=//evil.example/` lands on `/`.
17. Removing the device from the local address sends its open app page to the sign-in page.
18. After removal the API call returns 401.
19. The removed passkey can no longer sign in: "not registered here (or was removed)".
20. The device list is empty.

Two things to wait for in such a script: after pairing, the page first rewrites its own address and then leaves, so wait for the path to become `/`; and after sign-out or removal the open app page navigates by itself, so wait for `/auth/` before driving the page further.

### 11.3 Header and class checks

With plain HTTP calls and a chosen `Host` header: an unknown host gets 421; a local host name with a proxy marker header gets 403; every reply in section 5's table carries the headers of 9.4, including the 404 for a missing file, the 403 for a refused upgrade and the 400 for an upgrade with a malformed key.

### 11.4 On the real hostname

Every path without a session (the sign-in page loads, everything else refuses), then one real device paired and signed in.

## 12. Build order

1. Tables, random and hash helpers, the transaction helper.
2. Request classes and headers. Check with 11.3 before any sign-in code exists: at this point the public hostname must refuse everything.
3. Pairing code creation, local only.
4. The sign-in page, `pair/options` and `pair/verify` with the transaction. Check 11.1.
5. The session cookie and the session check on every public request.
6. `login/options` and `login/verify`.
7. Sign-out, the device list, device removal, and the live-connection rules if the app has one.
8. Rate limit, caps, cleanup, the log lines, the pairing announcement.
9. Run 11.2 in full, then 11.4.

## 13. Adapting it

- **No local class** (the app is hosted, nobody sits at its machine). Replace "local only" with another route that does not pass through the public hostname: a server-side command that prints a pairing link, or an SSH port forward to the loopback port. Keep the rule that every pairing code comes from the trusted route, never from the public side.
- **No live connection.** Drop those rules; the per-request check is enough. A reply that stays open is a live connection.
- **Several server processes.** See section 0.
- **Another proxy.** Change the marker-header list and the client-address header, nothing else.
- **Showing or restricting synced passkeys.** The library reports at registration whether a passkey is single-device or multi-device and whether it is backed up. The reference does not store that.

## 14. To know before relying on it

- A session is full access to whatever the app can do. Removing a device stops further access; it cannot undo what already happened.
- If a device's passkey manager syncs, the same passkey exists on the owner's other devices in that account, so that account is part of what protects the app.
- There is no recovery path other than the trusted place. All devices lost means pairing again from there. That is the design, not a gap.
- Anyone who can make a local-class request can add a device. Other programs running on that machine are trusted.
- Sessions last 30 days and are not extended by use. There is no "sign out everywhere" other than removing the device.
- A pairing code travels in a link. Whoever reads it before the device uses it can pair their own device, within its 10 minutes. The page keeps it out of the browser history and `Referrer-Policy: no-referrer` keeps it out of other sites' logs; show the QR code only to the device it is meant for.
- This design serves one owner. More than one person needs a users table and a user on every passkey, code and session, which this spec does not cover.
- On the machine the app runs on, use the local address, not the public hostname.

## 15. Implementation notes

- **Carry the pairing code in the query string.** Some QR scanners and reused tabs drop the part after `#`.
- **Keep pairing codes in the database**, hashed. Codes held only in memory are lost on a restart, including one waiting to be scanned.
- **Say which QR code to scan.** A browser's own "use a phone" prompt also shows a QR code, and that one does not pair the device. Label the pairing code.
- **Send a complete 403 for a refused live connection.** A proxy may report a bare refusal as a 502.
- **One transaction for code, passkey and session.** Written back to back without one, a failure between them spends the code and saves nothing.
- **Set headers before routing.** Added per route, they are easy to miss on signed-in API replies, missing-file replies and refused upgrades.
- **Keep the sign-in page outside the app bundle**, with its helper script as a same-origin file. Under a strict content policy nothing inline or from elsewhere loads.
- **The `__Host-` cookie prefix only works on https.** A plain-http test instance needs the plain name.
- **Check the session again after every wait**: after reading a body, after a queue, before a queued command acts.

## Appendix A. Reference: sign-in module (TypeScript)

`UserError` is an error whose message is safe to show; the routes turn it into a 400. `tx`, `meta` and `authDb` are in appendix B. "Switchboard" is the reference app's name (`<APP_NAME>`).

```ts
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
    response, expectedChallenge: c.challenge, expectedOrigin: config.publicOrigin, expectedRPID: config.rpID, requireUserVerification: true,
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
    response, expectedChallenge: c.challenge, expectedOrigin: config.publicOrigin, expectedRPID: config.rpID, requireUserVerification: true,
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
```

## Appendix B. Reference: database helpers (TypeScript, synchronous SQLite)

`db` is the open database with the tables of section 4.

```ts
export function tx<T>(fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}

export const meta = {
  get: (k: string) => (db.prepare('SELECT v FROM meta WHERE k = ?').get(k) as { v: string } | undefined)?.v,
  set: (k: string, v: string) => db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)').run(k, v),
};

// ---- passkeys and sign-in sessions (public hostname only) ----
export type CredRow = { id: string; public_key: Uint8Array; counter: number; transports: string | null; name: string | null; created_at: number; last_used_at: number | null; revoked_at: number | null };
type SessRow = { id: string; token_hash: string; credential_id: string; created_at: number; expires_at: number; last_seen_at: number | null; ip: string | null; ua: string | null; revoked_at: number | null; cred_revoked: number | null };
const seenAt = new Map<string, number>();
export const authDb = {
  credentials: () => db.prepare('SELECT * FROM credentials WHERE revoked_at IS NULL ORDER BY created_at').all() as CredRow[],
  credential: (id: string) => db.prepare('SELECT * FROM credentials WHERE id = ?').get(id) as CredRow | undefined,
  addCredential(id: string, publicKey: Buffer, counter: number, transports: string, name: string) {
    db.prepare('INSERT INTO credentials (id, public_key, counter, transports, name, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, publicKey, counter, transports, name, Date.now());
  },
  used: (id: string, counter: number) => db.prepare('UPDATE credentials SET counter = ?, last_used_at = ? WHERE id = ?').run(counter, Date.now(), id),
  addSession(id: string, tokenHash: string, credentialId: string, expiresAt: number, ip: string, ua: string) {
    db.prepare('INSERT INTO auth_sessions (id, token_hash, credential_id, created_at, expires_at, last_seen_at, ip, ua) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, tokenHash, credentialId, Date.now(), expiresAt, Date.now(), ip, ua);
  },
  sessionByHash: (h: string) => db.prepare('SELECT s.*, c.revoked_at AS cred_revoked FROM auth_sessions s JOIN credentials c ON c.id = s.credential_id WHERE s.token_hash = ?').get(h) as SessRow | undefined,
  sessionById: (id: string) => db.prepare('SELECT s.*, c.revoked_at AS cred_revoked FROM auth_sessions s JOIN credentials c ON c.id = s.credential_id WHERE s.id = ?').get(id) as SessRow | undefined,
  seen(id: string) {
    const now = Date.now();
    if ((seenAt.get(id) ?? 0) > now - 60_000) return;
    seenAt.set(id, now);
    db.prepare('UPDATE auth_sessions SET last_seen_at = ? WHERE id = ?').run(now, id);
  },
  revokeSessionByHash: (h: string) => db.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL').run(Date.now(), h),
  addPairing: (hash: string, expiresAt: number) => db.prepare('INSERT INTO pairings (code_hash, expires_at) VALUES (?, ?)').run(hash, expiresAt),
  pairingUsable: (hash: string) => !!db.prepare('SELECT 1 FROM pairings WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?').get(hash, Date.now()),
  /** Consume a pairing code: true only for the one caller that used it. */
  usePairing: (hash: string) => db.prepare('UPDATE pairings SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?').run(Date.now(), hash, Date.now()).changes === 1,
  prunePairings: () => db.prepare('DELETE FROM pairings WHERE expires_at < ?').run(Date.now() - 86400_000),
  /** Removing a device ends every session it signed in. */
  revokeCredential(id: string) {
    db.prepare('UPDATE credentials SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(Date.now(), id);
    db.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE credential_id = ? AND revoked_at IS NULL').run(Date.now(), id);
  },
  devices() {
    const now = Date.now();
    return authDb.credentials().map((c) => {
      const ss = db.prepare('SELECT last_seen_at, ip FROM auth_sessions WHERE credential_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY last_seen_at DESC').all(c.id, now) as { last_seen_at: number; ip: string }[];
      return { id: c.id, name: c.name, createdAt: c.created_at, lastUsedAt: c.last_used_at, activeSessions: ss.length, lastSeenAt: ss[0]?.last_seen_at ?? null };
    });
  },
};
```

## Appendix C. Reference: routes (TypeScript)

`g` is the classified request (`g.origin` the expected origin, `g.ip` the client address), `send` writes a JSON reply, `readJson` reads a body up to a size limit, `broadcast` sends a message to every open live connection, and `clients` is the set of those connections, each carrying the session it was opened with.

```ts
// ---- passkey sign-in (public hostname only) ----
async function signIn(req: http.IncomingMessage, res: http.ServerResponse, g: Extract<Gate, { ok: true }>, path_: string) {
  if (req.method !== 'POST') return send(res, 405, { error: 'method' });
  if (req.headers.origin !== g.origin) return send(res, 403, { error: 'origin' });
  if (path_ === '/auth/api/logout') {
    // Never throttled, and the session's open sockets close with it.
    const sid = auth.signOut(req.headers.cookie);
    if (sid) closeSockets((a) => a.id === sid);
    return send(res, 200, { ok: true }, { 'Set-Cookie': auth.sessionCookie(null) });
  }
  if (auth.limited(g.ip)) return send(res, 429, { error: 'Too many attempts. Wait 15 minutes.' });
  const body = await readJson(req, 64 << 10);
  const client = { ip: g.ip, ua: String(req.headers['user-agent'] ?? '') };
  // One journal line per sign-in step (never codes or tokens), so failures can be traced.
  const step = path_.replace('/auth/api/', '');
  res.on('finish', () => console.log(`auth ${step} ${res.statusCode} from ${g.ip} (${client.ua.slice(0, 60)})`));
  const signedIn = (token: string) => send(res, 200, { ok: true }, { 'Set-Cookie': auth.sessionCookie(token) });
  switch (path_) {
    case '/auth/api/login/options': return send(res, 200, await auth.loginOptions());
    case '/auth/api/login/verify': return signedIn(await auth.loginVerify(body.ceremony, body.response, client));
    case '/auth/api/pair/options': return send(res, 200, await auth.pairOptions(body.code));
    case '/auth/api/pair/verify': {
      const token = await auth.pairVerify(body.ceremony, body.response, String(body.name ?? ''), client);
      // Every pairing is visible everywhere: an unexpected one stands out.
      const name = String(body.name ?? 'A device').slice(0, 60);
      console.log(`paired new device "${name}" from ${g.ip}`);
      broadcast({ t: 'notice', level: 'info', text: `New device paired: ${name}. Remove it under Phone and other devices if that was not you.` });
      return signedIn(token);
    }
  }
  return send(res, 404, { error: 'not found' });
}

/** Close every public socket whose session matches (device removed, signed out, expired). */
function closeSockets(match: (a: auth.AuthSession) => boolean) {
  for (const c of clients) if (c.auth && match(c.auth)) c.ws.close(4401, 'signed out');
}
setInterval(() => closeSockets((a) => !auth.stillValid(a)), 60_000).unref();
```

## Appendix D. Reference: sign-in page script (JavaScript)

Runs on the page of section 8, after the browser helper. `#title`, `#lead`, `#go`, `#msg` and `#first` are the page's heading, intro line, button, message line and first-time hint.

```js
// Passkey sign-in for the public hostname. Two modes:
//   /auth/?pair=<code>  add this device (the code comes from the QR shown on the computer)
//   /auth/              sign in with a passkey this device already has
(() => {
  const { startRegistration, startAuthentication, browserSupportsWebAuthn } = window.SimpleWebAuthnBrowser;
  const $ = (id) => document.getElementById(id);
  // The pairing code comes in the query (?pair=); older links carried it after '#'.
  const readCode = () => new URLSearchParams(location.search).get('pair') || new URLSearchParams(location.hash.slice(1)).get('pair');
  let code = readCode();
  const nextParam = new URLSearchParams(location.search).get('next') || '/';
  // Only same-site paths: never an open redirect.
  const next = /^\/(?!\/)[^\s\\]*$/.test(nextParam) && !nextParam.startsWith('/auth') ? nextParam : '/';

  const say = (text, error = false) => { $('msg').textContent = text; $('msg').className = error ? 'error' : ''; };

  async function post(path, body) {
    const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), credentials: 'same-origin' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `Error ${r.status}`);
    return j;
  }

  async function deviceName() {
    try {
      const v = await navigator.userAgentData?.getHighEntropyValues?.(['model', 'platform']);
      const model = v?.model || v?.platform;
      if (model) return `${model}${/Edg\//.test(navigator.userAgent) ? ' Edge' : /Chrome\//.test(navigator.userAgent) ? ' Chrome' : ''}`;
    } catch { /* not offered */ }
    const ua = navigator.userAgent;
    if (/iPhone/.test(ua)) return 'iPhone';
    if (/iPad/.test(ua)) return 'iPad';
    if (/Android/.test(ua)) return 'Android phone';
    if (/Macintosh/.test(ua)) return 'Mac';
    if (/Windows/.test(ua)) return 'Windows PC';
    if (/Linux/.test(ua)) return 'Linux PC';
    return 'Device';
  }

  async function signIn() {
    const { ceremony, options } = await post('/auth/api/login/options', {});
    const response = await startAuthentication({ optionsJSON: options });
    say('Checking…');
    await post('/auth/api/login/verify', { ceremony, response });
    location.replace(next);
  }

  async function addDevice() {
    const { ceremony, options } = await post('/auth/api/pair/options', { code });
    const response = await startRegistration({ optionsJSON: options });
    say('Saving…');
    await post('/auth/api/pair/verify', { ceremony, response, name: await deviceName() });
    // The code is single use; keep it out of history either way.
    history.replaceState(null, '', '/auth/');
    location.replace('/');
    return;
  }

  function render() {
    $('first').hidden = !!code;
    $('title').textContent = code ? 'Add this device' : 'Switchboard';
    $('lead').textContent = code
      ? 'Create a passkey on this device. After this, signing in is a fingerprint or screen lock.'
      : "Sign in with this device's passkey (fingerprint or screen lock).";
    $('go').textContent = code ? 'Create passkey' : 'Sign in with passkey';
  }
  render();
  // A link opened into a tab that already shows this page only changes the '#' part.
  window.addEventListener('hashchange', () => { code = readCode(); render(); say(''); });
  if (!browserSupportsWebAuthn()) {
    $('go').disabled = true;
    say('This browser does not support passkeys.', true);
  }
  $('go').addEventListener('click', async () => {
    $('go').disabled = true;
    say(code ? 'Follow the prompt on this device…' : 'Use your fingerprint or screen lock…');
    try {
      await (code ? addDevice() : signIn());
    } catch (e) {
      const m = String(e?.message || e);
      // A device with no passkey for this site reports the same "not allowed" as a cancel.
      say(/NotAllowed|cancel|timed out/i.test(m)
        ? (code ? 'Cancelled. Try again.' : 'No passkey for Switchboard on this device yet, or it was cancelled. If this device is new, pair it first (see below).')
        : m, true);
      $('go').disabled = false;
    }
  });
})();
```
