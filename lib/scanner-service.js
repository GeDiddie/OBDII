/**
 * Long-running multi-mode bus scanner with auto-connect + self-healing.
 * Modes: discovery | j1939-9pin | obdii | can-10pin | nmea2000
 */

import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  DEFAULT_BAUDS,
  listPorts,
  openFirstResponsive,
  openTcpElm,
  parseTcpEndpoint,
  pickCandidatePorts,
  RESET_SETTLE_MS,
  TCP_CONNECT_TIMEOUT_MS,
  WIFI_ELM_PRESETS,
} from './elm-session.js';
import {
  BamReassembler,
  formatFault,
  formatLamps,
  isDm1Frame,
  parseDm1Payload,
  parseElmCanLine,
  PGN_DM1,
} from './dm1.js';
import { adviseFaults, connectivityAdvice } from './fault-advisor.js';
import { DEFAULT_BUS_MODE, listBusModes, resolveBusMode } from './bus-modes.js';
import { DiscoveryCatalog } from './discovery.js';
import { decodeJ1939Live, mergeLiveSignals } from './j1939-pgn.js';
import { decodeNmea2000Frame, mergeNmeaSignals } from './nmea2000.js';
import {
  dtcToFaultShape,
  OBD_PIDS,
  parseMode01Response,
  parseMode03Dtcs,
  pidCommand,
} from './obd-mode.js';

/**
 * Windows Bluetooth SPP often needs 7–12s just to open the COM port and
 * finish the first ATZ. That budget must not also pay for protocol setup.
 */
export const DEFAULT_LINK_TIMEOUT_MS = 30000;
/**
 * AT setup after a link (echo/header/protocol). Separate from the link
 * budget. The first OBD Mode 01/03 poll is not included; on Bluetooth that
 * round-trip can outlast the setup itself.
 */
export const DEFAULT_SETUP_TIMEOUT_MS = 60000;

function nowIso() {
  return new Date().toISOString();
}

function cloneState(state) {
  return JSON.parse(JSON.stringify(state));
}

export class ScannerService extends EventEmitter {
  constructor(options = {}) {
    super();
    const preferredPort =
      'preferredPort' in options ? options.preferredPort || null : process.env.OBD_PORT || null;
    const preferredTcp =
      'preferredTcp' in options ? options.preferredTcp || null : process.env.OBD_TCP || null;
    const transport = 'transport' in options ? options.transport || null : process.env.OBD_TRANSPORT || null;
    this.options = {
      preferredPort,
      bauds: options.bauds || DEFAULT_BAUDS.slice(0, 3),
      autoConnect: options.autoConnect !== false,
      healIntervalMs: options.healIntervalMs || 4000,
      stallTimeoutMs: options.stallTimeoutMs || 12000,
      portScanMs: options.portScanMs || 5000,
      linkTimeoutMs: options.linkTimeoutMs || DEFAULT_LINK_TIMEOUT_MS,
      setupTimeoutMs: options.setupTimeoutMs || DEFAULT_SETUP_TIMEOUT_MS,
      obdPollMs: options.obdPollMs || 1500,
      mode: options.mode || process.env.BUS_MODE || DEFAULT_BUS_MODE,
      preferredTcp,
      transport,
      tcpConnectTimeoutMs: options.tcpConnectTimeoutMs || TCP_CONNECT_TIMEOUT_MS,
      resetSettleMs: options.resetSettleMs ?? RESET_SETTLE_MS,
    };

    this.state = this.#emptyState();
    this.#applyModeMeta(this.options.mode);
    this._transportPref = 'serial';
    this._tcpTarget = null;
    this.#initTransportPref();

    this.session = null;
    this.bam = new BamReassembler();
    this.discovery = new DiscoveryCatalog();
    this.lineBuf = '';
    this._running = false;
    this._monitorActive = false;
    this._healTimer = null;
    this._portTimer = null;
    this._obdTimer = null;
    this._connecting = false;
    this._lastAdviceKey = '';
    this._adviseTimer = null;
    this._connectAttemptId = null;
    this._nextConnectAt = 0;
    this._connectFailStreak = 0;
    this._obdPidIndex = 0;
    this._modeSwitching = false;
  }

