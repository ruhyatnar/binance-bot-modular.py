let jwtToken = null;
let ws = null;
let wsReconnectAttempt = 0;
let loginCooldownTimer = null;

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

function startLoginCooldown(seconds) {
  const btn = document.getElementById('btn-login');
  if (loginCooldownTimer) {
    clearInterval(loginCooldownTimer);
    loginCooldownTimer = null;
  }
  let remaining = Math.max(1, Math.ceil(Number(seconds) || 1));
  const update = () => {
    if (remaining <= 0) {
      clearInterval(loginCooldownTimer);
      loginCooldownTimer = null;
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Masuk';
      }
      showNotice('Batas waktu login selesai. Silakan coba masuk kembali.');
      return;
    }
    if (btn) {
      btn.disabled = true;
      btn.textContent = `Tunggu ${remaining}d`;
    }
    showNotice(`Terlalu banyak percobaan login gagal. Coba lagi dalam ${remaining} detik.`, true);
    remaining -= 1;
  };
  update();
  loginCooldownTimer = setInterval(update, 1000);
}

async function loginOperator() {
  const input = document.getElementById('passcode-input');
  const res = await fetch('/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode: input.value }),
  });
  if (!res.ok) {
    let payload = null;
    try {
      payload = await res.json();
    } catch (_err) {
      payload = null;
    }
    if (res.status === 429) {
      const retryHeader = Number(res.headers.get('Retry-After') || 0);
      const retryBody = Number(payload?.error?.details?.retryAfterSec || 0);
      startLoginCooldown(retryBody || retryHeader || 60);
      return;
    }
    const serverMsg = payload?.error?.message || 'Passcode operator tidak valid.';
    showNotice(serverMsg, true);
    return;
  }
  if (loginCooldownTimer) {
    clearInterval(loginCooldownTimer);
    loginCooldownTimer = null;
  }
  const btn = document.getElementById('btn-login');
  if (btn) {
    btn.disabled = false;
    btn.textContent = 'Masuk';
  }
  const data = await res.json();
  jwtToken = data.token;
  input.value = '';
  showNotice('Sesi operator aktif (JWT tersimpan di memori browser).');
  await fetchStatusSnapshot();
  void fetchReadiness();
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

