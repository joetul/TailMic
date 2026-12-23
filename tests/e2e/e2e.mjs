// End-to-end test: real Chromium on both ends (fake mic), real TailMic server.
// Run inside the Playwright Docker image (see docs/development.md).
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import http from 'node:http';

const ROOT = process.env.TAILMIC_ROOT || path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const USER = 'test@example.com';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startServer(cfg) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tailmic-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(cfg));
  const p = spawn(process.execPath, [path.join(ROOT, 'app/server.js'), '--config', file], { stdio: ['ignore', 'pipe', 'pipe'] });
  const logs = [];
  p.stdout.on('data', (d) => logs.push(String(d)));
  p.stderr.on('data', (d) => logs.push(String(d)));
  return { p, logs, stop: () => p.kill() };
}

async function waitFor(page, fn, arg, timeout = 15000) {
  return page.waitForFunction(fn, arg, { timeout, polling: 200 });
}

// Test probes injected into every page: record every mic stream and every
// peer connection, optionally delay getUserMedia, optionally hide audio outputs.
const PROBES = () => {
  window.__streams = [];
  window.__pcs = [];
  const md = navigator.mediaDevices;
  if (md) {
    const gum = md.getUserMedia.bind(md);
    // Stand-in for Steam's device, which headless Chromium does not have: what is
    // played into the "Speakers" half comes out of the "Microphone" half. With
    // window.__loop = 1 it comes out unchanged; 0.5 plays it at half speed (what a
    // 2-channel/1-channel mismatch does), 44100/48000 slightly slow (a sample-rate
    // mismatch), and 0 gives silence.
    const loopback = async (deviceId) => {
      const dev = (await md.enumerateDevices()).find((d) => d.deviceId === deviceId);
      const speed = window.__loop;
      const ctx = new AudioContext();
      const src = ctx.createMediaStreamSource(document.getElementById('audio').srcObject);
      const sp = ctx.createScriptProcessor(2048, 1, 1);
      const ring = new Float32Array(ctx.sampleRate * 60);
      let w = 0;
      let r = 0;
      sp.onaudioprocess = (e) => {
        const inp = e.inputBuffer.getChannelData(0);
        const out = e.outputBuffer.getChannelData(0);
        for (let i = 0; i < inp.length; i++) ring[w++ % ring.length] = inp[i];
        for (let i = 0; i < out.length; i++) {
          const k = Math.floor(r);
          if (speed > 0 && k + 1 < w) {
            out[i] = ring[k % ring.length] * (1 - (r - k)) + ring[(k + 1) % ring.length] * (r - k);
            r += speed;
          } else out[i] = 0;
        }
      };
      const dst = ctx.createMediaStreamDestination();
      const quiet = ctx.createGain();
      quiet.gain.value = 0;
      src.connect(sp);
      sp.connect(dst);
      sp.connect(quiet).connect(ctx.destination); // keeps the processor running
      Object.defineProperty(dst.stream.getAudioTracks()[0], 'label', { value: dev ? dev.label : '' });
      return dst.stream;
    };
    md.getUserMedia = async (c) => {
      if (window.__unplugged && c?.audio?.deviceId?.exact === window.__unplugged) throw new OverconstrainedError('deviceId');
      if (window.__gumDelay) await new Promise((r) => setTimeout(r, window.__gumDelay));
      const viaLoop = window.__loop !== undefined && c && c.audio && c.audio.deviceId;
      const st = viaLoop ? await loopback(c.audio.deviceId.exact) : await gum(c);
      const asked = c && c.audio && c.audio.deviceId && c.audio.deviceId.exact;
      if (asked && !viaLoop && (await md.enumerateDevices()).some((d) => d.deviceId === asked && d.label === STEAM_MIC)) {
        Object.defineProperty(st.getAudioTracks()[0], 'label', { value: STEAM_MIC });
      }
      window.__streams.push(st);
      return st;
    };
    // With window.__steamMic, one of Chromium's fake microphones carries the name of
    // Steam's (the page finds that device by name, and the name is not a setting).
    const STEAM_MIC = 'Microphone (Steam Streaming Microphone)';
    const poses = (d) => window.__steamMic && d.kind === 'audioinput' && d.label === 'Fake Audio Input 1';
    const enumerate = md.enumerateDevices.bind(md);
    md.enumerateDevices = async () => (await enumerate())
      .filter((d) => !(window.__hideOutputs && d.kind === 'audiooutput') && d.deviceId !== window.__unplugged)
      .map((d) => (poses(d) ? { deviceId: d.deviceId, groupId: d.groupId, kind: d.kind, label: STEAM_MIC } : d));
  }
  const Orig = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends Orig { constructor(...a) { super(...a); window.__pcs.push(this); } };
  window.__ctxs = [];
  const OrigCtx = window.AudioContext;
  window.AudioContext = class extends OrigCtx { constructor(...a) { super(...a); window.__ctxs.push(this); } };
  window.__openCtxs = () => window.__ctxs.filter((x) => x.state !== 'closed').length;
  window.__liveTracks = () => window.__streams.flatMap((x) => x.getTracks()).filter((t) => t.readyState === 'live').length;
  window.__openPcs = () => window.__pcs.filter((x) => x.connectionState !== 'closed' && x.signalingState !== 'closed').length;
};

// The file Start-TailMic writes into the TailMic-only browser profile on the PC: it
// allows ONE site (TailMic's own page) to use audio devices without asking.
const profileSeed = (origin) => fs.readFileSync(path.join(ROOT, 'scripts/receiver-preferences.json'), 'utf8').trim().replace('{ORIGIN}', origin);

// The switches scripts/start.ps1 starts the PC window with (all but the ones about its window).
const PC_WINDOW_SWITCHES = [...fs.readFileSync(path.join(ROOT, 'scripts/start.ps1'), 'utf8').matchAll(/^\s+'(--[a-z][^']*)',?\s*$/gm)]
  .map((m) => m[1]).filter((a) => !a.startsWith('--window-size'));

