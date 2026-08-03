/**
 * J1939 DM1 (PGN 65226 / 0xFECA) parsing helpers.
 *
 * Single-frame layout (8 data bytes):
 *  0: lamp status
 *  1: flash status / reserved
 *  2-4: SPN + FMI packed
 *  5: occurrence count (+ SPN conversion method bit)
 *  6-7: often 0xFF padding when only one DTC
 */

export const PGN_DM1 = 0xfeca;
export const PGN_TP_CM = 0xec00;
export const PGN_TP_DT = 0xeb00;

const FMI_TEXT = {
  0: 'Data valid but above normal operational range',
  1: 'Data valid but below normal operational range',
  2: 'Data erratic, intermittent, or incorrect',
  3: 'Voltage above normal / shorted high',
  4: 'Voltage below normal / shorted low',
  5: 'Current below normal / open circuit',
  6: 'Current above normal / grounded circuit',
  7: 'Mechanical system not responding properly',
  8: 'Abnormal frequency, pulse width, or period',
  9: 'Abnormal update rate',
  10: 'Abnormal rate of change',
  11: 'Root cause not known / failure mode not identifiable',
  12: 'Bad intelligent device or component',
  13: 'Out of calibration',
  14: 'Special instructions',
  15: 'Data valid but above normal (least severe)',
  16: 'Data valid but above normal (moderately severe)',
  17: 'Data valid but below normal (least severe)',
  18: 'Data valid but below normal (moderately severe)',
  19: 'Received network data in error',
  20: 'Data drifted high',
  21: 'Data drifted low',
  31: 'Condition exists',
};

// Small common SPN cheat-sheet (not Cummins-complete).
const SPN_TEXT = {
  91: 'Accelerator pedal position',
  94: 'Fuel delivery pressure',
  97: 'Water in fuel indicator',
  100: 'Engine oil pressure',
  102: 'Boost pressure',
  105: 'Intake manifold temperature',
  110: 'Engine coolant temperature',
  111: 'Coolant level',
  157: 'Injector metering rail pressure',
  164: 'Injection control pressure',
  174: 'Fuel temperature',
  175: 'Engine oil temperature',
  190: 'Engine speed',
  611: 'System diagnostic code #1',
  627: 'Power supply',
  629: 'Controller #1',
  636: 'Engine position sensor',
  637: 'Timing reference sensor',
  639: 'J1939 network #1',
  651: 'Injector cylinder #1',
  652: 'Injector cylinder #2',
  653: 'Injector cylinder #3',
  654: 'Injector cylinder #4',
  655: 'Injector cylinder #5',
  656: 'Injector cylinder #6',
  723: 'Engine speed sensor #2',
  975: 'Fan speed',
  1077: 'Fuel injection pump control valve',
  1347: 'Fuel pump pressurizing assembly #1',
  1569: 'Engine protection torque derate',
  2791: 'EGR valve control',
  3226: 'Aftertreatment 1 outlet NOx',
  3242: 'Aftertreatment 1 DPF intake temperature',
  3246: 'Aftertreatment 1 DPF outlet temperature',
  3251: 'Aftertreatment 1 DPF differential pressure',
  4331: 'Aftertreatment 1 SCR dosing reagent absolute pressure',
  4334: 'Aftertreatment 1 SCR dosing reagent temperature',
  5246: 'Aftertreatment SCR operator inducement severity',
};

export function fmiDescription(fmi) {
  return FMI_TEXT[fmi] || `FMI ${fmi}`;
}

export function spnDescription(spn) {
  return SPN_TEXT[spn] || null;
}

export function decodeLamps(lampByte) {
  // J1939 DM1 lamp status nibble pairs:
  // bits 7-6 MIL, 5-4 Red Stop, 3-2 Amber Warning, 1-0 Protect
  // 00 off, 01 on, 10 reserved, 11 unavailable
  const decode2 = (v) => {
    switch (v & 0x03) {
      case 0:
        return 'off';
      case 1:
        return 'on';
      case 2:
        return 'reserved';
      default:
        return 'unavailable';
    }
  };

  return {
    mil: decode2(lampByte >> 6),
    redStop: decode2(lampByte >> 4),
    amberWarning: decode2(lampByte >> 2),
    protect: decode2(lampByte),
    raw: lampByte,
  };
}

