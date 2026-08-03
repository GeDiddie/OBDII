/**
 * Raw CAN discovery catalog: unique IDs, inferred PGN family, translateability.
 */

import { parseCanId } from './dm1.js';
import { describeJ1939Pgn } from './j1939-pgn.js';
import { describeNmea2000Pgn } from './nmea2000.js';

const MAX_IDS = 80;

export class DiscoveryCatalog {
  constructor() {
    this.ids = new Map();
    this.totalFrames = 0;
    this.startedAt = null;
  }

  reset() {
    this.ids.clear();
    this.totalFrames = 0;
    this.startedAt = null;
  }

  observeFrame(frame) {
    if (!frame || frame.kind !== 'frame' || frame.id == null) return null;
    if (!this.startedAt) this.startedAt = new Date().toISOString();
    this.totalFrames += 1;

    const key = frame.id >>> 0;
    const now = Date.now();
    let entry = this.ids.get(key);
    if (!entry) {
      const meta = classifyCanFrame(frame);
      entry = {
        id: key,
        idHex: key.toString(16).toUpperCase().padStart(8, '0'),
        count: 0,
        firstAt: now,
        lastAt: now,
        lastDataHex: '',
        sa: frame.sa ?? meta.sa,
        pgn: frame.fullPgn ?? frame.pgn ?? meta.pgn,
        pgnHex: null,
        family: meta.family,
        label: meta.label,
        translateable: meta.translateable,
        translateAs: meta.translateAs,
        priority: frame.priority ?? meta.priority,
      };
      entry.pgnHex =
        entry.pgn != null ? Number(entry.pgn).toString(16).toUpperCase().padStart(4, '0') : null;
      this.ids.set(key, entry);
    }

    entry.count += 1;
    entry.lastAt = now;
    entry.lastDataHex = (frame.data || [])
      .slice(0, 8)
      .map((b) => b.toString(16).toUpperCase().padStart(2, '0'))
      .join(' ');
    if (frame.sa != null) entry.sa = frame.sa;
    return entry;
  }

  snapshot(limit = 40) {
    const list = [...this.ids.values()].sort((a, b) => b.count - a.count || a.id - b.id);
    const translateable = list.filter((e) => e.translateable);
    const families = {};
    for (const e of list) {
      families[e.family] = (families[e.family] || 0) + 1;
    }
    return {
      totalUniqueIds: list.length,
      totalFrames: this.totalFrames,
      startedAt: this.startedAt,
      families,
      translateableCount: translateable.length,
      ids: list.slice(0, limit).map((e) => ({
        ...e,
        rateHz:
          e.lastAt > e.firstAt ? Number((e.count / ((e.lastAt - e.firstAt) / 1000)).toFixed(2)) : e.count,
      })),
      options: buildTranslateOptions(list),
    };
  }
}

export function classifyCanFrame(frame) {
  const id = frame.id >>> 0;
  const parsed = frame.fullPgn != null ? frame : parseCanId(id);
  const fullPgn = parsed.fullPgn ?? parsed.pgn ?? 0;
  // Prefer ISO11783/N2K 18-bit PGN from CAN ID when available
  let pgn18 = fullPgn & 0x3ffff;
  try {
    const fromId = id > 0x7ff ? ((id >> 8) & 0x3ffff) : null;
    // Recompute with PDU1 dest clear via nmea helper path in describe callers
    if (fromId != null) {
      const pf = (id >> 16) & 0xff;
      const ps = (id >> 8) & 0xff;
      const dp = (id >> 24) & 0x1;
      pgn18 = pf < 240 ? (dp << 16) | (pf << 8) : (dp << 16) | (pf << 8) | ps;
    }
  } catch {
    // keep fullPgn-derived
  }

  // NMEA 2000 known PGNs first (overlap with J1939-style ID layout)
  const n2k = describeNmea2000Pgn(pgn18);
  if (n2k) {
    return {
      family: 'nmea2000',
      label: n2k.name,
      translateable: true,
      translateAs: 'nmea2000-pgn',
      pgn: pgn18,
      sa: parsed.sa ?? (id & 0xff),
      priority: parsed.priority,
    };
  }

  const j1939 = describeJ1939Pgn(fullPgn) || describeJ1939Pgn(pgn18);
  if (j1939) {
    return {
      family: 'j1939',
      label: j1939.name,
      translateable: j1939.translateAs !== 'raw-can',
      translateAs: j1939.translateAs || 'j1939-pgn',
      pgn: fullPgn || pgn18,
      sa: parsed.sa,
      priority: parsed.priority,
    };
  }

  // Heuristic: PDU2 proprietary / unknown extended CAN
  if (id > 0x7ff) {
    return {
      family: 'proprietary-can',
      label: 'Unknown extended CAN',
      translateable: false,
      translateAs: 'raw-can',
      pgn: fullPgn,
      sa: parsed.sa,
      priority: parsed.priority,
    };
  }

  return {
    family: 'std-can',
    label: 'Standard 11-bit CAN',
    translateable: false,
    translateAs: 'raw-can',
    pgn: null,
    sa: id & 0x7ff,
    priority: null,
  };
}

function buildTranslateOptions(list) {
  const opts = [];
  const hasJ1939 = list.some((e) => e.family === 'j1939');
  const hasN2k = list.some((e) => e.family === 'nmea2000');
  const hasProp = list.some((e) => e.family === 'proprietary-can' || e.family === 'std-can');

  if (hasJ1939) {
    opts.push({
      modeId: 'j1939-9pin',
      label: 'Switch to 9-pin J1939',
      reason: 'J1939 PGNs detected (including possible DM1 / engine data)',
    });
  }
  if (hasN2k) {
    opts.push({
      modeId: 'nmea2000',
      label: 'Switch to NMEA 2000 decode',
      reason: 'NMEA 2000-style PGNs detected on the wire',
    });
  }
  if (hasProp && !hasJ1939) {
    opts.push({
      modeId: 'can-10pin',
      label: 'Stay on 10-pin / raw CAN',
      reason: 'Traffic looks proprietary — catalog IDs; limited decode',
    });
  }
  if (!list.length) {
    opts.push({
      modeId: 'discovery',
      label: 'Keep discovering',
      reason: 'No frames yet — check adapter power, ignition, and protocol speed',
    });
  }
  return opts;
}
