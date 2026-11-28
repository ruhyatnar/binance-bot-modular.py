let jwtToken = null;
let ws = null;

async function loginOperator() {
  const input = document.getElementById('passcode-input');
  const res = await fetch('/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode: input.value }),
  });
  if (!res.ok) return;
  const data = await res.json();
  jwtToken = data.token;
  input.value = '';
  connectWebSocket();
}

function renderSparklines(sparklines) {
  const host = document.getElementById('screener-sparklines');
  if (!host || !sparklines) return;
  host.textContent = '';
  const svgNs = 'http://www.w3.org/2000/svg';
  for (const [symbol, series] of Object.entries(sparklines)) {
    if (!Array.isArray(series) || series.length < 2) continue;
    const min = Math.min(...series);
    const max = Math.max(...series);
    const span = max - min || 1;
    const rangePct = min > 0 ? ((max - min) / min) * 100 : 0;
    const up = series[series.length - 1] >= series[0];
    const color = rangePct >= 1.0 ? '#f0b90b' : up ? '#4ade80' : '#f87171';

    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:12px;';

    const label = document.createElement('span');
    label.textContent = `${symbol}  ${series[series.length - 1]}`;
    row.appendChild(label);

    const svg = document.createElementNS(svgNs, 'svg');
    svg.setAttribute('width', '84');
    svg.setAttribute('height', '24');
    svg.setAttribute('viewBox', '0 0 84 24');
    const poly = document.createElementNS(svgNs, 'polyline');
    poly.setAttribute('fill', 'none');
    poly.setAttribute('stroke', color);
    poly.setAttribute('stroke-width', '1.5');
    poly.setAttribute(
      'points',
      series
        .map((v, i) => `${((i / (series.length - 1)) * 84).toFixed(1)},${(21 - ((v - min) / span) * 18).toFixed(1)}`)
        .join(' ')
    );
    svg.appendChild(poly);
    row.appendChild(svg);
    host.appendChild(row);
  }
}

let wsReconnectAttempt = 0;

function nextBackoffMs(attempt) {
  return Math.min(30000, 2000 * Math.pow(2, Math.max(0, attempt)));
}

function renderSnapshot(snap) {
  if (!snap) return;
  document.getElementById('val-balance').textContent = `${Number(snap.balance_usdt || 0).toFixed(2)} USDT`;
  const pnl = Number(snap.daily_pnl || 0);
  document.getElementById('val-pnl').textContent = `${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} USDT`;
  renderSparklines(snap.sparklines);
  const logsEl = document.getElementById('console-logs');
  logsEl.textContent = (snap.logs || []).slice(-25).join('\n');
  logsEl.scrollTop = logsEl.scrollHeight;
}

async function fetchStatusSnapshot() {
  if (!jwtToken) return;
  const res = await fetch('/api/v1/status', {
    headers: { Authorization: `Bearer ${jwtToken}` },
  });
  if (res.ok) {
    renderSnapshot(await res.json());
  }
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
  if (!jwtToken) return;
  const res = await fetch('/api/v1/control/toggle', {
    method: 'POST',
    headers: { Authorization: `Bearer ${jwtToken}` },
  });
  if (res.ok) {
    const data = await res.json();
    document.getElementById('btn-toggle').textContent = data.is_running ? 'Jeda Trading' : 'Lanjutkan Trading';
  }
}

async function triggerPanicExit() {
  if (!jwtToken) return;
  await fetch('/api/v1/control/panic-exit', {
    method: 'POST',
    headers: { Authorization: `Bearer ${jwtToken}` },
  });
}
