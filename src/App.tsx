import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  BarChart3,
  Lock,
  Menu,
  Pause,
  Play,
  Server,
  ShieldAlert,
  SlidersHorizontal,
  Terminal,
  Unlock,
  X,
} from 'lucide-react';
import type {
  ApiErrorEnvelope,
  AuthStatusResponse,
  BotConfig,
  ProductionReadinessReport,
  SymbolConfigOverride,
  SystemSnapshot,
  ValidationIssue,
} from './types/trading';
import { nextBackoffMs } from './engine/orderIdentity';
import { CandlestickChart } from './components/CandlestickChart';
import { OrderBookPanel } from './components/OrderBookPanel';
import { ScreenerTable } from './components/ScreenerTable';
import { OrdersRiskView } from './components/OrdersRiskView';
import { BacktestAnalyticsView } from './components/BacktestAnalyticsView';
import { TelegramRpcView } from './components/TelegramRpcView';
import { PythonBundleView } from './components/PythonBundleView';
import { OperatorAuthModal, PanicExitModal } from './components/OperatorAuthModal';

type NavTab = 'terminal' | 'orders' | 'analytics' | 'telegram' | 'python';

const NAV_ITEMS: Array<{ id: NavTab; label: string; icon: typeof Activity }> = [
  { id: 'terminal', label: 'Terminal Trading', icon: Activity },
  { id: 'orders', label: 'Pesanan & Risiko', icon: SlidersHorizontal },
  { id: 'analytics', label: 'Backtest & Analitik', icon: BarChart3 },
  { id: 'telegram', label: 'Telegram RPC', icon: Terminal },
  { id: 'python', label: 'Paket Python VPS', icon: Server },
];

