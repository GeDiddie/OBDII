const $ = (id) => document.getElementById(id);

const els = {
  wsBadge: $('wsBadge'),
  phasePill: $('phasePill'),
  statusHero: $('statusHero'),
  statusPulse: $('statusPulse'),
  statusTitle: $('statusTitle'),
  statusSub: $('statusSub'),
  kvPort: $('kvPort'),
  kvBaud: $('kvBaud'),
  kvProto: $('kvProto'),
  kvFilter: $('kvFilter'),
  kvMode: $('kvMode'),
  kvBus: $('kvBus'),
  kvId: $('kvId'),
  statFrames: $('statFrames'),
  statDm1: $('statDm1'),
  statUnique: $('statUnique'),
  statTranslated: $('statTranslated'),
  statHeals: $('statHeals'),
  statReconnects: $('statReconnects'),
  portsList: $('portsList'),
  modeToggle: $('modeToggle'),
  modeDesc: $('modeDesc'),
  modeHint: $('modeHint'),
  liveGrid: $('liveGrid'),
  liveUpdated: $('liveUpdated'),
  translatedList: $('translatedList'),
  discoveryOptions: $('discoveryOptions'),
  discoveryList: $('discoveryList'),
  discoveryMeta: $('discoveryMeta'),
  lampMil: $('lampMil'),
  lampRed: $('lampRed'),
  lampAmber: $('lampAmber'),
  lampProtect: $('lampProtect'),
  lampUpdated: $('lampUpdated'),
  overallAdvice: $('overallAdvice'),
  faultsList: $('faultsList'),
  connectivityBox: $('connectivityBox'),
  healLog: $('healLog'),
  footerMeta: $('footerMeta'),
  btnConnect: $('btnConnect'),
  btnDisconnect: $('btnDisconnect'),
  btnRefreshAdvice: $('btnRefreshAdvice'),
};

let state = null;
let ws = null;
let reconnectDelay = 800;
let advice = null;
let modesCache = [];

