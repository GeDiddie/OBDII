/**
 * Wi-Fi / TCP ELM327 transport tests against a loopback mock adapter.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  ElmTcpSession,
  WIFI_ELM_PRESETS,
  describeTcpError,
  formatResponse,
  openTcpElm,
  parseTcpEndpoint,
  resolveConnectRequest,
} from '../lib/elm-session.js';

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
    server.listen(0, '127.0.0.1', () => {
      resolve(server.address().port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
}

/**
 * Minimal ELM327: lines end at CR, replies end at '>'.
 * options.chunkAti splits the ATI prompt across two writes.
 * options.silent answers every command with a bare prompt (no identity text).
 */
function createMockElm(options = {}) {
  const server = net.createServer((socket) => {
    socket.setNoDelay(true);
    let buf = '';
    let monitor = false;
    socket.on('data', (chunk) => {
      if (monitor) {
        monitor = false;
        socket.write('>');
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
        if (options.hangCommand && upper === options.hangCommand) return;
        if (options.dropCommand && upper === options.dropCommand) {
          socket.destroy();
          return;
        }
        if (upper === 'AT MA' || upper === 'ATMA') {
          monitor = true;
          socket.write('18FECA00 00 FF 00 00 00 00 FF FF\r');
          continue;
        }
        if (options.silent) {
          socket.write('>');
          continue;
        }
        if (upper === 'ATI' && options.chunkAti) {
          socket.write('ELM327 v1.5\r');
          setTimeout(() => {
            if (!socket.destroyed) socket.write('>');
          }, 40);
          continue;
        }
        if (upper === 'ATI' || upper === 'ATZ') {
          socket.write('\rELM327 v1.5\r\r>');
          continue;
        }
        if (upper.startsWith('AT')) {
          socket.write('OK\r>');
          continue;
        }
        socket.write('NO DATA\r>');
      }
    });
    socket.on('error', () => {});
  });
  return server;
}

function hungSocket() {
  const socket = new EventEmitter();
  socket.destroyed = false;
  socket.setNoDelay = () => {};
  socket.setKeepAlive = () => {};
  socket.setTimeout = () => {};
  socket.destroy = () => {
    if (socket.destroyed) return;
    socket.destroyed = true;
    socket.emit('close', false);
  };
  socket.end = () => socket.destroy();
  socket.write = (_data, enc, cb) => {
    const done = typeof enc === 'function' ? enc : cb;
    if (done) done();
    return true;
  };
  return socket;
}

console.log('tcp elm transport tests\n');

await test('parseTcpEndpoint accepts presets and host-only default port', async () => {
  const a = parseTcpEndpoint('192.168.0.10:35000');
  assert.equal(a.host, '192.168.0.10');
  assert.equal(a.port, 35000);
  assert.equal(a.target, '192.168.0.10:35000');

  const b = parseTcpEndpoint({ host: '192.168.0.10', tcpPort: 23 });
  assert.equal(b.port, 23);

  const c = parseTcpEndpoint('192.168.0.10');
  assert.equal(c.port, 35000);

  assert.equal(WIFI_ELM_PRESETS[0].port, 35000);
  assert.equal(WIFI_ELM_PRESETS[1].port, 23);
  assert.equal(WIFI_ELM_PRESETS[0].host, '192.168.0.10');

  await assert.rejects(() => Promise.resolve().then(() => parseTcpEndpoint('')), /Missing Wi-Fi/);
  await assert.rejects(
    () => Promise.resolve().then(() => parseTcpEndpoint('http://192.168.0.10:35000')),
    /not a URL/
  );
  await assert.rejects(
    () => Promise.resolve().then(() => parseTcpEndpoint({ host: '192.168.0.10', port: 0 })),
    /Invalid Wi-Fi ELM327 TCP port/
  );
});

await test('resolveConnectRequest keeps COM ports on serial and routes host to TCP', async () => {
  assert.equal(resolveConnectRequest({}), null);
  assert.deepEqual(resolveConnectRequest({ port: 'COM4' }), { transport: 'serial', path: 'COM4' });
  assert.deepEqual(resolveConnectRequest({ transport: 'serial' }), { transport: 'serial', path: null });
  const tcp = resolveConnectRequest({ transport: 'tcp', host: '192.168.0.10', tcpPort: 35000 });
  assert.equal(tcp.transport, 'tcp');
  assert.equal(tcp.host, '192.168.0.10');
  assert.equal(tcp.port, 35000);
  const legacy = resolveConnectRequest({ tcp: '192.168.0.10:23' });
  assert.equal(legacy.port, 23);
});