function renderHardening(hardening) {
  if (!hardening) return;
  const apiW = hardening.api_weight || {};
  const exFlt = hardening.exchange_filters || {};
  const errStats = hardening.error_stats || {};
  const cooldowns = Array.isArray(hardening.active_cooldowns) ? hardening.active_cooldowns : [];

  const used = Number(apiW.used_weight_1m || 0);
  const maxW = Number(apiW.max_weight_1m || 6000);
  const limitPct = Number(apiW.limit_pct || 80);
  const utilPct = Number(apiW.utilization_pct ?? Math.min(100, (used / Math.max(1, maxW)) * 100));
  const throttled = Boolean(apiW.throttled);

  const badgeEl = document.getElementById('hardening-weight-badge');
  const valEl = document.getElementById('hardening-weight-val');
  const barEl = document.getElementById('hardening-weight-bar');
  const subEl = document.getElementById('hardening-weight-sub');
  if (badgeEl) {
    badgeEl.textContent = throttled ? 'DITAHAN' : 'AMAN';
    badgeEl.className = throttled ? 'neg' : utilPct >= limitPct * 0.75 ? 'warn' : 'pos';
  }
  if (valEl) valEl.textContent = `${used} / ${maxW} (${utilPct.toFixed(1)}%)`;
  if (barEl) {
    barEl.style.width = `${Math.max(2, Math.min(100, utilPct))}%`;
    barEl.style.background = throttled ? '#f87171' : utilPct >= limitPct * 0.75 ? '#f0b90b' : '#4ade80';
  }
  if (subEl) subEl.textContent = `Ambang tahan entry: ${limitPct}% · Header x-mbx-used-weight-1m`;

  const srcEl = document.getElementById('hardening-filter-source');
  const cntEl = document.getElementById('hardening-filter-count');
  const fltSubEl = document.getElementById('hardening-filter-sub');
  const isLive = exFlt.source === 'BINANCE_EXCHANGE_INFO';
  if (srcEl) {
    srcEl.textContent = isLive ? 'LIVE CACHE' : 'FALLBACK';
    srcEl.className = isLive ? 'pos' : 'warn';
  }
  if (cntEl) cntEl.textContent = `${Number(exFlt.cached_symbols_count || 0)} Pair Ter-cache`;
  if (fltSubEl) {
    const ttlMin = Math.round(Number(exFlt.ttl_sec || 3600) / 60);
    const refreshed = exFlt.last_refreshed_at
      ? new Date(Number(exFlt.last_refreshed_at) * 1000).toLocaleTimeString('id-ID')
      : 'belum disinkronkan';
    fltSubEl.textContent = `TTL ${ttlMin} menit · Pembaruan: ${refreshed}`;
  }

  const cdBadge = document.getElementById('hardening-cooldown-badge');
  const errEl = document.getElementById('hardening-error-counts');
  const qSubEl = document.getElementById('hardening-queue-sub');
  if (cdBadge) cdBadge.textContent = `Jeda ${Number(hardening.post_confirm_cooldown_sec ?? 5)}d`;
  if (errEl) {
    const tr = Number(errStats.transient_count || 0);
    const ft = Number(errStats.fatal_count || 0);
    errEl.textContent = `Transient: ${tr} · Fatal: ${ft}`;
    errEl.className = `kpi-val ${ft > 0 ? 'neg' : tr > 0 ? 'warn' : ''}`;
  }
  if (qSubEl) {
    if (cooldowns.length > 0) {
      const cdText = cooldowns.map((c) => `${c.symbol} (${c.remaining_sec}d)`).join(', ');
      qSubEl.textContent = `Cooldown aktif: ${cdText}`;
    } else if (errStats.last_error_code) {
      qSubEl.textContent = `Error terakhir [${errStats.last_error_code}]: ${errStats.last_error_message || ''}`;
    } else {
      qSubEl.textContent = 'Antrean per-pair serial aktif · Belum ada error eksekusi.';
    }
  }

  const tbody = document.getElementById('hardening-filters-body');
  if (tbody) {
    tbody.textContent = '';
    const rows = Array.isArray(exFlt.active_filters) ? exFlt.active_filters : [];
    if (rows.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 4;
      td.className = 'meta';
      td.textContent = 'Belum ada filter pair aktif yang dimuat.';
      tr.appendChild(td);
      tbody.appendChild(tr);
    } else {
      for (const f of rows) {
        const tr = document.createElement('tr');
        const tdSym = document.createElement('td');
        tdSym.textContent = String(f.symbol || '');
        const tdTick = document.createElement('td');
        tdTick.className = 'num';
        tdTick.textContent = String(f.tickSize ?? '');
        const tdStep = document.createElement('td');
        tdStep.className = 'num';
        tdStep.textContent = String(f.stepSize ?? '');
        const tdMin = document.createElement('td');
        tdMin.className = 'num pos';
        tdMin.textContent = `${f.minNotional ?? 5} USDT`;
        tr.appendChild(tdSym);
        tr.appendChild(tdTick);
        tr.appendChild(tdStep);
        tr.appendChild(tdMin);
        tbody.appendChild(tr);
      }
    }
  }
}

async function refreshExchangeFilters() {
  if (!jwtToken) return showNotice('Masuk sebagai operator terlebih dahulu.', true);
  const btn = document.getElementById('btn-refresh-filters');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Menyegarkan...';
  }
  try {
    const res = await fetch('/api/v1/exchange/filters/refresh', {
      method: 'POST',
      headers: authHeaders(),
    });
    if (!res.ok) {
      showNotice('Gagal menyegarkan filter exchangeInfo.', true);
      return;
    }
    const data = await res.json();
    const count = Number(data.updated || data.snapshot?.cached_symbols_count || 0);
    showNotice(`Filter exchangeInfo diperbarui (${count} pair ter-cache).`);
    await fetchStatusSnapshot();
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Segarkan Filter Exchange';
    }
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

  renderHardening(snap.hardening);
  renderPhase5(snap);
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