/**
 * Decode one 4-byte DTC slot from DM1.
 * bytes: [spnLo, spnMid, spnHiFmi, oc]
 */
export function decodeDtcBytes(b0, b1, b2, b3) {
  const spn = ((b2 & 0xe0) << 11) | (b1 << 8) | b0;
  const fmi = b2 & 0x1f;
  const occurrenceCount = b3 & 0x7f;
  const spnConversionMethod = (b3 >> 7) & 0x01;

  const empty = spn === 0 || spn === 0x7ffff; // 524287
  return {
    spn,
    fmi,
    occurrenceCount,
    spnConversionMethod,
    empty,
    fmiText: fmiDescription(fmi),
    spnText: spnDescription(spn),
  };
}

export function parseDm1Payload(dataBytes) {
  if (!dataBytes || dataBytes.length < 6) {
    return null;
  }

  const lamps = decodeLamps(dataBytes[0]);
  const flash = dataBytes[1];
  const faults = [];

  // DTC slots start at byte 2, 4 bytes each.
  for (let i = 2; i + 3 < dataBytes.length; i += 4) {
    const dtc = decodeDtcBytes(dataBytes[i], dataBytes[i + 1], dataBytes[i + 2], dataBytes[i + 3]);
    if (!dtc.empty) faults.push(dtc);
  }

  return {
    lamps,
    flash,
    faults,
    noActiveFaults: faults.length === 0,
  };
}

/**
 * Extract hex bytes from an ELM monitor line.
 */
export function extractHexBytes(line) {
  const clean = normalizeHexLine(line);
  if (!clean) return [];
  const pairs = clean.match(/[0-9A-F]{2}/g);
  return pairs ? pairs.map((h) => parseInt(h, 16)) : [];
}

function normalizeHexLine(line) {
  return String(line)
    .toUpperCase()
    .replace(/[^0-9A-F]/g, '');
}

/**
 * Parse a 29-bit CAN ID into J1939 fields.
 */
export function parseCanId(id) {
  const pf = (id >> 16) & 0xff;
  const ps = (id >> 8) & 0xff;
  const sa = id & 0xff;
  const priority = (id >> 26) & 0x7;
  const dp = (id >> 24) & 0x1;
  let fullPgn;
  if (pf < 240) {
    // PDU1: PGN is DP|PF|00 (destination in PS)
    fullPgn = (dp << 16) | (pf << 8);
  } else {
    // PDU2: PGN is DP|PF|PS
    fullPgn = (dp << 16) | (pf << 8) | ps;
  }
  return {
    id,
    priority,
    pf,
    ps,
    sa,
    pgn: fullPgn & 0xffff,
    fullPgn,
  };
}

/**
 * Try to interpret one ELM line as a CAN frame with header.
 */
export function parseElmCanLine(line) {
  const raw = String(line).trim();
  if (!raw) return null;
  if (/SEARCHING|UNABLE|NO DATA|CAN ERROR|STOPPED|BUFFER|BUS/i.test(raw)) {
    return { kind: 'status', text: raw };
  }
  if (raw === '>' || raw === 'OK' || raw === '?') {
    return { kind: 'status', text: raw };
  }

  // 18FECA00 DD DD ...
  let m = raw.toUpperCase().match(/^([0-9A-F]{8})\s+((?:[0-9A-F]{2}\s*)+)$/);
  if (m) {
    const id = parseInt(m[1], 16);
    const data = extractHexBytes(m[2]);
    return { kind: 'frame', id, ...parseCanId(id), data, raw };
  }

  // 18 FE CA 00 DD DD ...
  m = raw
    .toUpperCase()
    .match(/^((?:[0-9A-F]{2}\s+){3}[0-9A-F]{2})\s+((?:[0-9A-F]{2}\s*)+)$/);
  if (m) {
    const idBytes = extractHexBytes(m[1]);
    if (idBytes.length === 4) {
      const id = (idBytes[0] << 24) | (idBytes[1] << 16) | (idBytes[2] << 8) | idBytes[3];
      const data = extractHexBytes(m[2]);
      return { kind: 'frame', id, ...parseCanId(id), data, raw };
    }
  }

  // Compact: 18FECA00 + data bytes concatenated
  const hex = normalizeHexLine(raw);
  if (hex.length >= 10 && hex.length % 2 === 0) {
    if (hex.includes('FECA') || hex.includes('EB00') || hex.includes('EC00')) {
      const idHex = hex.slice(0, 8);
      const dataHex = hex.slice(8);
      if (/^[0-1][0-9A-F]{7}$/.test(idHex) && dataHex.length >= 2) {
        const id = parseInt(idHex, 16);
        const data = extractHexBytes(dataHex);
        return { kind: 'frame', id, ...parseCanId(id), data, raw };
      }
    }
  }

  // Fallback: pure data dump
  if (hex.length >= 12 && hex.length % 2 === 0) {
    return { kind: 'data', data: extractHexBytes(hex), raw };
  }

  return { kind: 'unknown', raw };
}

