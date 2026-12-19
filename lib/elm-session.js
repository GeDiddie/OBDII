import net from 'node:net';
import { SerialPort } from 'serialport';
import { setTimeout as sleep } from 'node:timers/promises';

export const DEFAULT_BAUDS = [38400, 115200, 9600, 57600, 230400];
export const OPEN_TIMEOUT_MS = 4000;
export const COMMAND_TIMEOUT_MS = 2500;
export const RESET_SETTLE_MS = 1500;
export const TCP_CONNECT_TIMEOUT_MS = 5000;
export const DEFAULT_WIFI_HOST = '192.168.0.10';
export const DEFAULT_WIFI_PORT = 35000;

/** Common Wi-Fi ELM327 clones. Most listen on 35000; some use telnet port 23. */
export const WIFI_ELM_PRESETS = [
  {
    id: 'elm-wifi-35000',
    label: '192.168.0.10:35000',
    host: DEFAULT_WIFI_HOST,
    port: 35000,
    note: 'Most Wi-Fi ELM327 clones',
  },
  {
    id: 'elm-wifi-23',
    label: '192.168.0.10:23',
    host: DEFAULT_WIFI_HOST,
    port: 23,
    note: 'Some adapters use port 23',
  },
];

export function normalizeLine(line) {
  return String(line)
    .replace(/\u0000/g, '')
    .replace(/\r/g, '')
    .replace(/\n/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function formatResponse(cmd, raw) {
  const lines = raw
    .split(/[\r\n]+/)
    .map(normalizeLine)
    .filter((line) => line && line !== '>');

  const filtered = lines.filter((line) => line.toUpperCase() !== String(cmd).toUpperCase());
  const text = filtered.join(' | ');
  return {
    cmd,
    raw,
    lines: filtered,
    text: text || '(empty)',
    ok: filtered.some((l) => /\bOK\b/i.test(l)),
    unknown: filtered.some((l) => l === '?' || l.includes('?')),
  };
}

export function formatTcpTarget(host, port) {
  return `${host}:${port}`;
}

/**
 * Parse a Wi-Fi ELM327 endpoint.
 * Accepts "192.168.0.10:35000", "host", or { host, port | tcpPort }.
 * Missing port defaults to 35000.
 */
export function parseTcpEndpoint(input, { defaultPort = DEFAULT_WIFI_PORT } = {}) {
  let host;
  let port;
  if (input && typeof input === 'object') {
    host = input.host ?? input.hostname;
    port = input.tcpPort ?? input.port;
  } else {
    const raw = String(input ?? '').trim();
    if (!raw) {
      throw new Error(
        'Missing Wi-Fi ELM327 address. Use host:port, for example 192.168.0.10:35000.'
      );
    }
    const bracket = raw.match(/^\[([^\]]+)\](?::(\d+))?$/);
    if (bracket) {
      host = bracket[1];
      port = bracket[2];
    } else {
      const idx = raw.lastIndexOf(':');
      if (idx > 0 && /^\d+$/.test(raw.slice(idx + 1))) {
        host = raw.slice(0, idx);
        port = raw.slice(idx + 1);
      } else {
        host = raw;
      }
    }
  }

  host = String(host ?? '').trim();
  if (!host) {
    throw new Error('Missing Wi-Fi ELM327 host. Example: 192.168.0.10');
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(host)) {
    throw new Error('Enter the adapter host and port, not a URL. Example: 192.168.0.10 port 35000.');
  }
  if (host.length > 253 || /[\s/\\]/.test(host)) {
    throw new Error(`Invalid Wi-Fi ELM327 host: ${host}`);
  }

  const portNum = port == null || port === '' ? defaultPort : Number(port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error(`Invalid Wi-Fi ELM327 TCP port: ${port}`);
  }
  return { host, port: portNum, target: formatTcpTarget(host, portNum) };
}

export function describeTcpError(err, host, port) {
  if (err?.wifiElm) return err;
  const code = err?.code || '';
  const where = formatTcpTarget(host, port);
  const join =
    `Join the dongle's Wi-Fi network first (often named OBDII, WiFi_OBD, V-LINK, or WIFI ELM327), ` +
    `then connect to ${where}. Most adapters use 192.168.0.10 port 35000; some use port 23.`;

  let message;
  if (code === 'ETIMEDOUT' || /timed out/i.test(err?.message || '')) {
    message = `Timed out connecting to Wi-Fi ELM327 at ${where}. ${join}`;
  } else if (code === 'ECONNREFUSED') {
    message = `Wi-Fi ELM327 at ${where} refused the connection. ${join}`;
  } else if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'EHOSTDOWN') {
    message = `Wi-Fi ELM327 at ${where} is unreachable. ${join}`;
  } else if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    message = `Could not resolve Wi-Fi ELM327 host "${host}". ${join}`;
  } else if (code === 'ECONNRESET') {
    message = `Wi-Fi ELM327 at ${where} closed the connection. Reconnect after confirming the adapter is powered and this PC is on its Wi-Fi.`;
  } else {
    const base = err?.message || 'TCP connection failed';
    message = `Wi-Fi ELM327 ${where}: ${base}. ${join}`;
  }

  const wrapped = new Error(message);
  wrapped.code = code || err?.code;
  wrapped.wifiElm = true;
  if (err) wrapped.cause = err;
  return wrapped;
}