function wsUrl() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${location.host}/ws`;
}

function connectWs() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  els.wsBadge.textContent = 'WS connecting…';
  els.wsBadge.className = 'badge badge-muted';

  ws = new WebSocket(wsUrl());

  ws.addEventListener('open', () => {
    reconnectDelay = 800;
    els.wsBadge.textContent = 'WS live';
    els.wsBadge.className = 'badge badge-ok';
    ws.send(JSON.stringify({ type: 'ping' }));
  });

  ws.addEventListener('close', () => {
    els.wsBadge.textContent = 'WS reconnecting…';
    els.wsBadge.className = 'badge badge-warn';
    setTimeout(connectWs, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 1.5, 8000);
  });

  ws.addEventListener('error', () => {
    try {
      ws.close();
    } catch {
      // ignore
    }
  });

  ws.addEventListener('message', (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.type === 'state') {
      state = msg.payload;
      if (msg.payload?.advice) advice = msg.payload.advice;
      if (Array.isArray(msg.payload?.modes)) modesCache = msg.payload.modes;
      render();
    } else if (msg.type === 'advice') {
      advice = msg.payload;
      if (state) state.advice = advice;
      renderFaults();
    } else if (msg.type === 'log') {
      if (state) {
        state.healLog = [msg.payload, ...(state.healLog || [])].slice(0, 80);
        renderHealLog();
      }
    } else if (msg.type === 'hello') {
      els.footerMeta.textContent = `v${msg.version || '—'}`;
    } else if (msg.type === 'error') {
      console.warn('server error', msg.error);
    }
  });
}

function phaseTone(phase) {
  if (phase === 'monitoring' || phase === 'ready') return 'ok';
  if (phase === 'error') return 'err';
  if (phase === 'healing' || phase === 'connecting' || phase === 'scanning') return 'warn';
  return '';
}

function protocolLabel(proto) {
  if (!proto) return '—';
  if (proto === 'A') return 'A (250k J1939)';
  if (proto === 'B') return 'B (500k J1939)';
  if (proto === '0') return '0 (auto OBD)';
  if (proto === '6') return '6 (ISO15765-4 500k)';
  if (proto === '7') return '7 (ISO15765-4 250k)';
  return String(proto);
}

function modeStatusCopy(modeId, phase) {
  const m = state?.modeInfo;
  if (phase === 'scanning' || phase === 'connecting') {
    return {
      title: 'Auto-connecting to OBD dongle…',
      sub: `Mode ${m?.shortLabel || modeId} · trying Bluetooth COM ports`,
    };
  }
  if (phase === 'healing') {
    return {
      title: 'Self-healing link…',
      sub: state.healLog?.[0]?.message || 'Resetting ELM / protocol / filter',
    };
  }
  if (phase === 'error') {
    return {
      title: state.connectivity?.title || 'Connection problem',
      sub: state.lastError || state.connectivity?.detail || 'See heal log',
    };
  }
  if (phase === 'monitoring') {
    if (modeId === 'obdii') {
      return {
        title: state.stats?.frames ? 'OBD-II polling live data' : 'OBD-II linked — polling PIDs',
        sub: `${state.port || 'COM?'} · ${protocolLabel(state.protocol)} · Mode 01/03`,
      };
    }
    if (modeId === 'discovery' || modeId === 'can-10pin') {
      const n = state.stats?.uniqueIds || state.discovery?.totalUniqueIds || 0;
      return {
        title: n ? `Cataloging bus · ${n} unique ID(s)` : 'Sniffing open bus…',
        sub: `${state.port || 'COM?'} · ${m?.busHint || 'CAN'} · click translate options when ready`,
      };
    }
    if (modeId === 'nmea2000') {
      return {
        title: state.stats?.translatedCount
          ? 'NMEA 2000 decode active'
          : 'On CAN — waiting for N2K PGNs',
        sub: `${state.port || 'COM?'} · software PGN decode (not NMEA0183 UART)`,
      };
    }
    // j1939 default
    return {
      title: state.stats?.dm1Count ? 'Monitoring DM1 — faults updating' : 'On bus — waiting for DM1',
      sub: `${state.port || 'COM?'} · protocol ${state.protocol || '?'} · ${state.identity || 'ELM'}`,
    };
  }
  if (state?.connected) {
    return { title: 'Connected', sub: state.port || '' };
  }
  return { title: 'Idle', sub: 'Waiting' };
}

function renderModes() {
  const modes = state?.modes || modesCache || [];
  const active = state?.mode || 'j1939-9pin';
  if (!modes.length) {
    els.modeToggle.innerHTML = '';
    return;
  }

  els.modeToggle.innerHTML = modes
    .map((m) => {
      const isActive = m.id === active;
      return `<button type="button" class="mode-chip ${isActive ? 'active' : ''}" data-mode="${escapeAttr(
        m.id
      )}" role="tab" aria-selected="${isActive}">${escapeHtml(m.shortLabel || m.label)}</button>`;
    })
    .join('');

  for (const btn of els.modeToggle.querySelectorAll('[data-mode]')) {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-mode');
      if (!id || id === state?.mode) return;
      send({ type: 'set-mode', mode: id });
      els.modeHint.textContent = 'switching mode…';
    });
  }

  const info = state?.modeInfo || modes.find((m) => m.id === active);
  if (info) {
    els.modeDesc.textContent = `${info.label} · ${info.connector || ''} — ${info.description || ''}`;
    els.modeHint.textContent = info.busHint || 'bus mode';
  }
}

function renderStatus() {
  if (!state) return;
  const phase = state.phase || 'idle';
  const tone = phaseTone(phase);
  const copy = modeStatusCopy(state.mode, phase);

  els.phasePill.textContent = phase;
  els.phasePill.className = `pill ${phase}`;

  els.statusHero.className = `status-hero ${tone}`.trim();
  els.statusPulse.className = `pulse ${tone}`.trim();

  els.statusTitle.textContent = copy.title;
  els.statusSub.textContent = copy.sub;

  els.kvPort.textContent = state.port || '—';
  els.kvBaud.textContent = state.baudRate ?? '—';
  els.kvProto.textContent = protocolLabel(state.protocol);
  els.kvFilter.textContent =
    state.filterEnabled == null ? '—' : state.filterEnabled ? 'CRA DM1' : 'open bus';
  els.kvMode.textContent = state.modeInfo?.shortLabel || state.mode || '—';
  els.kvBus.textContent = state.modeInfo?.busHint || '—';
  els.kvId.textContent = state.identity || '—';

  els.statFrames.textContent = String(state.stats?.frames ?? 0);
  els.statDm1.textContent = String(state.stats?.dm1Count ?? state.faults?.length ?? 0);
  els.statUnique.textContent = String(state.stats?.uniqueIds ?? state.discovery?.totalUniqueIds ?? 0);
  els.statTranslated.textContent = String(state.stats?.translatedCount ?? 0);
  els.statHeals.textContent = String(state.stats?.healActions ?? 0);
  els.statReconnects.textContent = String(state.stats?.reconnects ?? 0);
}

