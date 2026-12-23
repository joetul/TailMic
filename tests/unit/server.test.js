import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { start, loadConfig } from '../../app/server.js';

const USER = 'me@example.com';
const OFFER_SDP = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 192.168.1.2\r\n'
  + 'a=candidate:1 1 udp 1 192.168.1.2 5000 typ host\r\na=candidate:2 1 udp 1 100.100.1.1 5001 typ host\r\na=rtpmap:111 opus/48000/2\r\n';

function req(port, path, { method = 'GET', headers = {}, body, host } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body));
    const h = { ...headers };
    if (data !== undefined) { h['Content-Type'] = h['Content-Type'] || 'application/json'; h['Content-Length'] = Buffer.byteLength(data); }
    if (host) h.Host = host;
    const r = http.request({ host: '127.0.0.1', port, path, method, headers: h }, (res) => {
      let t = '';
      res.on('data', (c) => (t += c));
      res.on('end', () => { let j = null; try { j = JSON.parse(t); } catch { /* html */ } resolve({ status: res.statusCode, json: j, text: t, headers: res.headers }); });
    });
    r.on('error', reject);
    if (data !== undefined) r.write(data);
    r.end();
  });
}

function openSse(port, onEvent, headers = {}) {
  return new Promise((resolve) => {
    const r = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let buf = '';
      res.on('data', (c) => {
        buf += c;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev = /^event: ([^\n]*)/m.exec(block); const d = /^data: ([^\n]*)/m.exec(block);
          if (ev && d) onEvent(ev[1], JSON.parse(d[1]));
        }
      });
      resolve(r);
    });
  });
}

async function boot(extra = {}, hooks = {}) {
  const cfg = loadConfig();
  cfg.clientPort = 0; cfg.receiverPort = 0; cfg.allowedUsers = [USER];
  Object.assign(cfg, extra);
  const s = await start(cfg, hooks);
  cfg.receiverPort = s.receiverPort; // Host checks use the real ports
  cfg.clientPort = s.clientPort;
  const c = (path, opts = {}) => req(s.clientPort, path, { ...opts, headers: { 'Tailscale-User-Login': USER, ...(opts.headers || {}) } });
  const r = (path, opts = {}) => req(s.receiverPort, path, { host: `127.0.0.1:${s.receiverPort}`, ...opts });
  const close = () => { s.clientServer.closeAllConnections?.(); s.receiverServer.closeAllConnections?.(); s.clientServer.close(); s.receiverServer.close(); };
  return { s, cfg, c, r, close };
}

test('client side: identity header is required and must match', async () => {
  const { s, c, close } = await boot();
  try {
    assert.equal((await req(s.clientPort, '/api/config')).status, 403);
    assert.equal((await req(s.clientPort, '/')).status, 403);
    assert.equal((await c('/api/config', { headers: { 'Tailscale-User-Login': 'evil@example.com' } })).status, 403);
    const ok = await c('/api/config', { headers: { 'Tailscale-User-Login': 'ME@Example.com' } });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.user, USER);
    assert.equal(ok.json.receiverOnline, false);
    const page = await c('/');
    assert.equal(page.status, 200);
    assert.match(page.headers['content-security-policy'], /default-src 'self'/);
  } finally { close(); }
});