function renderPhase5(snap) {
  const tbEnabled = Boolean(snap.trailing_buy_enabled);
  const gridEnabled = Boolean(snap.grid_take_profit_enabled);
  const watches = Array.isArray(snap.trailing_buy_watches) ? snap.trailing_buy_watches : [];
  const steps = Array.isArray(snap.grid_sell_steps) ? snap.grid_sell_steps : [];
  const overrides = snap.symbol_overrides && typeof snap.symbol_overrides === 'object' ? snap.symbol_overrides : {};

  const summaryEl = document.getElementById('phase5-summary');
  if (summaryEl) {
    summaryEl.textContent = `Trailing Buy: ${tbEnabled ? 'AKTIF' : 'OFF'} · Grid TP: ${gridEnabled ? 'AKTIF' : 'OFF'} · ${Object.keys(overrides).length} Override`;
  }

  const tbBadge = document.getElementById('tb-status-badge');
  if (tbBadge) {
    tbBadge.textContent = tbEnabled ? `AKTIF (${Number(snap.trailing_buy_rebound_pct || 0.35)}%)` : 'OFF';
    tbBadge.className = tbEnabled ? 'pos' : 'meta';
  }

  const gridBadge = document.getElementById('grid-status-badge');
  if (gridBadge) {
    gridBadge.textContent = gridEnabled ? `AKTIF (${steps.length} Level)` : 'OFF';
    gridBadge.className = gridEnabled ? 'pos' : 'meta';
  }

  const watchesEl = document.getElementById('tb-watches-list');
  if (watchesEl) {
    watchesEl.textContent = '';
    if (watches.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'meta';
      empty.textContent = 'Belum ada pair dalam pantauan rebound.';
      watchesEl.appendChild(empty);
    } else {
      for (const w of watches) {
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 8px;background:#131822;border:1px solid #1e2634;border-radius:5px;';
        const txt = document.createElement('span');
        txt.textContent = `${w.symbol} · Low ${Number(w.lowest_price).toFixed(4)} -> Target ${Number(w.rebound_target_price).toFixed(4)} (+${w.rebound_pct}%)`;
        const btn = document.createElement('button');
        btn.textContent = 'Batal';
        btn.onclick = () => cancelTrailingBuy(w.symbol);
        row.appendChild(txt);
        row.appendChild(btn);
        watchesEl.appendChild(row);
      }
    }
  }

  const stepsEl = document.getElementById('grid-steps-list');
  if (stepsEl) {
    stepsEl.textContent = '';
    if (steps.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'meta';
      empty.textContent = 'Belum ada level Grid TP dikonfigurasi.';
      stepsEl.appendChild(empty);
    } else {
      for (const s of steps) {
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;justify-content:space-between;padding:4px 8px;background:#131822;border:1px solid #1e2634;border-radius:5px;';
        const left = document.createElement('span');
        left.textContent = `Level #${s.step_index}: Target +${Number(s.target_gain_pct).toFixed(1)}%`;
        const right = document.createElement('span');
        right.className = 'pos';
        right.textContent = `Jual ${Number(s.sell_share_pct).toFixed(0)}%`;
        row.appendChild(left);
        row.appendChild(right);
        stepsEl.appendChild(row);
      }
    }
  }

  const ovBody = document.getElementById('overrides-table-body');
  if (ovBody) {
    ovBody.textContent = '';
    const entries = Object.entries(overrides);
    if (entries.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 6;
      td.className = 'meta';
      td.textContent = 'Belum ada override per-pair — semua pair memakai konfigurasi global.';
      tr.appendChild(td);
      ovBody.appendChild(tr);
    } else {
      for (const [sym, ov] of entries) {
        const tr = document.createElement('tr');
        const tdSym = document.createElement('td');
        tdSym.textContent = sym;
        const tdQuote = document.createElement('td');
        tdQuote.className = 'num';
        tdQuote.textContent = ov.quote_order_usdt != null ? `${ov.quote_order_usdt} USDT` : 'Global';
        const tdTpSl = document.createElement('td');
        tdTpSl.className = 'num';
        tdTpSl.textContent = `${ov.take_profit_pct != null ? `${ov.take_profit_pct}%` : 'Global'} / ${ov.trailing_stop_pct != null ? `${ov.trailing_stop_pct}%` : 'Global'}`;
        const tdRsi = document.createElement('td');
        tdRsi.className = 'num';
        tdRsi.textContent = ov.max_rsi_entry != null ? String(ov.max_rsi_entry) : 'Global';
        const tdFlags = document.createElement('td');
        const tbLabel = ov.trailing_buy_enabled === undefined ? 'Global' : ov.trailing_buy_enabled ? 'ON' : 'OFF';
        const gridLabel = ov.grid_take_profit_enabled === undefined ? 'Global' : ov.grid_take_profit_enabled ? 'ON' : 'OFF';
        tdFlags.textContent = `TB: ${tbLabel} · Grid TP: ${gridLabel}`;
        const tdAct = document.createElement('td');
        tdAct.className = 'num';
        const delBtn = document.createElement('button');
        delBtn.textContent = 'Hapus';
        delBtn.onclick = () => deleteSymbolOverride(sym);
        tdAct.appendChild(delBtn);

        tr.appendChild(tdSym);
        tr.appendChild(tdQuote);
        tr.appendChild(tdTpSl);
        tr.appendChild(tdRsi);
        tr.appendChild(tdFlags);
        tr.appendChild(tdAct);
        ovBody.appendChild(tr);
      }
    }
  }
}

