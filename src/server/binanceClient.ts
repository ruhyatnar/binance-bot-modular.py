import crypto from 'node:crypto';
import WebSocket from 'ws';
import type { ExecutionMode, TransportPath } from '../types/trading';
import {
  DEFAULT_EXCHANGE_FILTERS,
  formatOrderPrice,
  formatOrderQuantity,
  validateMinNotional,
} from '../engine/tradingLogic';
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
  private onLog: (level: 'INFO' | 'WARN' | 'ERROR' | 'EXEC', module: string, msg: string) => void;

  constructor(
    onLog: (level: 'INFO' | 'WARN' | 'ERROR' | 'EXEC', module: string, msg: string) => void
  ) {
    this.apiKey = process.env.BINANCE_API_KEY?.trim() ?? '';
    this.apiSecret = process.env.BINANCE_API_SECRET?.trim() ?? '';
    this.testnet = (process.env.BINANCE_TESTNET ?? 'true').toLowerCase() !== 'false';
    this.onLog = onLog;
  }

  public hasCredentials(): boolean {
    return this.apiKey.length > 0 && this.apiSecret.length > 0;
  }

  public isTestnet(): boolean {
    return this.testnet;
  }

  public isWsApiConnected(): boolean {
    return this.wsApiConnected;
  }

  private getRestBaseUrl(): string {
    return this.testnet ? 'https://testnet.binance.vision' : 'https://api.binance.com';
  }

  private getWsApiUrl(): string {
    return this.testnet
      ? 'wss://ws-api.testnet.binance.vision/ws-api/v3'
      : 'wss://ws-api.binance.com:443/ws-api/v3';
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
            pending.reject(new Error(msg.error?.msg ?? `WS API status ${msg.status}`));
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
    const data = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      throw new Error(String(data.msg ?? `Binance REST error ${res.status}`));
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
    const filter = DEFAULT_EXCHANGE_FILTERS[sym] ?? {
      symbol: sym,
      tickSize: 0.01,
      stepSize: 0.001,
      minNotional: 5,
    };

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
    const filter = DEFAULT_EXCHANGE_FILTERS[sym] ?? {
      symbol: sym,
      tickSize: 0.01,
      stepSize: 0.001,
      minNotional: 5,
    };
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
    const filter = DEFAULT_EXCHANGE_FILTERS[sym] ?? {
      symbol: sym,
      tickSize: 0.01,
      stepSize: 0.001,
      minNotional: 5,
    };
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
    } catch {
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
    } catch {
      await this.sendRestRequest('DELETE', '/api/v3/order', params);
      return { orderId, transport: 'REST_FALLBACK' };
    }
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
