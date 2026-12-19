/**
 * A slow Bluetooth-style link must not consume the setup budget.
 *
 * Windows SPP can spend ~12s on open + the first ATZ. The old scanner put
 * that and the following AT setup under one 14s timer, so a healthy link
 * was dropped a couple of seconds after "Linked".
 */
import assert from 'node:assert/strict';
import net from 'node:net';
import { ScannerService, DEFAULT_LINK_TIMEOUT_MS, DEFAULT_SETUP_TIMEOUT_MS } from '../lib/scanner-service.js';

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
  for (const socket of server?.sockets || []) {
    socket.destroy();
  }
  return new Promise((resolve) => {
    if (!server?.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
}

/**
 * First ATZ is the slow link. ATE0 is slow setup. Further ATZ commands
 * (a redundant reset) are slow too, so leaving one in setup blows a short
 * setup budget.
 */
function createSlowElm({ linkAtzMs = 0, setupAte0Ms = 0, extraAtzMs = 0, hangCommand = null } = {}) {
  let atzCount = 0;
  const commands = [];
  const server = net.createServer((socket) => {
    server.sockets.add(socket);
    socket.on('close', () => server.sockets.delete(socket));
    socket.setNoDelay(true);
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
        commands.push(upper);
        if (upper === 'ATZ') atzCount += 1;
        if (hangCommand && upper === hangCommand) return;

        let delay = 0;
        if (upper === 'ATZ') delay = atzCount === 1 ? linkAtzMs : extraAtzMs;
        else if (upper === 'ATE0') delay = setupAte0Ms;

        const reply = () => {
          if (socket.destroyed) return;
          if (upper === 'AT MA' || upper === 'ATMA') {
            monitor = true;
            socket.write('>');
            return;
          }
          if (upper === 'ATI' || upper === 'ATZ') socket.write('ELM327 v1.5\r>');
          else if (upper.startsWith('AT')) socket.write('OK\r>');
          else socket.write('NO DATA\r>');
        };
        if (delay > 0) setTimeout(reply, delay);
        else reply();
      }
    });
  });
  server.sockets = new Set();
  return {
    server,
    commands,
    atzCount: () => atzCount,
  };
}

function scanner(extra = {}) {
  return new ScannerService({
    preferredPort: null,
    preferredTcp: null,
    transport: 'tcp',
    autoConnect: false,
    mode: 'j1939-9pin',
    resetSettleMs: 0,
    tcpConnectTimeoutMs: 1000,
    healIntervalMs: 600000,
    portScanMs: 600000,
    stallTimeoutMs: 600000,
    obdPollMs: 600000,
    ...extra,
  });
}

console.log('slow-link timeout tests\n');

await test('link and setup budgets cover a slow Bluetooth-style open', async () => {
  assert.ok(DEFAULT_LINK_TIMEOUT_MS >= 20000);
  assert.ok(DEFAULT_SETUP_TIMEOUT_MS >= 60000);
  assert.ok(
    DEFAULT_LINK_TIMEOUT_MS + DEFAULT_SETUP_TIMEOUT_MS >= 45000,
    'combined budget must cover a ~12s Windows SPP link plus setup'
  );
});

await test('slow link plus slow setup succeeds without a second ATZ', async () => {
  // identifyElm waits ~200ms, then the first ATZ takes 1100ms (~1300ms link).
  // ATE0 takes 700ms. Together that is ~2000ms, which is more than either
  // phase budget, so a single shared timer at either budget would fail.
  const linkAtzMs = 1100;
  const setupAte0Ms = 700;
  const elm = createSlowElm({ linkAtzMs, setupAte0Ms, extraAtzMs: linkAtzMs });
  const port = await listen(elm.server);
  const svc = scanner({ linkTimeoutMs: 1800, setupTimeoutMs: 1200 });
  try {
    const started = Date.now();
    await svc.connect({ transport: 'tcp', host: '127.0.0.1', port }, { force: true });
    const elapsed = Date.now() - started;
    const state = svc.getState();
    assert.equal(state.connected, true, state.lastError || state.healLog?.[0]?.message);
    assert.match(state.identity, /ELM327 v1\.5/);
    assert.equal(elm.atzCount(), 1, `ATZ sent ${elm.atzCount()} times: ${elm.commands.join(', ')}`);
    assert.ok(elapsed > linkAtzMs + setupAte0Ms, `elapsed ${elapsed}ms did not cover both phases`);
    assert.ok(!state.healLog.some((e) => /Timed out/.test(e.message)));
  } finally {
    await svc.stop();
    await closeServer(elm.server);
  }
});