async function saveSymbolOverride() {
  if (!jwtToken) return showNotice('Masuk sebagai operator terlebih dahulu.', true);
  const symbol = document.getElementById('ov-symbol').value.trim().toUpperCase();
  const payload = {};
  const quoteVal = document.getElementById('ov-quote').value;
  const tpVal = document.getElementById('ov-tp').value;
  const slVal = document.getElementById('ov-sl').value;
  const rsiVal = document.getElementById('ov-rsi').value;
  const tbMode = document.getElementById('ov-tb').value;
  const gridMode = document.getElementById('ov-grid').value;
  if (quoteVal !== '') payload.quoteOrderUsdt = Number(quoteVal);
  if (tpVal !== '') payload.takeProfitPct = Number(tpVal);
  if (slVal !== '') payload.trailingStopPct = Number(slVal);
  if (rsiVal !== '') payload.maxRsiEntry = Number(rsiVal);
  if (tbMode !== 'INHERIT') payload.trailingBuyEnabled = tbMode === 'ON';
  if (gridMode !== 'INHERIT') payload.gridTakeProfitEnabled = gridMode === 'ON';

  const res = await fetch(`/api/v1/config/symbol-override/${encodeURIComponent(symbol)}`, {
    method: 'PUT',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    let errMsg = 'Gagal menyimpan override pair.';
    try {
      const data = await res.json();
      const firstIssue = data?.error?.details?.issues?.[0]?.message;
      errMsg = firstIssue || data?.error?.message || errMsg;
    } catch (_err) {
      // ignore parse failure
    }
    return showNotice(errMsg, true);
  }
  showNotice(`Override per-pair ${symbol} berhasil disimpan.`);
  await fetchStatusSnapshot();
}

async function deleteSymbolOverride(symbol) {
  if (!jwtToken) return;
  const res = await fetch(`/api/v1/config/symbol-override/${encodeURIComponent(symbol)}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  if (res.ok) {
    showNotice(`Override ${symbol} dihapus (kembali ke global).`);
    await fetchStatusSnapshot();
  }
}

async function cancelTrailingBuy(symbol) {
  if (!jwtToken) return;
  const res = await fetch(`/api/v1/trailing-buy/${encodeURIComponent(symbol)}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  if (res.ok) {
    showNotice(`Watch Trailing Buy ${symbol} dibatalkan.`);
    await fetchStatusSnapshot();
  }
}

function renderReadiness(report) {
  if (!report) return;
  const badge = document.getElementById('ops-verdict-badge');
  if (badge) {
    const verdict = String(report.verdict || 'CAUTION');
    badge.textContent = `${verdict} · Skor ${Number(report.score || 0)}/100 (${report.pass_count || 0} PASS, ${report.warn_count || 0} WARN, ${report.fail_count || 0} FAIL)`;
    badge.className = `mono ${verdict === 'READY' ? 'pos' : verdict === 'BLOCKED' ? 'neg' : 'warn'}`;
  }

  const checksGrid = document.getElementById('ops-checks-grid');
  if (checksGrid) {
    checksGrid.textContent = '';
    const checks = Array.isArray(report.checks) ? report.checks : [];
    for (const c of checks) {
      const card = document.createElement('div');
      card.className = 'kpi';
      const head = document.createElement('div');
      head.className = 'kpi-head';
      const lbl = document.createElement('span');
      lbl.className = 'kpi-label';
      lbl.textContent = String(c.label || '');
      const st = document.createElement('span');
      st.style.fontSize = '11px';
      st.className = c.status === 'PASS' ? 'pos' : c.status === 'FAIL' ? 'neg' : 'warn';
      st.textContent = String(c.status || 'WARN');
      head.appendChild(lbl);
      head.appendChild(st);
      const det = document.createElement('div');
      det.className = 'kpi-sub';
      det.textContent = String(c.detail || '');
      card.appendChild(head);
      card.appendChild(det);
      checksGrid.appendChild(card);
    }
  }

  const tbody = document.getElementById('ops-backups-body');
  if (tbody) {
    tbody.textContent = '';
    const backups = Array.isArray(report.backups) ? report.backups : [];
    if (backups.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 3;
      td.className = 'meta';
      td.textContent = 'Belum ada snapshot backup SQLite. Klik "Buat Backup SQLite" untuk membuat arsip pertama.';
      tr.appendChild(td);
      tbody.appendChild(tr);
    } else {
      for (const b of backups) {
        const tr = document.createElement('tr');
        const tdName = document.createElement('td');
        tdName.textContent = String(b.filename || '');
        const tdSize = document.createElement('td');
        tdSize.className = 'num';
        tdSize.textContent = `${Math.max(1, Math.round(Number(b.size_bytes || 0) / 1024))} KB`;
        const tdTime = document.createElement('td');
        tdTime.className = 'num';
        tdTime.textContent = b.created_at
          ? new Date(Number(b.created_at) * 1000).toLocaleString('id-ID')
          : '-';
        tr.appendChild(tdName);
        tr.appendChild(tdSize);
        tr.appendChild(tdTime);
        tbody.appendChild(tr);
      }
    }
  }
}

async function fetchReadiness() {
  if (!jwtToken) return;
  const res = await fetch('/api/v1/ops/readiness', { headers: authHeaders() });
  if (res.ok) {
    renderReadiness(await res.json());
  }
}

async function createSqliteBackup() {
  if (!jwtToken) return showNotice('Masuk sebagai operator terlebih dahulu.', true);
  const btn = document.getElementById('btn-create-backup');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Membuat Backup...';
  }
  try {
    const res = await fetch('/api/v1/ops/backup', {
      method: 'POST',
      headers: authHeaders(),
    });
    if (!res.ok) {
      showNotice('Gagal membuat snapshot backup SQLite.', true);
      return;
    }
    const data = await res.json();
    const fname = data?.created?.filename || 'bot_audit.db';
    showNotice(`Snapshot SQLite WAL dibuat: ${fname}`);
    if (data?.readiness) {
      renderReadiness(data.readiness);
    } else {
      await fetchReadiness();
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Buat Backup SQLite';
    }
  }
}
