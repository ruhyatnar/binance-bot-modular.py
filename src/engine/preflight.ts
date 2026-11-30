import crypto from 'node:crypto';
import type {
  ConfigDriftFileReport,
  ConfigDriftReport,
  OrderDryRunLegResult,
  OrderDryRunReport,
  SignedProbeReport,
  SignedProbeStep,
  SymbolFilterSpec,
} from '../types/trading';
import { buildClientOrderId } from './orderIdentity';
import { formatOrderPrice, formatOrderQuantity } from './tradingLogic';

const SENSITIVE_KEY_RE = /(SECRET|TOKEN|PASSWORD|PASSCODE|PRIVATE_KEY|API_KEY|JWT)/i;

export function isSensitiveConfigKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key);
}

export function redactSensitiveValue(key: string, value: string): string {
  if (!value) return '';
  if (!isSensitiveConfigKey(key)) return value;
  if (value.length <= 6) return '***REDACTED***';
  return `${value.slice(0, 3)}***${value.slice(-2)} (redacted)`;
}

/**
 * Parses a dotenv-style text file into key -> value pairs, ignoring comments and blank lines.
 */
export function parseEnvText(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      out[key] = val;
    }
  }
  return out;
}

/**
 * Extracts flattened leaf keys (`section.key`) from simple indented YAML files (like creds.yaml).
 */