function renderPorts() {
  if (!state) return;
  const ports = state.ports || [];
  if (!ports.length) {
    els.portsList.innerHTML = `<div class="empty-state" style="padding:0.8rem"><strong>No COM ports</strong><p>Pair and power the Bluetooth dongle.</p></div>`;
    return;
  }

  els.portsList.innerHTML = ports
    .map((p) => {
      const active = state.port === p.path;
      const name = escapeHtml(p.friendlyName || p.pnpId || 'serial');
      return `<button class="port-row ${active ? 'active' : ''}" type="button" data-port="${escapeAttr(p.path)}">
        <strong>${escapeHtml(p.path)}</strong>
        <span>${name}</span>
      </button>`;
    })
    .join('');

  for (const btn of els.portsList.querySelectorAll('[data-port]')) {
    btn.addEventListener('click', () => {
      send({ type: 'connect', port: btn.getAttribute('data-port') });
    });
  }
}

function humanizeKey(key) {
  return String(key)
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/_/g, ' ')
    .replace(/\bPct\b/g, '%')
    .replace(/\bC\b/g, '°C');
}

function renderLive() {
  if (!state) return;
  const live = state.live || {};
  const entries = Object.entries(live).filter(([k]) => !k.startsWith('_'));

  if (!entries.length) {
    els.liveGrid.innerHTML = `<div class="empty-state"><strong>No live signals yet</strong><p>Decoded values show here for J1939 PGNs, OBD PIDs, and NMEA 2000.</p></div>`;
    els.liveUpdated.textContent = 'waiting for data';
  } else {
    let latest = null;
    els.liveGrid.innerHTML = entries
      .map(([key, info]) => {
        const value = info && typeof info === 'object' && 'value' in info ? info.value : info;
        const unit = info?.unit || '';
        const name = info?.name || humanizeKey(key);
        if (info?.at && (!latest || info.at > latest)) latest = info.at;
        return `<div class="live-card">
          <span class="live-name" title="${escapeAttr(name)}">${escapeHtml(name)}</span>
          <span class="live-value">${escapeHtml(value)}</span>
          <span class="live-unit">${escapeHtml(unit || (info?.pgn != null ? `PGN ${info.pgn}` : ''))}</span>
        </div>`;
      })
      .join('');
    els.liveUpdated.textContent = latest ? `updated ${formatTime(latest)}` : `${entries.length} signal(s)`;
  }

  const translated = state.translated || [];
  if (!translated.length) {
    els.translatedList.innerHTML = `<div class="translated-item"><span class="kind">—</span><span>No translations yet</span><span></span></div>`;
  } else {
    els.translatedList.innerHTML = translated
      .slice(0, 16)
      .map((t) => {
        const val =
          t.value != null && t.unit
            ? `${t.value} ${t.unit}`
            : t.value != null
              ? String(t.value)
              : '';
        return `<div class="translated-item">
          <span class="kind">${escapeHtml(t.kind || '')}</span>
          <span>${escapeHtml(t.label || '')}${val ? ` · ${escapeHtml(val)}` : ''}</span>
          <span class="t">${escapeHtml(formatTime(t.at))}</span>
        </div>`;
      })
      .join('');
  }
}

function renderDiscovery() {
  if (!state) return;
  const disc = state.discovery;
  const options = disc?.options || [];
  const ids = disc?.ids || [];

  if (options.length) {
    els.discoveryOptions.innerHTML = options
      .map(
        (o) => `<button type="button" class="discovery-opt" data-mode="${escapeAttr(o.modeId)}">
        <strong>${escapeHtml(o.label)}</strong>
        <span>${escapeHtml(o.reason || '')}</span>
      </button>`
      )
      .join('');
    for (const btn of els.discoveryOptions.querySelectorAll('[data-mode]')) {
      btn.addEventListener('click', () => {
        send({ type: 'set-mode', mode: btn.getAttribute('data-mode') });
      });
    }
  } else {
    els.discoveryOptions.innerHTML = '';
  }

  if (!ids.length) {
    els.discoveryList.innerHTML = `<div class="empty-state"><strong>No CAN IDs cataloged</strong><p>Raw discovery / 10-pin / N2K modes list IDs and mark what can be translated.</p></div>`;
    els.discoveryMeta.textContent = 'raw IDs · translate options';
    return;
  }

  const fam = disc.families
    ? Object.entries(disc.families)
        .map(([k, v]) => `${k}:${v}`)
        .join(' · ')
    : '';
  els.discoveryMeta.textContent = `${disc.totalUniqueIds || ids.length} IDs · ${disc.translateableCount || 0} translateable${fam ? ` · ${fam}` : ''}`;

  els.discoveryList.innerHTML = ids
    .slice(0, 40)
    .map((e) => {
      const tag = e.translateable
        ? `<span class="tag ok">${escapeHtml(e.translateAs || 'yes')}</span>`
        : `<span class="tag warn">raw</span>`;
      return `<div class="discovery-row ${e.translateable ? 'translateable' : ''}">
        <div class="id-hex">${escapeHtml(e.idHex || e.id)}</div>
        <div>
          <div>${tag}<strong>${escapeHtml(e.label || e.family || 'frame')}</strong></div>
          <div class="meta">PGN ${e.pgnHex || e.pgn || '—'} · SA ${
            e.sa != null ? `0x${Number(e.sa).toString(16).padStart(2, '0')}` : '—'
          } · ${escapeHtml(e.family || '')}${e.lastDataHex ? ` · ${escapeHtml(e.lastDataHex)}` : ''}</div>
        </div>
        <div class="count">${e.count}×${e.rateHz != null ? ` · ${e.rateHz} Hz` : ''}</div>
      </div>`;
    })
    .join('');
}

