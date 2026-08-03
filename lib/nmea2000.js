/**
 * NMEA 2000 helpers for ELM327 CAN sniff path.
 *
 * Reality check:
 * - NMEA 2000 is CAN-based (ISO 11783 / J1939-style 29-bit IDs) at ~250 kbit/s.
 * - A Bluetooth ELM327 does not speak NMEA 0183 sentences and is not a certified N2K gateway.
 * - If a pin adapter places the dongle on the N2K CAN pair, we can sniff frames and
 *   decode a small set of common PGNs in software ("translate" for the UI).
 * - Fast-packet multi-frame assembly is simplified; single-frame PGNs are preferred.
 */

const N2K_PGN_INFO = {
  126992: { name: 'System Time' },
  127245: { name: 'Rudder' },
  127250: { name: 'Vessel Heading' },
  127251: { name: 'Rate of Turn' },
  127257: { name: 'Attitude' },
  127488: { name: 'Engine Parameters, Rapid Update' },
  127489: { name: 'Engine Parameters, Dynamic' },
  127493: { name: 'Transmission Parameters, Dynamic' },
  127497: { name: 'Trip Parameters, Engine' },
  127501: { name: 'Binary Switch Bank Status' },
  127505: { name: 'Fluid Level' },
  127508: { name: 'Battery Status' },
  128259: { name: 'Speed, Water Referenced' },
  128267: { name: 'Water Depth' },
  129025: { name: 'Position, Rapid Update' },
  129026: { name: 'COG & SOG, Rapid Update' },
  129029: { name: 'GNSS Position Data' },
  130306: { name: 'Wind Data' },
  130310: { name: 'Environmental Parameters' },
  130311: { name: 'Environmental Parameters' },
  130312: { name: 'Temperature' },
  130316: { name: 'Temperature, Extended Range' },
};

export function describeNmea2000Pgn(pgn) {
  const info = N2K_PGN_INFO[pgn];
  if (!info) return null;
  return { pgn, name: info.name };
}

/**
 * Extract 18-bit NMEA 2000 / ISO11783 PGN from a 29-bit CAN ID.
 * Layout matches J1939 PDU: DP|PF|PS with PDU1 PS dest cleared for PGN.
 */
export function nmeaPgnFromCanId(id) {
  const pf = (id >> 16) & 0xff;
  const ps = (id >> 8) & 0xff;
  const dp = (id >> 24) & 0x1;
  if (pf < 240) return (dp << 16) | (pf << 8);
  return (dp << 16) | (pf << 8) | ps;
}

function le16(d, i) {
  return d[i] | (d[i + 1] << 8);
}

function le32(d, i) {
  return (d[i] | (d[i + 1] << 8) | (d[i + 2] << 16) | (d[i + 3] << 24)) >>> 0;
}

/**
 * Decode selected single-frame N2K PGNs into UI signals.
 */
export function decodeNmea2000Frame(frame) {
  if (!frame || frame.kind !== 'frame' || frame.id == null) return null;
  const pgn = nmeaPgnFromCanId(frame.id);
  const d = frame.data || [];
  const info = describeNmea2000Pgn(pgn);
  const base = {
    pgn,
    name: info?.name || `N2K PGN ${pgn}`,
    sa: frame.sa ?? (frame.id & 0xff),
    known: Boolean(info),
    signals: {},
  };

  try {
    if (pgn === 127488 && d.length >= 8) {
      // Engine rapid: engine instance, RPM*0.25, boost*100 Pa, tilt
      const inst = d[0];
      const rpmRaw = le16(d, 1);
      if (rpmRaw !== 0xffff) base.signals.engineRpm = Number((rpmRaw * 0.25).toFixed(1));
      const boost = le16(d, 3);
      // boost is 100 Pa/bit → kPa
      if (boost !== 0xffff) base.signals.boostKpa = Number(((boost * 100) / 1000).toFixed(1));
      if (d[5] !== 0x7f) base.signals.tiltTrimPct = d[5] - 0; // rough
      base.signals.engineInstance = inst;
    } else if (pgn === 127489 && d.length >= 8) {
      // Dynamic: oil press, oil temp, coolant temp, alternator, fuel rate, hours...
      // Fast packet often — if single frame partial:
      const oilP = le16(d, 0);
      if (oilP !== 0xffff) base.signals.oilPressureKpa = Number((oilP * 0.1).toFixed(1));
      const oilT = le16(d, 2);
      if (oilT !== 0xffff) base.signals.oilTempC = Number((oilT * 0.01 - 273.15).toFixed(1));
      const cool = le16(d, 4);
      if (cool !== 0xffff) base.signals.coolantTempC = Number((cool * 0.01 - 273.15).toFixed(1));
    } else if (pgn === 127250 && d.length >= 6) {
      const heading = le16(d, 1);
      if (heading !== 0xffff) base.signals.headingDeg = Number(((heading * 0.0001 * 180) / Math.PI).toFixed(1));
    } else if (pgn === 128267 && d.length >= 6) {
      const depth = le32(d, 1);
      if (depth !== 0xffffffff) base.signals.waterDepthM = Number((depth * 0.01).toFixed(2));
    } else if (pgn === 128259 && d.length >= 6) {
      const spd = le16(d, 1);
      if (spd !== 0xffff) base.signals.waterSpeedKts = Number((spd * 0.01 * 1.94384).toFixed(2));
    } else if (pgn === 129025 && d.length >= 8) {
      const lat = (d[0] | (d[1] << 8) | (d[2] << 16) | (d[3] << 24)) | 0;
      const lon = (d[4] | (d[5] << 8) | (d[6] << 16) | (d[7] << 24)) | 0;
      base.signals.lat = Number((lat * 1e-7).toFixed(7));
      base.signals.lon = Number((lon * 1e-7).toFixed(7));
    } else if (pgn === 129026 && d.length >= 8) {
      const cog = le16(d, 2);
      const sog = le16(d, 4);
      if (cog !== 0xffff) base.signals.cogDeg = Number(((cog * 0.0001 * 180) / Math.PI).toFixed(1));
      if (sog !== 0xffff) base.signals.sogKts = Number((sog * 0.01 * 1.94384).toFixed(2));
    } else if (pgn === 130306 && d.length >= 6) {
      const speed = le16(d, 1);
      const angle = le16(d, 3);
      if (speed !== 0xffff) base.signals.windSpeedKts = Number((speed * 0.01 * 1.94384).toFixed(2));
      if (angle !== 0xffff) base.signals.windAngleDeg = Number(((angle * 0.0001 * 180) / Math.PI).toFixed(1));
    } else if (pgn === 127508 && d.length >= 6) {
      const v = le16(d, 1);
      const a = le16(d, 3);
      if (v !== 0xffff) base.signals.batteryVoltage = Number((v * 0.01).toFixed(2));
      if (a !== 0xffff) base.signals.batteryCurrentA = Number((a * 0.1).toFixed(1));
    } else if (!info) {
      return null;
    }
  } catch {
    return { ...base, decodeError: true };
  }

  return base;
}

export function mergeNmeaSignals(target, decoded) {
  if (!decoded) return target;
  const next = { ...target };
  next._meta = {
    lastPgn: decoded.pgn,
    lastName: decoded.name,
    known: decoded.known,
    at: new Date().toISOString(),
  };
  for (const [k, v] of Object.entries(decoded.signals || {})) {
    next[k] = { value: v, at: new Date().toISOString(), pgn: decoded.pgn, name: decoded.name };
  }
  return next;
}
