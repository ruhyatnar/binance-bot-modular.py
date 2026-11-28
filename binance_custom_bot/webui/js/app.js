let jwtToken = null;
let ws = null;
let wsReconnectAttempt = 0;

function nextBackoffMs(attempt) {
  return Math.min(30000, 2000 * Math.pow(2, Math.max(0, attempt)));
}

function showNotice(text, isError = false) {
  const el = document.getElementById('notice-bar');
  if (!el) return;
  el.textContent = text;
  el.style.display = 'block';
  el.style.borderColor = isError ? '#dc2626' : '#232c3b';
  el.style.color = isError ? '#fca5a5' : '#4ade80';
}

function authHeaders(extra = {}) {
  return jwtToken ? { ...extra, Authorization: `Bearer ${jwtToken}` } : extra;
}

async function loginOperator() {
  const input = document.getElementById('passcode-input');
  const res = await fetch('/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode: input.value }),
  });
  if (!res.ok) {
    showNotice('Passcode operator tidak valid.', true);
    return;
  }
  const data = await res.json();
  jwtToken = data.token;
  input.value = '';
  showNotice('Sesi operator aktif (JWT tersimpan di memori browser).');
  await fetchStatusSnapshot();
  connectWebSocket();
}

function renderSparklines(sparklines) {
  const host = document.getElementById('screener-sparklines');
  if (!host || !sparklines) return;
  host.textContent = '';
  const svgNs = 'http://www.w3.org/2000/svg';
  const entries = Object.entries(sparklines);
  if (entries.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'meta';
    empty.textContent = 'Menunggu data ticker dari depth cache...';
    host.appendChild(empty);
    return;
  }

  for (const [symbol, series] of entries) {
    if (!Array.isArray(series) || series.length < 2) continue;
    const min = Math.min(...series);
    const max = Math.max(...series);
    const span = max - min || 1;
    const rangePct = min > 0 ? ((max - min) / min) * 100 : 0;
    const up = series[series.length - 1] >= series[0];
    const color = rangePct >= 1.0 ? '#f0b90b' : up ? '#4ade80' : '#f87171';

    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:12px;padding:6px 8px;background:#0b0e14;border:1px solid #1e2634;border-radius:6px;';

    const label = document.createElement('span');
    label.textContent = `${symbol}  ${series[series.length - 1]}`;
    row.appendChild(label);

    const svg = document.createElementNS(svgNs, 'svg');
    svg.setAttribute('width', '96');
    svg.setAttribute('height', '24');
    svg.setAttribute('viewBox', '0 0 96 24');
    const poly = document.createElementNS(svgNs, 'polyline');
    poly.setAttribute('fill', 'none');
    poly.setAttribute('stroke', color);
    poly.setAttribute('stroke-width', '1.6');
    poly.setAttribute(
      'points',
      series
        .map((v, i) => `${((i / (series.length - 1)) * 96).toFixed(1)},${(21 - ((v - min) / span) * 18).toFixed(1)}`)
        .join(' ')
    );
    svg.appendChild(poly);
    row.appendChild(svg);
    host.appendChild(row);
  }
}

function renderProtections(prot) {
  const guardsEl = document.getElementById('guards-list');
  const locksEl = document.getElementById('locks-list');
  const summaryEl = document.getElementById('guards-summary');
  if (!guardsEl || !locksEl || !prot) return;

  const locks = prot.active_locks || [];
  if (summaryEl) summaryEl.textContent = `${locks.length} kunci aktif`;

  guardsEl.textContent = '';
  for (const g of prot.guards || []) {
    const div = document.createElement('div');
    div.style.cssText = 'display:flex;justify-content:space-between;padding:5px 8px;background:#0b0e14;border:1px solid #1e2634;border-radius:5px;';
    const left = document.createElement('span');
    left.textContent = `${g.name}: ${g.detail || ''}`;
    const right = document.createElement('span');
    right.className = g.triggered ? 'neg' : g.enabled ? 'pos' : 'meta';
    right.textContent = g.triggered ? 'TERPICU' : g.enabled ? 'AKTIF' : 'OFF';
    div.appendChild(left);
    div.appendChild(right);
    guardsEl.appendChild(div);
  }

  locksEl.textContent = '';
  if (locks.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'meta';
    empty.textContent = 'Tidak ada pair lock aktif.';
    locksEl.appendChild(empty);
    return;
  }

  for (const lk of locks) {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;background:#0b0e14;border:1px solid #1e2634;border-radius:5px;';
    const txt = document.createElement('span');
    txt.textContent = `${lk.symbol} [${lk.guard}] · ${lk.reason}`;
    const btn = document.createElement('button');
    btn.textContent = 'Buka';
    btn.onclick = () => unlockPair(lk.id);
    row.appendChild(txt);
    row.appendChild(btn);
    locksEl.appendChild(row);
  }
}