function setLamp(el, lampEl, value) {
  const v = value || 'unknown';
  el.textContent = v;
  const card = lampEl.closest('.lamp');
  if (!card) return;
  card.classList.toggle('on', v === 'on');
}

function renderLamps() {
  if (!state) return;
  const lamps = state.lamps || {};
  setLamp(els.lampMil, els.lampMil, lamps.mil);
  setLamp(els.lampRed, els.lampRed, lamps.redStop);
  setLamp(els.lampAmber, els.lampAmber, lamps.amberWarning);
  setLamp(els.lampProtect, els.lampProtect, lamps.protect);
  if (state.stats?.lastDm1At) {
    els.lampUpdated.textContent = `DM1 ${formatTime(state.stats.lastDm1At)}`;
  } else if (state.mode === 'obdii' && state.faults?.length) {
    els.lampUpdated.textContent = 'OBD DTCs present';
  } else {
    els.lampUpdated.textContent = 'waiting';
  }
}

function renderConnectivity() {
  if (!state?.connectivity) {
    els.connectivityBox.classList.add('hidden');
    els.connectivityBox.innerHTML = '';
    return;
  }
  const c = state.connectivity;
  const steps = (c.steps || []).map((s) => `<li>${escapeHtml(s)}</li>`).join('');
  els.connectivityBox.classList.remove('hidden');
  els.connectivityBox.innerHTML = `
    <h3>${escapeHtml(c.title || 'Connectivity')}</h3>
    ${c.detail ? `<p class="muted" style="margin:0 0 .45rem">${escapeHtml(c.detail)}</p>` : ''}
    <ol>${steps}</ol>
  `;
}

function renderHealLog() {
  if (!state) return;
  const log = state.healLog || [];
  if (!log.length) {
    els.healLog.innerHTML = `<div class="heal-item"><span class="t">—</span><span class="m">No events yet</span></div>`;
    return;
  }
  els.healLog.innerHTML = log
    .slice(0, 40)
    .map((e) => {
      const t = formatTime(e.at);
      return `<div class="heal-item ${escapeAttr(e.type || '')}">
        <span class="t">${escapeHtml(t)}</span>
        <span class="m"><strong>${escapeHtml(e.type || '')}</strong> · ${escapeHtml(e.message || '')}</span>
      </div>`;
    })
    .join('');
}

function adviceForFault(f) {
  const items = advice?.items || state?.advice?.items || [];
  if (f.code) return items.find((i) => i.code === f.code || i.component === f.code) || null;
  return items.find((i) => i.spn === f.spn && i.fmi === f.fmi) || null;
}