/**
 * Normalize a connect request from the web API, WebSocket, or CLI.
 * Returns null when the caller wants the current auto/sticky transport.
 * `{ port: "COM4" }` stays a serial connect.
 */
export function resolveConnectRequest(body = {}) {
  if (!body || typeof body !== 'object') return null;
  const transport = String(body.transport || body.link || '')
    .trim()
    .toLowerCase();
  const tcpRaw = body.tcp || body.tcpTarget;
  const explicitTarget = typeof body.target === 'string' ? body.target : null;
  const wantsTcp =
    transport === 'tcp' ||
    transport === 'wifi' ||
    transport === 'wifi-tcp' ||
    Boolean(tcpRaw) ||
    Boolean(explicitTarget) ||
    (body.host != null && body.host !== '' && transport !== 'serial' && transport !== 'bluetooth');

  if (wantsTcp && transport !== 'serial' && transport !== 'bluetooth') {
    const parsed = parseTcpEndpoint(
      tcpRaw ||
        explicitTarget || {
          host: body.host,
          port: body.tcpPort ?? body.port,
        }
    );
    return { transport: 'tcp', host: parsed.host, port: parsed.port, path: parsed.target };
  }

  if (
    transport === 'serial' ||
    transport === 'bluetooth' ||
    typeof body.port === 'string' ||
    typeof body.path === 'string'
  ) {
    const path = body.path || (typeof body.port === 'string' ? body.port : null);
    return { transport: 'serial', path: path ? String(path) : null };
  }
  return null;
}

/** Accept a COM path string (existing callers) or a transport spec object. */
export function coerceConnectSpec(target) {
  if (target == null || target === '') return null;
  if (typeof target === 'string') {
    const path = target.trim();
    if (!path) return null;
    return { transport: 'serial', path };
  }
  if (typeof target !== 'object') return null;
  return resolveConnectRequest(target);
}

export async function listPorts() {
  return SerialPort.list();
}

export function printPorts(ports) {
  if (!ports.length) {
    console.log('No serial ports found.');
    console.log('Pair the Bluetooth OBD dongle first, then check Device Manager for a COM port.');
    return;
  }

  console.log('Available serial ports:\n');
  for (const p of ports) {
    const bits = [
      p.path,
      p.friendlyName || p.manufacturer || 'Unknown device',
      p.pnpId ? `pnp=${p.pnpId}` : null,
    ].filter(Boolean);
    console.log(`  - ${bits.join(' | ')}`);
  }
  console.log('');
}

export function pickCandidatePorts(ports) {
  const scored = ports.map((p) => {
    const blob = `${p.path} ${p.friendlyName || ''} ${p.manufacturer || ''} ${p.pnpId || ''}`.toLowerCase();
    let score = 0;
    if (/obd|elm|bluetooth|standard serial over bluetooth|outgoing|spp|biesse|vgate|obdlink|konnwei|hikeren/.test(blob)) {
      score += 10;
    }
    // Prefer ports that look like a real remote device (VID/PID present).
    if (/vid_|&vid|vid&/i.test(blob) || /pid_|&pid|pid&/i.test(blob)) score += 8;
    if (/bthmodem|blem|btw/.test(blob)) score += 5;
    // Incoming/local BT placeholders hang opens and never talk ELM.
    if (/localmfg&0000|000000000000|incoming|bluetooth.*incoming|local/.test(blob)) score -= 20;
    if (/com\d+/i.test(p.path)) score += 1;
    return { port: p, score };
  });

  scored.sort((a, b) => b.score - a.score || a.port.path.localeCompare(b.port.path));
  return scored.map((s) => s.port);
}

/**
 * Shared ELM prompt framing (`>`), command timeout, and monitor mode.
 * Subclasses own the byte pipe (serial port or TCP socket).
 */
class ElmPromptSession {
  constructor() {
    this.buffer = '';
    this.waiting = null;
    this.monitorHandler = null;
    this.onData = this.onData.bind(this);
  }

  onData(chunk) {
    const text = chunk.toString('utf8');
    this.buffer += text;

    if (this.monitorHandler) {
      this.monitorHandler(text);
      return;
    }

    if (this.waiting && this.buffer.includes('>')) {
      const raw = this.buffer;
      this.buffer = '';
      const { resolve } = this.waiting;
      this.waiting = null;
      resolve(raw);
    }
  }