  #emptyState() {
    return {
      phase: 'idle',
      connected: false,
      monitoring: false,
      port: null,
      baudRate: null,
      transport: 'serial',
      tcpHost: null,
      tcpPort: null,
      wifiPresets: WIFI_ELM_PRESETS,
      identity: null,
      protocol: null,
      filterEnabled: false,
      ports: [],
      mode: DEFAULT_BUS_MODE,
      modeInfo: null,
      modes: listBusModes(),
      lamps: {
        mil: 'unknown',
        redStop: 'unknown',
        amberWarning: 'unknown',
        protect: 'unknown',
      },
      faults: [],
      advice: null,
      live: {},
      discovery: null,
      translated: [],
      stats: {
        frames: 0,
        dm1Count: 0,
        lastFrameAt: null,
        lastDm1At: null,
        reconnects: 0,
        healActions: 0,
        uniqueIds: 0,
        translatedCount: 0,
      },
      healLog: [],
      connectivity: null,
      lastError: null,
      updatedAt: nowIso(),
    };
  }

  #applyModeMeta(modeId) {
    const mode = resolveBusMode(modeId);
    this.state.mode = mode.id;
    this.state.modeInfo = {
      id: mode.id,
      label: mode.label,
      shortLabel: mode.shortLabel,
      connector: mode.connector,
      description: mode.description,
      busHint: mode.busHint,
      family: mode.family,
      translateTargets: mode.translateTargets,
      monitor: mode.monitor,
      pollObd: mode.pollObd,
    };
    this.state.modes = listBusModes();
  }

  #initTransportPref() {
    const requested = String(this.options.transport || '')
      .trim()
      .toLowerCase();
    if (requested === 'serial' || requested === 'bluetooth') {
      this._transportPref = 'serial';
      this.state.transport = 'serial';
      return;
    }

    const tcpRaw = this.options.preferredTcp;
    const wantTcp =
      requested === 'tcp' ||
      requested === 'wifi' ||
      requested === 'wifi-tcp' ||
      Boolean(tcpRaw);
    if (!wantTcp) return;

    this._transportPref = 'tcp';
    this.state.transport = 'tcp';
    if (!tcpRaw) return;
    try {
      const parsed = parseTcpEndpoint(tcpRaw);
      this._tcpTarget = { transport: 'tcp', host: parsed.host, port: parsed.port };
      this.state.tcpHost = parsed.host;
      this.state.tcpPort = parsed.port;
    } catch (err) {
      this.state.lastError = err.message;
    }
  }

  getState() {
    return cloneState(this.state);
  }

  start() {
    if (this._running) return;
    this._running = true;
    this.#setPhase('scanning');
    this.#logHeal('service-start', `Scanner started · mode ${this.state.modeInfo?.label || this.state.mode}`);
    this.#refreshPorts();
    this._portTimer = setInterval(() => this.#refreshPorts(), this.options.portScanMs);
    this._healTimer = setInterval(() => this.#healTick(), this.options.healIntervalMs);
    if (this.options.autoConnect) {
      setTimeout(() => this.connect(), 400);
    }
  }

  async stop() {
    this._running = false;
    if (this._portTimer) clearInterval(this._portTimer);
    if (this._healTimer) clearInterval(this._healTimer);
    if (this._adviseTimer) clearTimeout(this._adviseTimer);
    this.#stopObdPoll();
    await this.#teardownSession();
    this.#setPhase('idle');
    this.#emitState();
  }

  async setMode(modeId, { reconnect = true } = {}) {
    const mode = resolveBusMode(modeId);
    if (mode.id === this.state.mode && !this._modeSwitching) {
      this.#emitState();
      return this.getState();
    }

    this._modeSwitching = true;
    try {
      this.#logHeal('mode', `Switching to ${mode.label} (${mode.id})`);
      this.#stopObdPoll();
      this.discovery.reset();
      this.bam = new BamReassembler();
      this.state.live = {};
      this.state.discovery = null;
      this.state.translated = [];
      this.state.faults = [];
      this.state.advice = null;
      this.state.lamps = {
        mil: 'unknown',
        redStop: 'unknown',
        amberWarning: 'unknown',
        protect: 'unknown',
      };
      this.state.stats.frames = 0;
      this.state.stats.dm1Count = 0;
      this.state.stats.lastFrameAt = null;
      this.state.stats.lastDm1At = null;
      this.state.stats.uniqueIds = 0;
      this.state.stats.translatedCount = 0;
      this.state.stats.healActions = 0;
      this._lastAdviceKey = '';
      this._nextConnectAt = 0;
      this._connectFailStreak = 0;

      this.#applyModeMeta(mode.id);
      this.#emitState();

      if (reconnect && this._running) {
        await this.#teardownSession();
        await this.#reconnectActive({ force: true });
      }
      return this.getState();
    } finally {
      this._modeSwitching = false;
    }
  }

  async connect(target = null, { force = false } = {}) {
    if (this._connecting) return;
    const spec = this.#coerceTarget(target);
    if (!force && !spec && Date.now() < this._nextConnectAt) return;
    this._connecting = true;
    try {
      if (force || spec) this._nextConnectAt = 0;
      if (spec?.transport === 'tcp') {
        this._transportPref = 'tcp';
        this._tcpTarget = { transport: 'tcp', host: spec.host, port: spec.port };
        this.state.transport = 'tcp';
        this.state.tcpHost = spec.host;
        this.state.tcpPort = spec.port;
      } else if (spec?.transport === 'serial') {
        this._transportPref = 'serial';
        this.state.transport = 'serial';
        if (spec.path) this.options.preferredPort = spec.path;
      }
      await this.#connectInternal(spec);
    } finally {
      this._connecting = false;
    }
  }

  #coerceTarget(target) {
    if (target == null || target === '') return null;
    if (typeof target === 'string') {
      const path = target.trim();
      return path ? { transport: 'serial', path } : null;
    }
    if (typeof target !== 'object') return null;
    if (target.transport === 'tcp' || target.transport === 'wifi' || target.host) {
      const parsed = parseTcpEndpoint({
        host: target.host,
        port: target.port ?? target.tcpPort,
      });
      return { transport: 'tcp', host: parsed.host, port: parsed.port, path: parsed.target };
    }
    if (target.transport === 'serial' || target.transport === 'bluetooth' || 'path' in target) {
      const path = target.path || (typeof target.port === 'string' ? target.port : null);
      return { transport: 'serial', path: path ? String(path) : null };
    }
    return null;
  }

  async #reconnectActive({ force = true } = {}) {
    if (this._transportPref === 'tcp' && this._tcpTarget) {
      return this.connect(this._tcpTarget, { force });
    }
    const path = this.state.transport !== 'tcp' ? this.state.port : null;
    return this.connect(path || this.options.preferredPort || null, { force });
  }

  async disconnect() {
    this._connectAttemptId = null;
    this._nextConnectAt = Date.now() + 60_000;
    this.#stopObdPoll();
    await this.#teardownSession();
    this.state.connected = false;
    this.state.monitoring = false;
    this.#setPhase('idle');
    this.#logHeal('disconnect', 'Disconnected by request');
    this.#emitState();
  }

  async #connectInternal(spec = null) {
    if (this._transportPref === 'tcp') {
      const target = spec?.transport === 'tcp' ? spec : this._tcpTarget;
      if (!target?.host) {
        this.#failConnectivity(
          'tcp-unreachable',
          'No Wi-Fi ELM327 address selected. Choose a preset or enter host and port (usually 192.168.0.10:35000).'
        );
        return;
      }
      await this.#connectTcp(target);
      return;
    }
    const preferredPath = spec?.transport === 'serial' ? spec.path : null;
    await this.#connectSerial(preferredPath);
  }

  async #connectTcp(target) {
    this.#setPhase('connecting');
    this.state.lastError = null;
    this.state.transport = 'tcp';
    this.state.tcpHost = target.host;
    this.state.tcpPort = target.port;
    this.#stopObdPoll();

    try {
      const ports = await listPorts();
      this.state.ports = ports.map((p) => ({
        path: p.path,
        friendlyName: p.friendlyName || p.manufacturer || '',
        pnpId: p.pnpId || '',
      }));
    } catch (err) {
      this.#logHeal('port-scan-error', err.message);
    }

    const label = `${target.host}:${target.port}`;
    this.state.port = label;
    this.state.baudRate = null;
    const mode = resolveBusMode(this.state.mode);
    const attemptId = `${Date.now()}-tcp-${label}`;
    this._connectAttemptId = attemptId;
    this.#logHeal('try-port', `Trying Wi-Fi ${label} (${mode.shortLabel})...`);
    this.#emitState();

    try {
      await this.#teardownSession();
      const linked = await this.#openAndStart(
        { transport: 'tcp', host: target.host, port: target.port },
        attemptId,
        mode
      );
      if (this._connectAttemptId !== attemptId) {
        try {
          await linked.session.close();
        } catch {
          // ignore
        }
        return;
      }
      if (!linked.session?.port || linked.session.port.destroyed) {
        throw new Error(`Wi-Fi ELM327 connection to ${label} closed`);
      }
      this.session = linked.session;
      this.state.port = label;
      this.state.baudRate = null;
      this.state.identity = linked.identity;
      this.state.connected = true;
      this.state.protocol = linked.protocol;
      this.state.filterEnabled = linked.filterEnabled;
      this.state.transport = 'tcp';
      this.state.tcpHost = target.host;
      this.state.tcpPort = target.port;
      this.state.stats.reconnects += 1;
      this.state.connectivity = null;
      this._connectFailStreak = 0;
      this._nextConnectAt = 0;
      this.#setPhase('monitoring');
      this.#emitState();
    } catch (err) {
      this.#logHeal('connect-fail', `${label}: ${err.message}`);
      this._connectAttemptId = null;
      await this.#teardownSession();
      this.state.transport = 'tcp';
      this.state.port = label;
      this.#noteTcpFailure(err.message || 'connect failed');
    }
  }

  #noteTcpFailure(msg) {
    this._connectFailStreak += 1;
    const backoffMs = Math.min(30000, 2000 * 2 ** Math.min(this._connectFailStreak - 1, 4));
    this._nextConnectAt = Date.now() + backoffMs;
    this.#logHeal('backoff', `Next auto-connect in ${Math.round(backoffMs / 1000)}s`);

    if (/rejected ATSP|protocol/i.test(msg)) {
      this.#failConnectivity('no-j1939', msg);
    } else if (
      /No ELM|Timeout waiting|ATI|ATZ|Timed out linking|Timed out setting up/i.test(msg) &&
      !/Timed out connecting|refused|unreachable|ENOTFOUND|ECONN/i.test(msg)
    ) {
      this.#failConnectivity('tcp-no-elm', msg);
    } else {
      this.#failConnectivity('tcp-unreachable', msg);
    }
  }

  async #connectSerial(forcePort = null) {
    this.#setPhase('connecting');
    this.state.lastError = null;
    this.state.transport = 'serial';
    this.#stopObdPoll();
    // Drop a live Wi-Fi session before scanning COM ports. The no-ports and
    // port-enumeration-error returns below never enter the open loop.
    await this.#teardownSession();

    let ports = [];
    try {
      ports = await listPorts();
    } catch (err) {
      this.#logHeal('port-scan-error', err.message);
      this.#failConnectivity('no-ports', err.message || 'No serial ports available');
      return;
    }
    this.state.ports = ports.map((p) => ({
      path: p.path,
      friendlyName: p.friendlyName || p.manufacturer || '',
      pnpId: p.pnpId || '',
    }));
    this.#emitState();

    if (!ports.length) {
      this.#failConnectivity('no-ports', 'No serial ports available');
      return;
    }

    const preferred = forcePort || this.options.preferredPort;
    const ordered = this.#orderPorts(ports, preferred);
    const mode = resolveBusMode(this.state.mode);

    let lastErr = null;
    for (const candidate of ordered) {
      const path = candidate.path;
      const attemptId = `${Date.now()}-${path}`;
      this._connectAttemptId = attemptId;
      this.#logHeal('try-port', `Trying ${path} (${mode.shortLabel})...`);
      this.#emitState();
      try {
        await this.#teardownSession();
        const linked = await this.#openAndStart(path, attemptId, mode);
        if (this._connectAttemptId !== attemptId) {
          try {
            await linked.session.close();
          } catch {
            // ignore
          }
          continue;
        }
        this.session = linked.session;
        this.state.port = path;
        this.state.baudRate = linked.baudRate;
        this.state.identity = linked.identity;
        this.state.connected = true;
        this.state.protocol = linked.protocol;
        this.state.filterEnabled = linked.filterEnabled;
        this.state.stats.reconnects += 1;
        this.state.connectivity = null;
        this._connectFailStreak = 0;
        this._nextConnectAt = 0;
        this.#setPhase('monitoring');
        this.#emitState();
        return;
      } catch (err) {
        lastErr = err;
        this.#logHeal('connect-fail', `${path}: ${err.message}`);
        this._connectAttemptId = null;
        await this.#teardownSession();
      }
    }

    const msg = lastErr?.message || 'connect failed';
    this._connectFailStreak += 1;
    const backoffMs = Math.min(30000, 2000 * 2 ** Math.min(this._connectFailStreak - 1, 4));
    this._nextConnectAt = Date.now() + backoffMs;
    this.#logHeal('backoff', `Next auto-connect in ${Math.round(backoffMs / 1000)}s`);

    if (/access denied|cannot open|opening|not currently available|file not found|enoent/i.test(msg)) {
      this.#failConnectivity('open-failed', msg);
    } else if (/No ELM|Timeout waiting|ATI|ATZ|Timed out on|Timed out linking|Timed out setting up/i.test(msg)) {
      this.#failConnectivity('no-elm', msg);
    } else if (/rejected ATSP|protocol/i.test(msg)) {
      this.#failConnectivity('no-j1939', msg);
    } else {
      this.#failConnectivity('open-failed', msg);
    }
  }

  #orderPorts(ports, preferred) {
    const ranked = pickCandidatePorts(ports);
    const isLocalPlaceholder = (p) =>
      /localmfg&0000|000000000000|incoming/i.test(
        `${p.friendlyName || ''} ${p.manufacturer || ''} ${p.pnpId || ''}`
      );

    const primary = ranked.filter((p) => !isLocalPlaceholder(p));
    const fallback = ranked.filter((p) => isLocalPlaceholder(p));
    let ordered = primary.length ? primary : fallback;

    if (preferred) {
      const pref = ordered.find((p) => p.path.toUpperCase() === String(preferred).toUpperCase());
      ordered = [
        pref || { path: preferred },
        ...ordered.filter((p) => p.path.toUpperCase() !== String(preferred).toUpperCase()),
      ];
    }
    return ordered;
  }

  async #withTimeout(promise, ms, message) {
    let timer;
    // Keep a handler on the work promise so a timeout cannot leave a later
    // rejection unhandled.
    const guarded = promise.then(
      (value) => ({ ok: true, value }),
      (err) => ({ ok: false, err })
    );
    try {
      const result = await Promise.race([
        guarded,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(message)), ms);
        }),
      ]);
      if (!result.ok) throw result.err;
      return result.value;
    } finally {
      clearTimeout(timer);
    }
  }

  async #openAndStart(path, attemptId, mode) {
    const tcpTarget = path && typeof path === 'object' ? path : null;
    const label = tcpTarget ? `${tcpTarget.host}:${tcpTarget.port}` : path;
    const opened = await this.#withTimeout(
      tcpTarget
        ? openTcpElm(tcpTarget.host, tcpTarget.port, {
            connectTimeoutMs: this.options.tcpConnectTimeoutMs,
            resetSettleMs: this.options.resetSettleMs,
          })
        : openFirstResponsive(path, this.options.bauds),
      this.options.linkTimeoutMs,
      `Timed out linking ${label} after ${this.options.linkTimeoutMs}ms`
    );
    const { session, identity, baudRate } = opened;
    const stillCurrent = () => this._connectAttemptId === attemptId;

    if (!stillCurrent()) {
      try {
        await session.close();
      } catch {
        // ignore
      }
      throw new Error(`Stale connect attempt on ${label}`);
    }

    if (session.port) {
      session.port.on('close', () => {
        if (!this._running || this.session !== session) return;
        const why =
          session.transport === 'tcp'
            ? 'Wi-Fi connection closed unexpectedly'
            : 'Serial port closed unexpectedly';
        this.#logHeal('port-close', why);
        this.#stopObdPoll();
        this.state.connected = false;
        this.state.monitoring = false;
        this._monitorActive = false;
        this.session = null;
        this.#setPhase('healing');
        this.#emitState();
      });
      session.port.on('error', (err) => {
        if (this.session === session) this.#logHeal('port-error', err.message);
      });
    }

    this.session = session;
    const rateLabel = tcpTarget || baudRate == null ? 'TCP' : String(baudRate);
    this.#logHeal('elm-link', `Linked ${identity} @ ${rateLabel} on ${label}`);

    // identifyElm already issued ATZ when the banner came back. A second reset
    // here burns the Bluetooth round-trip that used to trip the old 14s cap.
    const linkAlreadyReset = String(opened.resetResponse?.cmd || '').toUpperCase() === 'ATZ';

    const protocols = mode.elmProtocols || ['A', 'B'];
    let lastErr = null;
    let skipReset = linkAlreadyReset;

    const bringUp = async () => {
      for (const protocol of protocols) {
        if (!stillCurrent()) throw new Error(`Stale connect attempt on ${label}`);
        const reset = !skipReset;
        skipReset = false;
        try {
          const filter = Boolean(mode.preferFilter);
          await this.#initProtocol(protocol, filter, mode, { reset });
          if (!stillCurrent()) throw new Error(`Stale connect attempt on ${label}`);

          if (mode.monitor) {
            await this.#startMonitor();
          } else if (!mode.pollObd) {
            throw new Error(`Mode ${mode.id} has no start strategy`);
          }

          if (tcpTarget && (!session.port || session.port.destroyed)) {
            throw new Error(`Wi-Fi ELM327 connection to ${label} closed`);
          }

          return {
            session,
            identity,
            baudRate,
            protocol: this.state.protocol,
            filterEnabled: this.state.filterEnabled,
            startPolling: Boolean(mode.pollObd),
          };
        } catch (err) {
          lastErr = err;
          if (/Stale connect/.test(err.message)) throw err;
          this.#logHeal('protocol-fail', `Protocol ${protocol} failed: ${err.message}`);
          this.#stopObdPoll();
          try {
            if (this._monitorActive) {
              await session.stopMonitor();
              this._monitorActive = false;
            }
          } catch {
            // ignore
          }
        }
      }

      try {
        await session.close();
      } catch {
        // ignore
      }
      if (this.session === session) this.session = null;
      throw lastErr || new Error(`Unable to start mode ${mode.id}`);
    };

    const started = await this.#withTimeout(
      bringUp(),
      this.options.setupTimeoutMs,
      `Timed out setting up ${label} after ${this.options.setupTimeoutMs}ms`
    );
    if (started.startPolling) {
      await this.#startObdPolling();
    }
    return started;
  }

  async #initProtocol(protocol, filterEnabled, mode = resolveBusMode(this.state.mode), { reset = true } = {}) {
    const session = this.session;
    if (!session) throw new Error('No session');

    if (reset) {
      try {
        await session.sendCommand('ATZ', { timeoutMs: 4000, settleMs: this.options.resetSettleMs });
      } catch {
        // continue
      }
    }

    const setup = ['ATE0', 'ATL0', 'ATS0', 'ATH1', 'ATAL'];
    for (const cmd of setup) {
      const res = await session.sendCommand(cmd, { timeoutMs: 2500 });
      if (res.unknown && !res.ok) {
        throw new Error(`${cmd} rejected: ${res.text}`);
      }
    }

    if (mode.family === 'obdii') {
      try {
        await session.sendCommand('ATCAF1', { timeoutMs: 1500 });
      } catch {
        // optional
      }
      try {
        await session.sendCommand('ATH0', { timeoutMs: 1500 });
      } catch {
        // optional
      }
    } else {
      try {
        await session.sendCommand('ATCAF0', { timeoutMs: 1500 });
      } catch {
        // optional
      }
    }

    const sp = await session.sendCommand(`ATSP${protocol}`, { timeoutMs: 3500 });
    if (sp.unknown && !sp.ok) {
      const sp2 = await session.sendCommand(`ATSP ${protocol}`, { timeoutMs: 3500 });
      if (sp2.unknown && !sp2.ok) {
        throw new Error(`Dongle rejected ATSP ${protocol}`);
      }
    }

    if (mode.family === 'obdii') {
      try {
        await session.sendCommand('0100', { timeoutMs: 6000 });
      } catch {
        // may still work for some PIDs
      }
    }

    this.state.protocol = protocol;
    this.state.filterEnabled = filterEnabled;

    if (filterEnabled && mode.family === 'j1939') {
      const candidates = ['ATCRA 00FECA', 'AT CRA 00FECA', 'ATCRA18FECA00'];
      let ok = false;
      for (const cmd of candidates) {
        try {
          const res = await session.sendCommand(cmd, { timeoutMs: 2000 });
          if (res.ok || !res.unknown) {
            ok = true;
            break;
          }
        } catch {
          // try next
        }
      }
      if (!ok) {
        this.#logHeal('filter-skip', 'CRA filter not accepted; monitoring unfiltered');
        this.state.filterEnabled = false;
      }
    } else {
      try {
        await session.sendCommand('ATAR', { timeoutMs: 1500 });
      } catch {
        // ignore
      }
      this.state.filterEnabled = false;
    }

    this.#logHeal(
      'protocol',
      `${mode.shortLabel}: ATSP ${protocol} · filter=${this.state.filterEnabled} · ${mode.busHint}`
    );
    this.#emitState();
  }

  async #startMonitor() {
    if (!this.session) throw new Error('No session');
    if (this._monitorActive) {
      await this.session.stopMonitor();
      this._monitorActive = false;
    }

    this.bam = new BamReassembler();
    this.lineBuf = '';
    this._monitorActive = true;
    this.state.monitoring = true;

    await this.session.startMonitor('AT MA', (chunk) => this.#onMonitorChunk(chunk));
    this.#logHeal('monitor', `AT MA monitor started (${this.state.mode})`);
    this.#setPhase('monitoring');
    this.#emitState();
  }

  #stopObdPoll() {
    if (this._obdTimer) {
      clearInterval(this._obdTimer);
      this._obdTimer = null;
    }
  }

  async #startObdPolling() {
    if (!this.session) throw new Error('No session');
    this.#stopObdPoll();
    this.state.monitoring = true;
    this._monitorActive = false;
    this.#logHeal('obd-poll', 'OBD-II Mode 01/03 polling started');
    this.#setPhase('monitoring');
    this.#emitState();

    await this.#obdPollOnce({ ignoreConnected: true });
    this._obdTimer = setInterval(() => {
      this.#obdPollOnce().catch((err) => this.#logHeal('obd-poll-error', err.message));
    }, this.options.obdPollMs);
  }

  async #obdPollOnce({ ignoreConnected = false } = {}) {
    // The first poll runs before connect() marks the link up. Later polls
    // wait until the session is still the active one.
    if (!this.session) return;
    if (!ignoreConnected && !this.state.connected) return;
    if (this.state.mode !== 'obdii') return;

    const pidInfo = OBD_PIDS[this._obdPidIndex % OBD_PIDS.length];
    this._obdPidIndex += 1;
    const cmd = pidCommand(0x01, pidInfo.pid);

    try {
      const res = await this.session.sendCommand(cmd, { timeoutMs: 2500 });
      this.state.stats.frames += 1;
      this.state.stats.lastFrameAt = nowIso();
      const decoded = parseMode01Response(pidInfo.pid, res.text);
      if (decoded) {
        this.state.live = {
          ...this.state.live,
          [decoded.key]: {
            value: decoded.value,
            unit: decoded.unit,
            name: pidInfo.name,
            at: nowIso(),
            source: 'obd-mode01',
          },
        };
        this.state.stats.translatedCount = Object.keys(this.state.live).length;
        this.#pushTranslated({
          kind: 'obd-pid',
          label: pidInfo.name,
          value: decoded.value,
          unit: decoded.unit,
        });
      }
    } catch (err) {
      this.#logHeal('obd-pid-fail', `${cmd}: ${err.message}`);
    }

    if (this._obdPidIndex % 8 === 0) {
      try {
        const res = await this.session.sendCommand('03', { timeoutMs: 4000 });
        const dtcs = parseMode03Dtcs(res.text);
        if (dtcs.length) {
          this.state.faults = dtcs.map(dtcToFaultShape);
          this.state.lamps = {
            ...this.state.lamps,
            mil: 'on',
          };
          this.#scheduleAdvice();
        } else if (!this.state.faults.length) {
          this.state.faults = [];
        }
      } catch {
        // ignore
      }
    }

    this.#emitState();
  }

  #onMonitorChunk(text) {
    this.lineBuf += text;
    const parts = this.lineBuf.split(/\r|\n/);
    this.lineBuf = parts.pop() || '';
    const mode = resolveBusMode(this.state.mode);

    for (const part of parts) {
      const line = part.trim();
      if (!line || line === '>') continue;

      const parsedLine = parseElmCanLine(line);
      if (!parsedLine) continue;

      if (parsedLine.kind === 'status') {
        if (/CAN ERROR|UNABLE|BUS/i.test(parsedLine.text)) {
          this.#logHeal('bus-status', parsedLine.text);
        }
        continue;
      }

      if (parsedLine.kind === 'frame') {
        this.state.stats.frames += 1;
        this.state.stats.lastFrameAt = nowIso();
        this.#handleCanFrame(parsedLine, mode);
        continue;
      }

      if (parsedLine.kind === 'data' && !this.state.filterEnabled && parsedLine.data?.length >= 6) {
        if (mode.family === 'j1939' || mode.id === 'discovery') {
          const dm1 = parseDm1Payload(parsedLine.data);
          if (dm1 && !dm1.noActiveFaults) this.#applyDm1(dm1, null, 'data-only');
        }
      }
    }

    if (this.state.stats.frames % 12 === 0) {
      if (mode.id === 'discovery' || mode.id === 'can-10pin') {
        this.state.discovery = this.discovery.snapshot();
        this.state.stats.uniqueIds = this.state.discovery.totalUniqueIds;
      }
      this.#emitState();
    }
  }

  #handleCanFrame(frame, mode) {
    if (mode.id === 'discovery' || mode.id === 'can-10pin' || mode.id === 'nmea2000') {
      this.discovery.observeFrame(frame);
      this.state.discovery = this.discovery.snapshot();
      this.state.stats.uniqueIds = this.state.discovery.totalUniqueIds;
    }

    if (mode.family === 'j1939' || mode.id === 'discovery' || mode.id === 'can-10pin') {
      if (isDm1Frame(frame)) {
        const dm1 = parseDm1Payload(frame.data);
        if (dm1) this.#applyDm1(dm1, frame.sa, 'single-frame');
      }

      const bamEvent = this.bam.handleFrame(frame);
      if (bamEvent?.kind === 'bam-complete') {
        const isDm1 =
          (bamEvent.pgn & 0xffff) === PGN_DM1 || (bamEvent.pgn & 0xffffff) === PGN_DM1;
        if (isDm1) {
          const dm1 = parseDm1Payload(bamEvent.data);
          if (dm1) this.#applyDm1(dm1, bamEvent.sa, 'BAM');
        }
      }

      const live = decodeJ1939Live(frame);
      if (live) {
        this.state.live = mergeLiveSignals(this.state.live, live);
        this.state.stats.translatedCount = Object.keys(this.state.live).filter((k) => !k.startsWith('_')).length;
        for (const [k, v] of Object.entries(live.signals)) {
          this.#pushTranslated({ kind: 'j1939-pgn', label: k, value: v, pgn: live.pgn });
        }
      }
    }

    if (mode.id === 'nmea2000' || mode.id === 'discovery') {
      const n2k = decodeNmea2000Frame(frame);
      if (n2k && (n2k.known || Object.keys(n2k.signals || {}).length)) {
        this.state.live = mergeNmeaSignals(this.state.live, n2k);
        this.state.stats.translatedCount = Object.keys(this.state.live).filter((k) => !k.startsWith('_')).length;
        for (const [k, v] of Object.entries(n2k.signals || {})) {
          this.#pushTranslated({
            kind: 'nmea2000-pgn',
            label: `${n2k.name}: ${k}`,
            value: v,
            pgn: n2k.pgn,
          });
        }
      }
    }
  }

  #pushTranslated(item) {
    const entry = { ...item, at: nowIso() };
    this.state.translated = [entry, ...this.state.translated].slice(0, 40);
  }

  #applyDm1(dm1, sa, via) {
    this.state.stats.dm1Count += 1;
    this.state.stats.lastDm1At = nowIso();
    this.state.lamps = dm1.lamps;
    this.state.faults = dm1.faults.map((f) => ({
      spn: f.spn,
      fmi: f.fmi,
      occurrenceCount: f.occurrenceCount,
      spnText: f.spnText,
      fmiText: f.fmiText,
      sa,
      via,
      label: formatFault(f),
      source: 'j1939-dm1',
    }));
    this.state.connectivity = null;
    this.#pushTranslated({
      kind: 'dm1',
      label: dm1.noActiveFaults ? 'DM1 clear' : `${dm1.faults.length} active DTC(s)`,
      value: dm1.faults.length,
    });
    this.#emitState();
    this.emit('dm1', {
      lamps: dm1.lamps,
      faults: this.state.faults,
      lampsText: formatLamps(dm1.lamps),
      at: nowIso(),
    });
    this.#scheduleAdvice();
  }

  #scheduleAdvice() {
    if (this._adviseTimer) clearTimeout(this._adviseTimer);
    this._adviseTimer = setTimeout(() => this.#refreshAdvice(), 250);
  }

  async #refreshAdvice() {
    const key = JSON.stringify({
      mode: this.state.mode,
      lamps: this.state.lamps,
      faults: this.state.faults.map((f) => [f.spn, f.fmi, f.occurrenceCount, f.code]),
    });
    if (key === this._lastAdviceKey && this.state.advice) return;
    this._lastAdviceKey = key;

    try {
      if (this.state.mode === 'obdii' && this.state.faults.some((f) => f.code)) {
        const items = this.state.faults.map((f) => ({
          spn: f.spn,
          fmi: f.fmi,
          code: f.code,
          component: f.code || f.spnText,
          severity: 'medium',
          severityLabel: 'Medium',
          summary: f.summary || f.label,
          likelyCauses: [
            'Confirm freeze-frame / pending vs confirmed DTC with a second scan',
            'Inspect related connectors and grounds',
            'Check technical service bulletins for this code',
          ],
          steps: [
            `Research OEM procedure for ${f.code}`,
            'Inspect wiring/connectors for the indicated system',
            'Clear only after root cause repair, then re-scan',
          ],
          source: 'obd-local',
          aiEnriched: false,
        }));
        const advice = {
          generatedAt: nowIso(),
          overall: {
            severity: 'medium',
            headline: `${items.length} OBD-II code(s)`,
            summary: items.map((i) => i.component).join(', '),
            steps: ['Address powertrain codes before chassis/body when drivability is affected.'],
          },
          items,
          llmEnabled: Boolean(process.env.OPENAI_API_KEY),
        };
        this.state.advice = advice;
        this.#emitState();
        this.emit('advice', advice);
        return;
      }

      const advice = await adviseFaults({
        faults: this.state.faults.filter((f) => f.spn != null),
        lamps: this.state.lamps,
        engine: 'Cummins QSC marine',
      });
      this.state.advice = advice;
      this.#emitState();
      this.emit('advice', advice);
    } catch (err) {
      this.#logHeal('advice-error', err.message);
    }
  }

  async #healTick() {
    if (!this._running || this._connecting || this._modeSwitching) return;

    if (!this.state.connected || !this.session) {
      this.#setPhase(this.state.phase === 'error' ? 'healing' : 'scanning');
      await this.connect();
      return;
    }

    const mode = resolveBusMode(this.state.mode);
    const t = Date.now();
    const lastFrameMs = this.state.stats.lastFrameAt
      ? t - Date.parse(this.state.stats.lastFrameAt)
      : Infinity;

    if (mode.pollObd) {
      if (lastFrameMs > this.options.stallTimeoutMs * 1.5) {
        this.state.stats.healActions += 1;
        this.#logHeal('stall', 'OBD poll stalled — reconnect');
        await this.#reconnectActive({ force: true });
      }
      return;
    }

    if (this._monitorActive && lastFrameMs > this.options.stallTimeoutMs) {
      this.state.stats.healActions += 1;
      this.#setPhase('healing');
      this.#logHeal('stall', `No frames for ${Math.round(lastFrameMs / 1000)}s — self-heal`);

      const step = this.state.stats.healActions % 4;
      const protocols = mode.elmProtocols || ['A', 'B'];
      const curIdx = Math.max(0, protocols.indexOf(this.state.protocol));
      const nextProto = protocols[(curIdx + 1) % protocols.length];

      try {
        if (step === 1 && this.state.filterEnabled) {
          this.#logHeal('heal', 'Disabling CRA filter and restarting monitor');
          await this.session.stopMonitor();
          this._monitorActive = false;
          await this.#initProtocol(this.state.protocol || mode.defaultProtocol, false, mode);
          await this.#startMonitor();
        } else if (step === 2) {
          this.#logHeal('heal', `Switching protocol to ${nextProto}`);
          await this.session.stopMonitor();
          this._monitorActive = false;
          await this.#initProtocol(nextProto, false, mode);
          await this.#startMonitor();
          this.state.connectivity = { issue: 'no-bus', ...connectivityAdvice('no-bus') };
        } else if (step === 3) {
          this.#logHeal('heal', 'Full reconnect');
          await this.#reconnectActive({ force: true });
        } else {
          this.#logHeal('heal', 'Reset monitor (AT MA restart)');
          await this.session.stopMonitor();
          this._monitorActive = false;
          await sleep(300);
          await this.#startMonitor();
          this.state.connectivity = { issue: 'stalled', ...connectivityAdvice('stalled') };
        }
      } catch (err) {
        this.#logHeal('heal-fail', err.message);
        if (this._transportPref === 'tcp') await this.#reconnectActive({ force: true });
        else await this.connect(null, { force: true });
      }
      this.#emitState();
      return;
    }

    if (
      mode.family === 'j1939' &&
      this._monitorActive &&
      this.state.stats.frames > 40 &&
      this.state.stats.dm1Count === 0 &&
      lastFrameMs < 3000 &&
      this.state.filterEnabled
    ) {
      this.state.stats.healActions += 1;
      this.#logHeal('heal', 'Frames present without DM1 — disabling filter');
      try {
        await this.session.stopMonitor();
        this._monitorActive = false;
        await this.#initProtocol(this.state.protocol || 'A', false, mode);
        await this.#startMonitor();
        this.state.connectivity = { issue: 'no-dm1', ...connectivityAdvice('no-dm1') };
        this.#emitState();
      } catch (err) {
        this.#logHeal('heal-fail', err.message);
      }
    }

    if (
      this._monitorActive &&
      this.state.stats.frames === 0 &&
      lastFrameMs === Infinity &&
      this.state.stats.healActions === 0 &&
      !this.state.connectivity
    ) {
      this.state.connectivity = { issue: 'no-bus', ...connectivityAdvice('no-bus') };
      this.#emitState();
    }
  }

  async #refreshPorts() {
    try {
      const ports = await listPorts();
      this.state.ports = ports.map((p) => ({
        path: p.path,
        friendlyName: p.friendlyName || p.manufacturer || '',
        pnpId: p.pnpId || '',
      }));
      this.state.updatedAt = nowIso();
      this.emit('ports', this.state.ports);
      if (!this.state.connected) this.#emitState();
    } catch (err) {
      this.#logHeal('port-scan-error', err.message);
    }
  }

  async #teardownSession() {
    this._monitorActive = false;
    this.state.monitoring = false;
    this.#stopObdPoll();
    const session = this.session;
    // Drop the scanner reference before close so an intentional socket
    // 'close' is not treated as an unexpected disconnect.
    this.session = null;
    if (session) {
      try {
        await session.stopMonitor();
      } catch {
        // ignore
      }
      try {
        await session.sendCommand('ATZ', { timeoutMs: 2000, settleMs: 100 });
      } catch {
        // ignore
      }
      try {
        await session.close();
      } catch {
        // ignore
      }
    }
    this.state.connected = false;
  }

  #failConnectivity(issue, detail) {
    this.state.connected = false;
    this.state.monitoring = false;
    this.state.lastError = detail;
    this.state.connectivity = { issue, detail, ...connectivityAdvice(issue) };
    this.#setPhase('error');
    this.#logHeal('error', `${issue}: ${detail}`);
    this.#emitState();
  }

  #setPhase(phase) {
    this.state.phase = phase;
    this.state.updatedAt = nowIso();
  }

  #logHeal(type, message) {
    const entry = { at: nowIso(), type, message };
    this.state.healLog = [entry, ...this.state.healLog].slice(0, 80);
    this.emit('log', entry);
  }

  #emitState() {
    this.state.updatedAt = nowIso();
    this.emit('state', this.getState());
  }
}
