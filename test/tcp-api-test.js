/**
 * HTTP + WebSocket API tests for Wi-Fi ELM327 connect, using a loopback mock.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';
import { ScannerService } from '../lib/scanner-service.js';
import { listPorts } from '../lib/elm-session.js';
import { createScantoolApp, attachScannerSocket, bindScannerBroadcast } from '../server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, '..', 'public');

let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL  ${name}`);
    console.error(err?.stack || err);
  }
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server?.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
}

function createMockElm({ silent = false } = {}) {
  const server = net.createServer((socket) => {
    socket.setNoDelay(true);
    server.openSockets.add(socket);
    socket.on('close', () => server.openSockets.delete(socket));
    let buf = '';
    let monitor = false;
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      if (monitor) {
        monitor = false;
        if (!socket.destroyed) socket.write('>');
        return;
      }
      buf += chunk.toString('utf8');
      while (buf.includes('\r')) {
        const idx = buf.indexOf('\r');
        const cmd = buf.slice(0, idx).replace(/\n/g, '').trim();
        buf = buf.slice(idx + 1);
        const upper = cmd.toUpperCase();
        if (!upper) {
          socket.write('>');
          continue;
        }
        if (silent) {
          socket.write('>');
          continue;
        }
        if (upper === 'AT MA' || upper === 'ATMA') {
          monitor = true;
          socket.write('18FECA00 00 FF 00 00 00 00 FF FF\r');
          continue;
        }
        if (upper === '010C') {
          socket.write('41 0C 1A F8\r>');
          continue;
        }
        if (upper === '0100' || upper.startsWith('01')) {
          socket.write('41 0C 1A F8\r>');
          continue;
        }
        if (upper === 'ATI' || upper === 'ATZ') {
          socket.write('ELM327 v1.5\r>');
          continue;
        }
        if (upper.startsWith('AT')) {
          socket.write('OK\r>');
          continue;
        }
        socket.write('NO DATA\r>');
      }
    });
  });
  server.openSockets = new Set();
  return server;
}

function scannerOptions(extra = {}) {
  return {
    preferredPort: null,
    preferredTcp: null,
    transport: 'serial',
    autoConnect: false,
    mode: 'j1939-9pin',
    resetSettleMs: 0,
    linkTimeoutMs: 8000,
    setupTimeoutMs: 8000,
    tcpConnectTimeoutMs: 1000,
    healIntervalMs: 600000,
    portScanMs: 600000,
    stallTimeoutMs: 600000,
    obdPollMs: 600000,
    ...extra,
  };
}

async function postJson(base, pathname, body) {
  const res = await fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  return { status: res.status, json };
}

console.log('tcp api tests\n');

await test('UI and transport API expose serial and Wi-Fi presets', async () => {
  const scanner = new ScannerService(scannerOptions());
  const app = createScantoolApp(scanner, { publicDir, pkg: { name: 'obdii-j1939-probe', version: 'test' } });
  const server = http.createServer(app);
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  try {
    const health = await fetch(`${base}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.ok(health.wifiPresets.some((p) => p.host === '192.168.0.10' && p.port === 35000));
    assert.ok(health.wifiPresets.some((p) => p.port === 23));

    const transports = await fetch(`${base}/api/transports`).then((r) => r.json());
    assert.deepEqual(
      transports.transports.map((t) => t.id),
      ['serial', 'tcp']
    );

    const html = await fetch(`${base}/`).then((r) => r.text());
    assert.match(html, /Serial \/ Bluetooth/);
    assert.match(html, /Wi-Fi \(TCP\)/);
    assert.match(html, /192\.168\.0\.10/);
    assert.match(html, /id="tcpHost"/);

    const appJs = await fetch(`${base}/app.js`).then((r) => r.text());
    assert.match(appJs, /transport: 'tcp'/);
  } finally {
    await closeServer(server);
    await scanner.stop();
  }
});

await test('POST /api/connect reaches a Wi-Fi ELM and can switch to OBD-II', async () => {
  const elm = createMockElm();
  const elmPort = await listen(elm);
  const scanner = new ScannerService(scannerOptions());
  scanner.start();
  const app = createScantoolApp(scanner, { publicDir });
  const httpServer = http.createServer(app);
  const wss = attachScannerSocket(httpServer, scanner);
  const unbind = bindScannerBroadcast(wss, scanner);
  const httpPort = await listen(httpServer);
  const base = `http://127.0.0.1:${httpPort}`;

  const states = [];
  const ws = new WebSocket(`ws://127.0.0.1:${httpPort}/ws`);
  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg.type === 'state') states.push(msg.payload);
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  try {
    const bad = await postJson(base, '/api/connect', { transport: 'tcp', host: 'http://192.168.0.10' });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /not a URL/);

    const missing = await postJson(base, '/api/connect', { transport: 'tcp' });
    assert.equal(missing.status, 400);
    assert.match(missing.json.error, /Missing Wi-Fi ELM327 host/);

    const connected = await postJson(base, '/api/connect', {
      transport: 'tcp',
      host: '127.0.0.1',
      tcpPort: elmPort,
    });
    assert.equal(connected.status, 200);
    assert.equal(connected.json.state.connected, true);
    assert.equal(connected.json.state.transport, 'tcp');
    assert.equal(connected.json.state.tcpHost, '127.0.0.1');
    assert.equal(connected.json.state.tcpPort, elmPort);
    assert.equal(connected.json.state.port, `127.0.0.1:${elmPort}`);
    assert.equal(connected.json.state.baudRate, null);
    assert.match(connected.json.state.identity, /ELM327 v1\.5/);
    assert.equal(connected.json.state.phase, 'monitoring');

    await sleep(100);
    const live = scanner.getState();
    assert.ok(live.stats.frames >= 1, `expected CAN frames from AT MA, got ${live.stats.frames}`);

    const obd = await postJson(base, '/api/mode', { mode: 'obdii' });
    assert.equal(obd.status, 200);
    assert.equal(obd.json.state.mode, 'obdii');
    assert.equal(obd.json.state.connected, true);
    assert.equal(obd.json.state.transport, 'tcp');
    assert.equal(obd.json.state.live?.engineRpm?.value, 1726);
    assert.ok(elm.openSockets.size >= 1);

    const serial = await postJson(base, '/api/connect', { transport: 'serial' });
    assert.equal(serial.status, 200);
    assert.equal(serial.json.state.transport, 'serial');
    if (serial.json.state.connectivity?.issue === 'no-ports') {
      await sleep(80);
      assert.equal(elm.openSockets.size, 0);
    }

    const off = await postJson(base, '/api/disconnect', {});
    assert.equal(off.json.state.connected, false);
    assert.equal(off.json.state.phase, 'idle');

    await sleep(50);
    assert.ok(states.some((s) => s.transport === 'tcp' && s.connected));
  } finally {
    ws.close();
    unbind();
    await scanner.stop();
    await new Promise((resolve) => wss.close(() => resolve()));
    await closeServer(httpServer);
    await closeServer(elm);
  }
});

await test('WebSocket connect and unreachable Wi-Fi report a join-network error', async () => {
  const elm = createMockElm();
  const elmPort = await listen(elm);
  await closeServer(elm);

  const silent = createMockElm({ silent: true });
  const silentPort = await listen(silent);

  const scanner = new ScannerService(scannerOptions());
  const app = createScantoolApp(scanner, { publicDir });
  const httpServer = http.createServer(app);
  const wss = attachScannerSocket(httpServer, scanner);
  const unbind = bindScannerBroadcast(wss, scanner);
  const httpPort = await listen(httpServer);
  const base = `http://127.0.0.1:${httpPort}`;

  const ws = new WebSocket(`ws://127.0.0.1:${httpPort}/ws`);
  const inbox = [];
  ws.on('message', (raw) => inbox.push(JSON.parse(String(raw))));
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  try {
    const waitForError = () =>
      new Promise((resolve, reject) => {
        const ready = inbox.find((m) => m.type === 'state' && m.payload?.phase === 'error');
        if (ready) {
          resolve(ready.payload);
          return;
        }
        const timer = setTimeout(() => reject(new Error('timed out waiting for refused state')), 4000);
        const onMsg = (raw) => {
          const msg = JSON.parse(String(raw));
          if (msg.type === 'state' && msg.payload?.phase === 'error') {
            clearTimeout(timer);
            ws.off('message', onMsg);
            resolve(msg.payload);
          }
        };
        ws.on('message', onMsg);
      });
    ws.send(JSON.stringify({ type: 'connect', transport: 'tcp', host: '127.0.0.1', tcpPort: elmPort }));
    const refused = await waitForError();
    assert.equal(refused.connected, false);
    assert.equal(refused.transport, 'tcp');
    assert.equal(refused.connectivity?.issue, 'tcp-unreachable');
    assert.match(refused.lastError, /Wi-Fi/);
    assert.match(refused.lastError, /dongle/i);
    assert.match((refused.connectivity?.steps || []).join(' '), /Wi-Fi/);

    const quiet = await postJson(base, '/api/connect', {
      transport: 'tcp',
      host: '127.0.0.1',
      tcpPort: silentPort,
    });
    assert.equal(quiet.status, 200);
    assert.equal(quiet.json.state.connected, false);
    assert.equal(quiet.json.state.connectivity?.issue, 'tcp-no-elm');
    assert.match(quiet.json.state.lastError, /No ELM/);

    let serialPorts = [];
    try {
      serialPorts = await listPorts();
    } catch {
      serialPorts = [];
    }
    if (!serialPorts.length) {
      const serial = await postJson(base, '/api/connect', { transport: 'serial' });
      assert.equal(serial.status, 200);
      assert.equal(serial.json.state.transport, 'serial');
      assert.equal(serial.json.state.connected, false);
      assert.equal(serial.json.state.connectivity?.issue, 'no-ports');
    }
  } finally {
    ws.close();
    unbind();
    await scanner.stop();
    await new Promise((resolve) => wss.close(() => resolve()));
    await closeServer(httpServer);
    await closeServer(silent);
  }
});

if (failed) {
  console.error(`\n${failed} failed`);
  process.exitCode = 1;
} else {
  console.log('\nAll tcp api tests passed');
}
