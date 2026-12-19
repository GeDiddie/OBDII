#!/usr/bin/env node
/**
 * ELM327 J1939 capability probe
 *
 * Powers from a car OBD-II port are enough to test whether the dongle
 * firmware accepts J1939 protocol commands. No heavy-duty adapter needed
 * for this firmware check.
 *
 * Usage:
 *   npm run ports
 *   npm run probe
 *   npm run probe -- --port COM5
 *   npm run probe -- --port COM5 --baud 38400
 *   npm run probe -- --all-bauds
 *   npm run probe -- --tcp 192.168.0.10:35000
 */

import { SerialPort } from 'serialport';
import { setTimeout as sleep } from 'node:timers/promises';
import { ElmTcpSession, parseTcpEndpoint } from './lib/elm-session.js';

const DEFAULT_BAUDS = [38400, 115200, 9600, 57600, 230400];
const OPEN_TIMEOUT_MS = 4000;
const COMMAND_TIMEOUT_MS = 2500;
const RESET_SETTLE_MS = 1500;

function parseArgs(argv) {
  const args = {
    list: false,
    port: null,
    baud: null,
    allBauds: false,
    help: false,
    tcp: null,
    host: null,
    tcpPort: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--list' || a === '-l') args.list = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--all-bauds') args.allBauds = true;
    else if (a === '--port' || a === '-p') args.port = argv[++i];
    else if (a === '--baud' || a === '-b') args.baud = Number(argv[++i]);
    else if (a === '--tcp') args.tcp = readOptionValue(argv, ++i, '--tcp');
    else if (a === '--host') args.host = readOptionValue(argv, ++i, '--host');
    else if (a === '--tcp-port') args.tcpPort = Number(readOptionValue(argv, ++i, '--tcp-port'));
    else if (/^COM\d+$/i.test(a)) args.port = a.toUpperCase();
  }

  if ((args.tcp || args.host) && args.port) {
    throw new Error('Use either a serial --port or a Wi-Fi --tcp target, not both.');
  }
  if (args.tcpPort != null && !Number.isInteger(args.tcpPort)) {
    throw new Error(`Invalid --tcp-port: ${args.tcpPort}`);
  }

  if (args.baud != null && !Number.isFinite(args.baud)) {
    throw new Error(`Invalid baud rate: ${args.baud}`);
  }

  return args;
}