await test('formatResponse still strips the prompt and echoed command', async () => {
  const res = formatResponse('ATI', 'ATI\rELM327 v1.5\r>');
  assert.equal(res.text, 'ELM327 v1.5');
  assert.equal(res.lines.length, 1);
});

await test('describeTcpError tells the user to join the dongle Wi-Fi', async () => {
  const err = describeTcpError(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }), '192.168.0.10', 35000);
  assert.match(err.message, /refused/i);
  assert.match(err.message, /Wi-Fi/);
  assert.match(err.message, /192\.168\.0\.10:35000/);
  assert.match(err.message, /35000/);
});

await test('TCP session reads a prompt split across packets', async () => {
  const server = createMockElm({ chunkAti: true });
  const port = await listen(server);
  const session = new ElmTcpSession('127.0.0.1', port, { connectTimeoutMs: 1000 });
  try {
    await session.open();
    const id = await session.sendCommand('ATI', { timeoutMs: 1000 });
    assert.match(id.text, /ELM327 v1\.5/);
    assert.equal(session.transport, 'tcp');
    assert.equal(session.path, `127.0.0.1:${port}`);
  } finally {
    await session.close();
    await closeServer(server);
  }
});

await test('command timeout, abrupt drop, and reconnect cleanup', async () => {
  const server = createMockElm({ hangCommand: 'ATHANG', dropCommand: 'ATDROP' });
  const port = await listen(server);
  const session = new ElmTcpSession('127.0.0.1', port, { connectTimeoutMs: 1000 });
  try {
    await session.open();
    await assert.rejects(session.sendCommand('ATHANG', { timeoutMs: 200 }), /Timeout waiting for response to "ATHANG"/);

    await assert.rejects(session.sendCommand('ATDROP', { timeoutMs: 1000 }), /closed|Wi-Fi ELM327/i);
    await session.close();

    const again = new ElmTcpSession('127.0.0.1', port, { connectTimeoutMs: 1000 });
    try {
      await again.open();
      const id = await again.sendCommand('ATI', { timeoutMs: 1000 });
      assert.match(id.text, /ELM327/);
    } finally {
      await again.close();
    }
  } finally {
    await session.close();
    await closeServer(server);
  }
});