function renderAnalytics(analytics, reconcile) {
  const host = document.getElementById('analytics-grid');
  if (host && analytics) {
    host.textContent = '';
    const pf = analytics.profit_factor != null ? Number(analytics.profit_factor).toFixed(2) : 'N/A';
    const items = [
      ['Win Rate', `${Number(analytics.win_rate_pct || 0).toFixed(1)}% (${analytics.wins || 0}W/${analytics.losses || 0}L)`],
      ['Profit Factor', pf],
      ['Net PnL', `${Number(analytics.net_pnl_usdt || 0) >= 0 ? '+' : ''}${Number(analytics.net_pnl_usdt || 0).toFixed(2)} USDT`],
      ['Max Drawdown', `${Number(analytics.max_drawdown_pct || 0).toFixed(2)}%`],
    ];
    for (const [label, val] of items) {
      const box = document.createElement('div');
      box.className = 'kpi';
      const l = document.createElement('div');
      l.className = 'kpi-label';
      l.textContent = label;
      const v = document.createElement('div');
      v.className = 'kpi-val';
      v.style.fontSize = '14px';
      v.textContent = val;
      box.appendChild(l);
      box.appendChild(v);
      host.appendChild(box);
    }
  }

  const recEl = document.getElementById('reconcile-summary');
  if (recEl) {
    recEl.textContent = reconcile
      ? `Rekonsiliasi terakhir (${reconcile.initiator || 'System'}): ${reconcile.status} · ${reconcile.checked_symbols} pair · ${reconcile.pruned_stale_orders} stale dibersihkan`
      : 'Belum ada laporan rekonsiliasi.';
  }
}

function renderSnapshot(snap) {
  if (!snap) return;
  document.getElementById('val-balance').textContent = `${Number(snap.balance_usdt || 0).toFixed(2)} USDT`;
  const pnl = Number(snap.daily_pnl || 0);
  const dd = Number(snap.daily_drawdown_pct || 0);
  const pnlEl = document.getElementById('val-pnl');
  pnlEl.textContent = `${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} USDT (DD ${dd.toFixed(2)}%)`;
  pnlEl.className = `kpi-val ${pnl >= 0 ? 'pos' : 'neg'}`;

  const posCount = Object.keys(snap.active_positions || {}).length;
  const ordCount = Object.keys(snap.tracked_orders || {}).length;
  const lockCount = (snap.protections?.active_locks || []).length;
  document.getElementById('val-counts').textContent = `${posCount} / ${ordCount} / ${lockCount}`;
  document.getElementById('val-strategy').textContent = `${snap.strategy_preset || 'VOLATILITY_BREAKOUT'} · ${snap.position_sizing_mode || 'FIXED_QUOTE'}`;
  document.getElementById('btn-toggle').textContent = snap.is_running ? 'Jeda Trading' : 'Lanjutkan Trading';
  document.getElementById('stream-badge').textContent = `User Stream: ${snap.user_data_stream_connected ? 'AKTIF' : 'OFF'} · Uptime ${snap.uptime_sec || 0}s`;
  document.getElementById('status-line').textContent = snap.is_running ? 'Engine AKTIF · WS Terhubung' : 'Engine DIJEDA · WS Terhubung';

  renderSparklines(snap.sparklines);
  renderProtections(snap.protections);
  renderAnalytics(snap.analytics, snap.last_reconciliation);

  const logsEl = document.getElementById('console-logs');
  logsEl.textContent = (snap.logs || []).slice(-35).join('\n');
  logsEl.scrollTop = logsEl.scrollHeight;
}

