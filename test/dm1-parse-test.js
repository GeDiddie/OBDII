import {
  BamReassembler,
  decodeDtcBytes,
  formatFault,
  parseDm1Payload,
  parseElmCanLine,
  isDm1Frame,
} from '../lib/dm1.js';

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

// Example single-frame DM1:
// header 18FECA00, lamps 0x04? use known packing:
// SPN 110, FMI 3, OC 1
// spn=110=0x006E -> b0=0x6E, b1=0x00, top3 spn bits in b2 with fmi
// b2 = (spn bits 16-18 << 5) | fmi = 0 | 3 = 0x03
// b3 = oc 1
const payload = [0x04, 0xff, 0x6e, 0x00, 0x03, 0x01, 0xff, 0xff];
const dm1 = parseDm1Payload(payload);
assert(dm1, 'payload should parse');
assert(dm1.faults.length === 1, 'one fault expected');
assert(dm1.faults[0].spn === 110, `spn expected 110 got ${dm1.faults[0].spn}`);
assert(dm1.faults[0].fmi === 3, `fmi expected 3 got ${dm1.faults[0].fmi}`);
assert(dm1.faults[0].occurrenceCount === 1, 'oc 1');
assert(dm1.lamps.amberWarning === 'on' || dm1.lamps.protect === 'off', 'lamps decoded');

const line = '18FECA00 04 FF 6E 00 03 01 FF FF';
const frame = parseElmCanLine(line);
assert(frame?.kind === 'frame', 'frame parse');
assert(isDm1Frame(frame), 'is DM1');
assert(frame.sa === 0x00, 'sa');

const empty = parseDm1Payload([0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
assert(empty.noActiveFaults, 'empty DM1');

// BAM: 2-packet DM1 with one DTC (need 6 bytes min; size 6)
const bam = new BamReassembler();
const cm = parseElmCanLine('18ECFF00 20 06 00 02 FF CA FE 00');
// PGN little-endian CA FE 00 => 0x00FECA
assert(cm?.kind === 'frame', 'cm frame');
const start = bam.handleFrame(cm);
assert(start?.kind === 'bam-start', 'bam start');
assert((start.pgn & 0xffff) === 0xfeca, 'bam pgn dm1');

const dt1 = parseElmCanLine('18EBFF00 01 04 FF 6E 00 03 01');
const p1 = bam.handleFrame(dt1);
assert(p1?.kind === 'bam-progress' || p1?.kind === 'bam-complete', 'dt1 accepted');

const dt2 = parseElmCanLine('18EBFF00 02 FF FF FF FF FF FF');
const done = bam.handleFrame(dt2);
assert(done?.kind === 'bam-complete', 'bam complete');
const multi = parseDm1Payload(done.data);
assert(multi?.faults?.[0]?.spn === 110, 'bam dtc spn');

const dtc = decodeDtcBytes(0x6e, 0x00, 0x03, 0x01);
assert(formatFault(dtc).includes('SPN 110'), 'format');

console.log('dm1-parse-test: PASS');
console.log(' sample:', formatFault(dm1.faults[0]));