export default function App() {
  const [activeTab, setActiveTab] = useState<NavTab>('terminal');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<SystemSnapshot | null>(null);
  const [wsConnected, setWsConnected] = useState(false);

  // Bearer JWT held strictly in React memory (never persisted to localStorage)
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [authStatus, setAuthStatus] = useState<AuthStatusResponse>({
    requiresSetup: false,
    envPasscodeActive: false,
    authenticated: false,
  });
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [panicModalOpen, setPanicModalOpen] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const pendingActionRef = useRef<(() => Promise<void>) | null>(null);

  const showNotice = useCallback((kind: 'ok' | 'err', text: string) => {
    setNotice({ kind, text });
    window.setTimeout(() => {
      setNotice((cur) => (cur?.text === text ? null : cur));
    }, 4500);
  }, []);

  const refreshAuthStatus = useCallback(async (token: string | null) => {
    try {
      const res = await fetch('/api/v1/auth/status', {
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      });
      if (res.ok) {
        const data = (await res.json()) as AuthStatusResponse;
        setAuthStatus(data);
        if (!data.authenticated && token) {
          setAuthToken(null);
        }
      }
    } catch {
      // ignore transient startup
    }
  }, []);

  useEffect(() => {
    void refreshAuthStatus(authToken);
  }, [authToken, refreshAuthStatus]);

  // Initial HTTP snapshot + persistent WebSocket /ws/stream with subprotocol auth & exponential backoff
  useEffect(() => {
    let active = true;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let attempt = 0;

    const loadInitial = async () => {
      try {
        const res = await fetch('/api/v1/status');
        if (res.ok && active) {
          const data = (await res.json()) as SystemSnapshot;
          setSnapshot(data);
        }
      } catch {
        // retry via ws
      }
    };

    const connectWs = () => {
      if (!active) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const protocols = authToken
        ? ['binance-console', `bearer.${authToken}`]
        : ['binance-console'];
      ws = new WebSocket(`${proto}//${window.location.host}/ws/stream`, protocols);

      ws.onopen = () => {
        attempt = 0;
        if (active) setWsConnected(true);
      };

      ws.onmessage = (event) => {
        if (!active) return;
        try {
          const parsed = JSON.parse(event.data as string) as {
            type?: string;
            data?: SystemSnapshot;
          };
          if (parsed.type === 'snapshot' && parsed.data) {
            setSnapshot(parsed.data);
          } else if (parsed.type === 'resync_required') {
            void loadInitial();
          }
        } catch {
          // ignore malformed payload
        }
      };

      ws.onclose = () => {
        if (!active) return;
        setWsConnected(false);
        const delayMs = nextBackoffMs(attempt);
        attempt += 1;
        reconnectTimer = window.setTimeout(connectWs, delayMs);
      };

      ws.onerror = () => {
        ws?.close();
      };
    };

    void loadInitial();
    connectWs();

    return () => {
      active = false;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [authToken]);

  const authenticated = Boolean(authToken && authStatus.authenticated);

  const authFetch = useCallback(
    async (url: string, init: RequestInit = {}, overrideToken?: string) => {
      const token = overrideToken ?? authToken;
      const headers = new Headers(init.headers);
      if (token) headers.set('Authorization', `Bearer ${token}`);
      if (init.body && !headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
      }
      const res = await fetch(url, { ...init, headers });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        if (res.status === 401) {
          setAuthToken(null);
          setAuthModalOpen(true);
        }
        const envelope = data as Partial<ApiErrorEnvelope>;
        const errObj =
          typeof envelope.error === 'object' && envelope.error !== null ? envelope.error : null;
        const message =
          errObj?.message ??
          (typeof data.error === 'string' ? data.error : `Permintaan gagal (${res.status})`);
        const err = new Error(message) as Error & { issues?: ValidationIssue[]; code?: string };
        if (errObj?.code) err.code = errObj.code;
        if (Array.isArray(errObj?.details?.issues)) {
          err.issues = errObj.details.issues;
        }
        throw err;
      }
      return data;
    },
    [authToken]
  );

  const runProtected = useCallback(
    async (action: (token: string) => Promise<void>) => {
      if (!authToken) {
        pendingActionRef.current = async () => {
          // executed after modal authenticates
        };
        setAuthModalOpen(true);
        return;
      }
      try {
        await action(authToken);
      } catch (err) {
        showNotice('err', (err as Error).message);
      }
    },
    [authToken, showNotice]
  );

  const handleSelectSymbol = async (symbol: string) => {
    try {
      await fetch('/api/v1/symbol', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol }),
      });
    } catch {
      showNotice('err', 'Gagal mengganti pair aktif.');
    }
  };

  const handleToggleEngine = async () => {
    await runProtected(async (token) => {
      const data = await authFetch('/api/v1/control/toggle', { method: 'POST' }, token);
      showNotice(
        'ok',
        data.isRunning ? 'Trading engine dilanjutkan.' : 'Trading engine dijeda oleh operator.'
      );
    });
  };

  const handleSimulateSignal = async (symbol: string) => {
    await runProtected(async (token) => {
      const data = await authFetch(
        '/api/v1/control/simulate-signal',
        { method: 'POST', body: JSON.stringify({ symbol }) },
        token
      );
      showNotice('ok', String(data.message ?? `Sinyal beli ${symbol} dieksekusi.`));
    });
  };

  const handleForceSell = async (symbol: string) => {
    await runProtected(async (token) => {
      const data = await authFetch(
        '/api/v1/control/force-sell',
        { method: 'POST', body: JSON.stringify({ symbol }) },
        token
      );
      showNotice('ok', String(data.summary ?? `Posisi ${symbol} ditutup.`));
    });
  };

  const handleCancelOrder = async (orderId: number) => {
    await runProtected(async (token) => {
      const data = await authFetch(`/api/v1/orders/${orderId}/cancel`, { method: 'POST' }, token);
      showNotice('ok', String(data.message ?? `Order #${orderId} dibatalkan.`));
    });
  };

  const handleSaveConfig = async (next: Partial<BotConfig>) => {
    if (!authToken) {
      setAuthModalOpen(true);
      return;
    }
    await authFetch('/api/v1/config', { method: 'PUT', body: JSON.stringify(next) }, authToken);
    showNotice('ok', 'Konfigurasi strategi, risiko, & proteksi diperbarui.');
  };

  const handleRefreshExchangeFilters = async () => {
    await runProtected(async (token) => {
      const data = await authFetch('/api/v1/exchange/filters/refresh', { method: 'POST' }, token);
      const updated = Number(data.updated ?? 0);
      showNotice(
        'ok',
        updated > 0
          ? `Cache filter exchangeInfo diperbarui untuk ${updated} pair.`
          : 'Filter exchangeInfo diverifikasi (fallback lokal aktif jika API publik dibatasi).'
      );
    });
  };

  const handleSaveSymbolOverride = async (symbol: string, override: SymbolConfigOverride) => {
    await runProtected(async (token) => {
      await authFetch(
        `/api/v1/config/symbol-override/${encodeURIComponent(symbol)}`,
        { method: 'PUT', body: JSON.stringify(override) },
        token
      );
      showNotice('ok', `Override konfigurasi khusus ${symbol} berhasil disimpan.`);
    });
  };

  const handleDeleteSymbolOverride = async (symbol: string) => {
    await runProtected(async (token) => {
      await authFetch(
        `/api/v1/config/symbol-override/${encodeURIComponent(symbol)}`,
        { method: 'DELETE' },
        token
      );
      showNotice('ok', `Override ${symbol} dihapus (kembali ke pengaturan global).`);
    });
  };

  const handleCancelTrailingBuy = async (symbol: string) => {
    await runProtected(async (token) => {
      await authFetch(
        `/api/v1/trailing-buy/${encodeURIComponent(symbol)}`,
        { method: 'DELETE' },
        token
      );
      showNotice('ok', `Pantauan Trailing Buy untuk ${symbol} dibatalkan.`);
    });
  };

  const handleLockPair = async (symbol: string, durationMinutes: number, reason: string) => {
    await runProtected(async (token) => {
      await authFetch(
        '/api/v1/protections/lock',
        { method: 'POST', body: JSON.stringify({ symbol, durationMinutes, reason }) },
        token
      );
      showNotice(
        'ok',
        `Pair ${symbol === '*' ? 'GLOBAL (*)' : symbol} dikunci selama ${durationMinutes} menit.`
      );
    });
  };

  const handleUnlockPair = async (id: string) => {
    await runProtected(async (token) => {
      await authFetch(
        `/api/v1/protections/lock/${encodeURIComponent(id)}`,
        { method: 'DELETE' },
        token
      );
      showNotice('ok', 'Kunci pair berhasil dibuka.');
    });
  };

  const handlePanicExit = async () => {
    await runProtected(async (token) => {
      const data = await authFetch('/api/v1/control/panic-exit', { method: 'POST' }, token);
      showNotice('ok', String(data.summary ?? 'Panic Exit dieksekusi.'));
    });
  };

  const handleTelegramCommand = async (command: string) => {
    await runProtected(async (token) => {
      await authFetch(
        '/api/v1/telegram/command',
        { method: 'POST', body: JSON.stringify({ command }) },
        token
      );
    });
  };

  const handleReconcile = async () => {
    await runProtected(async (token) => {
      const data = await authFetch('/api/v1/reconcile', { method: 'POST' }, token);
      const rep = data.report as { status?: string; prunedStaleOrders?: number } | undefined;
      showNotice(
        'ok',
        `Rekonsiliasi selesai (${rep?.status ?? 'OK'} · ${rep?.prunedStaleOrders ?? 0} order stale dibersihkan).`
      );
    });
  };

  const handleCreateBackup = async (): Promise<ProductionReadinessReport | null> => {
    if (!authToken) {
      setAuthModalOpen(true);
      return null;
    }
    try {
      const data = await authFetch('/api/v1/ops/backup', { method: 'POST' }, authToken);
      const created = data.created as { filename?: string; sizeBytes?: number } | undefined;
      showNotice(
        'ok',
        `Backup SQLite WAL berhasil dibuat: ${created?.filename ?? 'snapshot.db'} (${Math.max(1, Math.round((created?.sizeBytes ?? 0) / 1024))} KB).`
      );
      return (data.readiness as ProductionReadinessReport | undefined) ?? null;
    } catch (err) {
      showNotice('err', (err as Error).message);
      return null;
    }
  };

  const activeNavTitle = NAV_ITEMS.find((i) => i.id === activeTab)?.label ?? 'Terminal Trading';
  const activeTicker = snapshot?.tickers.find((t) => t.symbol === snapshot.selectedSymbol);
  const activePosForSymbol = snapshot?.activePositions.find(
    (p) => p.symbol === snapshot.selectedSymbol
  );

  return (
    <div className="min-h-screen bg-[#0B0E14] text-[#E6EDF3] flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-[248px] shrink-0 bg-[#10141D] border-r border-[#1E2634] sticky top-0 h-screen">
        <div className="h-14 px-5 flex items-center border-b border-[#1E2634]">
          <span className="font-display font-bold text-sm tracking-tight text-[#E6EDF3] whitespace-nowrap">
            Binance Modular Console
          </span>
        </div>

        <nav aria-label="Navigasi utama" className="p-3 space-y-1 flex-1">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-md text-sm font-medium transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-[#1A2232] text-[#F0B90B]'
                    : 'text-[#94A3B8] hover:text-[#E6EDF3] hover:bg-[#151B27]'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-[#1E2634] space-y-2 text-xs text-[#8B949E]">
          <div className="flex items-center justify-between">
            <span>Aliran Data</span>
            <span className={wsConnected ? 'text-[#4ADE80] font-mono-num' : 'text-[#F59E0B] font-mono-num'}>
              {wsConnected ? 'WS Aktif' : 'Menyambung...'}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span>Feed Pasar</span>
            <span className="font-mono-num text-[#CBD5E1]">
              {snapshot?.marketFeedSource === 'BINANCE_LIVE_WS' ? 'Binance WS' : 'Lokal Sim'}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span>Sesi Operator</span>
            <span className={authenticated ? 'text-[#4ADE80]' : 'text-[#8B949E]'}>
              {authenticated ? 'Terbuka (JWT)' : 'Terkunci'}
            </span>
          </div>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-40 lg:hidden flex">
          <div
            className="fixed inset-0 bg-black/70"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative z-50 w-64 bg-[#10141D] border-r border-[#1E2634] flex flex-col">
            <div className="h-14 px-4 flex items-center justify-between border-b border-[#1E2634]">
              <span className="font-display font-bold text-sm text-[#E6EDF3]">
                Binance Modular Console
              </span>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                aria-label="Tutup menu"
                className="p-1.5 text-[#8B949E] hover:text-[#E6EDF3]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <nav className="p-3 space-y-1">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setActiveTab(item.id);
                      setMobileMenuOpen(false);
                    }}
                    className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-md text-sm font-medium ${
                      active
                        ? 'bg-[#1A2232] text-[#F0B90B]'
                        : 'text-[#94A3B8] hover:text-[#E6EDF3]'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
          </aside>
        </div>
      )}

      {/* Main Content Workspace */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Bar Contract: Breadcrumb on left, 1-2 primary actions on right */}
        <header className="h-14 px-4 sm:px-6 bg-[#10141D] border-b border-[#1E2634] flex items-center justify-between gap-4 sticky top-0 z-30">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Buka navigasi"
              className="lg:hidden p-1.5 text-[#94A3B8] hover:text-[#E6EDF3]"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-sm truncate">
              <span className="text-[#8B949E] hidden sm:inline whitespace-nowrap">
                Binance Modular Console
              </span>
              <span className="text-[#475569] hidden sm:inline">/</span>
              <h1 className="font-semibold text-[#E6EDF3] truncate">{activeNavTitle}</h1>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => {
                if (authenticated) {
                  setAuthToken(null);
                  showNotice('ok', 'Sesi operator dikunci.');
                } else {
                  setAuthModalOpen(true);
                }
              }}
              className="px-3 py-1.5 text-xs font-medium rounded border border-[#232C3B] text-[#CBD5E1] hover:border-[#F0B90B] hover:text-[#F0B90B] transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              {authenticated ? <Unlock className="w-3.5 h-3.5 text-[#4ADE80]" /> : <Lock className="w-3.5 h-3.5" />}
              <span>{authenticated ? 'Kunci Sesi' : authStatus.requiresSetup ? 'Atur Passcode' : 'Buka Operator'}</span>
            </button>

            <button
              type="button"
              onClick={() => void handleToggleEngine()}
              className={`px-3.5 py-1.5 text-xs font-semibold rounded transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 ${
                snapshot?.isRunning
                  ? 'bg-[#F0B90B] text-[#0B0E14] hover:bg-[#F7C938]'
                  : 'bg-[#16A34A] text-white hover:bg-[#15803D]'
              }`}
            >
              {snapshot?.isRunning ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
              <span>{snapshot?.isRunning ? 'Jeda Trading' : 'Lanjutkan Trading'}</span>
            </button>
          </div>
        </header>

        {/* Action Feedback Banner */}
        {notice && (
          <div
            role="status"
            className={`px-6 py-2.5 text-xs border-b flex items-center justify-between ${
              notice.kind === 'ok'
                ? 'bg-[#132219] border-[#16A34A]/40 text-[#86EFAC]'
                : 'bg-[#261417] border-[#DC2626]/40 text-[#FCA5A5]'
            }`}
          >
            <span>{notice.text}</span>
            <button
              type="button"
              onClick={() => setNotice(null)}
              aria-label="Tutup notifikasi"
              className="text-current opacity-70 hover:opacity-100"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Viewport Body */}
        <main className="p-4 sm:p-6 flex-1 max-w-[1440px] w-full mx-auto">
          {!snapshot ? (
            <div className="bg-[#131822] border border-[#1E2634] rounded-lg p-10 text-center text-sm text-[#8B949E]">
              Menghubungkan ke server trading engine & local depth cache...
            </div>
          ) : activeTab === 'terminal' ? (
            <div className="space-y-6">
              {/* 4-Column Flat KPI Strip */}
              <section
                aria-label="Ringkasan akun dan engine"
                className="bg-[#131822] border border-[#1E2634] rounded-lg grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-[#1E2634]"
              >
                <div className="p-4">
                  <p className="text-xs text-[#8B949E]">Saldo Tersedia</p>
                  <p className="text-xl font-semibold font-mono-num text-[#E6EDF3] mt-1">
                    {snapshot.balanceUsdt.toLocaleString('en-US', {
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2,
                    })}{' '}
                    USDT
                  </p>
                  <p className="text-xs text-[#64748B] font-mono-num mt-1">
                    Alokasi/order: {snapshot.config.quoteOrderUsdt} USDT · Cache:{' '}
                    {snapshot.balanceCache?.source ?? 'PAPER_SIM'}
                  </p>
                </div>

                <div className="p-4">
                  <p className="text-xs text-[#8B949E]">PnL Terealisasi (Hari Ini)</p>
                  <p
                    className={`text-xl font-semibold font-mono-num mt-1 ${
                      snapshot.dailyPnlUsdt >= 0 ? 'text-[#4ADE80]' : 'text-[#F87171]'
                    }`}
                  >
                    {snapshot.dailyPnlUsdt >= 0 ? '+' : ''}
                    {snapshot.dailyPnlUsdt.toFixed(2)} USDT
                  </p>
                  <p className="text-xs text-[#64748B] font-mono-num mt-1">
                    DD {snapshot.dailyDrawdownPct.toFixed(2)}% · Fee {snapshot.totalFeesUsdt.toFixed(4)} · Batas -{snapshot.config.maxDailyLossUsdt}
                  </p>
                </div>

                <div className="p-4">
                  <p className="text-xs text-[#8B949E]">Posisi & Order Aktif</p>
                  <p className="text-xl font-semibold font-mono-num text-[#E6EDF3] mt-1">
                    {snapshot.activePositions.length} Posisi · {snapshot.trackedOrders.length} Limit
                  </p>
                  <p className="text-xs text-[#64748B] font-mono-num mt-1">
                    {snapshot.protections.locks.length > 0
                      ? `${snapshot.protections.locks.length} kunci aktif · Trail SL ${snapshot.config.trailingStopPct}%`
                      : `Orphan ${snapshot.config.orphanTimeoutSec}d · Trail SL ${snapshot.config.trailingStopPct}%`}
                  </p>
                </div>

                <div className="p-4 flex flex-col justify-between">
                  <div>
                    <p className="text-xs text-[#8B949E]">Status Engine & Eksekusi</p>
                    <p className="text-sm font-semibold mt-1 text-[#E6EDF3]">
                      <span className={snapshot.isRunning ? 'text-[#4ADE80]' : 'text-[#F59E0B]'}>
                        {snapshot.circuitBreakerTripped
                          ? 'Circuit Breaker Aktif'
                          : snapshot.isRunning
                            ? 'Engine Aktif'
                            : 'Engine Dijeda'}
                      </span>
                      <span className="text-[#475569]"> · </span>
                      <span className="font-mono-num">{snapshot.executionMode}</span>
                    </p>
                  </div>
                  <div className="mt-2">
                    <button
                      type="button"
                      onClick={() => {
                        if (!authenticated) {
                          setAuthModalOpen(true);
                          return;
                        }
                        setPanicModalOpen(true);
                      }}
                      className="text-xs font-medium text-[#FCA5A5] hover:text-[#F87171] inline-flex items-center gap-1.5 transition-colors"
                    >
                      <ShieldAlert className="w-3.5 h-3.5" />
                      Emergency Panic Exit All
                    </button>
                  </div>
                </div>
              </section>

              {/* Main Split: Chart (8 cols) + Order Book (4 cols) */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
                <section className="lg:col-span-8 bg-[#131822] border border-[#1E2634] rounded-lg flex flex-col overflow-hidden">
                  <div className="px-4 py-3 border-b border-[#1E2634] flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-1 bg-[#0B0E14] p-1 rounded border border-[#1E2634] flex-wrap">
                      {snapshot.tickers.map((t) => {
                        const sym = t.symbol;
                        const active = sym === snapshot.selectedSymbol;
                        return (
                          <button
                            key={sym}
                            type="button"
                            onClick={() => void handleSelectSymbol(sym)}
                            className={`px-2.5 py-1 text-xs font-mono-num rounded transition-colors whitespace-nowrap ${
                              active
                                ? 'bg-[#1E2634] text-[#F0B90B] font-semibold'
                                : 'text-[#94A3B8] hover:text-[#E6EDF3]'
                            }`}
                          >
                            {sym}
                          </button>
                        );
                      })}
                    </div>

                    {activeTicker && (
                      <div className="flex items-center gap-3 text-xs font-mono-num">
                        <span className="text-sm font-semibold text-[#E6EDF3]">
                          {activeTicker.symbol === 'XRPUSDT'
                            ? activeTicker.price.toFixed(4)
                            : activeTicker.price.toLocaleString('en-US', {
                                minimumFractionDigits: 2,
                                maximumFractionDigits: 2,
                              })}{' '}
                          USDT
                        </span>
                        <span
                          className={
                            activeTicker.change24hPct >= 0 ? 'text-[#4ADE80]' : 'text-[#F87171]'
                          }
                        >
                          24j {activeTicker.change24hPct >= 0 ? '+' : ''}
                          {activeTicker.change24hPct.toFixed(2)}%
                        </span>
                        <span className="text-[#8B949E]">
                          RSI {activeTicker.indicators.rsi14.toFixed(1)}
                        </span>
                        <span
                          className={
                            activeTicker.indicators.ema9 >= activeTicker.indicators.ema21
                              ? 'text-[#4ADE80]'
                              : 'text-[#F87171]'
                          }
                        >
                          EMA {activeTicker.indicators.ema9 >= activeTicker.indicators.ema21 ? '▲' : '▼'}
                        </span>
                        <span className="text-[#8B949E] hidden sm:inline">
                          ADX {activeTicker.indicators.adx14.toFixed(0)}
                        </span>
                      </div>
                    )}
                  </div>

                  <div className="p-2 flex-1">
                    <CandlestickChart
                      symbol={snapshot.selectedSymbol}
                      candles={snapshot.candlesBySymbol[snapshot.selectedSymbol] ?? []}
                      position={activePosForSymbol}
                    />
                  </div>
                </section>

                <div className="lg:col-span-4">
                  <OrderBookPanel depth={snapshot.activeDepth} />
                </div>
              </div>

              {/* Lower Split: Volatility Screener (8 cols) + Real-Time Audit Logs (4 cols) */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
                <div className="lg:col-span-8">
                  <ScreenerTable
                    tickers={snapshot.tickers}
                    candlesBySymbol={snapshot.candlesBySymbol}
                    selectedSymbol={snapshot.selectedSymbol}
                    strategyPreset={snapshot.config.strategyPreset}
                    gainThresholdPct={snapshot.config.gainThresholdPct}
                    maxPortfolioCorrelation={snapshot.config.maxPortfolioCorrelation}
                    authenticated={authenticated}
                    onSelectSymbol={(sym) => void handleSelectSymbol(sym)}
                    onSimulateSignal={(sym) => void handleSimulateSignal(sym)}
                  />
                </div>

                <section
                  aria-label="Audit log siklus hidup dan orphan cleaner"
                  className="lg:col-span-4 bg-[#131822] border border-[#1E2634] rounded-lg overflow-hidden"
                >
                  <div className="px-4 py-3 border-b border-[#1E2634] flex items-center justify-between">
                    <h2 className="text-sm font-semibold text-[#E6EDF3]">
                      Audit Log Siklus Hidup & Orphan Cleaner
                    </h2>
                    <span className="text-xs font-mono-num text-[#64748B]">
                      {snapshot.logs.length} entri
                    </span>
                  </div>
                  <div className="p-3 h-[284px] overflow-y-auto bg-[#0B0E14] space-y-1.5 font-mono-num text-xs">
                    {snapshot.logs
                      .slice()
                      .reverse()
                      .map((entry) => (
                        <div key={entry.id} className="leading-relaxed">
                          <span className="text-[#64748B]">
                            {new Date(entry.timestamp).toLocaleTimeString('id-ID')}
                          </span>{' '}
                          <span
                            className={
                              entry.level === 'ERROR'
                                ? 'text-[#F87171]'
                                : entry.level === 'WARN'
                                  ? 'text-[#F59E0B]'
                                  : entry.level === 'EXEC'
                                    ? 'text-[#4ADE80]'
                                    : entry.level === 'SIGNAL'
                                      ? 'text-[#F0B90B]'
                                      : 'text-[#94A3B8]'
                            }
                          >
                            [{entry.module}]
                          </span>{' '}
                          <span className="text-[#CBD5E1]">{entry.message}</span>
                        </div>
                      ))}
                  </div>
                </section>
              </div>
            </div>
          ) : activeTab === 'orders' ? (
            <OrdersRiskView
              config={snapshot.config}
              protections={snapshot.protections}
              hardening={snapshot.hardening}
              dailyDrawdownPct={snapshot.dailyDrawdownPct}
              inFlightNotionalUsdt={snapshot.inFlightNotionalUsdt}
              binanceCredentialsConfigured={snapshot.binanceCredentialsConfigured}
              activePositions={snapshot.activePositions}
              trailingBuyWatches={snapshot.trailingBuyWatches}
              trackedOrders={snapshot.trackedOrders}
              tradeHistory={snapshot.tradeHistory}
              serverTime={snapshot.serverTime}
              authenticated={authenticated}
              onSaveConfig={handleSaveConfig}
              onSaveSymbolOverride={handleSaveSymbolOverride}
              onDeleteSymbolOverride={handleDeleteSymbolOverride}
              onCancelTrailingBuy={handleCancelTrailingBuy}
              onLockPair={handleLockPair}
              onUnlockPair={handleUnlockPair}
              onCancelOrder={handleCancelOrder}
              onForceSell={handleForceSell}
              onRefreshExchangeFilters={handleRefreshExchangeFilters}
              onRequestUnlock={() => setAuthModalOpen(true)}
            />
          ) : activeTab === 'analytics' ? (
            <BacktestAnalyticsView
              config={snapshot.config}
              selectedSymbol={snapshot.selectedSymbol}
              analytics={snapshot.analytics}
              lastReconciliation={snapshot.lastReconciliation}
              authenticated={authenticated}
              onReconcile={handleReconcile}
              onRequestUnlock={() => setAuthModalOpen(true)}
            />
          ) : activeTab === 'telegram' ? (
            <TelegramRpcView
              telegram={snapshot.telegram}
              authenticated={authenticated}
              onSendCommand={handleTelegramCommand}
              onRequestUnlock={() => setAuthModalOpen(true)}
            />
          ) : (
            <PythonBundleView
              authenticated={authenticated}
              symbols={snapshot.config.symbols}
              selectedSymbol={snapshot.selectedSymbol}
              defaultQuoteUsdt={snapshot.config.quoteOrderUsdt}
              defaultTakeProfitPct={snapshot.config.takeProfitPct}
              onCreateBackup={handleCreateBackup}
              onRequestUnlock={() => setAuthModalOpen(true)}
            />
          )}
        </main>
      </div>

      {/* Modals */}
      <OperatorAuthModal
        open={authModalOpen}
        authStatus={authStatus}
        onClose={() => setAuthModalOpen(false)}
        onAuthenticated={(token) => {
          setAuthToken(token);
          setAuthStatus((prev) => ({ ...prev, requiresSetup: false, authenticated: true }));
          showNotice('ok', 'Sesi operator aktif. Kontrol trading dan Telegram RPC terbuka.');
          pendingActionRef.current = null;
        }}
      />

      <PanicExitModal
        open={panicModalOpen}
        openOrdersCount={snapshot?.trackedOrders.length ?? 0}
        activePositionsCount={snapshot?.activePositions.length ?? 0}
        onCancel={() => setPanicModalOpen(false)}
        onConfirm={handlePanicExit}
      />
    </div>
  );
}