await test('a failed TCP write does not leave an unhandled rejection', async () => {
  const server = createMockElm();
  const port = await listen(server);
  const session = new ElmTcpSession('127.0.0.1', port, { connectTimeoutMs: 1000 });
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  try {
    await session.open();
    session.port.write = () => {
      throw new Error('write failed');
    };
    await assert.rejects(session.sendCommand('ATI', { timeoutMs: 400 }), /write failed/);
    await sleep(30);
    assert.equal(unhandled.length, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await session.close();
    await closeServer(server);
  }
});

await test('a write slower than timeoutMs still receives the prompt', async () => {
  const server = createMockElm();
  const port = await listen(server);
  const session = new ElmTcpSession('127.0.0.1', port, { connectTimeoutMs: 1000 });
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  const timeoutMs = 150;
  try {
    await session.open();
    const originalWrite = session.writeRaw.bind(session);
    session.writeRaw = async (text) => {
      await sleep(timeoutMs + 250);
      return originalWrite(text);
    };
    const started = Date.now();
    const id = await session.sendCommand('ATI', { timeoutMs });
    const elapsed = Date.now() - started;
    assert.match(id.text, /ELM327 v1\.5/);
    assert.ok(elapsed >= timeoutMs + 200, `returned in ${elapsed}ms, before the slow write finished`);
    await sleep(30);
    assert.equal(unhandled.length, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await session.close();
    await closeServer(server);
  }
});

await test('monitor mode streams a CAN line until a byte stops it', async () => {
  const server = createMockElm();
  const port = await listen(server);
  const session = new ElmTcpSession('127.0.0.1', port, { connectTimeoutMs: 1000 });
  const chunks = [];
  try {
    await session.open();
    await session.startMonitor('AT MA', (text) => chunks.push(text));
    await sleep(80);
    assert.match(chunks.join(''), /18FECA00/);
    await session.stopMonitor();
    const id = await session.sendCommand('ATI', { timeoutMs: 1000 });
    assert.match(id.text, /ELM327/);
  } finally {
    await session.close();
    await closeServer(server);
  }
});

await test('openTcpElm identifies the adapter and close is repeatable', async () => {
  const server = createMockElm();
  const port = await listen(server);
  let opened;
  try {
    opened = await openTcpElm('127.0.0.1', port, { connectTimeoutMs: 1000, resetSettleMs: 0 });
    assert.equal(opened.transport, 'tcp');
    assert.match(opened.identity, /ELM327 v1\.5/);
    assert.equal(opened.baudRate, null);
  } finally {
    if (opened) await opened.session.close();
    await closeServer(server);
  }
});

await test('refused TCP port explains that the dongle Wi-Fi may be missing', async () => {
  const probe = net.createServer();
  const port = await listen(probe);
  await closeServer(probe);
  const session = new ElmTcpSession('127.0.0.1', port, { connectTimeoutMs: 500 });
  try {
    await assert.rejects(session.open(), (err) => {
      assert.match(err.message, /Wi-Fi ELM327/);
      assert.match(err.message, /dongle/i);
      assert.match(err.message, /35000|23|refused|unreachable/i);
      return true;
    });
  } finally {
    await session.close();
  }
});

await test('connect timeout fires when the socket never completes', async () => {
  const session = new ElmTcpSession('192.168.0.10', 35000, {
    connectTimeoutMs: 80,
    createConnection: () => hungSocket(),
  });
  try {
    await assert.rejects(session.open(), (err) => {
      assert.match(err.message, /Timed out connecting to Wi-Fi ELM327 at 192\.168\.0\.10:35000/);
      assert.match(err.message, /Join the dongle's Wi-Fi/);
      return true;
    });
  } finally {
    await session.close();
  }
});

await test('CLI help accepts a Wi-Fi target and rejects mixing it with a COM port', async () => {
  const probeHelp = spawnSync(process.execPath, ['probe-j1939.js', '--help'], { encoding: 'utf8' });
  assert.equal(probeHelp.status, 0);
  assert.match(probeHelp.stdout, /--tcp 192\.168\.0\.10:35000/);

  const mixed = spawnSync(
    process.execPath,
    ['probe-j1939.js', '--tcp', '192.168.0.10:35000', '--port', 'COM4'],
    { encoding: 'utf8' }
  );
  assert.notEqual(mixed.status, 0);
  assert.match(`${mixed.stdout}\n${mixed.stderr}`, /not both/);

  const missingTcp = spawnSync(process.execPath, ['probe-j1939.js', '--tcp'], { encoding: 'utf8' });
  assert.notEqual(missingTcp.status, 0);
  assert.match(`${missingTcp.stdout}\n${missingTcp.stderr}`, /Missing value for --tcp/);

  const flagHost = spawnSync(process.execPath, ['read-dm1.js', '--host', '--tcp-port', '23'], {
    encoding: 'utf8',
  });
  assert.notEqual(flagHost.status, 0);
  assert.match(`${flagHost.stdout}\n${flagHost.stderr}`, /Missing value for --host/);

  const listWithTcp = spawnSync(
    process.execPath,
    ['probe-j1939.js', '--list', '--tcp', '192.168.0.10:35000'],
    { encoding: 'utf8' }
  );
  assert.doesNotMatch(`${listWithTcp.stdout}\n${listWithTcp.stderr}`, /Wi-Fi target/);

  const dm1Help = spawnSync(process.execPath, ['read-dm1.js', '--help'], { encoding: 'utf8' });
  assert.equal(dm1Help.status, 0);
  assert.match(dm1Help.stdout, /--tcp/);

  const serverHelp = spawnSync(process.execPath, ['server.js', '--help'], { encoding: 'utf8' });
  assert.equal(serverHelp.status, 0);
  assert.match(serverHelp.stdout, /--tcp 192\.168\.0\.10:35000/);
});

if (failed) {
  console.error(`\n${failed} failed`);
  process.exitCode = 1;
} else {
  console.log('\nAll tcp elm transport tests passed');
}