test('client side: cross-site POSTs, non-JSON and huge bodies are refused', async () => {
  const { c, close } = await boot();
  try {
    assert.equal((await c('/api/offer', { method: 'POST', body: { sdp: OFFER_SDP }, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal((await c('/api/offer', { method: 'POST', body: 'sdp=x', headers: { 'Content-Type': 'text/plain' } })).status, 415);
    assert.equal((await c('/api/offer', { method: 'POST', body: { sdp: 'v=0' + 'x'.repeat(70000) } })).status, 413);
  } finally { close(); }
});

test('offer returns 503 when the PC receiver is offline', async () => {
  const { c, close } = await boot();
  try {
    const res = await c('/api/offer', { method: 'POST', body: { sdp: OFFER_SDP } });
    assert.equal(res.status, 503);
    assert.equal(res.json.error, 'receiver_offline');
  } finally { close(); }
});

test('receiver side: wrong Host header (DNS rebinding) is refused', async () => {
  const { s, r, close } = await boot();
  try {
    assert.equal((await req(s.receiverPort, '/api/rconfig', { host: 'evil.example:80' })).status, 403);
    assert.equal((await r('/api/rconfig')).status, 200);
  } finally { close(); }
});

test('receiver side: other websites cannot open the page, the event stream or POST', async () => {
  const { s, r, close } = await boot();
  let sse;
  try {
    for (const site of ['cross-site', 'same-site']) {
      const h = { 'Sec-Fetch-Site': site };
      assert.equal((await r('/api/events', { headers: h })).status, 403, `events ${site}`);
      assert.equal((await r('/', { headers: h })).status, 403, `page ${site}`);
      assert.equal((await r('/api/rconfig', { headers: h })).status, 403, `rconfig ${site}`);
      assert.equal((await r('/api/rstatus', { method: 'POST', body: { deviceFound: true }, headers: h })).status, 403, `rstatus ${site}`);
    }
    assert.equal((await r('/api/rstatus', { method: 'POST', body: { deviceFound: true }, headers: { 'Sec-Fetch-Site': 'none' } })).status, 403);
    // The real receiver window: direct open ('none') and its own requests ('same-origin').
    assert.equal((await r('/', { headers: { 'Sec-Fetch-Site': 'none' } })).status, 200);
    assert.equal((await r('/api/rconfig', { headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 200);
    // A refused event-stream attempt must not replace the connected receiver.
    sse = await openSse(s.receiverPort, () => {});
    await new Promise((res) => setTimeout(res, 100));
    assert.ok(s.state.receiver, 'receiver connected');
    const before = s.state.receiver;
    assert.equal((await r('/api/events', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal(s.state.receiver, before, 'receiver was not replaced');
  } finally { sse?.destroy(); close(); }
});

test('full signaling round trip filters candidates on both sides', async () => {
  const { s, c, r, close } = await boot();
  let sse;
  try {
    const offers = [];
    sse = await openSse(s.receiverPort, async (ev, d) => {
      if (ev !== 'offer') return;
      offers.push(d);
      const answer = d.sdp.replace('100.100.1.1 5001', '100.100.9.9 6001').replace('192.168.1.2 5000', '10.1.1.1 6000');
      await r('/api/answer', { method: 'POST', body: { id: d.id, sdp: answer } });
    });
    await new Promise((res) => setTimeout(res, 100));
    // Receiver reports no device yet -> client gets a clear error
    let res = await c('/api/offer', { method: 'POST', body: { sdp: OFFER_SDP } });
    assert.equal(res.status, 503);
    assert.equal(res.json.error, 'no_output_device');

    await r('/api/rstatus', { method: 'POST', body: { deviceFound: true, deviceLabel: 'Speakers (Steam Streaming Microphone)', state: 'idle' } });
    // No Tailscale candidate in the offer -> refused before reaching the PC
    res = await c('/api/offer', { method: 'POST', body: { sdp: OFFER_SDP.replace('100.100.1.1', '192.168.1.3') } });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'no_tailscale_candidates');

    res = await c('/api/offer', { method: 'POST', body: { sdp: OFFER_SDP } });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(offers.length, 1);
    assert.equal(offers[0].user, USER);
    assert.ok(!offers[0].sdp.includes('192.168.1.2'), 'LAN candidate must not reach the PC');
    assert.ok(res.json.sdp.includes('100.100.9.9'));
    assert.ok(!res.json.sdp.includes('10.1.1.1'), 'LAN candidate must not reach the client');
    const cfg = await c('/api/config');
    assert.equal(cfg.json.receiverOnline, true);
    assert.equal(cfg.json.activeSession, res.json.id);
    assert.equal((await c('/api/hangup', { method: 'POST', body: { id: res.json.id } })).status, 200);
  } finally { sse?.destroy(); close(); }
});

test('loadConfig tolerates a UTF-8 BOM and a single allowedUsers string', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-')), 'config.json');
  fs.writeFileSync(f, '﻿{"allowedUsers":"Me@Example.com","httpsPort":8444}');
  const cfg = loadConfig(f);
  assert.deepEqual(cfg.allowedUsers, ['me@example.com']);
  assert.equal(cfg.httpsPort, 8444);
  assert.deepEqual(cfg.allowedCidrs, ['100.64.0.0/10', 'fd7a:115c:a1e0::/48']);
});

test('repeated log lines are limited per key, with a summary', async () => {
  const { makeLimitedLog } = await import('../../app/server.js');
  const lines = [];
  let t = 0;
  const L = makeLimitedLog((...a) => lines.push(a.join(' ')), 3, 1000, () => t);
  for (let i = 0; i < 10; i++) L('refused:cross-site', 'refused', i);
  L('denied:x', 'denied x');
  assert.deepEqual(lines, ['refused 0', 'refused 1', 'refused 2', 'denied x']);
  t = 1500;
  L('refused:cross-site', 'refused again');
  assert.deepEqual(lines.slice(4), ['(7 more "refused:cross-site" messages suppressed)', 'refused again']);
});

test('a second receiver window replaces the first, which is told so', async () => {
  const { s, close } = await boot();
  const got = [];
  let a, b;
  try {
    a = await openSse(s.receiverPort, (ev) => got.push(`a:${ev}`));
    await new Promise((r) => setTimeout(r, 100));
    b = await openSse(s.receiverPort, (ev) => got.push(`b:${ev}`));
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(got.includes('a:replaced'), JSON.stringify(got));
    assert.ok(!got.includes('b:replaced'));
  } finally { a?.destroy(); b?.destroy(); close(); }
});

// ---------- fixes from the Grok review ----------
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const ANSWER = (ip) => OFFER_SDP.replace('100.100.1.1 5001', `${ip} 6001`);

test('client port only answers for the PC name or loopback (DNS rebinding)', async () => {
  let b = await boot();
  try {
    assert.equal((await b.c('/api/config', { host: 'evil.example:8470' })).status, 403);
    assert.equal((await b.c('/', { host: 'evil.example' })).status, 403);
    assert.equal((await b.c('/api/config', { host: 'anything.tail1.ts.net:8443' })).status, 200, 'no saved name: any *.ts.net');
  } finally { b.close(); }
  b = await boot({ serveHost: 'pc.tail1.ts.net' });
  try {
    assert.equal((await b.c('/api/config', { host: 'pc.tail1.ts.net:8443' })).status, 200);
    assert.equal((await b.c('/api/config', { host: 'PC.tail1.ts.net' })).status, 200);
    assert.equal((await b.c('/api/config', { host: 'other.tail1.ts.net:8443' })).status, 403);
    assert.equal((await b.c('/api/config')).status, 200, 'loopback (what Serve may forward) still works');
  } finally { b.close(); }
});

test('client leaving while the PC answers cancels the call', async () => {
  const { s, c, r, close } = await boot();
  const events = [];
  let sse;
  try {
    sse = await openSse(s.receiverPort, (ev, d) => events.push([ev, d]));
    await r('/api/rstatus', { method: 'POST', body: { deviceFound: true } });
    const data = JSON.stringify({ sdp: OFFER_SDP });
    const creq = http.request({ host: '127.0.0.1', port: s.clientPort, path: '/api/offer', method: 'POST',
      headers: { 'Tailscale-User-Login': USER, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } });
    creq.on('error', () => {});
    creq.end(data);
    for (let i = 0; i < 50 && !events.some(([e]) => e === 'offer'); i++) await wait(20);
    const offer = events.find(([e]) => e === 'offer')[1];
    creq.destroy(); // tab closed
    for (let i = 0; i < 50 && !events.some(([e, d]) => e === 'hangup' && d.id === offer.id); i++) await wait(20);
    assert.ok(events.some(([e, d]) => e === 'hangup' && d.id === offer.id), 'PC told to hang up');
    assert.equal(s.state.session, null, 'no session left behind');
    // A late answer from the PC is refused.
    assert.equal((await r('/api/answer', { method: 'POST', body: { id: offer.id, sdp: ANSWER('100.100.9.9') } })).status, 410);
    assert.equal((await c('/api/config')).json.activeSession, null);
  } finally { sse?.destroy(); close(); }
});

test('hangup while the PC is answering ends the waiting request at once', async () => {
  const { s, c, r, close } = await boot();
  let sse;
  try {
    let offer;
    sse = await openSse(s.receiverPort, (ev, d) => { if (ev === 'offer') offer = d; });
    await r('/api/rstatus', { method: 'POST', body: { deviceFound: true } });
    const t0 = Date.now();
    const pending = c('/api/offer', { method: 'POST', body: { sdp: OFFER_SDP } });
    for (let i = 0; i < 50 && !offer; i++) await wait(20);
    await c('/api/hangup', { method: 'POST', body: { id: offer.id } });
    const res = await pending;
    assert.equal(res.status, 409);
    assert.ok(Date.now() - t0 < 2000, 'not stuck until the 15 s timeout');
  } finally { sse?.destroy(); close(); }
});

test('the PC window reporting a dropped call clears the active session', async () => {
  const { s, c, r, close } = await boot();
  let sse;
  try {
    sse = await openSse(s.receiverPort, async (ev, d) => {
      if (ev === 'offer') await r('/api/answer', { method: 'POST', body: { id: d.id, sdp: ANSWER('100.100.9.9') } });
    });
    await r('/api/rstatus', { method: 'POST', body: { deviceFound: true } });
    const res = await c('/api/offer', { method: 'POST', body: { sdp: OFFER_SDP } });
    assert.equal(res.status, 200);
    assert.equal((await c('/api/config')).json.activeSession, res.json.id);
    await r('/api/ended', { method: 'POST', body: { id: res.json.id } });
    assert.equal((await c('/api/config')).json.activeSession, null);
  } finally { sse?.destroy(); close(); }
});

test("the PC's side is pinned to the PC's exact Tailscale IPs", async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-ts-'));
  const fake = path.join(dir, 'tailscale');
  fs.writeFileSync(fake, '#!/bin/sh\necho 100.100.9.9\necho fd7a:115c:a1e0::9\n');
  fs.chmodSync(fake, 0o755);
  const { s, c, r, close } = await boot({ tailscaleExe: fake });
  let sse;
  try {
    sse = await openSse(s.receiverPort, async (ev, d) => {
      if (ev !== 'offer') return;
      // The PC browser offers its real Tailscale IP AND another 100.x address (e.g. a CGNAT LAN).
      const sdp = ANSWER('100.100.9.9') + 'a=candidate:9 1 udp 1 100.70.0.5 7000 typ host\r\n';
      await r('/api/answer', { method: 'POST', body: { id: d.id, sdp } });
    });
    await r('/api/rstatus', { method: 'POST', body: { deviceFound: true } });
    const cfg = await c('/api/config');
    assert.deepEqual(cfg.json.pcIps, ['100.100.9.9', 'fd7a:115c:a1e0::9']);
    const res = await c('/api/offer', { method: 'POST', body: { sdp: OFFER_SDP } });
    assert.equal(res.status, 200);
    assert.ok(res.json.sdp.includes('100.100.9.9'));
    assert.ok(!res.json.sdp.includes('100.70.0.5'), 'other 100.x address removed');
  } finally { sse?.destroy(); close(); }
});

test('a huge streamed body is refused and cut off; the server keeps working', async () => {
  const { s, c, close } = await boot();
  try {
    const outcome = await new Promise((resolve) => {
      const q = http.request({ host: '127.0.0.1', port: s.clientPort, path: '/api/offer', method: 'POST',
        headers: { 'Tailscale-User-Login': USER, 'Content-Type': 'application/json' } }, (res) => { res.resume(); resolve(res.statusCode); });
      q.on('error', (e) => resolve(e.code));
      const chunk = Buffer.alloc(256 * 1024, 120);
      let sent = 0;
      const pump = () => {
        while (sent < 8 * 1024 * 1024) { sent += chunk.length; if (!q.write(chunk)) return q.once('drain', pump); }
        q.end();
      };
      pump();
      setTimeout(() => resolve('timeout'), 8000);
    });
    assert.ok([413, 'ECONNRESET', 'EPIPE'].includes(outcome), `got ${outcome}`);
    assert.equal((await c('/api/config')).status, 200);
  } finally { close(); }
});

// ---------- start/stop/status over SSH ----------
test('health is readable by local tools; quit only by local tools, never by a web page', async () => {
  let quits = 0;
  const { s, r, close } = await boot({}, { onQuit: () => quits++ });
  const events = [];
  let sse;
  try {
    let h = await r('/api/health');
    assert.equal(h.status, 200);
    assert.equal(h.json.server, true);
    assert.equal(h.json.receiverWindow, false);
    sse = await openSse(s.receiverPort, (ev) => events.push(ev));
    await r('/api/rstatus', { method: 'POST', body: { deviceFound: true, deviceLabel: 'Speakers (Steam Streaming Microphone)' } });
    h = await r('/api/health');
    assert.equal(h.json.receiverWindow, true);
    assert.equal(h.json.outputDevice, 'Speakers (Steam Streaming Microphone)');
    assert.equal(h.json.call, null);
    // A web page (even TailMic's own) always sends Sec-Fetch-Site: refused.
    for (const site of ['same-origin', 'cross-site', 'none']) {
      assert.equal((await r('/api/quit', { method: 'POST', body: {}, headers: { 'Sec-Fetch-Site': site } })).status, 403, site);
    }
    assert.equal((await r('/api/health', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal(quits, 0);
    const q = await r('/api/quit', { method: 'POST', body: { confirm: true } });
    assert.equal(q.status, 200);
    assert.equal(q.json.receiverWindow, true);
    await wait(1700);
    assert.ok(events.includes('quit'), 'window told to close');
    assert.equal(quits, 1, 'server shuts down');
  } finally { sse?.destroy(); close(); }
});

// ---------- "Test what the game hears" ----------
// A connected call: the fake PC window answers offers and records test requests.
async function bootWithCall(onTest) {
  const b = await boot();
  const tests = [];
  b.sse = await openSse(b.s.receiverPort, async (ev, d) => {
    if (ev === 'offer') await b.r('/api/answer', { method: 'POST', body: { id: d.id, sdp: ANSWER('100.100.9.9') } });
    if (ev === 'test') { tests.push(d); await onTest?.(d); }
  });
  await b.r('/api/rstatus', { method: 'POST', body: { deviceFound: true } });
  const res = await b.c('/api/offer', { method: 'POST', body: { sdp: OFFER_SDP } });
  assert.equal(res.status, 200);
  return { ...b, id: res.json.id, tests, close: () => { b.sse.destroy(); b.close(); } };
}

test('test: only the allowed user, and only for their own connected call', async () => {
  const b = await bootWithCall();
  try {
    const start = { id: b.id, action: 'start' };
    assert.equal((await req(b.s.clientPort, '/api/test', { method: 'POST', body: start })).status, 403, 'no Tailscale identity');
    assert.equal((await b.c('/api/test', { method: 'POST', body: start, headers: { 'Tailscale-User-Login': 'evil@example.com' } })).status, 403);
    assert.equal((await b.c('/api/test', { method: 'POST', body: start, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal((await b.c('/api/test', { method: 'POST', body: { id: 'not-my-call', action: 'start' } })).status, 409);
    assert.equal((await b.c('/api/test', { method: 'POST', body: { id: b.id, action: 'record-forever' } })).status, 400);
    assert.equal(b.tests.length, 0, 'none of these reached the PC window');
    // A web page on the PC cannot fake the PC window's confirmation either.
    assert.equal((await b.r('/api/testack', { method: 'POST', body: { id: b.id, ok: true }, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal((await b.r('/api/testack', { method: 'POST', body: { id: b.id, ok: true } })).status, 410, 'no test was asked for');
  } finally { b.close(); }
});

test('test: no call, no test', async () => {
  const { c, close } = await boot();
  try {
    const res = await c('/api/test', { method: 'POST', body: { id: 'x', action: 'start' } });
    assert.equal(res.status, 409);
    assert.equal(res.json.error, 'no_call');
  } finally { close(); }
});

test('test: start waits for the PC window, stop is passed on, and health shows it', async () => {
  let b;
  b = await bootWithCall(async (d) => {
    if (d.action !== 'start') return;
    await b.r('/api/rstatus', { method: 'POST', body: { deviceFound: true, testing: true } });
    await b.r('/api/testack', { method: 'POST', body: { id: d.id, ok: true, device: 'Microphone (Steam Streaming Microphone)' } });
  });
  try {
    const res = await b.c('/api/test', { method: 'POST', body: { id: b.id, action: 'start' } });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.device, 'Microphone (Steam Streaming Microphone)');
    assert.deepEqual(b.tests, [{ id: b.id, action: 'start' }]);
    assert.equal((await b.r('/api/health')).json.test, true, 'status shows that the client is listening');
    assert.equal((await b.c('/api/test', { method: 'POST', body: { id: b.id, action: 'stop' } })).status, 200);
    await wait(50);
    assert.deepEqual(b.tests[1], { id: b.id, action: 'stop' });
  } finally { b.close(); }
});

test('test: a PC that cannot open the Steam microphone gives a clear error and is told to stop', async () => {
  let b;
  b = await bootWithCall(async (d) => {
    if (d.action === 'start') await b.r('/api/testack', { method: 'POST', body: { id: d.id, ok: false, error: 'no_capture_device', message: 'The PC cannot find it.' } });
  });
  try {
    const res = await b.c('/api/test', { method: 'POST', body: { id: b.id, action: 'start' } });
    assert.equal(res.status, 502);
    assert.equal(res.json.error, 'no_capture_device');
    assert.equal(res.json.message, 'The PC cannot find it.');
    await wait(50);
    assert.deepEqual(b.tests.map((t) => t.action), ['start', 'stop'], 'never left listening after a failed start');
  } finally { b.close(); }
});

// ---------- audit fixes ----------
test('with two allowed users, one cannot hang up or test the other\'s call', async () => {
  const OTHER = 'other@example.com';
  const b = await boot({ allowedUsers: [USER, OTHER] });
  const events = [];
  let sse;
  try {
    sse = await openSse(b.s.receiverPort, async (ev, d) => {
      events.push(ev);
      if (ev === 'offer') await b.r('/api/answer', { method: 'POST', body: { id: d.id, sdp: ANSWER('100.100.9.9') } });
    });
    await b.r('/api/rstatus', { method: 'POST', body: { deviceFound: true } });
    const call = await b.c('/api/offer', { method: 'POST', body: { sdp: OFFER_SDP } });
    assert.equal(call.status, 200);
    const asOther = { 'Tailscale-User-Login': OTHER };
    assert.equal((await b.c('/api/config', { headers: asOther })).json.activeSession, call.json.id, 'the other user can see that a call is up');
    await b.c('/api/hangup', { method: 'POST', body: { id: call.json.id }, headers: asOther });
    assert.equal((await b.c('/api/config')).json.activeSession, call.json.id, 'the call is still up');
    assert.equal((await b.c('/api/test', { method: 'POST', body: { id: call.json.id, action: 'start' }, headers: asOther })).status, 409);
    await wait(50);
    assert.ok(!events.includes('hangup') && !events.includes('test'), 'the PC window was told nothing');
    assert.equal((await b.c('/api/hangup', { method: 'POST', body: { id: call.json.id } })).status, 200);
    assert.equal((await b.c('/api/config')).json.activeSession, null, 'the owner can hang up');
  } finally { sse?.destroy(); b.close(); }
});

test('version and fingerprint: the running server and `server.js --build` agree', async () => {
  const fs = await import('node:fs');
  const { execFileSync } = await import('node:child_process');
  const { buildInfo } = await import('../../app/server.js');
  const info = buildInfo();
  assert.equal(info.version, JSON.parse(fs.readFileSync(new URL('../../app/package.json', import.meta.url), 'utf8')).version);
  assert.match(info.id, /^[0-9a-f]{12}$/);
  assert.deepEqual(buildInfo(), info, 'the same files give the same fingerprint');
  const { r, close } = await boot();
  try {
    const h = (await r('/api/health')).json;
    assert.equal(h.version, info.version);
    assert.equal(h.build, info.id);
    assert.ok(h.appDir.endsWith('app'), h.appDir);
  } finally { close(); }
  // What `TailMic.cmd status` runs to learn which version the files on disk are.
  const out = execFileSync(process.execPath, [new URL('../../app/server.js', import.meta.url).pathname, '--build'], { encoding: 'utf8' });
  assert.equal(out, `${info.version} ${info.id}\n`);
});

test('receiver side: a request that names another site as its origin is refused, even without Sec-Fetch-Site', async () => {
  const { s, r, close } = await boot();
  try {
    const own = `http://127.0.0.1:${s.receiverPort}`;
    assert.equal((await r('/api/rstatus', { method: 'POST', body: { deviceFound: true }, headers: { Origin: own } })).status, 200, 'the page itself');
    assert.equal((await r('/api/rconfig')).status, 200, 'local tools send no Origin');
    for (const origin of ['https://evil.example', `http://127.0.0.1:${s.receiverPort + 1}`, `http://localhost:${s.receiverPort}`, 'null']) {
      assert.equal((await r('/api/events', { headers: { Origin: origin } })).status, 403, `events from ${origin}`);
      assert.equal((await r('/api/quit', { method: 'POST', body: {}, headers: { Origin: origin } })).status, 403, `quit from ${origin}`);
    }
    assert.equal(s.state.receiver, null, 'nobody became the receiver');
    const page = await r('/', { headers: { 'Sec-Fetch-Site': 'none' } });
    assert.equal(page.headers['cross-origin-resource-policy'], 'same-origin');
  } finally { close(); }
});

test('the PC window reporting that it waits for permission shows up in health', async () => {
  const { s, r, close } = await boot();
  let sse;
  try {
    sse = await openSse(s.receiverPort, () => {});
    await r('/api/rstatus', { method: 'POST', body: { deviceFound: false, needsPermission: true } });
    assert.equal((await r('/api/health')).json.needsPermission, true);
    await r('/api/rstatus', { method: 'POST', body: { deviceFound: true } });
    assert.equal((await r('/api/health')).json.needsPermission, false);
  } finally { sse?.destroy(); close(); }
});

test('which microphone a test listens to is not a setting: the PC window is never told one', async () => {
  const { r, close } = await boot({ captureDeviceMatch: 'Webcam Microphone' }); // a setting from an earlier version, or someone trying
  try {
    const cfg = (await r('/api/rconfig')).json;
    assert.equal(cfg.outputDeviceMatch, 'Steam Streaming Microphone');
    assert.ok(!JSON.stringify(cfg).includes('Webcam'), 'the setting is not passed on');
    assert.ok(!('captureDeviceMatch' in loadConfig()), 'and it is not a known setting');
  } finally { close(); }
});

test("the PC's Tailscale IPs: tailscale is started once for many requests, and regular checks accept older answers", async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { makePcIps } = await import('../../app/server.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-ips-'));
  const runs = path.join(dir, 'runs');
  const fake = path.join(dir, 'tailscale');
  fs.writeFileSync(fake, `#!/bin/sh\necho x >> ${runs}\necho 100.100.9.9\n`);
  fs.chmodSync(fake, 0o755);
  const count = () => (fs.existsSync(runs) ? fs.readFileSync(runs, 'utf8').length / 2 : 0);
  const ips = makePcIps(fake, 60); // answers stay fresh for 60 ms
  assert.deepEqual(await Promise.all([ips(), ips(), ips()]), [['100.100.9.9'], ['100.100.9.9'], ['100.100.9.9']]);
  assert.equal(count(), 1, 'three requests at once: one tailscale');
  await ips();
  assert.equal(count(), 1, 'a fresh answer is reused');
  await wait(100);
  assert.deepEqual(await ips(10000), ['100.100.9.9']);
  assert.equal(count(), 1, 'a regular check is content with an older answer');
  await ips();
  assert.equal(count(), 2, 'starting a call asks again');
});

test("the PC's Tailscale IPs: a tailscale that cannot be started at all is tried again, not remembered as an error", async () => {
  const { makePcIps } = await import('../../app/server.js');
  const lines = [];
  const realLog = console.log;
  console.log = (...x) => lines.push(x.join(' '));
  try {
    const ips = makePcIps('tail\0scale'); // Node throws for this one, as for some Windows errors
    assert.deepEqual(await ips(), []);
    assert.deepEqual(await ips(), []);
  } finally { console.log = realLog; }
  assert.equal(lines.filter((l) => /could not read Tailscale IPs/.test(l)).length, 2, 'tried twice');
});

test('a log file that cannot be written (full disk) does not stop the server', { skip: process.platform !== 'linux' }, async () => {
  const { spawn } = await import('node:child_process');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-log-')), 'config.json');
  fs.writeFileSync(file, JSON.stringify({ clientPort: 28470, receiverPort: 28471, allowedUsers: [USER] }));
  const p = spawn(process.execPath, [fileURLToPath(new URL('../../app/server.js', import.meta.url)), '--config', file, '--log', '/dev/full'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => (err += d));
  try {
    for (let i = 0; i < 100 && !/listening/.test(err); i++) await wait(50);
    assert.match(err, /listening/, 'the line goes to stderr instead');
    const sse = await openSse(28471, () => {}); // logs "receiver connected"
    await wait(50);
    sse.destroy(); // logs "receiver disconnected"
    await wait(100);
    assert.equal((await req(28471, '/api/health', { host: '127.0.0.1:28471' })).status, 200, 'still running');
  } finally { p.kill(); }
});

test('many different refused users do not make the log limiter grow without end', async () => {
  const { makeLimitedLog } = await import('../../app/server.js');
  const lines = [];
  const L = makeLimitedLog((...a) => lines.push(a.join(' ')), 1, 60000, () => 0);
  L('denied:first@example.com', 'first');
  L('denied:first@example.com', 'first again');
  assert.deepEqual(lines, ['first'], 'a repeat within the minute is held back');
  for (let i = 0; i < 250; i++) L(`denied:user${i}@example.com`, `user ${i}`);
  assert.equal(lines.length, 251, 'every new user is still logged once');
  // More than 200 different keys: the limiter starts over instead of remembering them all.
  L('denied:first@example.com', 'first, forgotten and logged anew');
  assert.equal(lines[lines.length - 1], 'first, forgotten and logged anew');
});

test('non-object JSON bodies return 400 instead of 500', async () => {
  const { c, r, close } = await boot();
  try {
    for (const raw of ['null', '[]', '123', '"hello"']) {
      assert.equal((await c('/api/offer', { method: 'POST', body: raw })).status, 400, `offer ${raw}`);
      assert.equal((await c('/api/test', { method: 'POST', body: raw })).status, 400, `test ${raw}`);
      assert.equal((await c('/api/hangup', { method: 'POST', body: raw })).status, 400, `hangup ${raw}`);
      assert.equal((await r('/api/rstatus', { method: 'POST', body: raw })).status, 400, `rstatus ${raw}`);
    }
  } finally { close(); }
});

test('hangup, receiver close, or client disconnect unblocks a waiting /api/test immediately', async () => {
  // Hangup while /api/test is waiting for the PC window
  let b = await bootWithCall();
  try {
    const t0 = Date.now();
    const pending = b.c('/api/test', { method: 'POST', body: { id: b.id, action: 'start' } });
    for (let i = 0; i < 50 && b.tests.length === 0; i++) await wait(20);
    await b.c('/api/hangup', { method: 'POST', body: { id: b.id } });
    const res = await pending;
    assert.equal(res.status, 409);
    assert.ok(Date.now() - t0 < 2000, 'not stuck until the 8 s test timeout');
  } finally { b.close(); }

  // Receiver disconnects while /api/test is waiting
  b = await bootWithCall();
  try {
    const t0 = Date.now();
    const pending = b.c('/api/test', { method: 'POST', body: { id: b.id, action: 'start' } });
    for (let i = 0; i < 50 && b.tests.length === 0; i++) await wait(20);
    b.sse.destroy();
    const res = await pending;
    assert.equal(res.status, 503);
    assert.ok(Date.now() - t0 < 2000, 'unblocked as soon as receiver closes');
  } finally { b.close(); }

  // Client disconnects while /api/test is waiting -> PC told to stop
  b = await bootWithCall();
  try {
    const data = JSON.stringify({ id: b.id, action: 'start' });
    const creq = http.request({
      host: '127.0.0.1', port: b.s.clientPort, path: '/api/test', method: 'POST',
      headers: { 'Tailscale-User-Login': USER, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    });
    creq.on('error', () => {});
    creq.end(data);
    for (let i = 0; i < 50 && b.tests.length === 0; i++) await wait(20);
    creq.destroy();
    for (let i = 0; i < 50 && !b.tests.some((t) => t.action === 'stop'); i++) await wait(20);
    assert.ok(b.tests.some((t) => t.action === 'stop'), 'PC told to stop when client disappears mid-test');
  } finally { b.close(); }
});

// ---------- text between the computers ----------
const TEXT = 'https://example.com/?a=1&b=2\n\n<b>"quoted"</b> \u2028 åäö 🎤\nevent: quit';

test('text: arrives unchanged in both directions without a call, and is not logged', async () => {
  const { s, c, r, close } = await boot();
  const pc = [];
  const client = [];
  const lines = [];
  const realLog = console.log;
  let a; let b;
  try {
    a = await openSse(s.receiverPort, async (ev, d) => {
      if (ev === 'text') { pc.push(d); await r('/api/textack', { method: 'POST', body: { id: d.id } }); }
    });
    b = await openSse(s.clientPort, async (ev, d) => {
      if (ev === 'text') { client.push(d); await c('/api/textack', { method: 'POST', body: { id: d.id } }); }
    }, { 'Tailscale-User-Login': USER });
    console.log = (...x) => lines.push(x.join(' '));
    const up = await c('/api/text', { method: 'POST', body: { text: TEXT } });
    const down = await r('/api/text', { method: 'POST', body: { text: TEXT } });
    console.log = realLog;
    assert.equal(up.status, 200, up.text);
    assert.equal(down.status, 200, down.text);
    assert.deepEqual(pc.map((d) => [d.from, d.text]), [[USER, TEXT]]);
    assert.deepEqual(client.map((d) => [d.from, d.text]), [['the PC', TEXT]]);
    assert.equal(lines.length, 2);
    assert.ok(!/https:|quoted/.test(lines.join('\n')), 'the text itself is not in the log');
    assert.equal(s.state.texts.size, 0, 'nothing is kept');
    assert.equal((await c('/api/textack', { method: 'POST', body: { id: pc[0].id } })).status, 410);
  } finally { console.log = realLog; a?.destroy(); b?.destroy(); close(); }
});

test('text: only the allowed user and TailMic\'s own pages can send or receive it', async () => {
  const { s, c, r, close } = await boot();
  const got = [];
  const sse = await openSse(s.receiverPort, (ev, d) => { if (ev === 'text') got.push(d); });
  try {
    const post = { method: 'POST', body: { text: 'hi' } };
    assert.equal((await req(s.clientPort, '/api/text', post)).status, 403, 'no Tailscale identity');
    assert.equal((await c('/api/text', { ...post, headers: { 'Tailscale-User-Login': 'evil@example.com' } })).status, 403);
    assert.equal((await c('/api/text', { ...post, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal((await r('/api/text', { ...post, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal((await req(s.clientPort, '/api/events')).status, 403);
    assert.equal((await c('/api/events', { headers: { 'Tailscale-User-Login': 'evil@example.com' } })).status, 403);
    assert.equal((await c('/api/events', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal(s.state.clients.size, 0);
    assert.deepEqual(got, []);
  } finally { sse.destroy(); close(); }
});

test('text: empty, too long, and nobody there give clear errors', async () => {
  const { s, c, r, close } = await boot();
  let sse;
  try {
    for (const send of [c, r]) {
      const res = await send('/api/text', { method: 'POST', body: { text: 'hi' } });
      assert.equal(res.status, 503);
      assert.equal(res.json.error, 'nobody_there');
      for (const text of [undefined, 5, '', ' \n']) assert.equal((await send('/api/text', { method: 'POST', body: { text } })).status, 400);
      assert.equal((await send('/api/text', { method: 'POST', body: { text: 'x'.repeat(10001) } })).json.error, 'text_too_long');
    }
    // The longest text fits in a request, even when every character takes the most room in JSON.
    sse = await openSse(s.receiverPort, (ev, d) => { if (ev === 'text') r('/api/textack', { method: 'POST', body: { id: d.id } }); });
    assert.equal((await c('/api/text', { method: 'POST', body: { text: `x${'\u0001'.repeat(9999)}` } })).status, 200);
  } finally { sse?.destroy(); close(); }
});

test('text: a page that does not confirm it is reported, not called a success', async () => {
  const { s, c, close } = await boot();
  const sse = await openSse(s.receiverPort, () => {});
  try {
    const res = await c('/api/text', { method: 'POST', body: { text: 'hi' } });
    assert.equal(res.status, 504);
    assert.equal(res.json.error, 'text_not_confirmed');
    assert.equal(s.state.texts.size, 0);
  } finally { sse.destroy(); close(); }
});

test('text: during a call the PC\'s text goes only to the user in the call; closed pages are forgotten', async () => {
  const OTHER = 'other@example.com';
  const b = await bootWithCall();
  b.cfg.allowedUsers.push(OTHER);
  const got = [];
  const page = (user) => openSse(b.s.clientPort, async (ev, d) => {
    if (ev === 'text') { got.push(user); await b.c('/api/textack', { method: 'POST', body: { id: d.id } }); }
  }, { 'Tailscale-User-Login': user });
  const pages = [await page(USER), await page(OTHER)];
  try {
    assert.equal((await b.r('/api/text', { method: 'POST', body: { text: 'hi' } })).status, 200);
    await wait(50);
    assert.deepEqual(got, [USER]);
    await b.c('/api/hangup', { method: 'POST', body: { id: b.id } });
    assert.equal((await b.r('/api/text', { method: 'POST', body: { text: 'hi' } })).status, 200);
    await wait(50);
    assert.deepEqual(got.slice(1).sort(), [USER, OTHER].sort());
    pages.forEach((p) => p.destroy());
    await wait(50);
    assert.equal(b.s.state.clients.size, 0);
  } finally { pages.forEach((p) => p.destroy()); b.close(); }
});

test('the PC window is told the address to open on the client', async () => {
  let b = await boot({ serveHost: 'Gaming-PC.tail1234.ts.net.', httpsPort: 8444 });
  try {
    assert.equal((await b.r('/api/rconfig')).json.clientUrl, 'https://gaming-pc.tail1234.ts.net:8444');
  } finally { b.close(); }
  b = await boot({ serveHost: '' });
  try {
    assert.equal((await b.r('/api/rconfig')).json.clientUrl, null, 'no PC name known: no address');
  } finally { b.close(); }
});