  failWait(err) {
    if (!this.waiting?.reject) return;
    const { reject } = this.waiting;
    this.waiting = null;
    this.buffer = '';
    reject(err instanceof Error ? err : new Error(String(err)));
  }

  async sendCommand(cmd, { timeoutMs = COMMAND_TIMEOUT_MS, settleMs = 0 } = {}) {
    if (settleMs > 0) await sleep(settleMs);

    this.buffer = '';
    // Flush the command before arming the response timer. On Windows
    // Bluetooth, port.drain() can take longer than timeoutMs. A timer
    // started first rejects while writeRaw is still pending, and that
    // rejection is unhandled because the caller has not reached `await`
    // on the response yet.
    try {
      await this.writeRaw(`${cmd}\r`);
    } catch (err) {
      this.failWait(err);
      throw err;
    }

    let timer;
    const responsePromise = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        if (this.waiting) {
          this.waiting = null;
          const partial = this.buffer;
          this.buffer = '';
          reject(
            new Error(
              `Timeout waiting for response to "${cmd}"` +
                (partial ? ` (partial: ${JSON.stringify(partial)})` : '')
            )
          );
        }
      }, timeoutMs);

      this.waiting = {
        resolve: (raw) => {
          clearTimeout(timer);
          resolve(raw);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
    });
    // Attach a handler immediately so a socket drop or the timer can never
    // surface as an unhandled rejection.
    const settled = responsePromise.then(
      (raw) => ({ ok: true, raw }),
      (err) => ({ ok: false, err })
    );

    // The prompt may already be buffered if it arrived while the write drained.
    if (this.waiting && this.buffer.includes('>')) {
      const raw = this.buffer;
      this.buffer = '';
      const { resolve } = this.waiting;
      this.waiting = null;
      resolve(raw);
    }

    const result = await settled;
    if (!result.ok) throw result.err;
    return formatResponse(cmd, result.raw);
  }

  /**
   * Enter AT MA style streaming. Any write stops monitor on genuine ELM chips.
   */
  async startMonitor(cmd, onChunk) {
    this.buffer = '';
    this.monitorHandler = onChunk;
    await this.writeRaw(`${cmd}\r`);
  }

  async stopMonitor() {
    // ELM exits Monitor All when any byte is received.
    try {
      await this.writeRaw('\r');
    } catch {
      // ignore
    }
    await sleep(200);
    this.monitorHandler = null;
    const leftover = this.buffer;
    this.buffer = '';
    return leftover;
  }
}

/**
 * ELM327 serial session with prompt-aware command/response and monitor mode.
 */
export class ElmSession extends ElmPromptSession {
  constructor(path, baudRate) {
    super();
    this.transport = 'serial';
    this.path = path;
    this.baudRate = baudRate;
    this.port = null;
  }

