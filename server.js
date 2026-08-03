#!/usr/bin/env node
/**
 * Local multi-mode bus scantool UI server.
 * Modes: discovery | j1939-9pin | obdii | can-10pin | nmea2000
 *
 *   npm start
 *   npm start -- --port 8787
 *   set OBD_PORT=COM4 && npm start
 *   set BUS_MODE=discovery && npm start
 *
 * Optional AI enrichment:
 *   set OPENAI_API_KEY=sk-...
 *   set OPENAI_MODEL=gpt-4o-mini
 */

import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { WebSocketServer } from 'ws';
import express from 'express';
import { ScannerService } from './lib/scanner-service.js';
import { adviseFaults } from './lib/fault-advisor.js';
import { listBusModes, resolveBusMode } from './lib/bus-modes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const pkg = require('./package.json');

function parseArgs(argv) {
  const args = { port: Number(process.env.PORT) || 8787, open: true, help: false, mode: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--no-open') args.open = false;
    else if (a === '--port' || a === '-p') args.port = Number(argv[++i]);
    else if (a === '--obd-port') process.env.OBD_PORT = argv[++i];
    else if (a === '--mode' || a === '-m') args.mode = argv[++i];
  }
  if (!Number.isFinite(args.port) || args.port <= 0) {
    throw new Error(`Invalid HTTP port: ${args.port}`);
  }
  return args;
}

function broadcast(wss, msg) {
  const data = JSON.stringify(msg);
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(data);
  }
}

async function openBrowser(url) {
  const { exec } = await import('node:child_process');
  const cmd =
    process.platform === 'win32'
      ? `start "" "${url}"`
      : process.platform === 'darwin'
        ? `open "${url}"`
        : `xdg-open "${url}"`;
  exec(cmd, () => {});
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      `Usage: node server.js [--port 8787] [--obd-port COM4] [--mode j1939-9pin] [--no-open]`
    );
    console.log(`Modes: ${listBusModes().map((m) => m.id).join(' | ')}`);
    process.exit(0);
  }

  const app = express();
  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });

  const initialMode = resolveBusMode(args.mode || process.env.BUS_MODE || undefined).id;
  const scanner = new ScannerService({
    preferredPort: process.env.OBD_PORT || null,
    autoConnect: true,
    mode: initialMode,
  });

  app.use(express.json({ limit: '256kb' }));
  app.use(express.static(path.join(__dirname, 'public')));

  app.get('/api/health', (_req, res) => {
    const st = scanner.getState();
    res.json({
      ok: true,
      name: pkg.name,
      version: pkg.version,
      llmEnabled: Boolean(process.env.OPENAI_API_KEY),
      mode: st.mode,
      modes: st.modes,
    });
  });

  app.get('/api/state', (_req, res) => {
    res.json(scanner.getState());
  });

  app.get('/api/modes', (_req, res) => {
    const st = scanner.getState();
    res.json({ ok: true, mode: st.mode, modes: listBusModes(), modeInfo: st.modeInfo });
  });

  app.post('/api/mode', async (req, res) => {
    try {
      const modeId = req.body?.mode || req.body?.id;
      if (!modeId) {
        res.status(400).json({ ok: false, error: 'Missing mode id' });
        return;
      }
      const state = await scanner.setMode(modeId, { reconnect: req.body?.reconnect !== false });
      res.json({ ok: true, state });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message, state: scanner.getState() });
    }
  });

  app.post('/api/connect', async (req, res) => {
    try {
      const port = req.body?.port || null;
      await scanner.connect(port, { force: true });
      res.json({ ok: true, state: scanner.getState() });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message, state: scanner.getState() });
    }
  });

  app.post('/api/disconnect', async (_req, res) => {
    try {
      await scanner.disconnect();
      res.json({ ok: true, state: scanner.getState() });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/advise', async (req, res) => {
    try {
      const state = scanner.getState();
      const advice = await adviseFaults({
        faults: req.body?.faults || state.faults,
        lamps: req.body?.lamps || state.lamps,
        engine: req.body?.engine || 'Cummins QSC marine',
      });
      res.json({ ok: true, advice });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // SPA fallback (Express 5-safe)
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (req.path.startsWith('/api') || req.path.startsWith('/ws')) return next();
    if (path.extname(req.path)) return next();
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  });

  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'hello', version: pkg.version }));
    ws.send(JSON.stringify({ type: 'state', payload: scanner.getState() }));

    ws.on('message', async (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      try {
        if (msg.type === 'connect') {
          await scanner.connect(msg.port || null, { force: true });
        } else if (msg.type === 'disconnect') {
          await scanner.disconnect();
        } else if (msg.type === 'set-mode' || msg.type === 'mode') {
          const modeId = msg.mode || msg.id || msg.payload?.mode;
          await scanner.setMode(modeId, { reconnect: msg.reconnect !== false });
        } else if (msg.type === 'refresh-advice') {
          const advice = await adviseFaults({
            faults: scanner.getState().faults,
            lamps: scanner.getState().lamps,
          });
          ws.send(JSON.stringify({ type: 'advice', payload: advice }));
        } else if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong', t: Date.now() }));
        }
      } catch (err) {
        ws.send(JSON.stringify({ type: 'error', error: err.message }));
      }
    });
  });

  const onState = (state) => broadcast(wss, { type: 'state', payload: state });
  const onLog = (entry) => broadcast(wss, { type: 'log', payload: entry });
  const onDm1 = (dm1) => broadcast(wss, { type: 'dm1', payload: dm1 });
  const onAdvice = (advice) => broadcast(wss, { type: 'advice', payload: advice });

  scanner.on('state', onState);
  scanner.on('log', onLog);
  scanner.on('dm1', onDm1);
  scanner.on('advice', onAdvice);

  server.listen(args.port, '127.0.0.1', async () => {
    const url = `http://127.0.0.1:${args.port}`;
    const mode = scanner.getState().modeInfo || resolveBusMode(initialMode);
    console.log(`\nMulti-mode Bus Scantool UI`);
    console.log(`  ${url}`);
    console.log(`  WebSocket ${url.replace('http', 'ws')}/ws`);
    console.log(`  Mode: ${mode.label} (${mode.id})`);
    console.log(`  Modes: ${listBusModes().map((m) => m.id).join(', ')}`);
    if (process.env.OBD_PORT) console.log(`  Preferred OBD port: ${process.env.OBD_PORT}`);
    console.log(`  AI enrichment: ${process.env.OPENAI_API_KEY ? 'enabled' : 'local expert only'}`);
    console.log('');

    scanner.start();
    if (args.open) await openBrowser(url);
  });

  const shutdown = async () => {
    console.log('\nShutting down...');
    scanner.removeListener('state', onState);
    scanner.removeListener('log', onLog);
    scanner.removeListener('dm1', onDm1);
    scanner.removeListener('advice', onAdvice);
    await scanner.stop();
    wss.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
