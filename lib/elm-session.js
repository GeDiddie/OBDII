import { SerialPort } from 'serialport';
import { setTimeout as sleep } from 'node:timers/promises';

export const DEFAULT_BAUDS = [38400, 115200, 9600, 57600, 230400];
export const OPEN_TIMEOUT_MS = 4000;
export const COMMAND_TIMEOUT_MS = 2500;
export const RESET_SETTLE_MS = 1500;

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
 * ELM327 serial session with prompt-aware command/response and monitor mode.
 */
export class ElmSession {
  constructor(path, baudRate) {
    this.path = path;
    this.baudRate = baudRate;
    this.port = null;
    this.buffer = '';
    this.waiting = null;
    this.monitorHandler = null;
    this.onData = this.onData.bind(this);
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

  async sendCommand(cmd, { timeoutMs = COMMAND_TIMEOUT_MS, settleMs = 0 } = {}) {
    if (settleMs > 0) await sleep(settleMs);

    this.buffer = '';
    const responsePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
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
      };
    });

    await this.writeRaw(`${cmd}\r`);
    const raw = await responsePromise;
    return formatResponse(cmd, raw);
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

export async function openFirstResponsive(path, bauds) {
  let lastError = null;
  for (const baud of bauds) {
    const session = new ElmSession(path, baud);
    try {
      await session.open();
      await session.writeRaw('\r\r');
      await sleep(200);

      let idRes;
      try {
        idRes = await session.sendCommand('ATZ', {
          timeoutMs: 4000,
          settleMs: RESET_SETTLE_MS,
        });
      } catch {
        await session.writeRaw('\r');
        await sleep(300);
        idRes = await session.sendCommand('ATI', { timeoutMs: 3000 });
      }

      if (idRes.lines.length > 0) {
        return { session, identity: idRes.text, baudRate: baud, resetResponse: idRes };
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
