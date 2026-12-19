#!/usr/bin/env node
/**
 * J1939 DM1 active-fault reader (ELM327)
 *
 * Requires:
 *  - Bluetooth ELM dongle with J1939 support (your COM4 unit passed)
 *  - 9-pin Deutsch to 16-pin OBD adapter on the Cummins diagnostic port
 *  - Engine/network powered so the ECM is on the bus
 *
 * Usage:
 *   npm run dm1 -- --port COM4
 *   npm run dm1 -- --port COM4 --protocol A
 *   npm run dm1 -- --port COM4 --protocol B --seconds 30
 *   npm run dm1 -- --port COM4 --raw
 *   npm run dm1 -- --tcp 192.168.0.10:35000
 */

import { setTimeout as sleep } from 'node:timers/promises';
import {
  DEFAULT_BAUDS,
  listPorts,
  openFirstResponsive,
  openTcpElm,
  parseTcpEndpoint,
  pickCandidatePorts,
  printPorts,
  RESET_SETTLE_MS,
} from './lib/elm-session.js';
import {
  BamReassembler,
  formatFault,
  formatLamps,
  isDm1Frame,
  parseDm1Payload,
  parseElmCanLine,
  PGN_DM1,
} from './lib/dm1.js';

function parseArgs(argv) {
  const args = {
    list: false,
    port: null,
    baud: null,
    protocol: 'A', // A=250k, B=500k, auto tries A then B
    seconds: 20,
    raw: false,
    noFilter: false,
    help: false,
    tcp: null,
    host: null,
    tcpPort: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--list' || a === '-l') args.list = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--raw') args.raw = true;
    else if (a === '--no-filter') args.noFilter = true;
    else if (a === '--port' || a === '-p') args.port = argv[++i];
    else if (a === '--baud' || a === '-b') args.baud = Number(argv[++i]);
    else if (a === '--tcp') args.tcp = readOptionValue(argv, ++i, '--tcp');
    else if (a === '--host') args.host = readOptionValue(argv, ++i, '--host');
    else if (a === '--tcp-port') args.tcpPort = Number(readOptionValue(argv, ++i, '--tcp-port'));
    else if (a === '--protocol') args.protocol = String(argv[++i] || 'A').toUpperCase();
    else if (a === '--seconds' || a === '-s') args.seconds = Number(argv[++i]);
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
  if (!Number.isFinite(args.seconds) || args.seconds <= 0) {
    throw new Error(`Invalid --seconds value: ${args.seconds}`);
  }
  if (!['A', 'B', 'AUTO'].includes(args.protocol)) {
    throw new Error(`Invalid --protocol ${args.protocol}. Use A, B, or auto.`);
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
J1939 DM1 active fault reader

Usage:
  node read-dm1.js --port COM4
  node read-dm1.js --port COM4 --protocol A --seconds 30
  node read-dm1.js --port COM4 --protocol B
  node read-dm1.js --port COM4 --protocol auto
  node read-dm1.js --port COM4 --raw
  node read-dm1.js --port COM4 --no-filter
  node read-dm1.js --tcp 192.168.0.10:35000
  node read-dm1.js --host 192.168.0.10 --tcp-port 23 --protocol A

Protocols:
  A     J1939 250 kbit (common black 9-pin)
  B     J1939 500 kbit (common green 9-pin)
  auto  try A, then B if no DM1 seen

Notes:
  - Active faults are broadcast on DM1 PGN 65226 (0xFECA), typically ~1 Hz
  - Multiple faults may arrive via BAM multi-frame transport
  - Press Ctrl+C to stop early
`);
}

function faultKey(dtc, sa) {
  return `${sa ?? '?'}:${dtc.spn}:${dtc.fmi}:${dtc.occurrenceCount}`;
}

function printDm1(parsed, meta = {}) {
  const src = meta.sa != null ? `SA=0x${meta.sa.toString(16).padStart(2, '0')}` : 'SA=?';
  const via = meta.via ? ` via ${meta.via}` : '';
  console.log(`\n--- DM1 ${src}${via} ---`);
  console.log(`Lamps: ${formatLamps(parsed.lamps)}`);
  if (parsed.noActiveFaults) {
    console.log('Active faults: none');
    return;
  }
  console.log(`Active faults (${parsed.faults.length}):`);
  for (const f of parsed.faults) {
    console.log(`  • ${formatFault(f)}`);
  }
}

async function initJ1939(session, protocol) {
  const setup = [
    ['ATE0', 2500],
    ['ATL0', 2500],
    ['ATS0', 2500],
    ['ATH1', 2500], // headers on so we can see PGN/SA
    ['ATAL', 2500], // allow long messages
    ['ATCAF0', 2500], // raw CAN formatting if supported
  ];

  for (const [cmd, timeoutMs] of setup) {
    try {
      const res = await session.sendCommand(cmd, { timeoutMs });
      if (res.unknown) {
        // ATCAF0 is optional on some clones
        if (cmd !== 'ATCAF0') {
          console.log(`  warn: ${cmd} -> ${res.text}`);
        }
      } else {
        console.log(`  ${cmd} -> ${res.text}`);
      }
    } catch (err) {
      if (cmd !== 'ATCAF0') throw err;
    }
  }

  const sp = await session.sendCommand(`ATSP ${protocol}`, { timeoutMs: 3000 });
  console.log(`  ATSP ${protocol} -> ${sp.text}`);
  if (sp.unknown && !sp.ok) {
    throw new Error(`Dongle rejected ATSP ${protocol}`);
  }

  try {
    const dp = await session.sendCommand('ATDP');
    console.log(`  ATDP -> ${dp.text}`);
  } catch {
    // ignore
  }
}

async function applyDm1Filter(session, enabled) {
  if (!enabled) {
    console.log('  filter: disabled (--no-filter), monitoring broader traffic');
    // Clear filter if possible
    for (const cmd of ['ATAR', 'ATCRA']) {
      try {
        const res = await session.sendCommand(cmd, { timeoutMs: 2000 });
        if (res.ok || !res.unknown) console.log(`  ${cmd} -> ${res.text}`);
      } catch {
        // ignore
      }
    }
    return;
  }

  // Prefer masking to PGN FECA (ignore priority/source variations where supported).
  // Many ELM firmwares accept:
  //   AT CRA 00FECA   or   ATCRA18FECA00
  const candidates = ['ATCRA 00FECA', 'AT CRA 00FECA', 'ATCRA18FECA00', 'AT CRA 18FECA00'];
  for (const cmd of candidates) {
    try {
      const res = await session.sendCommand(cmd, { timeoutMs: 2000 });
      console.log(`  ${cmd} -> ${res.text}`);
      if (res.ok || (!res.unknown && res.lines.length)) {
        return;
      }
    } catch (err) {
      console.log(`  ${cmd} failed: ${err.message}`);
    }
  }
  console.log('  warn: could not set CRA filter; continuing with unfiltered monitor');
}

async function monitorOnce(session, { seconds, raw, noFilter }) {
  await applyDm1Filter(session, !noFilter);

  console.log(`\nMonitoring for DM1 (0x${PGN_DM1.toString(16).toUpperCase()}) up to ${seconds}s...`);
  console.log('If a fault is active, ECM typically broadcasts DM1 about once per second.');
  console.log('Press Ctrl+C to stop.\n');

  const bam = new BamReassembler();
  const seen = new Map(); // faultKey -> last printed
  let lineBuf = '';
  let frames = 0;
  let dm1Count = 0;
  let statusNotes = new Set();
  let stopping = false;

  const onChunk = (text) => {
    if (raw) process.stdout.write(text);
    lineBuf += text;
    const parts = lineBuf.split(/\r|\n/);
    lineBuf = parts.pop() || '';

    for (const part of parts) {
      const line = part.trim();
      if (!line || line === '>') continue;

      const parsedLine = parseElmCanLine(line);
      if (!parsedLine) continue;

      if (parsedLine.kind === 'status') {
        if (!statusNotes.has(parsedLine.text)) {
          statusNotes.add(parsedLine.text);
          console.log(`[status] ${parsedLine.text}`);
        }
        continue;
      }

      if (parsedLine.kind === 'frame') {
        frames += 1;

        // Single-frame DM1
        if (isDm1Frame(parsedLine)) {
          const dm1 = parseDm1Payload(parsedLine.data);
          if (dm1) {
            dm1Count += 1;
            handleParsedDm1(dm1, { sa: parsedLine.sa, via: 'single-frame' }, seen);
          }
          continue;
        }

        // Multi-frame BAM possibly carrying DM1
        const bamEvent = bam.handleFrame(parsedLine);
        if (!bamEvent) continue;

        if (bamEvent.kind === 'bam-start') {
          const pgnHex = `0x${(bamEvent.pgn & 0xffffff).toString(16).toUpperCase()}`;
          console.log(
            `[bam] start SA=0x${bamEvent.sa.toString(16).padStart(2, '0')} PGN=${pgnHex} size=${bamEvent.totalSize}`
          );
        } else if (bamEvent.kind === 'bam-complete') {
          const isDm1 = (bamEvent.pgn & 0xffff) === PGN_DM1 || (bamEvent.pgn & 0xffffff) === PGN_DM1;
          if (isDm1) {
            const dm1 = parseDm1Payload(bamEvent.data);
            if (dm1) {
              dm1Count += 1;
              handleParsedDm1(dm1, { sa: bamEvent.sa, via: 'BAM multi-frame' }, seen);
            }
          } else if (raw) {
            console.log(
              `[bam] complete non-DM1 PGN=0x${bamEvent.pgn.toString(16)} len=${bamEvent.data.length}`
            );
          }
        }
        continue;
      }

      // Some firmwares may emit data-only lines when headers are weird.
      if (parsedLine.kind === 'data' && parsedLine.data?.length >= 6) {
        // Only treat as DM1 candidate if filter is on (otherwise too ambiguous).
        if (!noFilter) {
          const dm1 = parseDm1Payload(parsedLine.data);
          if (dm1) {
            dm1Count += 1;
            handleParsedDm1(dm1, { via: 'data-only' }, seen);
          }
        }
      }
    }
  };

  const onSigInt = async () => {
    if (stopping) return;
    stopping = true;
    console.log('\nStopping monitor...');
  };
  process.on('SIGINT', onSigInt);

  try {
    await session.startMonitor('AT MA', onChunk);
    const endAt = Date.now() + seconds * 1000;
    while (Date.now() < endAt && !stopping) {
      await sleep(200);
    }
  } finally {
    process.off('SIGINT', onSigInt);
    await session.stopMonitor();
  }

  return {
    frames,
    dm1Count,
    uniqueFaults: seen.size,
    statusNotes: [...statusNotes],
  };
}

function handleParsedDm1(dm1, meta, seen) {
  // Always show first observation; reprint only if fault set changes.
  const keys = dm1.faults.map((f) => faultKey(f, meta.sa));
  const signature = `${meta.sa ?? '?'}|${formatLamps(dm1.lamps)}|${keys.sort().join(',') || 'none'}`;
  if (seen.get('__sig') === signature) return;
  seen.set('__sig', signature);

  for (const f of dm1.faults) {
    seen.set(faultKey(f, meta.sa), f);
  }
  printDm1(dm1, meta);
}

async function runProtocol(session, protocol, opts) {
  console.log(`\nInitializing J1939 protocol ${protocol}...`);
  await initJ1939(session, protocol);
  return monitorOnce(session, opts);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  console.log('J1939 DM1 active-fault reader');
  console.log('-----------------------------');

  const useTcp = Boolean(args.tcp || args.host);
  let listedPorts = [];
  if (!useTcp) {
    listedPorts = await listPorts();
    printPorts(listedPorts);
    if (args.list) return;

    if (!listedPorts.length) {
      process.exitCode = 2;
      return;
    }
  } else if (args.list) {
    const ports = await listPorts();
    printPorts(ports);
    return;
  }

  let session;
  let identity;
  let baudRate;
  let path;

  if (useTcp) {
    const ep = parseTcpEndpoint(args.tcp || { host: args.host, port: args.tcpPort ?? 35000 });
    path = ep.target;
    console.log(`Opening Wi-Fi ELM327 at ${path} ...`);
    console.log('Join the dongle Wi-Fi (often OBDII / WiFi_OBD / V-LINK) before connecting.');
    try {
      ({ session, identity, baudRate } = await openTcpElm(ep.host, ep.port));
    } catch (err) {
      console.error(err.message);
      process.exitCode = 2;
      return;
    }
    console.log(`Linked: ${identity} via TCP ${path}`);
  } else {
    path = args.port;
    if (!path) {
      const candidates = pickCandidatePorts(listedPorts);
      path = candidates[0]?.path;
    }
    if (!path) {
      console.error('No COM port found. Use --port COMx');
      process.exitCode = 2;
      return;
    }

    const bauds = args.baud ? [args.baud] : DEFAULT_BAUDS.slice(0, 3);
    console.log(`Opening ${path} (bauds: ${bauds.join(', ')})...`);

    try {
      ({ session, identity, baudRate } = await openFirstResponsive(path, bauds));
    } catch (err) {
      console.error(`Failed to talk to ELM on ${path}: ${err.message}`);
      console.error('Tips: confirm outgoing Bluetooth COM port, dongle power, and pairing.');
      process.exitCode = 2;
      return;
    }

    console.log(`Linked: ${identity} @ ${baudRate} baud`);
  }

  const protocols = args.protocol === 'AUTO' ? ['A', 'B'] : [args.protocol];
  let best = null;

  try {
    for (const protocol of protocols) {
      // Fresh-ish state between protocol attempts
      try {
        await session.sendCommand('ATZ', { timeoutMs: 4000, settleMs: RESET_SETTLE_MS });
      } catch {
        // continue
      }

      const summary = await runProtocol(session, protocol, {
        seconds: args.seconds,
        raw: args.raw,
        noFilter: args.noFilter,
      });

      console.log('\n--- capture summary ---');
      console.log(`Protocol ${protocol}: frames=${summary.frames}, dm1Messages=${summary.dm1Count}, uniqueFaultKeys=${summary.uniqueFaults}`);
      if (summary.statusNotes.length) {
        console.log(`Status notes: ${summary.statusNotes.join(' | ')}`);
      }

      best = summary;
      if (summary.dm1Count > 0) break;

      if (protocols.length > 1) {
        console.log(`No DM1 seen on protocol ${protocol}.`);
      }
    }
  } finally {
    try {
      await session.sendCommand('ATZ', { timeoutMs: 3000, settleMs: 200 });
    } catch {
      // ignore
    }
    await session.close();
  }

  console.log('\n================ RESULT ================');
  if (best?.dm1Count > 0) {
    console.log('DM1 traffic observed. Active fault details are printed above.');
    console.log('Look up any unknown SPN in your Cummins QSC service info.');
    process.exitCode = 0;
  } else if (best?.frames > 0) {
    console.log('CAN frames were seen, but no DM1 (FECA) was decoded.');
    console.log('Try: --no-filter, the other protocol (A/B), longer --seconds, ignition ON.');
    process.exitCode = 1;
  } else {
    console.log('No bus frames received.');
    console.log('Checklist:');
    console.log('  - 9-pin adapter seated on engine diagnostic port');
    console.log('  - dongle powered and Bluetooth still on COM port');
    console.log('  - ignition/engine ECM awake');
    console.log('  - try --protocol B if A is silent (or auto)');
    console.log('  - try --no-filter and --raw to inspect traffic');
    process.exitCode = 2;
  }
}

main().catch((err) => {
  console.error('\nFatal:', err.message || err);
  process.exitCode = 2;
});
