import 'dotenv/config';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer as createViteServer } from 'vite';
import { AuditDatabase } from './src/server/database';
import { OperatorAuthService } from './src/server/auth';
import { sendApiError } from './src/server/apiError';
import { TradingEngine } from './src/server/tradingEngine';
import {
  createPythonBundleZip,
  listPythonBundleFiles,
  readPythonBundleFile,
} from './src/server/pythonBundle';

const MAX_WS_BUFFERED_BYTES = 256 * 1024;
const WS_SUBPROTOCOL_NAME = 'binance-console';

interface ClientSocketMeta {
  authenticated: boolean;
  lagged: boolean;
}

async function bootstrap() {
  const app = express();
  app.use(express.json({ limit: '256kb' }));

  const db = new AuditDatabase();
  const auth = new OperatorAuthService(db);
  const engine = new TradingEngine(db);
  engine.setOperatorAuthProvider(() => !auth.requiresFirstRunSetup());
  engine.start();

  // --- Auth Endpoints ---
  app.get('/api/v1/auth/status', (req, res) => {
    const token = auth.extractBearer(req);
    const verified = auth.verifyToken(token);
    res.json({
      requiresSetup: auth.requiresFirstRunSetup(),
      envPasscodeActive: auth.isEnvPasscodeActive(),
      authenticated: verified !== null,
    });
  });

  app.post('/api/v1/auth/setup', (req, res) => {
    const passcode = typeof req.body?.passcode === 'string' ? req.body.passcode : '';
    const result = auth.claimFirstRunPasscode(passcode);
    if (!result.ok) {
      sendApiError(res, 400, 'AUTH_SETUP_FAILED', result.error ?? 'Gagal menyimpan passcode.');
      return;
    }
    res.json({ token: result.token });
  });

  app.post('/api/v1/auth/login', (req, res) => {
    const passcode = typeof req.body?.passcode === 'string' ? req.body.passcode : '';
    const clientKey = auth.extractClientKey(req);
    const result = auth.login(passcode, clientKey);
    if (!result.ok) {
      if (result.rateLimited) {
        if (result.retryAfterSec) {
          res.setHeader('Retry-After', String(result.retryAfterSec));
        }
        sendApiError(
          res,
          429,
          'RATE_LIMITED',
          result.error ?? 'Terlalu banyak percobaan login gagal.',
          { retryAfterSec: result.retryAfterSec ?? 900 }
        );
        return;
      }
      sendApiError(
        res,
        401,
        'INVALID_PASSCODE',
        result.error ?? 'Passcode operator tidak valid.',
        result.remainingAttempts !== undefined
          ? { remainingAttempts: result.remainingAttempts }
          : undefined
      );
      return;
    }
    res.json({ token: result.token });
  });

  let getWsClientCount = () => 0;

  // --- Read-Only Telemetry, Health & Observability Endpoints ---
  app.get('/api/v1/health', (_req, res) => {
    res.json(engine.getHealthReadiness(getWsClientCount()));
  });

  app.get('/api/v1/ops/readiness', (_req, res) => {
    res.json(engine.getProductionReadiness(!auth.requiresFirstRunSetup()));
  });

  app.post('/api/v1/ops/backup', auth.requireOperator, (_req, res) => {
    try {
      const backup = engine.createDatabaseBackup(7);
      res.status(201).json({
        ...backup,
        readiness: engine.getProductionReadiness(!auth.requiresFirstRunSetup()),
      });
    } catch (err) {
      sendApiError(res, 500, 'BACKUP_FAILED', (err as Error).message || 'Gagal membuat backup SQLite.');
    }
  });

  app.get('/metrics', (_req, res) => {
    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.send(engine.getPrometheusMetrics(getWsClientCount()));
  });

  app.get('/api/v1/status', (_req, res) => {
    res.json(engine.getSnapshot());
  });

  app.get('/api/v1/protections', (_req, res) => {
    res.json(engine.getProtections());
  });

  app.post('/api/v1/symbol', (req, res) => {
    const symbol = typeof req.body?.symbol === 'string' ? req.body.symbol : '';
    const selected = engine.setSelectedSymbol(symbol);
    res.json({ selectedSymbol: selected });
  });

  // --- Protected Operator Control Endpoints (JWT Bearer Required) ---
  app.post('/api/v1/control/toggle', auth.requireOperator, (_req, res) => {
    const isRunning = engine.toggleRunning();
    res.json({ isRunning });
  });

  app.post('/api/v1/control/panic-exit', auth.requireOperator, async (_req, res) => {
    const summary = await engine.triggerPanicExit('Operator');
    res.json({ status: 'triggered', summary });
  });

  app.post('/api/v1/control/simulate-signal', auth.requireOperator, async (req, res) => {
    const symbol =
      typeof req.body?.symbol === 'string' ? req.body.symbol : engine.getSnapshot().selectedSymbol;
    const result = await engine.triggerManualSignal(symbol);
    if (!result.ok) {
      sendApiError(res, 400, 'SIGNAL_REJECTED', result.message);
      return;
    }
    res.json({ ok: true, message: result.message });
  });

  app.post('/api/v1/control/force-sell', auth.requireOperator, async (req, res) => {
    const symbol = typeof req.body?.symbol === 'string' ? req.body.symbol : '';
    if (!symbol) {
      sendApiError(res, 400, 'VALIDATION_ERROR', 'Parameter symbol wajib diisi.', {
        issues: [{ field: 'symbol', message: 'Symbol wajib diisi.' }],
      });
      return;
    }
    const summary = await engine.forceSellPosition(symbol, 'Operator');
    res.json({ ok: true, summary });
  });

  app.post('/api/v1/orders/:orderId/cancel', auth.requireOperator, async (req, res) => {
    const orderId = Number(req.params.orderId);
    if (!Number.isInteger(orderId) || orderId <= 0) {
      sendApiError(res, 400, 'VALIDATION_ERROR', 'Order ID tidak valid.');
      return;
    }
    const result = await engine.cancelTrackedOrder(orderId);
    if (!result.ok) {
      sendApiError(res, 404, 'ORDER_NOT_FOUND', result.message);
      return;
    }
    res.json(result);
  });

  app.put('/api/v1/config', auth.requireOperator, (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const result = engine.updateConfig(body);
    if (!result.ok) {
      sendApiError(
        res,
        400,
        'VALIDATION_ERROR',
        result.issues[0]?.message ?? 'Konfigurasi tidak valid.',
        { issues: result.issues }
      );
      return;
    }
    res.json({ config: result.config });
  });

  app.put('/api/v1/config/symbol-override/:symbol', auth.requireOperator, (req, res) => {
    const symbol = String(req.params.symbol ?? '').trim().toUpperCase();
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const result = engine.upsertSymbolOverride(symbol, body);
    if (!result.ok) {
      sendApiError(
        res,
        400,
        'VALIDATION_ERROR',
        result.issues[0]?.message ?? 'Override pair tidak valid.',
        { issues: result.issues }
      );
      return;
    }
    res.json({ symbol, config: result.config });
  });

  app.delete('/api/v1/config/symbol-override/:symbol', auth.requireOperator, (req, res) => {
    const symbol = String(req.params.symbol ?? '').trim().toUpperCase();
    const result = engine.deleteSymbolOverride(symbol);
    if (!result.removed) {
      sendApiError(res, 404, 'OVERRIDE_NOT_FOUND', `Override untuk '${symbol}' tidak ditemukan.`);
      return;
    }
    res.json({ removed: true, symbol, config: result.config });
  });

  app.delete('/api/v1/trailing-buy/:symbol', auth.requireOperator, (req, res) => {
    const symbol = String(req.params.symbol ?? '').trim().toUpperCase();
    const removed = engine.cancelTrailingBuyWatch(symbol);
    if (!removed) {
      sendApiError(res, 404, 'WATCH_NOT_FOUND', `Tidak ada pantauan Trailing Buy aktif untuk '${symbol}'.`);
      return;
    }
    res.json({ canceled: true, symbol });
  });

  // --- Protected Pair Lock Endpoints ---
  app.post('/api/v1/protections/lock', auth.requireOperator, (req, res) => {
    const symbol = typeof req.body?.symbol === 'string' ? req.body.symbol.trim().toUpperCase() : '';
    const durationMinutes = Number(req.body?.durationMinutes ?? 30);
    const reason =
      typeof req.body?.reason === 'string' && req.body.reason.trim().length > 0
        ? req.body.reason.trim().slice(0, 120)
        : 'Kunci manual oleh operator';

    const issues = [];
    if (!symbol || (symbol !== '*' && !/^[A-Z0-9]{2,12}USDT$/.test(symbol))) {
      issues.push({
        field: 'lock.symbol',
        message: 'Pilih pair USDT valid atau "*" untuk kunci global.',
      });
    }
    if (!Number.isFinite(durationMinutes) || durationMinutes < 1 || durationMinutes > 1440) {
      issues.push({
        field: 'lock.durationMinutes',
        message: 'Durasi kunci harus antara 1 hingga 1440 menit.',
      });
    }
    if (issues.length > 0) {
      sendApiError(res, 400, 'VALIDATION_ERROR', issues[0].message, { issues });
      return;
    }

    const lock = engine.lockPair(symbol, Math.round(durationMinutes), reason, 'MANUAL');
    res.status(201).json({ lock, protections: engine.getProtections() });
  });

  app.delete('/api/v1/protections/lock/:id', auth.requireOperator, (req, res) => {
    const id = String(req.params.id ?? '').trim();
    const result = engine.unlockPair(id);
    if (!result.removed) {
      sendApiError(res, 404, 'LOCK_NOT_FOUND', `Kunci '${id}' tidak ditemukan atau sudah kedaluwarsa.`);
      return;
    }
    res.json({ removed: true, lock: result.lock, protections: engine.getProtections() });
  });

  // --- Phase 2: Analytics, CSV Export, Backtest & Reconciliation Endpoints ---
  app.get('/api/v1/analytics', (_req, res) => {
    res.json(engine.getAnalytics());
  });

  app.get('/api/v1/trades/export.csv', (_req, res) => {
    const csv = engine.exportTradesCsv();
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="binance_bot_audit_trades.csv"');
    res.send(csv);
  });

  app.post('/api/v1/backtest', async (req, res) => {
    const snap = engine.getSnapshot();
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const symbol = typeof b.symbol === 'string' ? b.symbol.trim().toUpperCase() : snap.selectedSymbol;
    const interval = ['1m', '5m', '15m', '1h'].includes(b.interval) ? b.interval : '5m';
    const preset = ['VOLATILITY_BREAKOUT', 'EMA_MACD_TREND', 'BB_MEAN_REVERSION'].includes(b.preset)
      ? b.preset
      : snap.config.strategyPreset;
    const limit = Number(b.limit ?? 240);
    const initialCapitalUsdt = Number(b.initialCapitalUsdt ?? 10000);
    const quoteOrderUsdt = Number(b.quoteOrderUsdt ?? snap.config.quoteOrderUsdt);
    const takeProfitPct = Number(b.takeProfitPct ?? snap.config.takeProfitPct);
    const trailingStopPct = Number(b.trailingStopPct ?? snap.config.trailingStopPct);
    const gainThresholdPct = Number(b.gainThresholdPct ?? snap.config.gainThresholdPct);
    const maxRsiEntry = Number(b.maxRsiEntry ?? snap.config.maxRsiEntry);
    const feeRatePct = Number(b.feeRatePct ?? snap.config.feeRatePct);
    const slippageBps = Number(b.slippageBps ?? 5);
    const enableProtections = Boolean(b.enableProtections ?? true);
    const breakevenLockEnabled = Boolean(b.breakevenLockEnabled ?? snap.config.breakevenLockEnabled);
    const breakevenTriggerPct = Number(b.breakevenTriggerPct ?? snap.config.breakevenTriggerPct);
    const breakevenOffsetPct = Number(b.breakevenOffsetPct ?? snap.config.breakevenOffsetPct);
    const maxHoldMinutes = Number(b.maxHoldMinutes ?? snap.config.maxHoldMinutes);

    const issues: Array<{ field: string; message: string }> = [];
    if (!/^[A-Z0-9]{2,12}USDT$/.test(symbol)) {
      issues.push({ field: 'symbol', message: 'Simbol pair USDT tidak valid.' });
    }
    if (!Number.isFinite(limit) || limit < 40 || limit > 500) {
      issues.push({ field: 'limit', message: 'Jumlah candle harus antara 40 hingga 500.' });
    }
    if (!Number.isFinite(initialCapitalUsdt) || initialCapitalUsdt < 50) {
      issues.push({ field: 'initialCapitalUsdt', message: 'Modal awal minimal 50 USDT.' });
    }
    if (!Number.isFinite(trailingStopPct) || !Number.isFinite(takeProfitPct) || trailingStopPct <= 0 || trailingStopPct >= takeProfitPct) {
      issues.push({ field: 'trailingStopPct', message: 'Trailing Stop-Loss (%) harus lebih kecil dari Take-Profit (%).' });
    }
    if (!Number.isFinite(slippageBps) || slippageBps < 0 || slippageBps > 200) {
      issues.push({ field: 'slippageBps', message: 'Slippage harus antara 0 hingga 200 bps.' });
    }
    if (issues.length > 0) {
      sendApiError(res, 400, 'VALIDATION_ERROR', issues[0].message, { issues });
      return;
    }

    try {
      const result = await engine.runHistoricalBacktest({
        symbol,
        interval,
        limit,
        preset,
        initialCapitalUsdt,
        quoteOrderUsdt,
        takeProfitPct,
        trailingStopPct,
        gainThresholdPct,
        maxRsiEntry,
        feeRatePct,
        slippageBps,
        enableProtections,
        breakevenLockEnabled,
        breakevenTriggerPct,
        breakevenOffsetPct,
        maxHoldMinutes,
      });
      res.json(result);
    } catch (err) {
      sendApiError(res, 500, 'BACKTEST_FAILED', (err as Error).message || 'Gagal menjalankan backtest.');
    }
  });

  app.post('/api/v1/backtest/compare', async (req, res) => {
    const snap = engine.getSnapshot();
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const symbol = typeof b.symbol === 'string' ? b.symbol.trim().toUpperCase() : snap.selectedSymbol;
    const interval = ['1m', '5m', '15m', '1h'].includes(b.interval) ? b.interval : '5m';
    const limit = Number(b.limit ?? 240);
    const initialCapitalUsdt = Number(b.initialCapitalUsdt ?? 10000);
    const quoteOrderUsdt = Number(b.quoteOrderUsdt ?? snap.config.quoteOrderUsdt);
    const takeProfitPct = Number(b.takeProfitPct ?? snap.config.takeProfitPct);
    const trailingStopPct = Number(b.trailingStopPct ?? snap.config.trailingStopPct);
    const gainThresholdPct = Number(b.gainThresholdPct ?? snap.config.gainThresholdPct);
    const maxRsiEntry = Number(b.maxRsiEntry ?? snap.config.maxRsiEntry);
    const feeRatePct = Number(b.feeRatePct ?? snap.config.feeRatePct);
    const slippageBps = Number(b.slippageBps ?? 5);
    const enableProtections = Boolean(b.enableProtections ?? true);
    const breakevenLockEnabled = Boolean(b.breakevenLockEnabled ?? snap.config.breakevenLockEnabled);
    const breakevenTriggerPct = Number(b.breakevenTriggerPct ?? snap.config.breakevenTriggerPct);
    const breakevenOffsetPct = Number(b.breakevenOffsetPct ?? snap.config.breakevenOffsetPct);
    const maxHoldMinutes = Number(b.maxHoldMinutes ?? snap.config.maxHoldMinutes);

    const issues: Array<{ field: string; message: string }> = [];
    if (!/^[A-Z0-9]{2,12}USDT$/.test(symbol)) {
      issues.push({ field: 'symbol', message: 'Simbol pair USDT tidak valid.' });
    }
    if (!Number.isFinite(limit) || limit < 40 || limit > 500) {
      issues.push({ field: 'limit', message: 'Jumlah candle harus antara 40 hingga 500.' });
    }
    if (!Number.isFinite(trailingStopPct) || !Number.isFinite(takeProfitPct) || trailingStopPct <= 0 || trailingStopPct >= takeProfitPct) {
      issues.push({ field: 'trailingStopPct', message: 'Trailing Stop-Loss (%) harus lebih kecil dari Take-Profit (%).' });
    }
    if (issues.length > 0) {
      sendApiError(res, 400, 'VALIDATION_ERROR', issues[0].message, { issues });
      return;
    }

    try {
      const comparison = await engine.runHistoricalBacktestComparison({
        symbol,
        interval,
        limit,
        initialCapitalUsdt,
        quoteOrderUsdt,
        takeProfitPct,
        trailingStopPct,
        gainThresholdPct,
        maxRsiEntry,
        feeRatePct,
        slippageBps,
        enableProtections,
        breakevenLockEnabled,
        breakevenTriggerPct,
        breakevenOffsetPct,
        maxHoldMinutes,
      });
      res.json(comparison);
    } catch (err) {
      sendApiError(res, 500, 'BACKTEST_COMPARE_FAILED', (err as Error).message || 'Gagal membandingkan preset.');
    }
  });

  app.post('/api/v1/reconcile', auth.requireOperator, async (_req, res) => {
    const report = await engine.reconcileExchangeState('Operator');
    res.json({ report });
  });

  app.post('/api/v1/exchange/filters/refresh', auth.requireOperator, async (_req, res) => {
    const result = await engine.refreshExchangeFilters(true);
    res.json(result);
  });

  // --- Protected Telegram RPC Console Endpoint ---
  app.post('/api/v1/telegram/command', auth.requireOperator, async (req, res) => {
    const command = typeof req.body?.command === 'string' ? req.body.command.trim() : '';
    if (!command || command.length > 120) {
      sendApiError(res, 400, 'VALIDATION_ERROR', 'Perintah Telegram RPC tidak valid.');
      return;
    }
    const reply = await engine.telegram.executeCommand(command, 'RPC_CONSOLE');
    res.json({ reply });
  });

  // --- Tahap 1: Pre-Flight Go-Live Probes & Config Drift Audit (Read-Only, Zero Order Transmission) ---
  app.post('/api/v1/ops/preflight/signed-probe', async (_req, res) => {
    try {
      const report = await engine.runSignedCredentialProbe();
      res.json(report);
    } catch (err) {
      sendApiError(res, 500, 'SIGNED_PROBE_FAILED', (err as Error).message || 'Gagal menjalankan signed probe.');
    }
  });

  app.post('/api/v1/ops/preflight/order-dry-run', (req, res) => {
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const symbol = typeof b.symbol === 'string' && b.symbol.trim() ? b.symbol.trim().toUpperCase() : undefined;
    if (symbol && !/^[A-Z0-9]{2,12}USDT$/.test(symbol)) {
      sendApiError(res, 400, 'VALIDATION_ERROR', 'Simbol dry-run harus berupa pasangan USDT yang valid.');
      return;
    }
    const quoteOrderUsdt = b.quoteOrderUsdt !== undefined ? Number(b.quoteOrderUsdt) : undefined;
    const takeProfitPct = b.takeProfitPct !== undefined ? Number(b.takeProfitPct) : undefined;
    const referencePrice = b.referencePrice !== undefined ? Number(b.referencePrice) : undefined;
    if (quoteOrderUsdt !== undefined && (!Number.isFinite(quoteOrderUsdt) || quoteOrderUsdt <= 0)) {
      sendApiError(res, 400, 'VALIDATION_ERROR', 'Alokasi notional dry-run harus > 0 USDT.');
      return;
    }
    if (takeProfitPct !== undefined && (!Number.isFinite(takeProfitPct) || takeProfitPct <= 0 || takeProfitPct > 100)) {
      sendApiError(res, 400, 'VALIDATION_ERROR', 'Target Take-Profit (%) dry-run harus antara 0.1 - 100%.');
      return;
    }
    const report = engine.runOrderDryRun({ symbol, quoteOrderUsdt, takeProfitPct, referencePrice });
    res.json(report);
  });

  app.get('/api/v1/ops/preflight/config-drift', (_req, res) => {
    try {
      const report = engine.runConfigDriftAudit();
      res.json(report);
    } catch (err) {
      sendApiError(res, 500, 'CONFIG_DRIFT_FAILED', (err as Error).message || 'Gagal memeriksa drift konfigurasi.');
    }
  });

  // --- Python Bare-Metal v3 Bundle Endpoints ---
  app.get('/api/v1/python-bundle/files', (_req, res) => {
    res.json({ files: listPythonBundleFiles() });
  });

  app.get('/api/v1/python-bundle/file', (req, res) => {
    const relPath = typeof req.query.path === 'string' ? req.query.path : '';
    const file = readPythonBundleFile(relPath);
    if (!file) {
      sendApiError(res, 404, 'FILE_NOT_FOUND', 'Berkas tidak ditemukan.');
      return;
    }
    res.json(file);
  });

  app.get('/api/v1/python-bundle/download', async (_req, res) => {
    try {
      const zipBuffer = await createPythonBundleZip();
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        'attachment; filename="binance_custom_bot_v3_baremetal.zip"'
      );
      res.send(zipBuffer);
    } catch {
      sendApiError(res, 500, 'ZIP_GENERATION_FAILED', 'Gagal membuat arsip ZIP Python bare-metal.');
    }
  });

  // --- Vite Middleware (dev) or Static Dist (prod) ---
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const server = http.createServer(app);

  // --- Real-Time WebSocket Broadcast Gateway (/ws/stream) ---
  // Supports Sec-WebSocket-Protocol: ['binance-console', 'bearer.<jwt>'] and ResyncRequired backpressure.
  const wsRequireAuth = (process.env.WS_REQUIRE_AUTH ?? 'false').toLowerCase() === 'true';
  const clientMeta = new WeakMap<WebSocket, ClientSocketMeta>();

  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => {
      if (protocols.has(WS_SUBPROTOCOL_NAME)) {
        return WS_SUBPROTOCOL_NAME;
      }
      return false;
    },
  });
  getWsClientCount = () => wss.clients.size;

  server.on('upgrade', (request, socket, head) => {
    const urlPath = (request.url ?? '').split('?')[0];
    if (urlPath !== '/ws/stream') {
      socket.destroy();
      return;
    }

    const protocolsHeader = request.headers['sec-websocket-protocol'];
    const hasBearerOffer = auth.extractWebSocketBearer(protocolsHeader) !== null;
    const isAuthenticated = auth.verifyWebSocketProtocols(protocolsHeader);

    if ((wsRequireAuth || hasBearerOffer) && !isAuthenticated) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      clientMeta.set(ws, { authenticated: isAuthenticated, lagged: false });
      wss.emit('connection', ws, request);
    });
  });

  wss.on('connection', (ws: WebSocket) => {
    const meta = clientMeta.get(ws) ?? { authenticated: false, lagged: false };
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          type: 'snapshot',
          authenticated: meta.authenticated,
          data: engine.getSnapshot(),
        })
      );
    }
  });

  engine.subscribe((snapshot) => {
    const payload = JSON.stringify({ type: 'snapshot', data: snapshot });
    for (const client of wss.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      const meta = clientMeta.get(client);
      if (client.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
        if (meta) meta.lagged = true;
        continue;
      }
      if (meta?.lagged) {
        meta.lagged = false;
        client.send(
          JSON.stringify({
            type: 'resync_required',
            reason: 'lagged',
            serverTime: snapshot.serverTime,
          })
        );
        continue;
      }
      client.send(payload);
    }
  });

  const PORT = 3000;
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[Binance Modular Console] Server running on http://0.0.0.0:${PORT}`);
  });
}

bootstrap().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
