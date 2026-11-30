import crypto from 'node:crypto';
import WebSocket from 'ws';
import type { ExecutionMode, TransportPath } from '../types/trading';
import {
  formatOrderPrice,
  formatOrderQuantity,
  validateMinNotional,
  type ExchangeSymbolFilter,
} from '../engine/tradingLogic';
import {
  ApiWeightGuard,
  ExchangeFilterCache,
  classifyExchangeError,
  type ApiWeightStatus,
  type ExchangeFilterCacheSnapshot,
} from '../engine/hardening';
import { buildClientOrderId, nextBackoffMs } from '../engine/orderIdentity';

export const MAX_TRADE_PAGES = 5;

export interface ExecutedOrderResult {
  orderId: number;
  clientOrderId: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  type: 'MARKET' | 'LIMIT';
  status: 'FILLED' | 'OPEN' | 'CANCELED';
  executedQty: number;
  avgPrice: number;
  quoteTotal: number;
  transport: TransportPath;
}

export interface UserDataExecutionEvent {
  eventType: 'executionReport';
  symbol: string;
  orderId: number;
  clientOrderId: string;
  side: 'BUY' | 'SELL';
  orderType: string;
  orderStatus: string;
  executedQty: number;
  lastFilledPrice: number;
  cumulativeQuoteQty: number;
  eventTime: number;
}

export interface UserDataBalanceEvent {
  eventType: 'outboundAccountPosition';
  asset: string;
  free: number;
  locked: number;
  eventTime: number;
}

export type UserDataStreamEvent = UserDataExecutionEvent | UserDataBalanceEvent;

