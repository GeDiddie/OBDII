/**
 * Bus / connector operating modes for one ELM327 adapter (Bluetooth serial or Wi-Fi TCP).
 *
 * Important hardware truth:
 * - The ELM reads serial AT commands and (when linked) CAN/ISO frames on its pins.
 * - Passive pin adapters only remap power/GND/CAN-H/CAN-L.
 * - "NMEA 2000 mode" does NOT convert NMEA sentences into ELM input.
 *   It sniffs 29-bit CAN (ISO 11783-style) if the adapter presents that bus,
 *   then decodes known PGNs in software.
 * - Full Mercury SmartCraft proprietary decode is not claimed; 10-pin mode
 *   sniffs CAN and classifies what is translateable (J1939-like / N2K-like / raw).
 */

export const BUS_MODES = {
  discovery: {
    id: 'discovery',
    label: 'Raw discovery',
    shortLabel: 'Discovery',
    connector: 'Any adapter path',
    description:
      'Open-bus sniff. Lists every CAN ID / PGN seen and marks what this app can translate.',
    family: 'can-sniff',
    elmProtocols: ['A', 'B', '6', '7'],
    preferFilter: false,
    monitor: true,
    pollObd: false,
    defaultProtocol: 'A',
    busHint: '250k/500k auto',
    translateTargets: ['j1939-pgn', 'nmea2000-pgn', 'raw-can'],
  },
  'j1939-9pin': {
    id: 'j1939-9pin',
    label: '9-pin J1939',
    shortLabel: '9-pin',
    connector: 'Deutsch 9-pin → 16-pin OBD',
    description:
      'Cummins / heavy-duty diagnostic bus. DM1 active faults (SPN/FMI) + common engine PGNs.',
    family: 'j1939',
    elmProtocols: ['A', 'B'],
    preferFilter: true,
    monitor: true,
    pollObd: false,
    defaultProtocol: 'A',
    busHint: 'J1939 250k (A) / 500k (B)',
    translateTargets: ['dm1', 'j1939-pgn'],
  },
  obdii: {
    id: 'obdii',
    label: 'OBD-II',
    shortLabel: 'OBD-II',
    connector: '16-pin OBD-II vehicle port',
    description:
      'Passenger/light-duty OBD-II. Polls Mode 01 live data and Mode 03 emission DTCs.',
    family: 'obdii',
    elmProtocols: ['0', '6', '7', '8', '9', 'A'],
    preferFilter: false,
    monitor: false,
    pollObd: true,
    defaultProtocol: '0',
    busHint: 'ISO 15765 / auto protocol',
    translateTargets: ['obd-pid', 'obd-dtc'],
  },
  'can-10pin': {
    id: 'can-10pin',
    label: '10-pin CAN',
    shortLabel: '10-pin',
    connector: 'SmartCraft / 10-pin → 16-pin OBD adapter',
    description:
      'Sniff CAN on the 10-pin path. Classifies J1939-like vs proprietary frames; decodes only known layouts.',
    family: 'can-sniff',
    elmProtocols: ['A', 'B'],
    preferFilter: false,
    monitor: true,
    pollObd: false,
    defaultProtocol: 'A',
    busHint: 'CAN 250k/500k (adapter-dependent)',
    translateTargets: ['j1939-pgn', 'raw-can', 'discovery'],
  },
  nmea2000: {
    id: 'nmea2000',
    label: 'NMEA 2000',
    shortLabel: 'N2K',
    connector: 'N2K backbone via CAN-capable pin adapter (not NMEA0183 UART)',
    description:
      'Decode NMEA 2000 PGNs from 29-bit CAN if the dongle is electrically on that bus. Software decode only — no NMEA→ELM gateway.',
    family: 'nmea2000',
    elmProtocols: ['A', 'B'],
    preferFilter: false,
    monitor: true,
    pollObd: false,
    defaultProtocol: 'A',
    busHint: 'NMEA 2000 / ISO 11783 CAN ~250k',
    translateTargets: ['nmea2000-pgn', 'raw-can'],
  },
};

export const DEFAULT_BUS_MODE = 'j1939-9pin';

export function listBusModes() {
  return Object.values(BUS_MODES).map((m) => ({
    id: m.id,
    label: m.label,
    shortLabel: m.shortLabel,
    connector: m.connector,
    description: m.description,
    busHint: m.busHint,
    family: m.family,
    translateTargets: m.translateTargets,
  }));
}

export function resolveBusMode(id) {
  if (id && BUS_MODES[id]) return BUS_MODES[id];
  return BUS_MODES[DEFAULT_BUS_MODE];
}

export function modeSupports(id, capability) {
  const m = resolveBusMode(id);
  return Boolean(m[capability]);
}
