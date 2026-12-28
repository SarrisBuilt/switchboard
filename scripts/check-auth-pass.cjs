// Run: node scripts/check-auth-pass.cjs web/public/auth   (needs puppeteer; PUPPETEER_PATH overrides where it is)
// Real-browser check of the sign-in pass-through (2026-11-08). A stand-in for the chat app's
// public gate: SameSite=Strict cookie, 302 to /auth/?next= without it, the real sign-in page.
const http = require('http'), fs = require('fs'), path = require('path'), assert = require('assert');
const puppeteer = require(process.env.PUPPETEER_PATH || 'puppeteer');
const AUTH = process.argv[2];
const A = 47311, B = 47312;
let mode = 'normal'; const log = [];
const signed = (req) => /(^|;\s*)sb=ok/.test(req.headers.cookie || '');
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'); const p = u.pathname;
  log.push(`${req.method} ${p} cookie=${signed(req)} mode=${req.headers['sec-fetch-mode']}`);
  if (p === '/login-set') { res.writeHead(200, { 'Set-Cookie': 'sb=ok; Path=/; HttpOnly; SameSite=Strict', 'Content-Type': 'text/html' }); return res.end('<title>set</title>'); }
  const files = { '/auth/': 'index.html', '/auth/auth.js': 'auth.js', '/auth/webauthn.js': 'webauthn.js' };
  // Mode "nocookie-nav": the probe sees a session but navigations never do (the loop guard case).
  const ok = signed(req) && !(mode === 'nocookie-nav' && req.headers['sec-fetch-mode'] === 'navigate');
  if (files[p]) { res.writeHead(200, { 'Content-Type': p.endsWith('.js') ? 'text/javascript' : 'text/html', 'Cache-Control': 'no-store' }); return res.end(fs.readFileSync(path.join(AUTH, files[p]))); }
  if (!ok && !path.extname(p)) { res.writeHead(302, { Location: `/auth/?next=${encodeURIComponent(p)}` }); return res.end(); }
  // Mode "stall": the probe never gets an answer; the button must come back on its own.
  if (mode === 'stall' && req.headers['sec-fetch-mode'] === 'cors') return;
  if (ok && p === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<title>APP</title>'); }
  res.writeHead(404); res.end();
}).listen(A, 'localhost');
http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(`<a id="l" href="http://localhost:${A}/#/new?context=task:5">chat</a>`); }).listen(B, '127.0.0.1');

const keepalive = setInterval(() => {}, 1000);
(async () => {
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  const click = async (ctx) => {
    const pg = await ctx.newPage();
    await pg.goto(`http://127.0.0.1:${B}/`);
    await Promise.all([pg.waitForNavigation(), pg.click('#l')]);
    await new Promise((r) => setTimeout(r, 2500));
    return pg;
  };
  try {
    // 1. Signed in: the link from another site lands on the sign-in page, which goes straight on.
    let ctx = await browser.createBrowserContext();
    let pg = await ctx.newPage(); await pg.goto(`http://localhost:${A}/login-set`); await pg.close();
    log.length = 0;
    pg = await click(ctx);
    assert.ok(log[0].includes('GET / cookie=false'), `the cross-site click arrives without the cookie: ${log[0]}`);
    assert.equal(pg.url(), `http://localhost:${A}/#/new?context=task:5`, 'signed in: lands on the chat link');
    assert.equal(await pg.title(), 'APP');
    console.log('ok 1 signed in: straight through to', pg.url());
    await ctx.close();

    // 2. Signed out: stays on the sign-in page, button usable, the link kept.
    ctx = await browser.createBrowserContext();
    pg = await click(ctx);
    assert.ok(pg.url().startsWith(`http://localhost:${A}/auth/?next=%2F`) && pg.url().endsWith('#/new?context=task:5'), pg.url());
    assert.equal(await pg.$eval('#go', (b) => b.disabled), false, 'the sign-in button is usable');
    console.log('ok 2 signed out: sign-in page, button on, link kept');
    await ctx.close();

    // 3. The cookie never travels on navigations: one bounce at most, then the sign-in page.
    mode = 'nocookie-nav';
    ctx = await browser.createBrowserContext();
    pg = await ctx.newPage(); await pg.goto(`http://127.0.0.1:${B}/`); // no-op page first
    pg = await ctx.newPage(); await pg.goto(`http://localhost:${A}/login-set`); await pg.close();
    log.length = 0;
    pg = await click(ctx);
    const authLoads = log.filter((l) => l.startsWith('GET /auth/ ')).length;
    assert.ok(authLoads <= 2, `no loop: ${authLoads} sign-in page loads`);
    assert.ok(pg.url().includes('/auth/'), pg.url());
    assert.equal(await pg.$eval('#go', (b) => b.disabled), false);
    console.log(`ok 3 loop guard: ${authLoads} sign-in page loads, then it stays`);
    await ctx.close();
    // 4. The probe stalls: after its timeout the sign-in button is usable.
    mode = 'stall';
    ctx = await browser.createBrowserContext();
    pg = await ctx.newPage(); await pg.goto(`http://localhost:${A}/login-set`); await pg.close();
    pg = await click(ctx);
    await new Promise((r) => setTimeout(r, 3000));
    assert.ok(pg.url().includes('/auth/'), pg.url());
    assert.equal(await pg.$eval('#go', (b) => b.disabled), false, 'button back after the probe times out');
    console.log('ok 4 stalled probe: sign-in button usable after the timeout');
    await ctx.close();
  } catch (e) {
    console.error('FAIL', e.message); console.error(log.join('\n')); process.exitCode = 1;
  } finally {
    await browser.close(); clearInterval(keepalive); process.exit(process.exitCode ?? 0);
  }
})();