export function isDm1Frame(frame) {
  if (!frame || frame.kind !== 'frame') return false;
  return (frame.pgn & 0xffff) === 0xfeca || ((frame.id >> 8) & 0xffff) === 0xfeca;
}

export function isTpCmFrame(frame) {
  if (!frame || frame.kind !== 'frame') return false;
  return frame.pf === 0xec;
}

export function isTpDtFrame(frame) {
  if (!frame || frame.kind !== 'frame') return false;
  return frame.pf === 0xeb;
}

/**
 * BAM reassembly helper for multi-packet DM1.
 * TP.CM BAM control: byte0=0x20, then total size, packets, reserved, PGN (3 bytes LE)
 */
export class BamReassembler {
  constructor() {
    this.sessions = new Map(); // key sa
  }

  handleFrame(frame) {
    if (isTpCmFrame(frame)) {
      return this.#handleCm(frame);
    }
    if (isTpDtFrame(frame)) {
      return this.#handleDt(frame);
    }
    return null;
  }

  #handleCm(frame) {
    const d = frame.data || [];
    if (d.length < 8) return null;
    const ctrl = d[0];
    if (ctrl !== 0x20) return null; // BAM only

    const totalSize = d[1] | (d[2] << 8);
    const totalPackets = d[3];
    const pgn = d[5] | (d[6] << 8) | (d[7] << 16);
    const key = frame.sa;

    this.sessions.set(key, {
      sa: frame.sa,
      pgn,
      totalSize,
      totalPackets,
      packets: new Map(),
      startedAt: Date.now(),
    });
    return { kind: 'bam-start', sa: frame.sa, pgn, totalSize, totalPackets };
  }

  #handleDt(frame) {
    const d = frame.data || [];
    if (d.length < 2) return null;
    const seq = d[0];
    const key = frame.sa;
    const session = this.sessions.get(key);
    if (!session) return null;

    session.packets.set(seq, d.slice(1));
    if (session.packets.size < session.totalPackets) {
      return { kind: 'bam-progress', sa: key, got: session.packets.size, total: session.totalPackets };
    }

    const bytes = [];
    for (let i = 1; i <= session.totalPackets; i += 1) {
      const part = session.packets.get(i);
      if (!part) return null;
      bytes.push(...part);
    }
    const payload = bytes.slice(0, session.totalSize);
    this.sessions.delete(key);

    return {
      kind: 'bam-complete',
      sa: key,
      pgn: session.pgn,
      data: payload,
    };
  }
}

export function formatFault(dtc) {
  const name = dtc.spnText ? ` (${dtc.spnText})` : '';
  return `SPN ${dtc.spn}${name} | FMI ${dtc.fmi} (${dtc.fmiText}) | Occurrences ${dtc.occurrenceCount}`;
}

export function formatLamps(lamps) {
  return `MIL=${lamps.mil}, RedStop=${lamps.redStop}, Amber=${lamps.amberWarning}, Protect=${lamps.protect}`;
}
