/**
 * Standard OBD-II Mode 01 / Mode 03 helpers for ELM327 polling.
 */

export const OBD_PIDS = [
  { pid: 0x0c, name: 'Engine RPM', unit: 'rpm' },
  { pid: 0x0d, name: 'Vehicle speed', unit: 'kph' },
  { pid: 0x05, name: 'Coolant temperature', unit: '°C' },
  { pid: 0x0f, name: 'Intake air temperature', unit: '°C' },
  { pid: 0x11, name: 'Throttle position', unit: '%' },
  { pid: 0x04, name: 'Engine load', unit: '%' },
  { pid: 0x0b, name: 'Manifold absolute pressure', unit: 'kPa' },
  { pid: 0x10, name: 'MAF air flow', unit: 'g/s' },
  { pid: 0x2f, name: 'Fuel level', unit: '%' },
  { pid: 0x46, name: 'Ambient air temperature', unit: '°C' },
];

export function pidCommand(mode, pid) {
  return `${mode.toString(16).toUpperCase().padStart(2, '0')}${pid
    .toString(16)
    .toUpperCase()
    .padStart(2, '0')}`;
}

/**
 * Parse ELM response lines for a Mode 01 PID request.
 * Accepts forms like: 41 0C 1A F8
 */
export function parseMode01Response(pid, responseText) {
  const hex = String(responseText || '')
    .toUpperCase()
    .replace(/[^0-9A-F]/g, '');
  // Find 41 <pid>
  const needle = `41${pid.toString(16).toUpperCase().padStart(2, '0')}`;
  const idx = hex.indexOf(needle);
  if (idx < 0) return null;
  const dataHex = hex.slice(idx + 4);
  const bytes = [];
  for (let i = 0; i + 1 < dataHex.length && bytes.length < 4; i += 2) {
    bytes.push(parseInt(dataHex.slice(i, i + 2), 16));
  }
  if (!bytes.length) return null;
  return decodePid(pid, bytes);
}

export function decodePid(pid, bytes) {
  const A = bytes[0] ?? 0;
  const B = bytes[1] ?? 0;
  switch (pid) {
    case 0x04:
      return { key: 'engineLoadPct', value: Number(((A * 100) / 255).toFixed(1)), unit: '%' };
    case 0x05:
      return { key: 'coolantTempC', value: A - 40, unit: '°C' };
    case 0x0b:
      return { key: 'mapKpa', value: A, unit: 'kPa' };
    case 0x0c:
      return { key: 'engineRpm', value: Number((((A * 256 + B) / 4)).toFixed(1)), unit: 'rpm' };
    case 0x0d:
      return { key: 'speedKph', value: A, unit: 'kph' };
    case 0x0f:
      return { key: 'iatC', value: A - 40, unit: '°C' };
    case 0x10:
      return { key: 'mafGps', value: Number((((A * 256 + B) / 100)).toFixed(2)), unit: 'g/s' };
    case 0x11:
      return { key: 'throttlePct', value: Number(((A * 100) / 255).toFixed(1)), unit: '%' };
    case 0x2f:
      return { key: 'fuelLevelPct', value: Number(((A * 100) / 255).toFixed(1)), unit: '%' };
    case 0x46:
      return { key: 'ambientTempC', value: A - 40, unit: '°C' };
    default:
      return {
        key: `pid_${pid.toString(16)}`,
        value: bytes.map((b) => b.toString(16).padStart(2, '0')).join(' '),
        unit: 'raw',
      };
  }
}

/**
 * Parse Mode 03 DTCs from ELM text.
 */
export function parseMode03Dtcs(responseText) {
  const hex = String(responseText || '')
    .toUpperCase()
    .replace(/NO DATA/g, '')
    .replace(/[^0-9A-F]/g, '');
  // Find 43 ...
  // SAE J1979 Mode 03: 43 followed by DTC pairs (no count byte).
  // Example: "43 01 33 00 00" → P0133
  const idx = hex.indexOf('43');
  if (idx < 0) return [];
  const body = hex.slice(idx + 2);
  if (body.length < 4) return [];

  const found = [];
  for (let i = 0; i + 3 < body.length; i += 4) {
    const a = parseInt(body.slice(i, i + 2), 16);
    const b = parseInt(body.slice(i + 2, i + 4), 16);
    if (a === 0 && b === 0) continue;
    const dtc = decodeDtc(a, b);
    if (dtc) found.push(dtc);
  }
  return found;
}

export function decodeDtc(a, b) {
  if (a === 0 && b === 0) return null;
  const type = ['P', 'C', 'B', 'U'][(a & 0xc0) >> 6];
  const n1 = (a & 0x30) >> 4;
  const n2 = a & 0x0f;
  const n3 = (b & 0xf0) >> 4;
  const n4 = b & 0x0f;
  const code = `${type}${n1}${n2.toString(16).toUpperCase()}${n3.toString(16).toUpperCase()}${n4
    .toString(16)
    .toUpperCase()}`;
  return {
    code,
    label: code,
    summary: `OBD-II stored/active emission DTC ${code}`,
    system: type === 'P' ? 'Powertrain' : type === 'C' ? 'Chassis' : type === 'B' ? 'Body' : 'Network',
  };
}

export function dtcToFaultShape(dtc) {
  return {
    spn: null,
    fmi: null,
    occurrenceCount: null,
    code: dtc.code,
    spnText: dtc.system,
    fmiText: dtc.code,
    label: `${dtc.code} (${dtc.system})`,
    source: 'obd-mode03',
  };
}