async function fetchStatusSnapshot() {
  if (!jwtToken) return;
  const res = await fetch('/api/v1/status', { headers: authHeaders() });
  if (res.ok) renderSnapshot(await res.json());
}

function connectWebSocket() {
  if (!jwtToken) return;
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  // Pass Bearer JWT via Sec-WebSocket-Protocol (never in URL query string)
  ws = new WebSocket(`${proto}//${window.location.host}/ws/stream`, [
    'binance-console',
    `bearer.${jwtToken}`,
  ]);
  ws.onopen = () => {
    wsReconnectAttempt = 0;
  };
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg && msg.type === 'resync_required') {
      void fetchStatusSnapshot();
      return;
    }
    const snap = msg && msg.type === 'snapshot' ? msg.data : msg;
    renderSnapshot(snap);
  };
  ws.onclose = () => {
    const delay = nextBackoffMs(wsReconnectAttempt++);
    setTimeout(connectWebSocket, delay);
  };
}

async function toggleEngine() {
  if (!jwtToken) return showNotice('Masuk sebagai operator terlebih dahulu.', true);
  const res = await fetch('/api/v1/control/toggle', { method: 'POST', headers: authHeaders() });
  if (res.ok) {
    const data = await res.json();
    document.getElementById('btn-toggle').textContent = data.is_running ? 'Jeda Trading' : 'Lanjutkan Trading';
    showNotice(data.is_running ? 'Engine trading dilanjutkan.' : 'Engine trading dijeda.');
  }
}

async function triggerPanicExit() {
  if (!jwtToken) return showNotice('Masuk sebagai operator terlebih dahulu.', true);
  const res = await fetch('/api/v1/control/panic-exit', { method: 'POST', headers: authHeaders() });
  if (res.ok) {
    const data = await res.json();
    showNotice(data.summary || 'Emergency Panic Exit dijalankan.');
  }
}

async function applyStrategyMode() {
  if (!jwtToken) return showNotice('Masuk sebagai operator terlebih dahulu.', true);
  const preset = document.getElementById('preset-select').value;
  const positionSizingMode = document.getElementById('sizing-select').value;
  const res = await fetch('/api/v1/strategy/preset', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ preset, positionSizingMode }),
  });
  if (res.ok) {
    showNotice(`Strategi diperbarui: ${preset} (${positionSizingMode}).`);
    await fetchStatusSnapshot();
  }
}

async function createPairLock() {
  if (!jwtToken) return showNotice('Masuk sebagai operator terlebih dahulu.', true);
  const symbol = document.getElementById('lock-symbol').value.trim().toUpperCase();
  const durationMinutes = Number(document.getElementById('lock-mins').value || 30);
  const reason = document.getElementById('lock-reason').value.trim() || 'Kunci manual WebUI';
  const res = await fetch('/api/v1/protections/lock', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ symbol, durationMinutes, reason }),
  });
  if (res.ok) {
    showNotice(`Pair ${symbol} berhasil dikunci ${durationMinutes} menit.`);
    await fetchStatusSnapshot();
  }
}

