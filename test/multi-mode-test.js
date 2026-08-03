/**
 * Unit tests for multi-mode decode helpers.
 */
import assert from 'node:assert/strict';
import { listBusModes, resolveBusMode, DEFAULT_BUS_MODE } from '../lib/bus-modes.js';
import { classifyCanFrame, DiscoveryCatalog } from '../lib/discovery.js';
import { decodeJ1939Live, describeJ1939Pgn } from '../lib/j1939-pgn.js';
import {
  decodeNmea2000Frame,
  nmeaPgnFromCanId,
  describeNmea2000Pgn,
} from '../lib/nmea2000.js';
import {
  parseMode01Response,
  parseMode03Dtcs,
  pidCommand,
  decodeDtc,
} from '../lib/obd-mode.js';

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err.message}`);
    process.exitCode = 1;
  }
}

console.log('multi-mode unit tests\n');

test('listBusModes includes all five modes', () => {
  const modes = listBusModes();
  const ids = modes.map((m) => m.id).sort();
  assert.deepEqual(ids, ['can-10pin', 'discovery', 'j1939-9pin', 'nmea2000', 'obdii']);
});

test('resolveBusMode defaults and resolves', () => {
  assert.equal(resolveBusMode(null).id, DEFAULT_BUS_MODE);
  assert.equal(resolveBusMode('nmea2000').family, 'nmea2000');
  assert.equal(resolveBusMode('obdii').pollObd, true);
  assert.equal(resolveBusMode('j1939-9pin').preferFilter, true);
});

test('classifyCanFrame marks DM1 / EEC1 as j1939', () => {
  // Priority 6, PGN 0xF004 (EEC1), SA 0x00 → 0x18F00400
  const eec1 = {
    kind: 'frame',
    id: 0x18f00400,
    fullPgn: 0xf004,
    pgn: 0xf004,
    sa: 0,
    data: [0xff, 0xff, 0x7d, 0x20, 0x4e, 0xff, 0xff, 0xff],
  };
  const c = classifyCanFrame(eec1);
  assert.equal(c.family, 'j1939');
  assert.equal(c.translateable, true);

  const dm1 = {
    kind: 'frame',
    id: 0x18feca00,
    fullPgn: 0xfeca,
    pgn: 0xfeca,
    sa: 0,
    data: [0x00, 0xff, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff],
  };
  assert.equal(classifyCanFrame(dm1).translateAs, 'dm1');
});

test('classifyCanFrame marks N2K engine rapid PGN', () => {
  // PGN 127488 = 0x1F200 → DP=1, PF=0xF2, PS=0x00; SA=0x01; prio=2
  const id = (2 << 26) | (1 << 24) | (0xf2 << 16) | (0x00 << 8) | 0x01;
  const frame = { kind: 'frame', id, data: [0, 0x20, 0x4e, 0, 0, 0x7f, 0xff, 0xff] };
  const c = classifyCanFrame(frame);
  assert.equal(c.family, 'nmea2000');
  assert.equal(c.translateable, true);
});

test('DiscoveryCatalog snapshot options', () => {
  const cat = new DiscoveryCatalog();
  cat.observeFrame({
    kind: 'frame',
    id: 0x18f00400,
    fullPgn: 0xf004,
    pgn: 0xf004,
    sa: 0,
    data: [0, 0, 0, 0, 0, 0, 0, 0],
  });
  const snap = cat.snapshot();
  assert.equal(snap.totalUniqueIds, 1);
  assert.ok(snap.options.some((o) => o.modeId === 'j1939-9pin'));
});

test('decodeJ1939Live EEC1 RPM', () => {
  // RPM = 0x4E20 * 0.125 = 2500
  const frame = {
    kind: 'frame',
    fullPgn: 0xf004,
    pgn: 0xf004,
    sa: 0,
    data: [0xff, 0xff, 0xff, 0x20, 0x4e, 0xff, 0xff, 0xff],
  };
  const live = decodeJ1939Live(frame);
  assert.ok(live);
  assert.equal(live.signals.engineRpm, 2500);
  assert.ok(describeJ1939Pgn(0xf004));
});

test('nmeaPgnFromCanId and decode engine rapid', () => {
  // DP bit must be set for PGN 0x1F200 (127488)
  const id = (2 << 26) | (1 << 24) | (0xf2 << 16) | (0x00 << 8) | 0x00;
  assert.equal(nmeaPgnFromCanId(id), 127488);
  assert.ok(describeNmea2000Pgn(127488));

  // RPM raw 10000 → 2500 rpm; boost raw 100 → 10.0 kPa
  const frame = {
    kind: 'frame',
    id,
    sa: 0,
    data: [0, 0x10, 0x27, 0x64, 0x00, 0x7f, 0xff, 0xff],
  };
  const dec = decodeNmea2000Frame(frame);
  assert.ok(dec);
  assert.equal(dec.pgn, 127488);
  assert.equal(dec.signals.engineRpm, 2500);
  assert.equal(dec.signals.boostKpa, 10);
});

test('parseMode01Response RPM and coolant', () => {
  assert.equal(pidCommand(0x01, 0x0c), '010C');
  const rpm = parseMode01Response(0x0c, '41 0C 1A F8');
  assert.ok(rpm);
  assert.equal(rpm.key, 'engineRpm');
  // (0x1AF8)/4 = 1726
  assert.equal(rpm.value, 1726);
  const cool = parseMode01Response(0x05, 'SEARCHING...\r41 05 5A');
  assert.equal(cool.value, 50); // 0x5A - 40
});

test('parseMode03Dtcs and decodeDtc', () => {
  const d = decodeDtc(0x01, 0x33);
  assert.equal(d.code, 'P0133');
  const list = parseMode03Dtcs('43 01 33 00 00');
  assert.ok(list.some((x) => x.code === 'P0133'));
});

if (process.exitCode) {
  console.error(`\n${passed} passed, failures above`);
} else {
  console.log(`\nAll ${passed} tests passed`);
}