function readOptionValue(argv, index, flag) {
  const value = argv[index];
  if (value == null || value === '' || String(value).startsWith('-')) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

function printHelp() {
  console.log(`
ELM327 J1939 capability probe

Usage:
  node probe-j1939.js --list
  node probe-j1939.js
  node probe-j1939.js --port COM5
  node probe-j1939.js --port COM5 --baud 38400
  node probe-j1939.js --all-bauds
  node probe-j1939.js --tcp 192.168.0.10:35000
  node probe-j1939.js --host 192.168.0.10 --tcp-port 23

What "support" means here:
  PASS  = dongle accepts J1939 protocol select commands (ATSP A / ATSP B)
  FAIL  = dongle returns "?" or never links at any common baud
  NOTE  = command OK only proves firmware recognition, not on-bus Cummins traffic
`);
}

function normalizeLine(line) {
  return line
    .replace(/\u0000/g, '')
    .replace(/\r/g, '')
    .replace(/\n/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isNoiseLine(line) {
  const s = normalizeLine(line);
  if (!s) return true;
  // Keep SEARCHING / errors visible; drop pure prompt leftovers.
  return s === '>' || s === '>';
}

class ElmSession {
  constructor(path, baudRate) {
    this.path = path;
    this.baudRate = baudRate;
    this.port = null;
    this.buffer = '';
    this.waiting = null;
    this.onData = this.onData.bind(this);
  }

  async open() {
    this.port = new SerialPort({
      path: this.path,
      baudRate: this.baudRate,
      autoOpen: false,
      lock: false,
    });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out opening ${this.path} @ ${this.baudRate}`));
      }, OPEN_TIMEOUT_MS);

      this.port.open((err) => {
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      });
    });

    this.port.on('data', this.onData);
    // Flush any stale Bluetooth/serial bytes.
    try {
      this.port.flush();
    } catch {
      // ignore
    }
    this.buffer = '';
  }

  onData(chunk) {
    this.buffer += chunk.toString('utf8');

    // ELM responses end with '>' prompt in normal command mode.
    if (this.waiting && this.buffer.includes('>')) {
      const raw = this.buffer;
      this.buffer = '';
      const { resolve } = this.waiting;
      this.waiting = null;
      resolve(raw);
    }
  }

  async close() {
    if (!this.port) return;
    this.port.off('data', this.onData);
    await new Promise((resolve) => {
      if (!this.port.isOpen) {
        resolve();
        return;
      }
      this.port.close(() => resolve());
    });
    this.port = null;
  }

  async writeRaw(text) {
    await new Promise((resolve, reject) => {
      this.port.write(text, (err) => {
        if (err) reject(err);
        else this.port.drain((drainErr) => (drainErr ? reject(drainErr) : resolve()));
      });
    });
  }

  async sendCommand(cmd, { timeoutMs = COMMAND_TIMEOUT_MS, settleMs = 0 } = {}) {
    if (settleMs > 0) await sleep(settleMs);

    this.buffer = '';
    const responsePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiting) {
          this.waiting = null;
          const partial = this.buffer;
          this.buffer = '';
          reject(
            new Error(
              `Timeout waiting for response to "${cmd}"` +
                (partial ? ` (partial: ${JSON.stringify(partial)})` : '')
            )
          );
        }
      }, timeoutMs);

      this.waiting = {
        resolve: (raw) => {
          clearTimeout(timer);
          resolve(raw);
        },
      };
    });

    await this.writeRaw(`${cmd}\r`);
    const raw = await responsePromise;
    return formatResponse(cmd, raw);
  }
}

function formatResponse(cmd, raw) {
  const lines = raw
    .split(/[\r\n]+/)
    .map(normalizeLine)
    .filter((line) => line && line !== '>');

  // Remove echoed command if present.
  const filtered = lines.filter((line) => line.toUpperCase() !== cmd.toUpperCase());
  const text = filtered.join(' | ');
  return {
    cmd,
    raw,
    lines: filtered,
    text: text || '(empty)',
    ok: filtered.some((l) => /\bOK\b/i.test(l)),
    unknown: filtered.some((l) => l === '?' || l.includes('?')),
    hasElm: filtered.some((l) => /ELM\s*327/i.test(l) || /^ELM/i.test(l) || /v\d+\.\d+/i.test(l)),
  };
}

function classifyProtocolResponse(res) {
  if (res.ok && !res.unknown) return 'accepted';
  if (res.unknown && !res.ok) return 'rejected';
  if (res.ok && res.unknown) return 'ambiguous';
  return 'unclear';
}

async function listPorts() {
  const ports = await SerialPort.list();
  if (!ports.length) {
    console.log('No serial ports found.');
    console.log('Pair the Bluetooth OBD dongle first, then check Device Manager for a COM port.');
    return ports;
  }

  console.log('Available serial ports:\n');
  for (const p of ports) {
    const bits = [
      p.path,
      p.friendlyName || p.manufacturer || 'Unknown device',
      p.pnpId ? `pnp=${p.pnpId}` : null,
    ].filter(Boolean);
    console.log(`  - ${bits.join(' | ')}`);
  }
  console.log('');
  return ports;
}

function pickCandidatePorts(ports) {
  const scored = ports.map((p) => {
    const blob = `${p.path} ${p.friendlyName || ''} ${p.manufacturer || ''} ${p.pnpId || ''}`.toLowerCase();
    let score = 0;
    if (/obd|elm|bluetooth|standard serial over bluetooth|outgoing|spps|biesse|vgate|obdlink|konnwei|hikeren/.test(blob)) {
      score += 10;
    }
    if (/bthmodem|blem|btw/.test(blob)) score += 5;
    if (/com\d+/i.test(p.path)) score += 1;
    // Ignore obviously unrelated printers/modems a bit.
    if (/print|fax|arduino|ch340|cp210|usb-serial|silicon labs/.test(blob)) score -= 1;
    return { port: p, score };
  });

  scored.sort((a, b) => b.score - a.score || a.port.path.localeCompare(b.port.path));
  return scored.map((s) => s.port);
}

async function probeAtBaud(path, baudRate) {
  return runProbe(new ElmSession(path, baudRate), { path, baudRate });
}

async function runProbe(session, { path, baudRate }) {
  const result = {
    path,
    baudRate,
    linked: false,
    identity: null,
    commands: [],
    j1939_250k: 'not-tested',
    j1939_500k: 'not-tested',
    protocolName: null,
    protocolNumber: null,
    error: null,
    verdict: 'fail',
    notes: [],
  };

  try {
    await session.open();

    // Wake / reset. Some clones need a few CR first.
    await session.writeRaw('\r\r');
    await sleep(200);

    let idRes;
    try {
      idRes = await session.sendCommand('ATZ', {
        timeoutMs: 4000,
        settleMs: RESET_SETTLE_MS,
      });
    } catch (err) {
      // One more soft wake attempt before giving up on this baud.
      await session.writeRaw('\r');
      await sleep(300);
      idRes = await session.sendCommand('ATI', { timeoutMs: 3000 });
    }

    result.commands.push(idRes);
    result.linked = idRes.lines.length > 0;
    result.identity = idRes.text;

    if (!result.linked) {
      result.error = 'No ELM response';
      return result;
    }

    const setup = ['ATE0', 'ATL0', 'ATS0', 'ATH1', 'ATAL'];
    for (const cmd of setup) {
      try {
        const res = await session.sendCommand(cmd);
        result.commands.push(res);
      } catch (err) {
        result.notes.push(`${cmd} failed: ${err.message}`);
      }
    }

    // Protocol A: J1939 250k on genuine ELM327 docs / many firmwares
    // Protocol B: J1939 500k
    const spA = await session.sendCommand('ATSP A');
    result.commands.push(spA);
    result.j1939_250k = classifyProtocolResponse(spA);

    let dp = null;
    let dpn = null;
    try {
      dp = await session.sendCommand('ATDP');
      result.commands.push(dp);
      result.protocolName = dp.text;
    } catch (err) {
      result.notes.push(`ATDP failed: ${err.message}`);
    }
    try {
      dpn = await session.sendCommand('ATDPN');
      result.commands.push(dpn);
      result.protocolNumber = dpn.text;
    } catch (err) {
      result.notes.push(`ATDPN failed: ${err.message}`);
    }

    const spB = await session.sendCommand('ATSP B');
    result.commands.push(spB);
    result.j1939_500k = classifyProtocolResponse(spB);

    // Optional: describe again after B
    try {
      const dpB = await session.sendCommand('ATDP');
      result.commands.push(dpB);
      if (!result.protocolName || result.protocolName === '(empty)') {
        result.protocolName = dpB.text;
      }
    } catch {
      // ignore
    }

    const accepted =
      result.j1939_250k === 'accepted' || result.j1939_500k === 'accepted';
    const rejectedBoth =
      result.j1939_250k === 'rejected' && result.j1939_500k === 'rejected';

    if (accepted) {
      result.verdict = 'pass';
      result.notes.push(
        'Firmware accepts one or more J1939 protocol select commands. Good sign for heavy-duty use.'
      );
    } else if (rejectedBoth) {
      result.verdict = 'fail';
      result.notes.push(
        'Firmware rejected ATSP A and ATSP B ("?"). This clone likely has J1939 stripped out.'
      );
    } else {
      result.verdict = 'unclear';
      result.notes.push(
        'Got a non-clean response. Re-run with the dongle freshly paired, or try --all-bauds.'
      );
    }

    // Soft reset before closing so the adapter is not left half-configured.
    try {
      await session.sendCommand('ATZ', { timeoutMs: 3000, settleMs: 300 });
    } catch {
      // ignore
    }
  } catch (err) {
    result.error = err.message;
    result.verdict = 'fail';
  } finally {
    await session.close();
  }

  return result;
}

function printCommandLog(commands) {
  for (const c of commands) {
    console.log(`    > ${c.cmd}`);
    console.log(`      ${c.text}`);
  }
}

function printResult(result) {
  console.log('\n========================================');
  console.log(` Port : ${result.path}`);
  console.log(` Baud : ${result.baudRate}`);
  console.log('========================================');

  if (result.error && !result.linked) {
    console.log(` Link : FAIL (${result.error})`);
    return;
  }

  console.log(` Link : ${result.linked ? 'OK' : 'FAIL'}`);
  console.log(` ID   : ${result.identity || 'n/a'}`);
  console.log(` ATSP A (J1939/250k candidate) : ${result.j1939_250k}`);
  console.log(` ATSP B (J1939/500k candidate) : ${result.j1939_500k}`);
  if (result.protocolName) console.log(` ATDP : ${result.protocolName}`);
  if (result.protocolNumber) console.log(` ATDPN: ${result.protocolNumber}`);
  console.log(` VERDICT: ${result.verdict.toUpperCase()}`);

  if (result.notes.length) {
    console.log(' Notes:');
    for (const n of result.notes) console.log(`  - ${n}`);
  }

  console.log(' Command log:');
  printCommandLog(result.commands);
}

async function probePort(path, bauds) {
  console.log(`\nProbing ${path} ...`);
  const attempts = [];

  for (const baud of bauds) {
    process.stdout.write(`  trying ${baud} baud... `);
    const result = await probeAtBaud(path, baud);
    attempts.push(result);

    if (result.linked) {
      console.log('linked');
      printResult(result);
      return result;
    }

    console.log(result.error || 'no response');
  }

  console.log(`\nCould not get an ELM response on ${path} at bauds: ${bauds.join(', ')}`);
  console.log('Tips:');
  console.log('  - Confirm the dongle LED is on (powered by the car OBD port)');
  console.log('  - In Windows Bluetooth settings, pair it and note the outgoing COM port');
  console.log('  - Use: npm run ports');
  console.log('  - Then: npm run probe -- --port COMx');
  return attempts.at(-1) || null;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  console.log('ELM327 J1939 capability probe');
  console.log('------------------------------');
  console.log('This checks firmware command support only.');
  console.log('Car OBD power is enough; Cummins/J1939 bus is NOT required for this test.\n');

  if (args.list) {
    await listPorts();
    return;
  }

  if (args.tcp || args.host) {
    const ep = parseTcpEndpoint(args.tcp || { host: args.host, port: args.tcpPort ?? 35000 });
    console.log(`Wi-Fi target: ${ep.target}`);
    console.log('Join the dongle Wi-Fi (often OBDII / WiFi_OBD / V-LINK) before this probe.\n');
    const result = await runProbe(new ElmTcpSession(ep.host, ep.port), {
      path: ep.target,
      baudRate: 'TCP',
    });
    printResult(result);
    console.log('\n================ SUMMARY ================');
    const j = `A=${result.j1939_250k}, B=${result.j1939_500k}`;
    console.log(
      `  ${result.path} @ ${result.baudRate}: ${String(result.verdict).toUpperCase()} (${j})` +
        (result.identity ? ` | ${result.identity}` : '') +
        (result.error && !result.linked ? ` | ${result.error}` : '')
    );
    process.exitCode = result.verdict === 'pass' ? 0 : result.linked ? 1 : 2;
    return;
  }

  const ports = await listPorts();

  if (!ports.length) {
    process.exitCode = 2;
    return;
  }

  let targets = [];
  if (args.port) {
    targets = [{ path: args.port }];
  } else {
    const candidates = pickCandidatePorts(ports);
    // Prefer Bluetooth-ish ports; if scoring is flat, probe all COM ports except empty list.
    const preferred = candidates.filter((p) => {
      const blob = `${p.friendlyName || ''} ${p.manufacturer || ''} ${p.pnpId || ''}`.toLowerCase();
      return /obd|elm|bluetooth|bthmodem|outgoing|spp/.test(blob);
    });
    targets = (preferred.length ? preferred : candidates).map((p) => ({ path: p.path }));
  }

  if (!targets.length) {
    console.log('No candidate COM ports to probe.');
    process.exitCode = 2;
    return;
  }

  const bauds = args.baud
    ? [args.baud]
    : args.allBauds
      ? DEFAULT_BAUDS
      : DEFAULT_BAUDS.slice(0, 3);

  console.log(`Targets: ${targets.map((t) => t.path).join(', ')}`);
  console.log(`Bauds  : ${bauds.join(', ')}`);

  const results = [];
  for (const t of targets) {
    // eslint-disable-next-line no-await-in-loop
    const result = await probePort(t.path, bauds);
    if (result) results.push(result);
  }

  console.log('\n================ SUMMARY ================');
  if (!results.length) {
    console.log('No results.');
    process.exitCode = 2;
    return;
  }

  for (const r of results) {
    const j = `A=${r.j1939_250k}, B=${r.j1939_500k}`;
    console.log(
      `  ${r.path} @ ${r.baudRate}: ${String(r.verdict).toUpperCase()} (${j})` +
        (r.identity ? ` | ${r.identity}` : '') +
        (r.error && !r.linked ? ` | ${r.error}` : '')
    );
  }

  const anyPass = results.some((r) => r.verdict === 'pass');
  const anyLink = results.some((r) => r.linked);

  console.log('\nInterpretation:');
  if (anyPass) {
    console.log('  At least one dongle ACCEPTED J1939 protocol commands. Use that one next.');
  } else if (anyLink) {
    console.log('  Dongle(s) responded as ELM-like devices but did NOT cleanly accept J1939.');
    console.log('  If both show rejected, plan on a better adapter (e.g. OBDLink MX+ / USB-CAN).');
  } else {
    console.log('  No dongle responded. Fix pairing/power/COM port first, then re-run.');
  }

  console.log('\nNext after a PASS:');
  console.log('  Wait for the 9-pin J1939 adapter, then we add a DM1 active-fault reader.');

  process.exitCode = anyPass ? 0 : anyLink ? 1 : 2;
}

main().catch((err) => {
  console.error('\nFatal:', err.message || err);
  process.exitCode = 2;
});