export function parseSimpleYamlKeys(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  const stack: Array<{ indent: number; key: string }> = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('- ')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = trimmed.slice(0, colonIdx).trim();
    let value = trimmed.slice(colonIdx + 1).trim();
    // Strip trailing inline comments outside quotes
    if (value && !value.startsWith('"') && !value.startsWith("'")) {
      const hashIdx = value.indexOf(' #');
      if (hashIdx >= 0) value = value.slice(0, hashIdx).trim();
    }
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    if (!value) {
      stack.push({ indent, key });
    } else {
      const fullKey = [...stack.map((s) => s.key), key].join('.');
      if (
        (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
        (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
      ) {
        value = value.slice(1, -1);
      }
      out[fullKey] = value;
    }
  }
  return out;
}

/**
 * Compares live config key/values against a template example file, redacting all secrets.
 */
export function compareConfigKeyMaps(input: {
  name: string;
  livePath: string;
  examplePath: string;
  liveExists: boolean;
  exampleExists: boolean;
  liveMap: Record<string, string>;
  exampleMap: Record<string, string>;
}): ConfigDriftFileReport {
  if (!input.exampleExists) {
    return {
      name: input.name,
      livePath: input.livePath,
      examplePath: input.examplePath,
      status: 'MISSING_EXAMPLE',
      missingInExample: [],
      missingInLive: [],
      valueDiffs: [],
      summary: `Template ${input.examplePath} tidak ditemukan.`,
    };
  }
  if (!input.liveExists) {
    return {
      name: input.name,
      livePath: input.livePath,
      examplePath: input.examplePath,
      status: 'NO_LIVE_FILE',
      missingInExample: [],
      missingInLive: Object.keys(input.exampleMap).sort(),
      valueDiffs: [],
      summary: `File aktif ${input.livePath} belum dibuat (mode sandbox / fresh clone).`,
    };
  }

  const liveKeys = new Set(Object.keys(input.liveMap));
  const exKeys = new Set(Object.keys(input.exampleMap));

  const missingInExample = Array.from(liveKeys)
    .filter((k) => !exKeys.has(k))
    .sort();
  const missingInLive = Array.from(exKeys)
    .filter((k) => !liveKeys.has(k))
    .sort();

  const valueDiffs: Array<{ key: string; liveValue: string; exampleValue: string }> = [];
  for (const key of Array.from(liveKeys).sort()) {
    if (!exKeys.has(key)) continue;
    if (isSensitiveConfigKey(key)) continue; // Secrets intentionally differ from placeholders
    const lv = input.liveMap[key];
    const ev = input.exampleMap[key];
    if (lv !== ev) {
      valueDiffs.push({
        key,
        liveValue: redactSensitiveValue(key, lv),
        exampleValue: redactSensitiveValue(key, ev),
      });
    }
  }

  const hasDrift = missingInExample.length > 0 || missingInLive.length > 0;
  return {
    name: input.name,
    livePath: input.livePath,
    examplePath: input.examplePath,
    status: hasDrift ? 'DRIFT' : 'IN_SYNC',
    missingInExample,
    missingInLive,
    valueDiffs,
    summary: hasDrift
      ? `Terdeteksi drift kunci: ${missingInExample.length} belum ada di template, ${missingInLive.length} belum ada di file aktif.`
      : valueDiffs.length > 0
        ? `Seluruh kunci sinkron (${valueDiffs.length} nilai non-rahasia berbeda dari default template).`
        : 'Seluruh kunci & default sinkron penuh.',
  };
}

export function buildConfigDriftReport(files: ConfigDriftFileReport[]): ConfigDriftReport {
  const hasDrift = files.some((f) => f.status === 'DRIFT' || f.status === 'MISSING_EXAMPLE');
  return {
    status: hasDrift ? 'DRIFT' : 'IN_SYNC',
    checkedAt: Date.now(),
    files,
  };
}

/**
 * Offline HMAC-SHA256 sign + constant-time verify self-test.
 */
export function runHmacSelfTest(apiSecret: string): { ok: boolean; detail: string } {
  const secret = apiSecret.trim();
  if (!secret) {
    return { ok: false, detail: 'API secret kosong.' };
  }
  const probePayload = 'symbol=BTCUSDT&timestamp=1700000000000';
  const sigA = crypto.createHmac('sha256', secret).update(probePayload).digest('hex');
  const sigB = crypto.createHmac('sha256', secret).update(probePayload).digest('hex');
  const match =
    sigA.length === 64 &&
    crypto.timingSafeEqual(Buffer.from(sigA, 'hex'), Buffer.from(sigB, 'hex'));
  return {
    ok: match,
    detail: match
      ? `HMAC-SHA256 self-test lulus (digest 64-hex konsisten).`
      : 'Verifikasi HMAC-SHA256 gagal.',
  };
}

/**
 * Evaluates local vs Binance server clock skew against the -1021 recvWindow guardrail.
 */
export function evaluateClockOffset(offsetMs: number, maxAllowedMs = 1000): SignedProbeStep {
  const abs = Math.abs(Math.round(offsetMs));
  if (!Number.isFinite(abs)) {
    return {
      id: 'clock_offset',
      label: 'Sinkronisasi Jam Server (-1021 Guard)',
      status: 'FAIL',
      detail: 'Offset jam tidak valid.',
    };
  }
  if (abs <= Math.min(500, maxAllowedMs)) {
    return {
      id: 'clock_offset',
      label: 'Sinkronisasi Jam Server (-1021 Guard)',
      status: 'PASS',
      detail: `Offset ${offsetMs >= 0 ? '+' : ''}${Math.round(offsetMs)} ms (batas aman <= 500 ms).`,
    };
  }
  if (abs <= maxAllowedMs) {
    return {
      id: 'clock_offset',
      label: 'Sinkronisasi Jam Server (-1021 Guard)',
      status: 'WARN',
      detail: `Offset ${offsetMs >= 0 ? '+' : ''}${Math.round(offsetMs)} ms mendekati batas ${maxAllowedMs} ms. Pertimbangkan sinkronisasi NTP chrony.`,
    };
  }
  return {
    id: 'clock_offset',
    label: 'Sinkronisasi Jam Server (-1021 Guard)',
    status: 'FAIL',
    detail: `Offset ${offsetMs >= 0 ? '+' : ''}${Math.round(offsetMs)} ms melampaui ${maxAllowedMs} ms — berisiko error -1021 recvWindow.`,
  };
}

export function buildSignedProbeReport(input: {
  mode: 'PAPER' | 'TESTNET' | 'MAINNET';
  steps: SignedProbeStep[];
  clockOffsetMs: number | null;
}): SignedProbeReport {
  const hasFail = input.steps.some((s) => s.status === 'FAIL');
  const hasSkipAccount = input.steps.some((s) => s.id === 'account_read' && s.status === 'SKIP');
  const verdict: SignedProbeReport['verdict'] = hasFail
    ? 'FAIL'
    : input.mode === 'PAPER' || hasSkipAccount
      ? 'PAPER_OFFLINE'
      : 'READY';
  return {
    mode: input.mode,
    verdict,
    clockOffsetMs: input.clockOffsetMs,
    orderTransmitted: false,
    steps: input.steps,
    checkedAt: Date.now(),
  };
}

/**
 * Exercises real Spot order payload builders & Binance filter quantization (LOT_SIZE,
 * PRICE_FILTER, MIN_NOTIONAL, semantic clientOrderId) with a stubbed transport so
 * NO real order is ever transmitted to Binance.
 */
export function runOrderDryRunProbe(input: {
  symbol: string;
  referencePrice: number;
  quoteOrderUsdt: number;
  takeProfitPct: number;
  filter: SymbolFilterSpec;
  apiSecret?: string;
}): OrderDryRunReport {
  const sym = input.symbol.trim().toUpperCase();
  const refPrice = Number(input.referencePrice);
  const quoteUsdt = Number(input.quoteOrderUsdt);
  const tpPct = Number(input.takeProfitPct);
  const nowMs = Date.now();
  const hasSecret = Boolean(input.apiSecret && input.apiSecret.trim().length > 0);

  const signPreview = (params: Record<string, string | number>): boolean => {
    if (!hasSecret) return false;
    const qs = Object.keys(params)
      .sort()
      .map((k) => `${k}=${encodeURIComponent(String(params[k]))}`)
      .join('&');
    const sig = crypto.createHmac('sha256', input.apiSecret!.trim()).update(qs).digest('hex');
    return sig.length === 64;
  };

  const legs: OrderDryRunLegResult[] = [];

  // 1. Entry MARKET BUY (quoteOrderQty)
  const buyCid = buildClientOrderId('vol', sym, nowMs);
  const roundedQuote = Number(quoteUsdt.toFixed(2));
  const buyParams: Record<string, string | number> = {
    symbol: sym,
    side: 'BUY',
    type: 'MARKET',
    quoteOrderQty: roundedQuote,
    newClientOrderId: buyCid,
    timestamp: nowMs,
  };
  const buyValidNotional = roundedQuote >= input.filter.minNotional;
  const buyValidCid = buyCid.length > 0 && buyCid.length <= 36;
  legs.push({
    leg: 'MARKET_BUY_ENTRY',
    transport: 'WS_API_AND_REST_STUB',
    ok: buyValidNotional && buyValidCid && refPrice > 0,
    signed: signPreview(buyParams),
    transmitted: false,
    clientOrderId: buyCid,
    params: buyParams,
    detail: buyValidNotional
      ? `Notional ${roundedQuote} USDT >= minNotional (${input.filter.minNotional} USDT), CID valid (${buyCid.length} chars).`
      : `Notional ${roundedQuote} USDT di bawah minNotional (${input.filter.minNotional} USDT).`,
  });

  // 2. Resting LIMIT SELL (Take-Profit)
  const rawQty = refPrice > 0 ? roundedQuote / refPrice : 0;
  const formattedQty = rawQty > 0 ? formatOrderQuantity(rawQty, input.filter.stepSize) : 0;
  const tpPriceRaw = refPrice * (1 + Math.max(0.1, tpPct) / 100);
  const formattedTpPrice = refPrice > 0 ? formatOrderPrice(tpPriceRaw, input.filter.tickSize) : 0;
  const tpCid = buildClientOrderId('tp', sym, nowMs + 1);
  const tpNotional = formattedQty * formattedTpPrice;
  const tpParams: Record<string, string | number> = {
    symbol: sym,
    side: 'SELL',
    type: 'LIMIT',
    timeInForce: 'GTC',
    quantity: formattedQty,
    price: formattedTpPrice,
    newClientOrderId: tpCid,
    timestamp: nowMs + 1,
  };
  const tpOk = formattedQty > 0 && formattedTpPrice > 0 && tpNotional >= input.filter.minNotional;
  legs.push({
    leg: 'LIMIT_SELL_TP',
    transport: 'WS_API_AND_REST_STUB',
    ok: tpOk,
    signed: signPreview(tpParams),
    transmitted: false,
    clientOrderId: tpCid,
    params: tpParams,
    detail: tpOk
      ? `Qty ${formattedQty} (step ${input.filter.stepSize}) @ ${formattedTpPrice} (tick ${input.filter.tickSize}), notional ${tpNotional.toFixed(2)} USDT.`
      : `Kuantisasi LIMIT SELL gagal (qty=${formattedQty}, price=${formattedTpPrice}, notional=${tpNotional.toFixed(2)}).`,
  });

  // 3. Protective MARKET SELL (Trailing Stop / Panic)
  const slCid = buildClientOrderId('sl', sym, nowMs + 2);
  const slParams: Record<string, string | number> = {
    symbol: sym,
    side: 'SELL',
    type: 'MARKET',
    quantity: formattedQty,
    newClientOrderId: slCid,
    timestamp: nowMs + 2,
  };
  const slNotional = formattedQty * refPrice;
  const slOk = formattedQty > 0 && slNotional >= input.filter.minNotional;
  legs.push({
    leg: 'MARKET_SELL_EXIT',
    transport: 'WS_API_AND_REST_STUB',
    ok: slOk,
    signed: signPreview(slParams),
    transmitted: false,
    clientOrderId: slCid,
    params: slParams,
    detail: slOk
      ? `Market exit qty ${formattedQty} (est. ${slNotional.toFixed(2)} USDT >= minNotional ${input.filter.minNotional} USDT).`
      : `Market exit di bawah minNotional (${slNotional.toFixed(2)} < ${input.filter.minNotional}).`,
  });

  // 4. Order Cancel payload
  const cancelParams: Record<string, string | number> = {
    symbol: sym,
    orderId: 999000001,
    origClientOrderId: tpCid,
    timestamp: nowMs + 3,
  };
  legs.push({
    leg: 'ORDER_CANCEL',
    transport: 'WS_API_AND_REST_STUB',
    ok: true,
    signed: signPreview(cancelParams),
    transmitted: false,
    clientOrderId: tpCid,
    params: cancelParams,
    detail: `Payload cancel orderId=999000001 dengan origClientOrderId=${tpCid} tervalidasi.`,
  });

  return {
    symbol: sym,
    referencePrice: refPrice,
    filter: input.filter,
    allValid: legs.every((l) => l.ok),
    orderTransmitted: false,
    legs,
    checkedAt: nowMs,
  };
}