function renderFaults() {
  const currentAdvice = advice || state?.advice || null;
  const faults = state?.faults || [];

  if (currentAdvice?.overall) {
    const o = currentAdvice.overall;
    const steps = (o.steps || [])
      .slice(0, 6)
      .map((s) => `<li>${escapeHtml(s)}</li>`)
      .join('');
    els.overallAdvice.classList.remove('hidden');
    els.overallAdvice.innerHTML = `
      <h3>${escapeHtml(o.headline || 'Advice')}</h3>
      <p>${escapeHtml(o.summary || '')}</p>
      <ol>${steps}</ol>
    `;
  } else {
    els.overallAdvice.classList.add('hidden');
  }

  if (!faults.length) {
    const mode = state?.mode || 'j1939-9pin';
    const hint =
      mode === 'obdii'
        ? 'Mode 03 emission DTCs appear when the ECU reports stored/active codes.'
        : 'When DM1 arrives, each SPN/FMI is translated into likely causes and ordered fix steps.';
    els.faultsList.innerHTML = `
      <div class="empty-state">
        <strong>No active faults in view</strong>
        <p>${escapeHtml(hint)}</p>
      </div>`;
    return;
  }

  els.faultsList.innerHTML = faults
    .map((f) => {
      const a = adviceForFault(f);
      const sev = a?.severity || 'medium';
      const title = a?.component || f.code || f.spnText || (f.spn != null ? `SPN ${f.spn}` : 'Fault');
      const summary = a?.summary || f.summary || f.label || `${f.fmiText || ''}`;
      const causes = (a?.likelyCauses || []).map((c) => `<li>${escapeHtml(c)}</li>`).join('');
      const steps = (a?.steps || ['Inspect related wiring and sensor', 'Recheck after repair']).map(
        (s) => `<li>${escapeHtml(s)}</li>`
      );
      const ai = a?.aiEnriched
        ? `<span class="ai-tag">AI enriched</span>`
        : a
          ? `<span class="ai-tag" style="color:var(--muted);border-color:var(--line);background:transparent">Local expert</span>`
          : '';

      const chips = [];
      if (f.code) chips.push(`<span class="chip">${escapeHtml(f.code)}</span>`);
      if (f.spn != null) chips.push(`<span class="chip">SPN ${f.spn}</span>`);
      if (f.fmi != null) chips.push(`<span class="chip">FMI ${f.fmi}</span>`);
      if (f.occurrenceCount != null) chips.push(`<span class="chip">OC ${f.occurrenceCount}</span>`);
      if (f.sa != null) {
        chips.push(`<span class="chip">SA 0x${Number(f.sa).toString(16).padStart(2, '0')}`);
      }
      if (f.source) chips.push(`<span class="chip">${escapeHtml(f.source)}</span>`);

      return `<article class="fault-card ${sev}">
        <div class="fault-top">
          <div>
            <h3>${escapeHtml(title)}</h3>
            <div class="fault-meta">${chips.join('')}</div>
          </div>
          <span class="sev ${sev}">${escapeHtml(a?.severityLabel || sev)}</span>
        </div>
        <div class="fault-body">
          <p class="summary">${escapeHtml(summary)}</p>
          ${causes ? `<h4>Likely causes</h4><ul>${causes}</ul>` : ''}
          <h4>Action plan</h4>
          <ol>${steps.join('')}</ol>
          ${ai}
        </div>
      </article>`;
    })
    .join('');
}

function render() {
  renderModes();
  renderStatus();
  renderPorts();
  renderLive();
  renderDiscovery();
  renderLamps();
  renderConnectivity();
  renderHealLog();
  renderFaults();
}

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
    return;
  }
  if (obj.type === 'connect') {
    fetch('/api/connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ port: obj.port || null }),
    }).catch(console.warn);
  } else if (obj.type === 'disconnect') {
    fetch('/api/disconnect', { method: 'POST' }).catch(console.warn);
  } else if (obj.type === 'set-mode' || obj.type === 'mode') {
    fetch('/api/mode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: obj.mode || obj.id }),
    })
      .then((r) => r.json())
      .then((j) => {
        if (j.state) {
          state = j.state;
          render();
        }
      })
      .catch(console.warn);
  }
}

function formatTime(iso) {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString([], { hour12: false });
  } catch {
    return '—';
  }
}

function escapeHtml(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function escapeAttr(s) {
  return escapeHtml(s).replaceAll("'", '&#39;');
}

els.btnConnect.addEventListener('click', () => send({ type: 'connect' }));
els.btnDisconnect.addEventListener('click', () => send({ type: 'disconnect' }));
els.btnRefreshAdvice.addEventListener('click', () => send({ type: 'refresh-advice' }));

fetch('/api/health')
  .then((r) => r.json())
  .then((h) => {
    els.footerMeta.textContent = `v${h.version || '—'} · AI ${h.llmEnabled ? 'on' : 'local'}`;
    if (Array.isArray(h.modes)) modesCache = h.modes;
  })
  .catch(() => {});

fetch('/api/state')
  .then((r) => r.json())
  .then((s) => {
    state = s;
    advice = s.advice || null;
    if (Array.isArray(s.modes)) modesCache = s.modes;
    render();
  })
  .catch(() => {});

connectWs();
