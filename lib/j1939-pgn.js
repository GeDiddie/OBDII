/**
 * Common J1939 PGN descriptions + light live-data decode (beyond DM1).
 */

const PGN_INFO = {
  0xf004: { name: 'EEC1 — Electronic Engine Controller 1', translateAs: 'j1939-pgn' },
  0xf003: { name: 'EEC2 — Electronic Engine Controller 2', translateAs: 'j1939-pgn' },
  0xfef1: { name: 'CCVS — Cruise Control / Vehicle Speed', translateAs: 'j1939-pgn' },
  0xfeee: { name: 'ET1 — Engine Temperature 1', translateAs: 'j1939-pgn' },
  0xfeef: { name: 'EFL/P1 — Engine Fluid Level/Pressure 1', translateAs: 'j1939-pgn' },
  0xfefc: { name: 'DD — Dash Display', translateAs: 'j1939-pgn' },
  0xfee5: { name: 'HOURS — Engine Hours', translateAs: 'j1939-pgn' },
  0xfeca: { name: 'DM1 — Active Diagnostic Trouble Codes', translateAs: 'dm1' },
  0xfecb: { name: 'DM2 — Previously Active DTCs', translateAs: 'j1939-pgn' },
  0xeb00: { name: 'TP.DT — Transport Protocol Data', translateAs: 'j1939-pgn' },
  0xec00: { name: 'TP.CM — Transport Protocol Management', translateAs: 'j1939-pgn' },
  0xfea4: { name: 'VD — Vehicle Distance', translateAs: 'j1939-pgn' },
  0xfef2: { name: 'LFE — Fuel Economy', translateAs: 'j1939-pgn' },
};

export function describeJ1939Pgn(fullPgn) {
  if (fullPgn == null) return null;
  const pgn18 = fullPgn & 0x3ffff;
  const pgn = fullPgn & 0xffff;
  // Prefer exact 18-bit then low-16 table hits only (avoid claiming N2K PGNs).
  const info = PGN_INFO[pgn] || PGN_INFO[pgn18];
  if (info) return { pgn: pgn18 > 0xffff ? pgn18 : pgn, ...info };
  // Proprietary PDU2 band — j1939-shaped but not auto-translated
  if (pgn >= 0xff00 && pgn <= 0xffff && pgn18 <= 0xffff) {
    return { pgn, name: `Proprietary J1939 PGN ${pgn}`, translateAs: 'raw-can' };
  }
  return null;
}

/**
 * Decode a few high-value live signals into a flat map.
 */
export function decodeJ1939Live(frame) {
  if (!frame?.data || frame.kind !== 'frame') return null;
  const pgn = (frame.fullPgn ?? frame.pgn ?? 0) & 0xffff;
  const d = frame.data;
  const out = { pgn, sa: frame.sa, signals: {} };

  if (pgn === 0xf004 && d.length >= 5) {
    // EEC1: bytes 4-3 engine speed (LE) * 0.125 rpm
    const raw = d[3] | (d[4] << 8);
    if (raw !== 0xffff) out.signals.engineRpm = Number((raw * 0.125).toFixed(1));
    if (d[2] !== 0xff) out.signals.acceleratorPedalPct = Number((d[2] * 0.4).toFixed(1));
  } else if (pgn === 0xf003 && d.length >= 3) {
    if (d[0] !== 0xff) out.signals.acceleratorPedalPct = Number((d[0] * 0.4).toFixed(1));
    if (d[1] !== 0xff) out.signals.loadPct = Number((d[1] * 0.4).toFixed(1));
  } else if (pgn === 0xfef1 && d.length >= 3) {
    const raw = d[1] | (d[2] << 8);
    if (raw !== 0xffff) out.signals.wheelSpeedKph = Number((raw / 256).toFixed(2));
  } else if (pgn === 0xfeee && d.length >= 1) {
    if (d[0] !== 0xff) out.signals.coolantTempC = d[0] - 40;
    if (d.length > 1 && d[1] !== 0xff) out.signals.fuelTempC = d[1] - 40;
    if (d.length > 2 && d[2] !== 0xff) {
      const raw = d[2] | ((d[3] ?? 0xff) << 8);
      if (raw !== 0xffff) out.signals.oilTempC = Number((raw * 0.03125 - 273).toFixed(1));
    }
  } else if (pgn === 0xfeef && d.length >= 4) {
    if (d[0] !== 0xff) out.signals.fuelDeliveryPressureKpa = d[0] * 4;
    if (d[3] !== 0xff) out.signals.oilPressureKpa = d[3] * 4;
  } else if (pgn === 0xfee5 && d.length >= 4) {
    const raw = d[0] | (d[1] << 8) | (d[2] << 16) | (d[3] << 24);
    if (raw !== 0xffffffff) out.signals.engineHours = Number((raw * 0.05).toFixed(2));
  } else {
    return null;
  }

  if (!Object.keys(out.signals).length) return null;
  return out;
}

export function mergeLiveSignals(target, decoded) {
  if (!decoded?.signals) return target;
  const next = { ...target };
  for (const [k, v] of Object.entries(decoded.signals)) {
    next[k] = { value: v, at: new Date().toISOString(), pgn: decoded.pgn, sa: decoded.sa };
  }
  return next;
}