  async open() {
    this.port = new SerialPort({
      path: this.path,
      baudRate: this.baudRate,
      autoOpen: false,
      lock: false,
    });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out opening ${this.path} @ ${this.baudRate}`));
      }, OPEN_TIMEOUT_MS);

      this.port.open((err) => {
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      });
    });

    this.port.on('data', this.onData);
    try {
      this.port.flush();
    } catch {
      // ignore
    }
    this.buffer = '';
  }

  async close() {
    if (!this.port) return;
    this.monitorHandler = null;
    this.port.off('data', this.onData);
    await new Promise((resolve) => {
      if (!this.port.isOpen) {
        resolve();
        return;
      }
      this.port.close(() => resolve());
    });
    this.port = null;
  }

  async writeRaw(text) {
    await new Promise((resolve, reject) => {
      this.port.write(text, (err) => {
        if (err) reject(err);
        else this.port.drain((drainErr) => (drainErr ? reject(drainErr) : resolve()));
      });
    });
  }
}

/**
 * ELM327 over a raw TCP socket (Wi-Fi clones). Same AT command and `>` prompt
 * framing as the serial session. Baud does not apply; the adapter bridges
 * Wi-Fi to its own UART.
 */
export class ElmTcpSession extends ElmPromptSession {
  constructor(host, port = DEFAULT_WIFI_PORT, options = {}) {
    super();
    const parsed = parseTcpEndpoint({ host, port });
    this.transport = 'tcp';
    this.host = parsed.host;
    this.tcpPort = parsed.port;
    this.path = parsed.target;
    this.baudRate = null;
    this.connectTimeoutMs = options.connectTimeoutMs ?? TCP_CONNECT_TIMEOUT_MS;
    this.createConnection = options.createConnection || ((opts) => net.connect(opts));
    this.port = null;
  }

  async open() {
    if (this.port) await this.close();

    const socket = this.createConnection({ host: this.host, port: this.tcpPort });
    this.port = socket;
    if (typeof socket.setNoDelay === 'function') socket.setNoDelay(true);
    if (typeof socket.setKeepAlive === 'function') socket.setKeepAlive(true, 10_000);

    let connectSettled = false;
    const onError = (err) => {
      const wrapped = describeTcpError(err, this.host, this.tcpPort);
      if (!connectSettled) return;
      this.failWait(wrapped);
    };
    const onClose = () => {
      if (!connectSettled) return;
      this.failWait(
        new Error(`Wi-Fi ELM327 connection to ${this.host}:${this.tcpPort} closed`)
      );
    };

    socket.on('data', this.onData);
    socket.on('error', onError);
    socket.on('close', onClose);

    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (connectSettled) return;
          connectSettled = true;
          const err = describeTcpError(
            Object.assign(new Error('connect timed out'), { code: 'ETIMEDOUT' }),
            this.host,
            this.tcpPort
          );
          try {
            socket.destroy();
          } catch {
            // ignore
          }
          reject(err);
        }, this.connectTimeoutMs);

        const fail = (err) => {
          if (connectSettled) return;
          connectSettled = true;
          clearTimeout(timer);
          try {
            socket.destroy();
          } catch {
            // ignore
          }
          reject(describeTcpError(err, this.host, this.tcpPort));
        };

        socket.once('connect', () => {
          if (connectSettled) return;
          connectSettled = true;
          clearTimeout(timer);
          if (typeof socket.setTimeout === 'function') socket.setTimeout(0);
          resolve();
        });
        socket.once('error', fail);
        socket.once('close', () => {
          fail(Object.assign(new Error('connection closed'), { code: 'ECONNRESET' }));
        });
      });
    } catch (err) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      if (this.port === socket) this.port = null;
      throw err;
    }

    this.buffer = '';
  }

  async close() {
    const socket = this.port;
    this.port = null;
    this.monitorHandler = null;
    this.failWait(new Error('Session closed'));
    if (!socket) return;
    socket.removeListener('data', this.onData);
    await new Promise((resolve) => {
      if (socket.destroyed) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
        resolve();
      }, 400);
      socket.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        socket.end();
      } catch {
        clearTimeout(timer);
        try {
          socket.destroy();
        } catch {
          // ignore
        }
        resolve();
      }
    });
  }

  async writeRaw(text) {
    const socket = this.port;
    if (!socket || socket.destroyed) {
      throw new Error(`Wi-Fi ELM327 socket ${this.host}:${this.tcpPort} is not open`);
    }
    await new Promise((resolve, reject) => {
      try {
        socket.write(text, 'utf8', (err) => (err ? reject(err) : resolve()));
      } catch (err) {
        reject(err);
      }
    });
  }
}

async function identifyElm(session) {
  await session.writeRaw('\r\r');
  await sleep(200);

  try {
    return await session.sendCommand('ATZ', {
      timeoutMs: 4000,
      settleMs: session.resetSettleMs ?? RESET_SETTLE_MS,
    });
  } catch {
    await session.writeRaw('\r');
    await sleep(300);
    return session.sendCommand('ATI', { timeoutMs: 3000 });
  }
}

export async function openFirstResponsive(path, bauds) {
  let lastError = null;
  for (const baud of bauds) {
    const session = new ElmSession(path, baud);
    try {
      await session.open();
      const idRes = await identifyElm(session);

      if (idRes.lines.length > 0) {
        return { session, identity: idRes.text, baudRate: baud, resetResponse: idRes, transport: 'serial' };
      }

      await session.close();
    } catch (err) {
      lastError = err;
      try {
        await session.close();
      } catch {
        // ignore
      }
    }
  }

  throw lastError || new Error(`No ELM response on ${path}`);
}

/**
 * Open a Wi-Fi ELM327 and confirm it answers ATZ/ATI.
 * Baud is not negotiated; the TCP bridge has its own UART settings.
 */
export async function openTcpElm(host, port = DEFAULT_WIFI_PORT, options = {}) {
  const session = new ElmTcpSession(host, port, options);
  session.resetSettleMs = options.resetSettleMs ?? RESET_SETTLE_MS;
  try {
    await session.open();
    const idRes = await identifyElm(session);
    if (idRes.lines.length > 0) {
      return {
        session,
        identity: idRes.text,
        baudRate: null,
        resetResponse: idRes,
        transport: 'tcp',
        host: session.host,
        port: session.tcpPort,
      };
    }
    await session.close();
    throw new Error(`No ELM response on ${session.path}`);
  } catch (err) {
    try {
      await session.close();
    } catch {
      // ignore
    }
    throw err;
  }
}