async function unlockPair(lockId) {
  if (!jwtToken) return;
  const res = await fetch(`/api/v1/protections/lock/${encodeURIComponent(lockId)}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  if (res.ok) {
    showNotice(`Kunci ${lockId} berhasil dibuka.`);
    await fetchStatusSnapshot();
  }
}

async function runReconcile() {
  if (!jwtToken) return showNotice('Masuk sebagai operator terlebih dahulu.', true);
  const res = await fetch('/api/v1/reconcile', { method: 'POST', headers: authHeaders() });
  if (res.ok) {
    const data = await res.json();
    const r = data.report;
    showNotice(`Rekonsiliasi selesai: ${r.status} (${r.pruned_stale_orders} stale dibersihkan).`);
    await fetchStatusSnapshot();
  }
}

function renderEquitySvg(points, initialEquity) {
  const box = document.getElementById('bt-curve-box');
  if (!box) return;
  box.textContent = '';
  if (!Array.isArray(points) || points.length < 2) {
    box.style.display = 'none';
    return;
  }
  box.style.display = 'block';
  const svgNs = 'http://www.w3.org/2000/svg';
  const w = 680;
  const h = 120;
  const vals = points.map((p) => Number(p.equity));
  const min = Math.min(initialEquity, ...vals);
  const max = Math.max(initialEquity, ...vals);
  const span = max - min || 1;
  const stroke = vals[vals.length - 1] >= initialEquity ? '#4ade80' : '#f87171';

  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  svg.style.cssText = 'width:100%;height:120px;display:block;';
  const poly = document.createElementNS(svgNs, 'polyline');
  poly.setAttribute('fill', 'none');
  poly.setAttribute('stroke', stroke);
  poly.setAttribute('stroke-width', '2');
  poly.setAttribute(
    'points',
    vals
      .map((v, i) => `${(10 + (i / (vals.length - 1)) * (w - 20)).toFixed(1)},${(h - 12 - ((v - min) / span) * (h - 24)).toFixed(1)}`)
      .join(' ')
  );
  svg.appendChild(poly);
  box.appendChild(svg);
}

async function runBacktest() {
  if (!jwtToken) return showNotice('Masuk sebagai operator terlebih dahulu.', true);
  const body = {
    symbol: document.getElementById('bt-symbol').value.trim().toUpperCase(),
    preset: document.getElementById('bt-preset').value,
    interval: document.getElementById('bt-interval').value,
    limit: Number(document.getElementById('bt-limit').value || 240),
  };
  const res = await fetch('/api/v1/backtest', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
  });
  if (!res.ok) return showNotice('Backtest gagal dijalankan.', true);
  const data = await res.json();
  const perf = data.performance || {};
  document.getElementById('bt-meta').textContent = `${data.symbol} · ${data.interval} · ${data.candle_count} candle`;
  document.getElementById('bt-result').textContent =
    `Return: ${data.total_return_pct >= 0 ? '+' : ''}${data.total_return_pct}% | Ekuitas Akhir: ${data.final_equity_usdt} USDT | Trade: ${(data.trades || []).length} | Win Rate: ${perf.win_rate_pct || 0}% | Max DD: ${perf.max_drawdown_pct || 0}%`;
  renderEquitySvg(perf.equity_curve || [], data.initial_capital_usdt || 10000);
}

async function comparePresets() {
  if (!jwtToken) return showNotice('Masuk sebagai operator terlebih dahulu.', true);
  const body = {
    symbol: document.getElementById('bt-symbol').value.trim().toUpperCase(),
    interval: document.getElementById('bt-interval').value,
    limit: Number(document.getElementById('bt-limit').value || 240),
  };
  const res = await fetch('/api/v1/backtest/compare', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
  });
  if (!res.ok) return showNotice('Perbandingan preset gagal.', true);
  const data = await res.json();
  const box = document.getElementById('bt-compare-box');
  box.textContent = '';
  box.style.display = 'block';

  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const col of ['Preset', 'Return', 'Trade', 'Win Rate', 'PF', 'Max DD']) {
    const th = document.createElement('th');
    th.textContent = col;
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  for (const r of data.rows || []) {
    const tr = document.createElement('tr');
    const cells = [
      r.preset,
      `${r.total_return_pct >= 0 ? '+' : ''}${Number(r.total_return_pct).toFixed(2)}%`,
      String(r.trades),
      `${Number(r.win_rate_pct).toFixed(1)}%`,
      r.profit_factor != null ? Number(r.profit_factor).toFixed(2) : 'N/A',
      `${Number(r.max_drawdown_pct).toFixed(2)}%`,
    ];
    for (const val of cells) {
      const td = document.createElement('td');
      td.className = 'mono';
      td.textContent = val;
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  box.appendChild(table);
  showNotice(`Perbandingan 3 preset selesai — terbaik: ${data.best_preset}.`);
}

async function downloadAuditCsv() {
  if (!jwtToken) return showNotice('Masuk sebagai operator terlebih dahulu.', true);
  const res = await fetch('/api/v1/trades/export.csv', { headers: authHeaders() });
  if (!res.ok) return showNotice('Gagal mengunduh CSV.', true);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'binance_bot_audit_trades.csv';
  a.click();
  URL.revokeObjectURL(url);
}