// realProfile: run the PC window the way Start-TailMic does - its own browser
// profile, prepared for `realProfile(cfg)` (a site), no switch that accepts every
// permission request, and the page's real security policy.
// steamMic: the PC has a "Microphone (Steam Streaming Microphone)" (see the probes).
async function run(name, cfgOverrides, body, { beforeReceiver, realProfile, steamMic } = {}) {
  // Run some of the tests only:  -e ONLY='messages keep up'  (part of a test's name)
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  const cfg = { clientPort: 18470, receiverPort: 18471, allowedUsers: [USER], ...cfgOverrides };
  const srv = startServer(cfg);
  await sleep(500);
  const browser = await chromium.launch({
    channel: 'chromium', // full Chromium in new headless mode
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
  let rctx = null;
  try {
    if (realProfile) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tailmic-profile-'));
      fs.mkdirSync(path.join(dir, 'Default'));
      fs.writeFileSync(path.join(dir, 'Default', 'Preferences'), profileSeed(realProfile(cfg)));
      rctx = await chromium.launchPersistentContext(dir, {
        channel: 'chromium',
        args: ['--use-fake-device-for-media-stream', ...PC_WINDOW_SWITCHES],
      });
    } else {
      rctx = await browser.newContext({ bypassCSP: true }); // lets the test runner evaluate its probes
      await rctx.grantPermissions(['microphone']);
    }
    await rctx.addInitScript(PROBES);
    if (steamMic) await rctx.addInitScript(() => { window.__steamMic = true; });
    if (beforeReceiver) await beforeReceiver(rctx);
    const receiver = await rctx.newPage();
    receiver.on('console', (m) => m.type() === 'error' && console.log('[receiver]', m.text()));
    await receiver.goto(`http://127.0.0.1:${cfg.receiverPort}/`);

    const cctx = await browser.newContext({ bypassCSP: true, extraHTTPHeaders: { 'Tailscale-User-Login': USER } });
    await cctx.grantPermissions(['microphone']);
    await cctx.addInitScript(PROBES);
    const client = await cctx.newPage();
    client.on('console', (m) => m.type() === 'error' && console.log('[client]', m.text()));
    await client.goto(`http://127.0.0.1:${cfg.clientPort}/`);
    await body({ receiver, client, srv, cfg, rctx });
    console.log(`PASS  ${name}`);
  } catch (e) {
    console.log(`FAIL  ${name}\n`, e);
    console.log('--- server log ---\n' + srv.logs.join(''));
    process.exitCode = 1;
  } finally {
    if (realProfile) await rctx?.close();
    await browser.close();
    srv.stop();
    await sleep(300);
  }
}

// Headless Chromium has no Steam device; its fake outputs stand in for it.
const FAKE_OUTPUT = 'Fake Audio Output';
// The test container is not on Tailscale: allow its private ranges for the positive test only.
const LAB_CIDRS = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'];

await run('audio flows end to end (Opus mono 10 ms), processing off, then noise suppression switched on live', {
  allowedCidrs: LAB_CIDRS,
  outputDeviceMatch: FAKE_OUTPUT,
}, async ({ receiver, client }) => {
  await waitFor(receiver, () => window.tailmic.status === 'Ready');
  await waitFor(client, () => !document.getElementById('connect').disabled);
  assert.equal(await client.isChecked('#ns'), true, 'noise suppression is on by default');
  await client.uncheck('#ns'); // test the pure, unprocessed mode first
  await client.click('#connect');
  await waitFor(client, () => window.tailmic.stats.connectionState === 'connected');
  await waitFor(receiver, () => (window.tailmic.stats.packetsReceived || 0) > 50);
  await sleep(1500);
  // The page works out packets/s once a second. Its counters can lag for a moment and then
  // catch up (one reading of 70, the next of 130), so take the middle one of several readings.
  const readings = [];
  for (let i = 0; i < 7; i++) { await sleep(1000); readings.push(await client.evaluate(() => window.tailmic.stats.pps || 0)); }
  const avgPps = readings.sort((x, y) => x - y)[3];
  let maxLevel = 0;
  for (let i = 0; i < 8; i++) {
    maxLevel = Math.max(maxLevel, await receiver.evaluate(() => window.tailmic.stats.audioLevel || 0));
    await sleep(250);
  }
  const c = await client.evaluate(() => window.tailmic.stats);
  const r = await receiver.evaluate(() => window.tailmic.stats);
  console.log('client stats:', JSON.stringify({ avgPps, kbps: c.kbps, codec: c.codec, route: c.route, settings: c.trackSettings }));
  console.log('receiver stats:', JSON.stringify({ ...r, maxLevel }));
  console.log('client status:', await client.textContent('#statusText'), '|', await client.textContent('#route'));
  console.log('receiver status:', await receiver.textContent('#statusText'), '|', await receiver.textContent('#device'));

  assert.equal(c.codec.mimeType.toLowerCase(), 'audio/opus');
  assert.match(c.codec.fmtp, /stereo=0/);
  assert.match(c.codec.fmtp, /useinbandfec=1/);
  assert.match(c.codec.fmtp, /usedtx=0/);
  assert.ok(avgPps > 85 && avgPps < 115, `expected ~100 packets/s (10 ms frames), got ${avgPps}`);
  assert.equal(c.trackSettings.echoCancellation, false);
  assert.equal(c.trackSettings.noiseSuppression, false);
  assert.equal(c.trackSettings.autoGainControl, false);
  assert.ok(r.bytesReceived > 10000, 'receiver got audio bytes');
  assert.ok(maxLevel > 0, 'receiver decoded non-silent audio');
  assert.ok(r.sinkLabel.includes(FAKE_OUTPUT), 'played only into the configured output device');

  // Turn noise suppression on while connected: the call must stay up and keep sending.
  const before = await receiver.evaluate(() => window.tailmic.stats.packetsReceived);
  await client.check('#ns');
  await waitFor(client, () => window.tailmic.stats.trackSettings && window.tailmic.stats.trackSettings.noiseSuppression === true);
  await sleep(2000);
  const after = await receiver.evaluate(() => window.tailmic.stats);
  const proc = await client.textContent('#proc');
  console.log('after enabling noise suppression:', proc, '| packets', before, '->', after.packetsReceived, '| state', after.connectionState);
  assert.equal(after.connectionState, 'connected', 'no reconnect needed');
  assert.ok(after.packetsReceived > before + 100, 'audio kept flowing after the switch');
  assert.match(proc, /noise suppression ON, echo cancel off, auto gain off/);
  assert.equal(await client.evaluate(() => localStorage.getItem('tailmic.ns')), '1', 'choice is remembered');

  // Disconnect cleanly.
  await client.click('#connect');
  await waitFor(receiver, () => window.tailmic.status === 'Ready');
});

await run('a hostile website open on the PC cannot take over the receiver', {
  allowedCidrs: LAB_CIDRS,
  outputDeviceMatch: FAKE_OUTPUT,
}, async ({ receiver, client, srv, cfg }) => {
  await waitFor(receiver, () => window.tailmic.status === 'Ready');
  // A different website (another localhost port = "same-site", the hardest case).
  const evil = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<script>
      window.result = 'pending';
      const es = new EventSource('http://127.0.0.1:${cfg.receiverPort}/api/events');
      es.onopen = () => { window.result = 'opened'; };
      es.onerror = () => { if (window.result === 'pending') window.result = 'blocked'; };
      window.open('http://127.0.0.1:${cfg.receiverPort}/', 'tm');
    </script>`);
  });
  await new Promise((r) => evil.listen(18479, '127.0.0.1', r));
  try {
    const ectx = await receiver.context().browser().newContext({ bypassCSP: true });
    const page = await ectx.newPage();
    await page.goto('http://127.0.0.1:18479/');
    await page.waitForFunction(() => window.result !== 'pending', null, { timeout: 10000 });
    console.log('hostile EventSource:', await page.evaluate(() => window.result));
    await sleep(1000);
    const log = srv.logs.join('');
    assert.match(log, /refused (cross|same)-site request to receiver: GET \/api\/events/);
    assert.equal((log.match(/receiver connected/g) || []).length, 1, 'only the real receiver ever connected');
    // The real receiver still works.
    await waitFor(client, () => !document.getElementById('connect').disabled);
    await client.click('#connect');
    await waitFor(client, () => window.tailmic.stats.connectionState === 'connected');
    await waitFor(receiver, () => (window.tailmic.stats.packetsReceived || 0) > 20);
    await ectx.close();
  } finally { evil.close(); }
});

const connected = (page) => waitFor(page, () => window.tailmic.stats.connectionState === 'connected');
const ready = async ({ receiver, client }) => {
  await waitFor(receiver, () => window.tailmic.status === 'Ready');
  await waitFor(client, () => !document.getElementById('connect').disabled);
};
const offers = (srv) => (srv.logs.join('').match(/offer from/g) || []).length;

await run('bug 1: clicking Disconnect while connecting leaves no mic open and no hidden call', { allowedCidrs: LAB_CIDRS, outputDeviceMatch: FAKE_OUTPUT }, async (t) => {
  const { receiver, client, srv } = t;
  await ready(t);
  await client.evaluate(() => { window.__gumDelay = 1500; }); // like a slow permission prompt
  await client.click('#connect');
  await sleep(300);
  await client.click('#connect'); // Disconnect
  await sleep(4000);
  const c = await client.evaluate(() => ({ live: window.__liveTracks(), pcs: window.__openPcs(), status: window.tailmic.status }));
  console.log('  after cancel:', JSON.stringify(c), 'offers:', offers(srv));
  assert.equal(c.live, 0, 'mic must be closed');
  assert.equal(c.pcs, 0, 'no connection may exist');
  assert.equal(offers(srv), 0, 'nothing may reach the PC');
  assert.equal(c.status, 'Not connected');
  assert.equal(await receiver.evaluate(() => window.tailmic.status), 'Ready');
});

await run('bugs 1+2: changing settings while connecting gives exactly one call on each side', { allowedCidrs: LAB_CIDRS, outputDeviceMatch: FAKE_OUTPUT }, async (t) => {
  const { receiver, client, srv } = t;
  await ready(t);
  await client.evaluate(() => { window.__gumDelay = 400; });
  await client.click('#connect');
  for (let i = 0; i < 4; i++) { await sleep(150); await client.click('#ns'); } // rapid toggles mid-connect
  await connected(client);
  await sleep(3000);
  const c = await client.evaluate(() => ({ live: window.__liveTracks(), pcs: window.__openPcs() }));
  const r = await receiver.evaluate(() => ({ pcs: window.__openPcs(), status: window.tailmic.status, pkts: window.tailmic.stats.packetsReceived }));
  console.log('  client', JSON.stringify(c), 'receiver', JSON.stringify(r), 'offers:', offers(srv));
  assert.equal(c.live, 1, 'exactly one mic open');
  assert.equal(c.pcs, 1, 'exactly one connection on the Mac');
  assert.equal(r.pcs, 1, 'exactly one connection on the PC');
  assert.equal(r.status, 'Connected');
  assert.ok(r.pkts > 50, 'audio flows');
});

await run('bug 3: the PC window keeps trying until the server answers', { allowedCidrs: LAB_CIDRS, outputDeviceMatch: FAKE_OUTPUT }, async (t) => {
  await t.receiver.waitForFunction(() => window.tailmic.status === 'Ready', null, { timeout: 20000 });
  console.log('  receiver recovered after failed start-up requests');
}, {
  beforeReceiver: async (rctx) => {
    let fails = 2;
    await rctx.route('**/api/rconfig', (route) => (fails-- > 0 ? route.abort() : route.continue()));
  },
});

await run('bug 4: audio resumes when the Steam device disappears and comes back', { allowedCidrs: LAB_CIDRS, outputDeviceMatch: FAKE_OUTPUT }, async (t) => {
  const { receiver, client } = t;
  await ready(t);
  await client.click('#connect');
  await connected(client);
  await sleep(1000);
  const gone = async (hide) => receiver.evaluate(async (h) => {
    window.__hideOutputs = h;
    navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
    await new Promise((r) => setTimeout(r, 800));
    const a = document.getElementById('audio');
    return { paused: a.paused, muted: a.muted, attached: !!a.srcObject, status: window.tailmic.status };
  }, hide);
  const off = await gone(true);
  const on = await gone(false);
  console.log('  device gone:', JSON.stringify(off), ' device back:', JSON.stringify(on));
  assert.equal(off.muted, true, 'muted while the device is missing (never plays to the wrong device)');
  assert.equal(off.attached, false, 'let go of the output that ended with the device');
  assert.equal(on.attached, true, 'attached afresh, which opens the device again');
  assert.equal(on.paused, false, 'playing again');
  assert.equal(on.status, 'Connected', 'status recovers too');
  assert.equal(on.muted, false);
});

await run('bug 5: unplugging the mic mid-call switches mics without hanging up', { allowedCidrs: LAB_CIDRS, outputDeviceMatch: FAKE_OUTPUT }, async (t) => {
  const { receiver, client, srv } = t;
  await ready(t);
  await client.click('#connect');
  await connected(client);
  const before = await client.evaluate(() => window.__streams.length);
  await client.evaluate(() => {
    const tr = window.__streams[window.__streams.length - 1].getAudioTracks()[0];
    tr.dispatchEvent(new Event('ended')); // what the browser does when a USB mic is unplugged
  });
  await waitFor(client, (n) => window.__streams.length > n && window.__liveTracks() === 1, before);
  await sleep(1500);
  const p1 = await receiver.evaluate(() => window.tailmic.stats.packetsReceived);
  await sleep(2500); // the PC page counts packets once a second: wait for at least two counts
  const p2 = await receiver.evaluate(() => window.tailmic.stats.packetsReceived);
  const st = await client.evaluate(() => window.tailmic.stats.connectionState);
  console.log('  after unplug: state', st, 'packets', p1, '->', p2, 'offers:', offers(srv));
  assert.equal(st, 'connected');
  assert.equal(offers(srv), 1, 'no reconnect was needed');
  assert.ok(p2 > p1 + 100, 'audio keeps flowing from the new mic');
});

await run('bug 6: no mic is opened while the PC has no Steam device', { allowedCidrs: LAB_CIDRS, outputDeviceMatch: 'No Such Device' }, async (t) => {
  const { receiver, client } = t;
  await waitFor(receiver, () => /not found/i.test(window.tailmic.status));
  await waitFor(client, () => !document.getElementById('connect').disabled);
  await client.click('#connect');
  await sleep(7000); // two retry rounds
  const c = await client.evaluate(() => ({ opened: window.__streams.length, status: window.tailmic.status, msg: document.getElementById('msg').textContent }));
  console.log('  ', JSON.stringify(c));
  assert.equal(c.opened, 0, 'mic never opened');
  assert.equal(c.status, 'Reconnecting...');
  assert.match(c.msg, /Steam Streaming Microphone/);
});

await run('review bug 2: a failed mic switch leaves no extra mic open', { allowedCidrs: LAB_CIDRS, outputDeviceMatch: FAKE_OUTPUT }, async (t) => {
  const { client } = t;
  await ready(t);
  await client.click('#connect');
  await connected(client);
  await client.evaluate(() => {
    // Make the next track swap fail, like when the call drops in the middle of a switch.
    const orig = RTCRtpSender.prototype.replaceTrack;
    RTCRtpSender.prototype.replaceTrack = function () { RTCRtpSender.prototype.replaceTrack = orig; return Promise.reject(new Error('simulated')); };
  });
  const n = await client.evaluate(() => window.__streams.length);
  await client.click('#ns');
  await waitFor(client, (k) => window.__streams.length >= k + 2, n); // the failed switch + the reconnect
  await connected(client);
  await sleep(1500);
  const c = await client.evaluate(() => ({ live: window.__liveTracks(), pcs: window.__openPcs(), state: window.tailmic.stats.connectionState }));
  console.log('  after failed switch:', JSON.stringify(c));
  assert.equal(c.live, 1, 'only the mic of the new call is open');
  assert.equal(c.pcs, 1);
});

await run('review bug 1: closing the Mac tab while the PC answers cancels the call', { allowedCidrs: LAB_CIDRS, outputDeviceMatch: FAKE_OUTPUT }, async (t) => {
  const { receiver, client, srv } = t;
  await ready(t);
  await receiver.evaluate(() => {
    // Slow PC: hold the answer for 2.5 s.
    const f = window.fetch;
    window.fetch = async (u, o) => { if (String(u).includes('/api/answer')) await new Promise((r) => setTimeout(r, 2500)); return f(u, o); };
  });
  await client.click('#connect');
  for (let i = 0; i < 50 && !/offer from/.test(srv.logs.join('')); i++) await sleep(100);
  await client.close(); // tab closed mid set-up
  await waitFor(receiver, () => window.tailmic.status === 'Ready', null, 6000);
  const log = srv.logs.join('');
  console.log('  server noticed:', /client left during set-up/.test(log), '| PC status:', await receiver.evaluate(() => window.tailmic.status));
  assert.match(log, /client left during set-up/);
  assert.equal(await receiver.evaluate(() => window.__openPcs()), 0, 'PC dropped the dead call');
});

await run('stop over SSH: the PC window closes itself and the server exits', { allowedCidrs: LAB_CIDRS, outputDeviceMatch: FAKE_OUTPUT }, async (t) => {
  const { receiver: first, client, srv, cfg, rctx } = t;
  await ready({ receiver: first, client });
  // Like the real app window, the PC window has a one-page history, so it may close itself.
  const opened = rctx.waitForEvent('page');
  await first.evaluate((u) => window.open(u, '_blank'), `http://127.0.0.1:${cfg.receiverPort}/`);
  const receiver = await opened;
  await waitFor(receiver, () => window.tailmic && window.tailmic.status === 'Ready');
  await client.click('#connect');
  await connected(client);
  const base = `http://127.0.0.1:${cfg.receiverPort}`;
  const h = await (await fetch(`${base}/api/health`)).json(); // what status.ps1 reads
  console.log('  health:', JSON.stringify({ window: h.receiverWindow, output: h.outputDevice, call: h.call && h.call.state }));
  assert.equal(h.receiverWindow, true);
  assert.ok(h.outputDevice.includes(FAKE_OUTPUT));
  assert.equal(h.call.user, USER);
  // The page itself may not stop TailMic.
  const fromPage = await receiver.evaluate(async () => (await fetch('/api/quit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status);
  assert.equal(fromPage, 403);
  const closed = receiver.waitForEvent('close', { timeout: 5000 });
  const q = await fetch(`${base}/api/quit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"confirm":true}' }); // what stop.ps1 sends
  assert.equal(q.status, 200);
  await closed;
  for (let i = 0; i < 50 && srv.p.exitCode === null; i++) await sleep(100); // the server exits about 1.7 s after it was asked
  console.log('  PC window closed itself; server exit code:', srv.p.exitCode, '| Mac status:', await client.evaluate(() => window.tailmic.status));
  assert.equal(srv.p.exitCode, 0, 'server exited cleanly');
});

await run('two PC windows do not fight over the connection', { allowedCidrs: LAB_CIDRS, outputDeviceMatch: FAKE_OUTPUT }, async (t) => {
  const { receiver, srv, rctx, cfg } = t;
  await waitFor(receiver, () => window.tailmic.status === 'Ready');
  const second = await rctx.newPage();
  await second.goto(`http://127.0.0.1:${cfg.receiverPort}/`);
  await waitFor(second, () => window.tailmic.status === 'Ready');
  await waitFor(receiver, () => window.tailmic.status === 'Open in another window');
  await sleep(11500); // longer than the window's 10-second look for its output device
  const n = (srv.logs.join('').match(/receiver connected/g) || []).length;
  console.log('  receiver connections after 11 s:', n);
  assert.equal(n, 2, 'no ping-pong between windows');
  assert.equal(await second.evaluate(() => window.tailmic.status), 'Ready');
  assert.equal(await receiver.evaluate(() => window.tailmic.status), 'Open in another window', 'the window that was replaced does not go back to "Ready"');
});

await run('messages keep up with what is true: Mute, a PC that stops playing, a reconnect, a closed PC window', { allowedCidrs: LAB_CIDRS, outputDeviceMatch: FAKE_OUTPUT }, async (t) => {
  const { receiver, client, srv, rctx, cfg } = t;
  const view = (page) => page.evaluate(() => ({
    status: window.tailmic.status,
    kind: document.getElementById('status').dataset.s,
    msg: document.getElementById('msg').textContent,
  }));
  const clientView = async () => ({
    ...(await view(client)),
    ...(await client.evaluate(() => ({
      mute: document.getElementById('mute').textContent,
      pcLine: document.getElementById('pc').textContent,
      micOn: (window.__streams.at(-1)?.getAudioTracks()[0] || {}).enabled,
      calls: window.__pcs.length,
    }))),
  });
  const pcDevice = (hide) => receiver.evaluate((h) => {
    window.__hideOutputs = h;
    navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
  }, hide);
  await ready(t);
  assert.equal((await clientView()).msg, 'Pick your microphone and click Connect.');
  await client.click('#connect');
  await connected(client);
  await waitFor(client, () => window.tailmic.status === 'Connected');

  // Mute says what it does.
  await client.click('#mute');
  let l = await clientView();
  assert.deepEqual([l.status, l.kind, l.mute, l.micOn], ['Connected (muted)', 'ok', 'Unmute', false]);
  assert.match(l.msg, /Muted: the game hears nothing/);

  // The PC stops playing the microphone: that stays a warning, also when Mute is clicked.
  await pcDevice(true);
  await waitFor(client, () => /game cannot hear you/.test(window.tailmic.status), null, 15000);
  await client.click('#mute');
  l = await clientView();
  assert.deepEqual([l.kind, l.mute, l.micOn], ['warn', 'Mute', true], 'unmuting does not turn the warning into "Connected"');
  assert.match(l.status, /game cannot hear you/);
  await client.click('#mute');
  assert.match((await clientView()).status, /game cannot hear you/, 'nor does muting');
  await pcDevice(false);
  await waitFor(client, () => window.tailmic.status === 'Connected (muted)', null, 15000);

  // The call drops and comes back by itself: still muted.
  await receiver.reload();
  await waitFor(client, () => window.__pcs.length === 2 && window.tailmic.status === 'Connected (muted)', null, 40000);
  l = await clientView();
  console.log('  after a reconnect:', JSON.stringify(l));
  assert.deepEqual([l.mute, l.micOn], ['Unmute', false], 'a reconnect does not unmute the microphone');

  // Disconnect: the next call starts unmuted, and the PC says why the call ended, but not for ever.
  await client.click('#connect');
  await waitFor(receiver, () => document.getElementById('msg').textContent === 'The client disconnected.');
  l = await clientView();
  assert.deepEqual([l.status, l.kind, l.mute, l.msg], ['Not connected', 'idle', 'Mute', 'Pick your microphone and click Connect.']);
  await waitFor(receiver, () => document.getElementById('msg').textContent === 'Waiting for the client to connect.', null, 25000);
  assert.equal((await view(receiver)).status, 'Ready');

  // The PC window closes while the client page is open and idle: the page stops saying "click Connect".
  await receiver.close();
  await waitFor(client, () => document.getElementById('msg').textContent === 'TailMic is not running on the PC yet.', null, 15000);
  assert.equal((await clientView()).pcLine, 'TailMic not running on the PC');
  const back = await rctx.newPage();
  await back.goto(`http://127.0.0.1:${cfg.receiverPort}/`);
  await waitFor(client, () => document.getElementById('msg').textContent === 'Pick your microphone and click Connect.', null, 15000);

  // The PC cannot be reached at all.
  srv.stop();
  await waitFor(client, () => window.tailmic.status === 'Cannot reach the PC', null, 15000);
  l = await clientView();
  console.log('  PC unreachable:', JSON.stringify({ status: l.status, msg: l.msg, pcLine: l.pcLine }));
  assert.equal(l.pcLine, 'Cannot be reached right now');
  assert.equal(await client.evaluate(() => document.getElementById('connect').disabled), false, 'Connect stays usable: the PC may be back any moment');
  await waitFor(back, () => window.tailmic.status === 'TailMic server stopped');
  await sleep(11500); // longer than the window's 10-second look for its output device
  assert.equal(await back.evaluate(() => window.tailmic.status), 'TailMic server stopped', 'the PC window does not say "Ready" while its server is gone');
});

// ---------- "Test what the game hears" ----------
// Headless Chromium has no Steam device; with WITH_STEAM_MIC one of its fake microphones stands in for the capture half.
const TEST_CFG = { allowedCidrs: LAB_CIDRS, outputDeviceMatch: FAKE_OUTPUT };
const WITH_STEAM_MIC = { steamMic: true };
const testDone = (page, kind) => waitFor(page, (k) => window.tailmic.test && window.tailmic.test.kind === k, kind, 30000);
const pcListening = (receiver) => receiver.evaluate(() => ({ live: window.__liveTracks(), row: document.getElementById('test').textContent }));
const health = async (cfg) => (await fetch(`http://127.0.0.1:${cfg.receiverPort}/api/health`)).json();

await run('test what the game hears: record and play back; the PC listens only during the test', TEST_CFG, async (t) => {
  const { receiver, client, cfg, srv } = t;
  await ready(t);
  assert.equal(await client.isDisabled('#testRec'), true, 'no test without a call');
  await client.click('#connect');
  await connected(client);
  await waitFor(client, () => !document.getElementById('testRec').disabled);
  assert.deepEqual(await pcListening(receiver), { live: 0, row: 'off' }, 'the PC does not listen during a normal call');
  const sentBefore = await receiver.evaluate(async () => {
    let n = 0;
    (await window.__pcs[window.__pcs.length - 1].getStats()).forEach((s) => { if (s.type === 'outbound-rtp') n += s.packetsSent || 0; });
    return n;
  });
  assert.equal(sentBefore, 0, 'nothing is sent back to the client outside a test');

  await client.click('#testRec');
  await waitFor(receiver, () => window.__liveTracks() === 1);
  const during = await pcListening(receiver);
  assert.equal(during.row, 'ON - sending "Microphone (Steam Streaming Microphone)" back to the client', 'the PC window shows that it is listening, and to what');
  assert.equal((await health(cfg)).test, true, 'status shows it too');
  await testDone(client, 'rec');
  const rec = await client.evaluate(() => window.tailmic.test);
  await waitFor(client, () => /That is what the game hears/.test(document.getElementById('testMsg').textContent), null, 15000);
  const note = Date.now();
  console.log('  recording:', JSON.stringify(rec), '| PC during:', JSON.stringify(during));
  assert.ok(rec.seconds > 4 && rec.seconds < 6.5, `about 5 s recorded, got ${rec.seconds}`);
  assert.ok(rec.peak > 0.002, 'the audio that came back is not silent');
  await waitFor(receiver, () => window.__liveTracks() === 0);
  assert.deepEqual(await pcListening(receiver), { live: 0, row: 'off' }, 'the PC stopped listening when the test ended');
  await waitFor(client, () => !document.getElementById('testRec').disabled);
  assert.equal((await health(cfg)).test, false);
  assert.equal(await client.evaluate(() => window.tailmic.stats.connectionState), 'connected', 'the call stayed up');
  assert.match(srv.logs.join(''), /test: test@example\.com listens to what the game hears/, 'the test is logged');
  // The note about the finished test makes way for the usual hint.
  await waitFor(client, () => /^Ready\./.test(document.getElementById('testMsg').textContent), null, 25000);
  const stayed = (Date.now() - note) / 1000;
  console.log(`  the note stayed for about ${stayed.toFixed(0)} s`);
  assert.ok(stayed > 10, 'long enough to read');
  assert.equal(await client.evaluate(() => document.getElementById('testMsg').className), 'msg', 'and it is no longer green');
}, WITH_STEAM_MIC);

await run('test what the game hears: the tone check tells right from wrong device formats', TEST_CFG, async (t) => {
  const { receiver, client } = t;
  await ready(t);
  await client.click('#connect');
  await connected(client);
  await waitFor(client, () => !document.getElementById('testTone').disabled);
  const check = async (speed) => {
    await receiver.evaluate((x) => { window.__loop = x; }, speed);
    await client.click('#testTone');
    await testDone(client, 'tone');
    const res = await client.evaluate(() => ({ ...window.tailmic.test, msg: document.getElementById('testMsg').textContent, cls: document.getElementById('testMsg').className }));
    await waitFor(client, () => !document.getElementById('testTone').disabled);
    await waitFor(receiver, () => window.__liveTracks() === 0);
    console.log(`  device speed ${speed}:`, res.verdict, `${res.hz} Hz`);
    return res;
  };
  const ok = await check(1);
  assert.equal(ok.verdict, 'ok');
  assert.ok(Math.abs(ok.hz - 1000) < 15, `1000 Hz comes back as 1000 Hz, got ${ok.hz}`);
  assert.match(ok.msg, /Tone check passed/);
  assert.match(ok.cls, /good/);

  const half = await check(0.5);
  assert.equal(half.verdict, 'half', 'stereo read as mono');
  assert.ok(Math.abs(half.hz - 500) < 10, `got ${half.hz}`);
  assert.match(half.msg, /HALF speed/);
  assert.match(half.msg, /Recording tab .* "Microphone \(Steam Streaming Microphone\)"/, 'says which half to change');
  assert.match(half.msg, /channels, bits and Hz must all match/);
  assert.match(half.cls, /err/);

  const rate = await check(44100 / 48000);
  assert.equal(rate.verdict, 'rate_low', '48000 Hz read as 44100 Hz');
  assert.ok(Math.abs(rate.hz - 919) < 10, `got ${rate.hz}`);
  assert.match(rate.msg, /different sample rates/);

  const silent = await check(0);
  assert.equal(silent.verdict, 'silent');
  assert.match(silent.msg, /Nothing came back/);

  // Afterwards the microphone is back, and the call never dropped.
  const after = await client.evaluate(() => {
    const pc = window.__pcs[window.__pcs.length - 1];
    return { track: pc.getSenders()[0].track.label, state: pc.connectionState, pcs: window.__openPcs(), micDisabled: document.getElementById('mic').disabled };
  });
  console.log('  after the tone checks:', JSON.stringify(after));
  assert.match(after.track, /Fake/, 'the microphone is sent again, not the tone');
  assert.equal(after.state, 'connected');
  assert.equal(after.pcs, 1, 'no reconnect was needed');
  assert.equal(after.micDisabled, false);
  const p1 = await receiver.evaluate(() => window.tailmic.stats.packetsReceived);
  await sleep(2500); // the PC page counts packets once a second: wait for at least two counts
  assert.ok(await receiver.evaluate(() => window.tailmic.stats.packetsReceived) > p1 + 100, 'microphone audio flows again');
}, WITH_STEAM_MIC);

await run('test what the game hears: listening live stops on "Stop listening" and when the call ends', TEST_CFG, async (t) => {
  const { receiver, client } = t;
  await ready(t);
  await client.click('#connect');
  await connected(client);
  await waitFor(client, () => !document.getElementById('testLive').disabled);
  await client.click('#testLive');
  await waitFor(receiver, () => window.__liveTracks() === 1);
  await waitFor(client, () => { const m = document.getElementById('monitor'); return !m.muted && !m.paused && m.srcObject; });
  const ui = await client.evaluate(() => ({ live: document.getElementById('testLive').textContent, rec: document.getElementById('testRec').disabled }));
  assert.deepEqual(ui, { live: 'Stop listening', rec: true });
  await client.click('#testLive');
  await waitFor(receiver, () => window.__liveTracks() === 0);
  assert.equal(await client.evaluate(() => document.getElementById('monitor').srcObject), null, 'nothing is played any more');
  // Start again, then hang up in the middle.
  await waitFor(client, () => !document.getElementById('testLive').disabled);
  await client.click('#testLive');
  await waitFor(receiver, () => window.__liveTracks() === 1);
  await client.click('#connect'); // Disconnect
  await waitFor(receiver, () => window.__liveTracks() === 0 && window.tailmic.status === 'Ready');
  const end = await client.evaluate(() => ({ live: document.getElementById('testLive').textContent, off: document.getElementById('testLive').disabled, paused: document.getElementById('monitor').paused }));
  console.log('  after hanging up mid-test:', JSON.stringify(end), '| PC:', JSON.stringify(await pcListening(receiver)));
  assert.deepEqual(end, { live: 'Listen live', off: true, paused: true });
}, WITH_STEAM_MIC);

// This PC has microphones, but not Steam's. The old "captureDeviceMatch" setting is given on
// purpose: it must make no difference any more.
await run('test what the game hears: the PC refuses to listen to any other microphone, whatever the settings say', { ...TEST_CFG, captureDeviceMatch: 'Fake Audio Input' }, async (t) => {
  const { receiver, client } = t;
  await ready(t);
  await client.click('#connect');
  await connected(client);
  await waitFor(client, () => !document.getElementById('testRec').disabled);
  const opened = await receiver.evaluate(() => window.__streams.length);
  await client.click('#testRec');
  await waitFor(client, () => /cannot find "Microphone \(Steam Streaming Microphone\)"/.test(document.getElementById('testMsg').textContent));
  await sleep(500);
  const r = await receiver.evaluate(() => ({ opened: window.__streams.length, live: window.__liveTracks(), row: document.getElementById('test').textContent }));
  console.log('  PC without the Steam microphone:', JSON.stringify(r), '|', await client.textContent('#testMsg'));
  assert.equal(r.opened, opened, 'no microphone was opened at all');
  assert.deepEqual({ live: r.live, row: r.row }, { live: 0, row: 'off' });
  assert.equal(await client.evaluate(() => window.tailmic.stats.connectionState), 'connected');
});

await run('test what the game hears: the PC stops listening at once if its confirmation is refused', TEST_CFG, async (t) => {
  const { receiver, client } = t;
  await ready(t);
  await client.click('#connect');
  await connected(client);
  await waitFor(client, () => !document.getElementById('testRec').disabled);
  const opened = await receiver.evaluate(() => window.__streams.length);
  await client.click('#testRec');
  await waitFor(receiver, (n) => window.__streams.length > n, opened); // the PC opened the microphone...
  await waitFor(receiver, () => window.__liveTracks() === 0, null, 3000); // ...and closed it again, long before the 30-second limit
  assert.deepEqual(await pcListening(receiver), { live: 0, row: 'off' });
  await waitFor(client, () => /did not start the test in time/.test(document.getElementById('testMsg').textContent), null, 12000);
  console.log('  client was told:', await client.textContent('#testMsg'));
  assert.equal(await client.evaluate(() => window.tailmic.stats.connectionState), 'connected');
}, {
  // As if the client had given up, or stopped the test, while the PC was still opening the microphone.
  steamMic: true,
  beforeReceiver: (rctx) => rctx.route('**/api/testack', (route) => route.fulfill({ status: 410, contentType: 'application/json', body: '{"error":"no_such_test"}' })),
});

// ---------- the PC window's own browser profile ----------
await run('PC profile: TailMic\'s own page gets audio devices without a prompt and without opening any microphone; other sites get nothing',
  TEST_CFG, async (t) => {
    const { receiver, client, cfg, rctx } = t;
    await ready(t);
    const start = await receiver.evaluate(async () => ({
      permission: (await navigator.permissions.query({ name: 'microphone' })).state,
      opened: window.__streams.length,
      device: document.getElementById('device').textContent,
    }));
    console.log('  PC window at start:', JSON.stringify(start));
    assert.equal(start.permission, 'granted');
    assert.equal(start.opened, 0, 'no microphone was opened to find the device');
    assert.match(start.device, /Fake Audio Output/);
    // A complete call, and a tone check, under the page's real security policy.
    const violations = [];
    receiver.on('console', (m) => /Content Security Policy/i.test(m.text()) && violations.push(m.text()));
    await client.click('#connect');
    await connected(client);
    await waitFor(receiver, () => (window.tailmic.stats.packetsReceived || 0) > 50);
    assert.equal(await receiver.evaluate(() => window.__streams.length), 0, 'still no microphone opened during a normal call');
    await receiver.evaluate(() => { window.__loop = 1; });
    await waitFor(client, () => !document.getElementById('testTone').disabled);
    await client.click('#testTone');
    await testDone(client, 'tone');
    assert.equal(await client.evaluate(() => window.tailmic.test.verdict), 'ok');
    assert.deepEqual(violations, [], 'the page broke none of its own security rules');
    // Any other site opened in the same profile has no permission at all.
    const other = await rctx.newPage();
    await other.goto(`http://localhost:${cfg.receiverPort}/icon.svg`); // to a browser, "localhost" is a different site than "127.0.0.1"
    const elsewhere = await other.evaluate(async () => ({
      site: location.origin,
      permission: (await navigator.permissions.query({ name: 'microphone' })).state,
      names: (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.label).length,
    }));
    console.log('  another site in the same profile:', JSON.stringify(elsewhere));
    assert.equal(elsewhere.site, `http://localhost:${cfg.receiverPort}`);
    assert.equal(elsewhere.permission, 'prompt', 'not allowed in advance');
    assert.equal(elsewhere.names, 0, 'cannot even see device names');
  }, { realProfile: (cfg) => `http://127.0.0.1:${cfg.receiverPort}`, steamMic: true });

await run('PC profile: without the permission the window says so, status reports it, and nothing is opened',
  { allowedCidrs: LAB_CIDRS, outputDeviceMatch: FAKE_OUTPUT }, async ({ receiver, cfg }) => {
    await waitFor(receiver, () => window.tailmic.status === 'Needs permission');
    let h;
    for (let i = 0; i < 20; i++) { h = await health(cfg); if (h.needsPermission) break; await sleep(200); }
    console.log('  health:', JSON.stringify({ window: h.receiverWindow, needsPermission: h.needsPermission, output: h.outputDevice }));
    assert.equal(h.receiverWindow, true, 'the window is connected, so status can explain what it waits for');
    assert.equal(h.needsPermission, true);
    assert.equal(h.outputDevice, null);
    assert.equal(await receiver.evaluate(() => window.__liveTracks()), 0);
  }, { realProfile: () => 'http://127.0.0.1:9' }); // prepared for some other site: as good as not prepared

await run('resources: 25 calls in a row leave nothing open and no growing lists', { allowedCidrs: LAB_CIDRS, outputDeviceMatch: FAKE_OUTPUT }, async (t) => {
  const { receiver, client, srv } = t;
  await ready(t);
  for (let i = 0; i < 25; i++) {
    await client.click('#connect');
    await connected(client);
    await sleep(200);
    await client.click('#connect');
    await waitFor(receiver, () => window.tailmic.status === 'Ready');
  }
  const c = await client.evaluate(() => ({ pcs: window.__openPcs(), mics: window.__liveTracks(), audioContexts: window.__openCtxs(), soundLog: window.tailmic.sounds.length, options: document.getElementById('mic').options.length }));
  const r = await receiver.evaluate(() => ({ pcs: window.__openPcs(), mics: window.__liveTracks(), audioContexts: window.__openCtxs(), playing: !!document.getElementById('audio').srcObject }));
  console.log('  client page:', JSON.stringify(c), '| PC window:', JSON.stringify(r), '| calls:', offers(srv));
  assert.equal(offers(srv), 25);
  assert.deepEqual({ pcs: c.pcs, mics: c.mics }, { pcs: 0, mics: 0 }, 'client: every connection and microphone was closed');
  assert.ok(c.audioContexts <= 1, `client: only the one for the alert sounds stays (${c.audioContexts})`);
  assert.ok(c.soundLog <= 20, 'client: the sound history is short');
  assert.ok(c.options <= 4, 'client: the microphone list is not appended to');
  assert.deepEqual(r, { pcs: 0, mics: 0, audioContexts: 0, playing: false }, 'PC: nothing left open');
});

await run('Tailscale-only policy refuses a non-Tailscale network (this container has no 100.x address)', {
  outputDeviceMatch: FAKE_OUTPUT,
}, async ({ receiver, client, srv }) => {
  await waitFor(receiver, () => window.tailmic.status === 'Ready');
  await waitFor(client, () => !document.getElementById('connect').disabled);
  await client.click('#connect');
  await waitFor(client, () => /no Tailscale address/i.test(document.getElementById('msg').textContent));
  const msg = await client.textContent('#msg');
  console.log('client message:', msg);
  assert.ok(!srv.logs.join('').includes('offer from'), 'no offer may reach the PC');
});

await run('wrong Tailscale user is refused', { allowedUsers: ['someone-else@example.com'] }, async ({ client, cfg }) => {
  const res = await client.goto(`http://127.0.0.1:${cfg.clientPort}/`);
  assert.equal(res.status(), 403);
  const text = await client.textContent('body');
  console.log('page says:', text.trim());
  assert.match(text, /is not allowed on this PC/);
  const api = await client.context().request.get(`http://127.0.0.1:${cfg.clientPort}/api/config`);
  assert.equal(api.status(), 403);
  const noHeader = await fetch(`http://127.0.0.1:${cfg.clientPort}/api/config`);
  assert.equal(noHeader.status, 403);
});

await run('disconnecting mid-tone-check unlocks controls immediately without waiting for sleep', TEST_CFG, async (t) => {
  const { receiver, client } = t;
  await ready(t);
  await client.click('#connect');
  await connected(client);
  await waitFor(client, () => !document.getElementById('testTone').disabled);
  await receiver.evaluate(() => { window.__loop = 1; });
  await client.click('#testTone');
  await waitFor(client, () => document.getElementById('mic').disabled);
  const t0 = Date.now();
  await client.click('#connect'); // Disconnect mid-tone-check
  await waitFor(client, () => !document.getElementById('mic').disabled, null, 2000);
  const elapsed = Date.now() - t0;
  console.log(`  mic re-enabled in ${elapsed} ms`);
  assert.ok(elapsed < 800, `expected immediate cleanup, took ${elapsed} ms`);
  await waitFor(receiver, () => window.__liveTracks() === 0 && window.tailmic.status === 'Ready');
}, WITH_STEAM_MIC);

await run('receiver attaches incoming audio when output device appears after ontrack', TEST_CFG, async (t) => {
  const { receiver, client } = t;
  await ready(t);
  await receiver.evaluate(() => {
    // Simulate the output device disappearing right as setRemoteDescription fires ontrack.
    const orig = RTCPeerConnection.prototype.setRemoteDescription;
    RTCPeerConnection.prototype.setRemoteDescription = async function (desc) {
      RTCPeerConnection.prototype.setRemoteDescription = orig;
      window.__hideOutputs = true;
      navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
      await new Promise((r) => setTimeout(r, 150));
      return orig.call(this, desc);
    };
  });
  await client.click('#connect');
  await connected(client);
  // While the output device is missing, audio must NOT be attached or unmuted.
  const whileMissing = await receiver.evaluate(() => ({ hasSrc: !!document.getElementById('audio').srcObject, muted: document.getElementById('audio').muted }));
  assert.deepEqual(whileMissing, { hasSrc: false, muted: true }, 'never plays while output device is missing');
  // Output device comes back: the saved incomingStream is attached and starts playing.
  await receiver.evaluate(() => {
    window.__hideOutputs = false;
    navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
  });
  await waitFor(receiver, () => {
    const a = document.getElementById('audio');
    return !!a.srcObject && !a.muted && !a.paused && window.tailmic.status === 'Connected';
  }, null, 10000);
  await waitFor(receiver, () => (window.tailmic.stats.packetsReceived || 0) > 20);
  console.log('  recovered after ontrack raced with missing output device');
});

await run('a chosen microphone that is plugged in after connecting is used, as the list says', TEST_CFG, async (t) => {
  const { client } = t;
  await ready(t);
  const id = await client.evaluate(async () => (await navigator.mediaDevices.enumerateDevices()).find((d) => d.label === 'Fake Audio Input 2').deviceId);
  await client.selectOption('#mic', id);
  const plug = (gone) => client.evaluate((g) => { window.__unplugged = g; navigator.mediaDevices.dispatchEvent(new Event('devicechange')); }, gone);
  await plug(id);
  await waitFor(client, () => document.getElementById('mic').value === '');
  await client.click('#connect');
  await waitFor(client, () => window.tailmic.status === 'Connected' && /your chosen one is not available/.test(document.getElementById('msg').textContent));
  const sent = () => client.evaluate(() => window.__pcs.at(-1).getSenders()[0].track.getSettings().deviceId);
  assert.notEqual(await sent(), id);
  await client.click('#ns'); // opens the microphone again: must not forget the choice
  await waitFor(client, () => window.tailmic.stats.trackSettings.noiseSuppression === false);
  await sleep(500);
  await plug(null);
  await waitFor(client, (x) => window.__pcs.at(-1).getSenders()[0].track?.getSettings().deviceId === x, id);
  await waitFor(client, () => /The PC now hears this microphone/.test(document.getElementById('msg').textContent));
  assert.equal(await client.inputValue('#mic'), id);
  assert.equal(await client.evaluate(() => window.__liveTracks()), 1, 'only that microphone is open');
});

await run('a client that lost its network does not take the call back from another client by itself', TEST_CFG, async (t) => {
  const { receiver, client: a, srv, cfg } = t;
  await ready(t);
  await a.click('#connect');
  await connected(a);
  const drop = () => a.evaluate(() => {
    const p = window.__pcs.at(-1);
    Object.defineProperty(p, 'connectionState', { get: () => 'failed' });
    p.dispatchEvent(new Event('connectionstatechange'));
  });
  await drop(); // nobody else is there: it reconnects
  await waitFor(a, () => window.__pcs.length === 2 && window.tailmic.status === 'Connected');
  await a.route('**/api/config*', (r) => r.abort());
  await drop();
  await waitFor(a, () => window.tailmic.status === 'Reconnecting...');
  const b = await a.context().newPage();
  await b.goto(`http://127.0.0.1:${cfg.clientPort}/`);
  await waitFor(receiver, () => window.tailmic.status === 'Ready');
  await b.click('#connect');
  await waitFor(b, () => window.tailmic.status === 'Connected');
  await a.unroute('**/api/config*');
  await waitFor(a, () => /Another client took over/.test(document.getElementById('msg').textContent));
  await sleep(4000); // longer than a retry
  assert.equal(offers(srv), 3);
  assert.equal(await b.evaluate(() => window.tailmic.status), 'Connected');
  // Clicking Connect is a choice: that does take over.
  await a.click('#connect');
  await waitFor(a, () => window.tailmic.status === 'Connected');
  await waitFor(b, () => /Another client took over/.test(document.getElementById('msg').textContent));
});

await run('a microphone unplugged during the tone check stops the check, without a false result', TEST_CFG, async (t) => {
  const { receiver, client } = t;
  await ready(t);
  await client.click('#connect');
  await connected(client);
  await waitFor(client, () => !document.getElementById('testTone').disabled);
  await receiver.evaluate(() => { window.__loop = 1; });
  await client.click('#testTone');
  await waitFor(client, () => /Sending a test tone/.test(document.getElementById('testMsg').textContent));
  await client.evaluate(() => window.__streams.at(-1).getAudioTracks()[0].dispatchEvent(new Event('ended')));
  await waitFor(client, () => document.getElementById('testMsg').textContent === 'The test was stopped.');
  await waitFor(client, () => window.tailmic.status === 'Connected' && window.__liveTracks() === 1);
  await sleep(500);
  assert.equal(await client.evaluate(() => window.__pcs.at(-1).getSenders()[0].track === window.__streams.at(-1).getAudioTracks()[0]), true, 'the new microphone is sent');
}, WITH_STEAM_MIC);

await run('text goes both ways without a call, is shown as plain text, and one click copies it', TEST_CFG, async (t) => {
  const { receiver, client, rctx, cfg } = t;
  await ready(t);
  await rctx.grantPermissions(['microphone', 'clipboard-read', 'clipboard-write']);
  const text = 'https://example.com/?a=1&b=2\n<img src=x onerror="window.__ran = 1">\n  åäö 🎤\u2028x';
  const arrives = async (from, to) => {
    await from.fill('#textIn', text);
    await from.click('#textSend');
    await waitFor(from, () => document.getElementById('textMsg').textContent === 'Sent.');
    assert.equal(await from.inputValue('#textIn'), '', 'the box is empty again');
    assert.equal(await to.isVisible('#textGot'), true);
    assert.equal(await to.inputValue('#textOut'), text);
    assert.equal(await to.evaluate(() => window.__ran), undefined, 'never treated as HTML');
  };
  await arrives(client, receiver);
  assert.match(await receiver.textContent('#textFrom'), new RegExp(`Received from ${USER} at `));
  await receiver.bringToFront();
  await receiver.click('#textCopy');
  await waitFor(receiver, () => document.getElementById('textMsg').textContent === 'Copied.');
  assert.equal(await receiver.evaluate(() => navigator.clipboard.readText()), text);
  await receiver.click('#textClear');
  assert.equal(await receiver.isVisible('#textGot'), false);
  assert.equal(await receiver.inputValue('#textOut'), '');
  await arrives(receiver, client);
  // The client has not allowed the clipboard here: the text is selected instead.
  await client.bringToFront();
  await client.click('#textCopy');
  await waitFor(client, () => /press Ctrl\+C/.test(document.getElementById('textMsg').textContent));
  assert.equal(await client.evaluate(() => { const o = document.getElementById('textOut'); return o.value.slice(o.selectionStart, o.selectionEnd); }), text);
  // Nobody on the other side: it says so, and the text is still there to send again.
  await client.goto('about:blank');
  await receiver.fill('#textIn', text);
  await receiver.click('#textSend');
  await waitFor(receiver, () => /not open on the client/.test(document.getElementById('textMsg').textContent));
  assert.equal(await receiver.inputValue('#textIn'), text);
  await client.goto(`http://127.0.0.1:${cfg.clientPort}/`);
  await ready(t);
  await sleep(500);
  await arrives(receiver, client);
});

await run('text still reaches the client page after TailMic was restarted on the PC', TEST_CFG, async (t) => {
  const { receiver, client, srv, cfg } = t;
  await ready(t);
  srv.stop();
  // While TailMic is down, Tailscale Serve answers for it with "502 Bad Gateway".
  const serve = http.createServer((req, res) => { res.writeHead(502); res.end(); });
  await sleep(300);
  await new Promise((r) => serve.listen(cfg.clientPort, '127.0.0.1', r));
  await waitFor(client, () => /TailMic is not running on the PC/.test(document.getElementById('msg').textContent)); // not "HTTP 502"
  await sleep(4000); // the page's event stream tries again after 2 s, and gives up
  serve.closeAllConnections();
  await new Promise((r) => serve.close(r));
  const again = startServer(cfg);
  try {
    await waitFor(receiver, () => window.tailmic.status === 'Ready');
    await waitFor(client, () => /^Ready/.test(document.getElementById('pc').textContent));
    await sleep(500);
    await receiver.fill('#textIn', 'hello again');
    await receiver.click('#textSend');
    await waitFor(client, () => document.getElementById('textOut').value === 'hello again');
  } finally { again.stop(); }
});

// UI screenshots for a human look.
await run('screenshots', { allowedCidrs: LAB_CIDRS, outputDeviceMatch: FAKE_OUTPUT, serveHost: 'gaming-pc.tail1234.ts.net' }, async ({ receiver, client }) => {
  await waitFor(receiver, () => window.tailmic.status === 'Ready');
  assert.equal(await receiver.textContent('#clientUrl'), 'https://gaming-pc.tail1234.ts.net:8443', 'the PC window shows the address to open on the client');
  await waitFor(client, () => !document.getElementById('connect').disabled);
  await client.click('#connect');
  await waitFor(client, () => window.tailmic.stats.connectionState === 'connected');
  await client.fill('#textIn', 'https://example.com/invite/abc123');
  await client.click('#textSend');
  await waitFor(receiver, () => document.getElementById('textOut').value);
  await sleep(2500);
  const out = process.env.SHOTS || '/tmp';
  await client.setViewportSize({ width: 480, height: 760 });
  await receiver.setViewportSize({ width: 480, height: 640 });
  await client.screenshot({ path: path.join(out, 'client.png'), fullPage: true });
  await receiver.screenshot({ path: path.join(out, 'receiver.png'), fullPage: true });
});