interface PendingWsRequest {
  resolve: (data: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Hybrid Binance Spot execution adapter:
 * - Fast Path: persistent Binance WebSocket API v3 (HMAC-SHA256 signed requests)
 * - Fallback Path: official Binance REST API v3
 * - Paper Path: deterministic fill simulation when credentials are absent or executionMode === 'PAPER'
 */
export class BinanceHybridClient {
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly testnet: boolean;
  private wsApi: WebSocket | null = null;
  private wsApiConnected = false;
  private pendingRequests = new Map<string, PendingWsRequest>();
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectBackoffMs = 2000;
  private nextPaperOrderId = 800001;
  private userStreamWs: WebSocket | null = null;
  private userStreamConnected = false;
  private userStreamListenKey: string | null = null;
  private userStreamKeepaliveTimer: NodeJS.Timeout | null = null;
  private userStreamReconnectTimer: NodeJS.Timeout | null = null;
  private userStreamBackoffMs = 2000;
  private userStreamHandler: ((ev: UserDataStreamEvent) => void) | null = null;
  private readonly filterCache = new ExchangeFilterCache(3600_000);
  private readonly weightGuard = new ApiWeightGuard(6000, 80);
  private onLog: (level: 'INFO' | 'WARN' | 'ERROR' | 'EXEC', module: string, msg: string) => void;

  constructor(
    onLog: (level: 'INFO' | 'WARN' | 'ERROR' | 'EXEC', module: string, msg: string) => void
  ) {
    this.apiKey = process.env.BINANCE_API_KEY?.trim() ?? '';
    this.apiSecret = process.env.BINANCE_API_SECRET?.trim() ?? '';
    this.testnet = (process.env.BINANCE_TESTNET ?? 'true').toLowerCase() !== 'false';
    this.onLog = onLog;
  }

  public setApiWeightLimitPct(limitPct: number): void {
    this.weightGuard.setLimitPct(limitPct);
  }

  public isApiWeightThrottled(): boolean {
    return this.weightGuard.isThrottled();
  }

  public getApiWeightStatus(): ApiWeightStatus {
    return this.weightGuard.getStatus();
  }

  public recordPublicResponseWeight(res: Response): void {
    const header = res.headers.get('x-mbx-used-weight-1m');
    if (header !== null) {
      this.weightGuard.recordHeaderWeight(header);
    } else {
      this.weightGuard.recordEstimatedWeight(2);
    }
  }

  public getSymbolFilter(symbol: string): ExchangeSymbolFilter {
    return this.filterCache.getFilter(symbol);
  }

  public getExchangeFilterSnapshot(activeSymbols: string[]): ExchangeFilterCacheSnapshot {
    return this.filterCache.getSnapshot(activeSymbols);
  }

  /**
   * Fetches and caches Binance /api/v3/exchangeInfo filters (PRICE_FILTER, LOT_SIZE, NOTIONAL/MIN_NOTIONAL).
   * Always uses hardcoded official Binance host (zero user-controlled URL / zero SSRF surface).
   */
  public async refreshExchangeFilters(symbols: string[], force = false): Promise<number> {
    if (!force && !this.filterCache.isExpired()) {
      return 0;
    }
    const clean = Array.from(
      new Set(symbols.map((s) => s.trim().toUpperCase()).filter((s) => /^[A-Z0-9]{2,12}USDT$/.test(s)))
    );
    if (clean.length === 0) return 0;

    const baseHost = this.testnet && this.hasCredentials()
      ? 'https://testnet.binance.vision'
      : 'https://api.binance.com';
    const qs = encodeURIComponent(JSON.stringify(clean));
    const url = `${baseHost}/api/v3/exchangeInfo?symbols=${qs}`;

    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
      this.recordPublicResponseWeight(res);
      if (!res.ok) {
        this.onLog('WARN', 'ExchangeInfo', `Refresh exchangeInfo gagal (HTTP ${res.status}); memakai cache/fallback.`);
        return 0;
      }
      const payload = (await res.json()) as unknown;
      const updated = this.filterCache.updateFromExchangeInfo(payload);
      if (updated > 0) {
        this.onLog(
          'INFO',
          'ExchangeInfo',
          `Filter exchangeInfo ter-cache untuk ${updated} pair (LOT_SIZE, PRICE_FILTER, NOTIONAL).`
        );
      }
      return updated;
    } catch (err) {
      this.onLog(
        'WARN',
        'ExchangeInfo',
        `Tidak dapat menjangkau Binance exchangeInfo (${(err as Error).message}); fallback filter lokal aktif.`
      );
      return 0;
    }
  }

  public hasCredentials(): boolean {
    return this.apiKey.length > 0 && this.apiSecret.length > 0;
  }

  public isTestnet(): boolean {
    return this.testnet;
  }

  public getApiSecretForProbe(): string {
    return this.apiSecret;
  }

  /**
   * Measures local vs Binance server clock skew via public GET /api/v3/time (no credentials needed).
   */
  public async measureServerClockOffset(
    mode: ExecutionMode
  ): Promise<{ ok: boolean; offsetMs: number | null; rttMs: number; host: string; error?: string }> {
    const useTestnet = mode === 'TESTNET' || (mode !== 'MAINNET' && this.testnet);
    const host = useTestnet ? 'https://testnet.binance.vision' : 'https://api.binance.com';
    const t0 = Date.now();
    try {
      const res = await fetch(`${host}/api/v3/time`, { signal: AbortSignal.timeout(5000) });
      const t1 = Date.now();
      this.recordPublicResponseWeight(res);
      if (!res.ok) {
        return {
          ok: false,
          offsetMs: null,
          rttMs: t1 - t0,
          host,
          error: `HTTP ${res.status}`,
        };
      }
      const data = (await res.json()) as { serverTime?: number };
      const serverTime = Number(data?.serverTime);
      if (!Number.isFinite(serverTime) || serverTime <= 0) {
        return {
          ok: false,
          offsetMs: null,
          rttMs: t1 - t0,
          host,
          error: 'serverTime tidak valid',
        };
      }
      const midLocal = Math.round((t0 + t1) / 2);
      return {
        ok: true,
        offsetMs: midLocal - serverTime,
        rttMs: t1 - t0,
        host,
      };
    } catch (err) {
      return {
        ok: false,
        offsetMs: null,
        rttMs: Date.now() - t0,
        host,
        error: (err as Error).message,
      };
    }
  }

  /**
   * Read-only signed GET /api/v3/account probe. Never places or cancels orders.
   */
  public async probeSignedAccountRead(): Promise<{
    ok: boolean;
    canTrade?: boolean;
    usdtFree?: number;
    error?: string;
  }> {
    if (!this.hasCredentials()) {
      return { ok: false, error: 'Kredensial Binance belum dikonfigurasi.' };
    }
    try {
      const account = (await this.sendRestRequest('GET', '/api/v3/account', {})) as {
        canTrade?: boolean;
        balances?: Array<{ asset?: string; free?: string }>;
      };
      const usdtRow = account.balances?.find((b) => b.asset === 'USDT');
      const usdtFree = usdtRow ? Number.parseFloat(String(usdtRow.free ?? '0')) : 0;
      return {
        ok: true,
        canTrade: Boolean(account.canTrade),
        usdtFree: Number.isFinite(usdtFree) ? usdtFree : 0,
      };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  public isWsApiConnected(): boolean {
    return this.wsApiConnected;
  }

  public isUserDataStreamConnected(): boolean {
    return this.userStreamConnected;
  }

  private getRestBaseUrl(): string {
    return this.testnet ? 'https://testnet.binance.vision' : 'https://api.binance.com';
  }

  private getWsApiUrl(): string {
    return this.testnet
      ? 'wss://ws-api.testnet.binance.vision/ws-api/v3'
      : 'wss://ws-api.binance.com:443/ws-api/v3';
  }

  private getWsStreamBaseUrl(): string {
    return this.testnet
      ? 'wss://stream.testnet.binance.vision/ws'
      : 'wss://stream.binance.com:9443/ws';
  }

  public startWsApi(): void {
    if (!this.hasCredentials()) return;
    if (this.wsApi && this.wsApi.readyState === WebSocket.OPEN) return;

    try {
      const url = this.getWsApiUrl();
      this.wsApi = new WebSocket(url);

      this.wsApi.on('open', () => {
        this.wsApiConnected = true;
        this.reconnectBackoffMs = 2000;
        this.onLog('INFO', 'WSClient', `Jalur Fast-Path Binance WebSocket API terhubung (${this.testnet ? 'Testnet' : 'Mainnet'})`);
      });

      this.wsApi.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString()) as {
            id?: string;
            status?: number;
            result?: Record<string, unknown>;
            error?: { code: number; msg: string };
          };
          if (!msg.id) return;
          const pending = this.pendingRequests.get(msg.id);
          if (!pending) return;
          clearTimeout(pending.timer);
          this.pendingRequests.delete(msg.id);
          if (msg.status === 200 && msg.result) {
            pending.resolve(msg.result);
          } else {
            const errCode = msg.error?.code ?? msg.status;
            const err = new Error(
              `${errCode !== undefined ? `[${errCode}] ` : ''}${msg.error?.msg ?? `WS API status ${msg.status}`}`
            ) as Error & { code?: number };
            err.code = errCode;
            pending.reject(err);
          }
        } catch {
          // Ignore malformed frame
        }
      });

      this.wsApi.on('close', () => {
        this.wsApiConnected = false;
        this.scheduleReconnect();
      });

      this.wsApi.on('error', () => {
        this.wsApiConnected = false;
      });
    } catch {
      this.wsApiConnected = false;
    }
  }

  private scheduleReconnect(): void {
    if (!this.hasCredentials() || this.reconnectTimer) return;
    const delay = this.reconnectBackoffMs;
    this.reconnectBackoffMs = nextBackoffMs(this.reconnectBackoffMs, 30000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.startWsApi();
    }, delay);
  }

  public startUserDataStream(onEvent: (ev: UserDataStreamEvent) => void): void {
    if (!this.hasCredentials()) return;
    this.userStreamHandler = onEvent;
    if (this.userStreamWs && this.userStreamWs.readyState === WebSocket.OPEN) return;
    void this.connectUserDataStream();
  }

  public stopUserDataStream(): void {
    this.userStreamHandler = null;
    this.userStreamConnected = false;
    this.userStreamListenKey = null;
    if (this.userStreamKeepaliveTimer) {
      clearInterval(this.userStreamKeepaliveTimer);
      this.userStreamKeepaliveTimer = null;
    }
    if (this.userStreamReconnectTimer) {
      clearTimeout(this.userStreamReconnectTimer);
      this.userStreamReconnectTimer = null;
    }
    if (this.userStreamWs) {
      try {
        this.userStreamWs.close();
      } catch {
        // Ignore close error
      }
      this.userStreamWs = null;
    }
  }

  /**
   * Connects to Binance Spot User Data Stream using the modern WebSocket API v3
   * `userDataStream.subscribe.signature` (HMAC-SHA256) protocol, replacing the
   * retired REST `/api/v3/userDataStream` listenKey endpoint (HTTP 410 Gone).
   */
  private async connectUserDataStream(): Promise<void> {
    if (!this.hasCredentials() || !this.userStreamHandler) return;
    try {
      const ws = new WebSocket(this.getWsApiUrl(), {
        handshakeTimeout: 5000,
      });
      this.userStreamWs = ws;
      const subscribeId = crypto.randomUUID();

      ws.on('open', () => {
        const subParams: Record<string, string | number> = {
          apiKey: this.apiKey,
          timestamp: Date.now(),
          recvWindow: 5000,
        };
        subParams.signature = this.signParams(subParams);
        ws.send(
          JSON.stringify({
            id: subscribeId,
            method: 'userDataStream.subscribe.signature',
            params: subParams,
          })
        );
        if (this.userStreamKeepaliveTimer) clearInterval(this.userStreamKeepaliveTimer);
        this.userStreamKeepaliveTimer = setInterval(() => {
          if (this.userStreamWs && this.userStreamWs.readyState === WebSocket.OPEN) {
            try {
              this.userStreamWs.ping();
            } catch {
              // Ignore ping errors; close handler schedules reconnect
            }
          }
        }, 20_000);
      });

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
          // Handle subscription acknowledgement
          if (msg.id === subscribeId) {
            if (msg.status === 200) {
              const result = (msg.result ?? {}) as Record<string, unknown>;
              this.userStreamListenKey =
                result.subscriptionId !== undefined ? `sub:${result.subscriptionId}` : 'sub:0';
              this.userStreamConnected = true;
              this.userStreamBackoffMs = 2000;
              this.onLog(
                'INFO',
                'UserStream',
                `Binance User Data Stream WS API v3 (executionReport) terhubung (${this.testnet ? 'Testnet' : 'Mainnet'}).`
              );
            } else {
              const errObj = (msg.error ?? {}) as { code?: number; msg?: string };
              this.onLog(
                'WARN',
                'UserStream',
                `Subscribe User Data Stream ditolak (${errObj.code ?? msg.status}): ${errObj.msg ?? 'error'}`
              );
              ws.close();
            }
            return;
          }

          // Unwrap WS API v3 event envelope: { subscriptionId, event: { e: 'executionReport', ... } }
          const evObj = (
            msg.event && typeof msg.event === 'object' ? msg.event : msg
          ) as Record<string, unknown>;

          if (evObj.e === 'eventStreamTerminated' || evObj.e === 'listenKeyExpired') {
            this.onLog('WARN', 'UserStream', 'User Data Stream diakhiri server; menyambungkan ulang...');
            ws.close();
            return;
          }

          if (evObj.e === 'executionReport' && this.userStreamHandler) {
            const lastPrice = parseFloat(String(evObj.L ?? '0'));
            const orderPrice = parseFloat(String(evObj.p ?? '0'));
            const execQty = parseFloat(String(evObj.z ?? '0'));
            const cumQuote = parseFloat(String(evObj.Z ?? '0'));
            const resolvedPrice =
              execQty > 0 && cumQuote > 0
                ? cumQuote / execQty
                : lastPrice > 0
                  ? lastPrice
                  : orderPrice;
            this.userStreamHandler({
              eventType: 'executionReport',
              symbol: String(evObj.s ?? '').toUpperCase(),
              orderId: Number(evObj.i ?? 0),
              clientOrderId: String(evObj.c ?? ''),
              side: evObj.S === 'SELL' ? 'SELL' : 'BUY',
              orderType: String(evObj.o ?? ''),
              orderStatus: String(evObj.X ?? ''),
              executedQty: Number.isFinite(execQty) ? execQty : 0,
              lastFilledPrice: Number.isFinite(resolvedPrice) ? resolvedPrice : 0,
              cumulativeQuoteQty: Number.isFinite(cumQuote) ? cumQuote : 0,
              eventTime: Number(evObj.E ?? Date.now()),
            });
          } else if (evObj.e === 'outboundAccountPosition' && Array.isArray(evObj.B) && this.userStreamHandler) {
            for (const bal of evObj.B as Array<{ a?: string; f?: string; l?: string }>) {
              if (bal.a === 'USDT') {
                this.userStreamHandler({
                  eventType: 'outboundAccountPosition',
                  asset: 'USDT',
                  free: parseFloat(String(bal.f ?? '0')),
                  locked: parseFloat(String(bal.l ?? '0')),
                  eventTime: Number(evObj.E ?? Date.now()),
                });
              }
            }
          }
        } catch {
          // Ignore malformed user data frame
        }
      });

      ws.on('close', () => {
        this.userStreamConnected = false;
        if (this.userStreamKeepaliveTimer) {
          clearInterval(this.userStreamKeepaliveTimer);
          this.userStreamKeepaliveTimer = null;
        }
        this.scheduleUserStreamReconnect();
      });

      ws.on('error', () => {
        this.userStreamConnected = false;
      });
    } catch (err) {
      this.userStreamConnected = false;
      this.onLog('WARN', 'UserStream', `User Data Stream tidak aktif: ${(err as Error).message}`);
      this.scheduleUserStreamReconnect();
    }
  }

  private scheduleUserStreamReconnect(): void {
    if (!this.hasCredentials() || !this.userStreamHandler || this.userStreamReconnectTimer) return;
    const delay = this.userStreamBackoffMs;
    this.userStreamBackoffMs = nextBackoffMs(this.userStreamBackoffMs, 30000);
    this.userStreamReconnectTimer = setTimeout(() => {
      this.userStreamReconnectTimer = null;
      void this.connectUserDataStream();
    }, delay);
  }

  private signParams(params: Record<string, string | number>): string {
    const ordered = Object.keys(params)
      .sort()
      .map((k) => `${k}=${encodeURIComponent(String(params[k]))}`)
      .join('&');
    return crypto.createHmac('sha256', this.apiSecret).update(ordered).digest('hex');
  }

  private async sendWsApiRequest(
    method: string,
    params: Record<string, string | number>
  ): Promise<Record<string, unknown>> {
    if (!this.wsApi || !this.wsApiConnected || this.wsApi.readyState !== WebSocket.OPEN) {
      throw new Error('WebSocket API tidak aktif');
    }
    const id = crypto.randomUUID();
    const signedParams: Record<string, string | number> = {
      ...params,
      apiKey: this.apiKey,
      timestamp: Date.now(),
      recvWindow: 5000,
    };
    signedParams.signature = this.signParams(signedParams);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error('Timeout WebSocket API request'));
      }, 3000);

      this.weightGuard.recordEstimatedWeight(1);
      this.pendingRequests.set(id, { resolve, reject, timer });
      this.wsApi!.send(JSON.stringify({ id, method, params: signedParams }));
    });
  }

  private async sendRestRequest(
    httpMethod: 'GET' | 'POST' | 'DELETE',
    endpoint: string,
    params: Record<string, string | number>
  ): Promise<Record<string, unknown>> {
    const signedParams: Record<string, string | number> = {
      ...params,
      timestamp: Date.now(),
      recvWindow: 5000,
    };
    const qs = Object.keys(signedParams)
      .sort()
      .map((k) => `${k}=${encodeURIComponent(String(signedParams[k]))}`)
      .join('&');
    const signature = crypto.createHmac('sha256', this.apiSecret).update(qs).digest('hex');
    const url = `${this.getRestBaseUrl()}${endpoint}?${qs}&signature=${signature}`;

    const res = await fetch(url, {
      method: httpMethod,
      headers: { 'X-MBX-APIKEY': this.apiKey },
    });
    const usedHeader = res.headers.get('x-mbx-used-weight-1m');
    if (usedHeader !== null) {
      this.weightGuard.recordHeaderWeight(usedHeader);
    } else {
      this.weightGuard.recordEstimatedWeight(httpMethod === 'GET' ? 10 : 1);
    }
    const data = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      const errCode = data.code !== undefined ? `[${data.code}] ` : `[HTTP ${res.status}] `;
      const err = new Error(`${errCode}${String(data.msg ?? `Binance REST error ${res.status}`)}`) as Error & {
        code?: string | number;
      };
      err.code = (data.code as string | number | undefined) ?? res.status;
      throw err;
    }
    return data;
  }

  public async placeMarketBuy(
    symbol: string,
    quoteOrderQty: number,
    referencePrice: number,
    mode: ExecutionMode,
    clientOrderId?: string
  ): Promise<ExecutedOrderResult> {
    const sym = symbol.toUpperCase();
    const cid = clientOrderId ?? buildClientOrderId('vol', sym);
    const filter = this.filterCache.getFilter(sym);

    if (mode === 'PAPER' || !this.hasCredentials()) {
      const simulatedSlippage = 1 + 0.0003; // 3 bps realistic market impact
      const fillPrice = formatOrderPrice(referencePrice * simulatedSlippage, filter.tickSize);
      const rawQty = quoteOrderQty / fillPrice;
      const executedQty = formatOrderQuantity(rawQty, filter.stepSize);
      if (!validateMinNotional(fillPrice, executedQty, filter.minNotional)) {
        throw new Error(`Order tidak memenuhi MIN_NOTIONAL (${filter.minNotional} USDT)`);
      }
      return {
        orderId: this.nextPaperOrderId++,
        clientOrderId: cid,
        symbol: sym,
        side: 'BUY',
        type: 'MARKET',
        status: 'FILLED',
        executedQty,
        avgPrice: fillPrice,
        quoteTotal: Number((executedQty * fillPrice).toFixed(4)),
        transport: 'PAPER_SIM',
      };
    }

    const params = {
      symbol: sym,
      side: 'BUY',
      type: 'MARKET',
      quoteOrderQty: Number(quoteOrderQty.toFixed(2)),
      newClientOrderId: cid,
    };

    try {
      const wsRes = await this.sendWsApiRequest('order.place', params);
      return this.parseFillResponse(wsRes, sym, cid, 'BUY', 'MARKET', referencePrice, 'WS_FAST_PATH');
    } catch (err) {
      const classified = classifyExchangeError(err);
      if (classified.severity === 'FATAL' && (err as { code?: number }).code !== undefined) {
        throw err;
      }
      this.onLog('WARN', 'Execution', `WS Fast-Path gagal (${(err as Error).message}), beralih ke REST Fallback`);
      const restRes = await this.sendRestRequest('POST', '/api/v3/order', params);
      return this.parseFillResponse(restRes, sym, cid, 'BUY', 'MARKET', referencePrice, 'REST_FALLBACK');
    }
  }

  public async placeLimitSell(
    symbol: string,
    quantity: number,
    price: number,
    mode: ExecutionMode,
    clientOrderId?: string
  ): Promise<ExecutedOrderResult> {
    const sym = symbol.toUpperCase();
    const cid = clientOrderId ?? buildClientOrderId('tp', sym);
    const filter = this.filterCache.getFilter(sym);
    const formattedQty = formatOrderQuantity(quantity, filter.stepSize);
    const formattedPrice = formatOrderPrice(price, filter.tickSize);

    if (!validateMinNotional(formattedPrice, formattedQty, filter.minNotional)) {
      throw new Error(`Limit Sell ${sym} di bawah MIN_NOTIONAL ${filter.minNotional} USDT`);
    }

    if (mode === 'PAPER' || !this.hasCredentials()) {
      return {
        orderId: this.nextPaperOrderId++,
        clientOrderId: cid,
        symbol: sym,
        side: 'SELL',
        type: 'LIMIT',
        status: 'OPEN',
        executedQty: formattedQty,
        avgPrice: formattedPrice,
        quoteTotal: Number((formattedQty * formattedPrice).toFixed(4)),
        transport: 'PAPER_SIM',
      };
    }

    const params = {
      symbol: sym,
      side: 'SELL',
      type: 'LIMIT',
      timeInForce: 'GTC',
      quantity: formattedQty,
      price: formattedPrice,
      newClientOrderId: cid,
    };

    try {
      const wsRes = await this.sendWsApiRequest('order.place', params);
      return {
        orderId: Number(wsRes.orderId),
        clientOrderId: String(wsRes.clientOrderId ?? cid),
        symbol: sym,
        side: 'SELL',
        type: 'LIMIT',
        status: 'OPEN',
        executedQty: formattedQty,
        avgPrice: formattedPrice,
        quoteTotal: Number((formattedQty * formattedPrice).toFixed(4)),
        transport: 'WS_FAST_PATH',
      };
    } catch (err) {
      const classified = classifyExchangeError(err);
      if (classified.severity === 'FATAL' && (err as { code?: number }).code !== undefined) {
        throw err;
      }
      this.onLog('WARN', 'Execution', `Limit Sell WS gagal (${(err as Error).message}), fallback ke REST`);
      const restRes = await this.sendRestRequest('POST', '/api/v3/order', params);
      return {
        orderId: Number(restRes.orderId),
        clientOrderId: String(restRes.clientOrderId ?? cid),
        symbol: sym,
        side: 'SELL',
        type: 'LIMIT',
        status: 'OPEN',
        executedQty: formattedQty,
        avgPrice: formattedPrice,
        quoteTotal: Number((formattedQty * formattedPrice).toFixed(4)),
        transport: 'REST_FALLBACK',
      };
    }
  }

  public async placeMarketSell(
    symbol: string,
    quantity: number,
    referencePrice: number,
    mode: ExecutionMode,
    clientOrderId?: string
  ): Promise<ExecutedOrderResult> {
    const sym = symbol.toUpperCase();
    const cid = clientOrderId ?? buildClientOrderId('sl', sym);
    const filter = this.filterCache.getFilter(sym);
    const formattedQty = formatOrderQuantity(quantity, filter.stepSize);

    if (mode === 'PAPER' || !this.hasCredentials()) {
      const fillPrice = formatOrderPrice(referencePrice * 0.9997, filter.tickSize);
      return {
        orderId: this.nextPaperOrderId++,
        clientOrderId: cid,
        symbol: sym,
        side: 'SELL',
        type: 'MARKET',
        status: 'FILLED',
        executedQty: formattedQty,
        avgPrice: fillPrice,
        quoteTotal: Number((formattedQty * fillPrice).toFixed(4)),
        transport: 'PAPER_SIM',
      };
    }

    const params = {
      symbol: sym,
      side: 'SELL',
      type: 'MARKET',
      quantity: formattedQty,
      newClientOrderId: cid,
    };

    try {
      const wsRes = await this.sendWsApiRequest('order.place', params);
      return this.parseFillResponse(wsRes, sym, cid, 'SELL', 'MARKET', referencePrice, 'WS_FAST_PATH');
    } catch (err) {
      const classified = classifyExchangeError(err);
      if (classified.severity === 'FATAL' && (err as { code?: number }).code !== undefined) {
        throw err;
      }
      const restRes = await this.sendRestRequest('POST', '/api/v3/order', params);
      return this.parseFillResponse(restRes, sym, cid, 'SELL', 'MARKET', referencePrice, 'REST_FALLBACK');
    }
  }

  public async cancelOrder(
    symbol: string,
    orderId: number,
    mode: ExecutionMode,
    origClientOrderId?: string
  ): Promise<{ orderId: number; transport: TransportPath }> {
    const sym = symbol.toUpperCase();
    if (mode === 'PAPER' || !this.hasCredentials()) {
      return { orderId, transport: 'PAPER_SIM' };
    }
    const params: Record<string, string | number> = origClientOrderId
      ? { symbol: sym, orderId, origClientOrderId }
      : { symbol: sym, orderId };
    try {
      await this.sendWsApiRequest('order.cancel', params);
      return { orderId, transport: 'WS_FAST_PATH' };
    } catch (err) {
      const classified = classifyExchangeError(err);
      if (classified.severity === 'FATAL' && (err as { code?: number }).code !== undefined) {
        throw err;
      }
      await this.sendRestRequest('DELETE', '/api/v3/order', params);
      return { orderId, transport: 'REST_FALLBACK' };
    }
  }

  public async fetchOpenOrders(symbol: string): Promise<Array<Record<string, unknown>>> {
    if (!this.hasCredentials()) return [];
    const sym = symbol.toUpperCase();
    const res = await this.sendRestRequest('GET', '/api/v3/openOrders', { symbol: sym });
    return Array.isArray(res) ? (res as Array<Record<string, unknown>>) : [];
  }

  /**
   * Fetches account trade history with a strict pagination cap (MAX_TRADE_PAGES)
   * to prevent Binance API rate-limit bans on accounts with deep history.
   */
  public async fetchMyTradesBounded(
    symbol: string,
    maxPages = MAX_TRADE_PAGES
  ): Promise<Array<Record<string, unknown>>> {
    if (!this.hasCredentials()) return [];
    const sym = symbol.toUpperCase();
    const collected: Array<Record<string, unknown>> = [];
    let fromId: number | undefined;
    const pageLimit = Math.max(1, Math.min(MAX_TRADE_PAGES, maxPages));

    for (let page = 0; page < pageLimit; page++) {
      const params: Record<string, string | number> = { symbol: sym, limit: 500 };
      if (fromId !== undefined) params.fromId = fromId;
      const res = await this.sendRestRequest('GET', '/api/v3/myTrades', params);
      if (!Array.isArray(res) || res.length === 0) break;
      collected.push(...(res as Array<Record<string, unknown>>));
      if (res.length < 500) break;
      const last = res[res.length - 1] as { id?: number };
      if (typeof last?.id !== 'number') break;
      fromId = last.id + 1;
      if (page === pageLimit - 1) {
        this.onLog('WARN', 'BinanceClient', `Paginasi myTrades ${sym} dibatasi pada ${pageLimit} halaman (MAX_TRADE_PAGES).`);
      }
    }
    return collected;
  }

  private parseFillResponse(
    res: Record<string, unknown>,
    symbol: string,
    fallbackCid: string,
    side: 'BUY' | 'SELL',
    type: 'MARKET' | 'LIMIT',
    fallbackPrice: number,
    transport: TransportPath
  ): ExecutedOrderResult {
    const executedQty = parseFloat(String(res.executedQty ?? '0'));
    const cumQuote = parseFloat(String(res.cummulativeQuoteQty ?? '0'));
    const avgPrice = executedQty > 0 && cumQuote > 0 ? cumQuote / executedQty : fallbackPrice;
    return {
      orderId: Number(res.orderId ?? Date.now()),
      clientOrderId: String(res.clientOrderId ?? fallbackCid),
      symbol,
      side,
      type,
      status: 'FILLED',
      executedQty,
      avgPrice,
      quoteTotal: cumQuote > 0 ? cumQuote : executedQty * avgPrice,
      transport,
    };
  }
}