await test('link timeout does not wait for setup', async () => {
  const elm = createSlowElm({ hangCommand: 'ATZ' });
  const port = await listen(elm.server);
  const svc = scanner({ linkTimeoutMs: 250, setupTimeoutMs: 5000 });
  try {
    const started = Date.now();
    await svc.connect({ transport: 'tcp', host: '127.0.0.1', port }, { force: true });
    const elapsed = Date.now() - started;
    const state = svc.getState();
    assert.equal(state.connected, false);
    assert.match(state.lastError || '', /Timed out linking/);
    assert.ok(elapsed < 1500, `link timeout took ${elapsed}ms`);
  } finally {
    await svc.stop();
    await closeServer(elm.server);
  }
});

await test('setup timeout is independent of a finished link', async () => {
  const elm = createSlowElm({ hangCommand: 'ATE0' });
  const port = await listen(elm.server);
  const svc = scanner({ linkTimeoutMs: 3000, setupTimeoutMs: 300 });
  try {
    const started = Date.now();
    await svc.connect({ transport: 'tcp', host: '127.0.0.1', port }, { force: true });
    const elapsed = Date.now() - started;
    const state = svc.getState();
    assert.equal(state.connected, false);
    assert.match(state.lastError || '', /Timed out setting up/);
    assert.match(state.healLog.map((e) => e.message).join('\n'), /Linked ELM327 v1\.5/);
    assert.ok(elapsed < 1500, `setup timeout took ${elapsed}ms`);
  } finally {
    await svc.stop();
    await closeServer(elm.server);
  }
});

await test('first OBD poll is outside the setup timeout', async () => {
  // Setup commands are instant. The first RPM poll takes longer than the
  // setup budget. That poll used to be inside the budget and aborted a
  // link that had already read a live value.
  const pollDelayMs = 400;
  const server = net.createServer((socket) => {
    server.sockets.add(socket);
    socket.on('close', () => server.sockets.delete(socket));
    socket.on('error', () => {});
    socket.setNoDelay(true);
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      while (buf.includes('\r')) {
        const idx = buf.indexOf('\r');
        const cmd = buf.slice(0, idx).replace(/\n/g, '').trim().toUpperCase();
        buf = buf.slice(idx + 1);
        if (!cmd) {
          socket.write('>');
          continue;
        }
        const reply = () => {
          if (socket.destroyed) return;
          if (cmd === 'ATI' || cmd === 'ATZ') socket.write('ELM327 v1.5\r>');
          else if (cmd === '010C') socket.write('41 0C 1A F8\r>');
          else if (cmd.startsWith('AT') || cmd.startsWith('01')) socket.write('OK\r>');
          else socket.write('NO DATA\r>');
        };
        if (cmd === '010C') setTimeout(reply, pollDelayMs);
        else reply();
      }
    });
  });
  server.sockets = new Set();
  const port = await listen(server);
  const svc = scanner({
    mode: 'obdii',
    linkTimeoutMs: 3000,
    setupTimeoutMs: 250,
    obdPollMs: 600000,
  });
  try {
    await svc.connect({ transport: 'tcp', host: '127.0.0.1', port }, { force: true });
    const state = svc.getState();
    assert.equal(state.connected, true, state.lastError || '');
    assert.equal(state.mode, 'obdii');
    assert.equal(state.live?.engineRpm?.value, 1726);
    assert.ok(!state.healLog.some((e) => /Timed out setting up/.test(e.message)));
  } finally {
    await svc.stop();
    await closeServer(server);
  }
});

if (failed) {
  console.error(`\n${failed} failed`);
  process.exitCode = 1;
} else {
  console.log('\nAll slow-link tests passed');
}
