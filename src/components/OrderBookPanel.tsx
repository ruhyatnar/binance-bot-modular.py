import type { DepthSnapshot } from '../types/trading';

interface OrderBookPanelProps {
  depth: DepthSnapshot;
}

function formatPrice(symbol: string, value: number): string {
  if (symbol === 'XRPUSDT') return value.toFixed(4);
  return value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function OrderBookPanel({ depth }: OrderBookPanelProps) {
  const topAsks = depth.asks.slice(0, 7).reverse();
  const topBids = depth.bids.slice(0, 7);
  const maxAskTotal = Math.max(...topAsks.map((a) => a.total), 0.0001);
  const maxBidTotal = Math.max(...topBids.map((b) => b.total), 0.0001);

  return (
    <section
      aria-label="Buku pesanan lokal bebas orphan levels"
      className="bg-[#131822] border border-[#1E2634] rounded-lg flex flex-col"
    >
      <div className="px-4 py-3 border-b border-[#1E2634] flex items-center justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-[#E6EDF3]">Buku Pesanan Lokal (UBLDC)</h2>
          <p className="text-xs text-[#8B949E] mt-0.5 font-mono-num truncate">
            {depth.symbol} · Spread {depth.spreadBps.toFixed(2)} bps · Orphan {depth.orphansPruned}
          </p>
        </div>
      </div>

      <div className="px-4 py-2 grid grid-cols-3 text-xs text-[#8B949E] border-b border-[#1E2634]">
        <span>Harga (USDT)</span>
        <span className="text-right">Jumlah</span>
        <span className="text-right">Kumulatif</span>
      </div>

      {/* Asks */}
      <div className="px-2 py-1.5 space-y-0.5">
        {topAsks.length === 0 ? (
          <p className="text-xs text-[#8B949E] py-4 text-center">Menunggu sinkronisasi ask...</p>
        ) : (
          topAsks.map((level) => {
            const pct = Math.min(100, (level.total / maxAskTotal) * 100);
            return (
              <div
                key={`ask-${level.price}`}
                className="relative grid grid-cols-3 px-2 py-1 text-xs font-mono-num rounded-sm overflow-hidden"
              >
                <div
                  className="absolute inset-y-0 right-0 bg-[#DC2626]/12 pointer-events-none"
                  style={{ width: `${pct}%` }}
                />
                <span className="relative text-[#F87171]">{formatPrice(depth.symbol, level.price)}</span>
                <span className="relative text-right text-[#CBD5E1]">{level.quantity.toFixed(4)}</span>
                <span className="relative text-right text-[#8B949E]">{level.total.toFixed(3)}</span>
              </div>
            );
          })
        )}
      </div>

      {/* Mid Price Divider */}
      <div className="px-4 py-2.5 bg-[#0F141D] border-y border-[#1E2634] flex items-center justify-between">
        <span className="text-base font-semibold font-mono-num text-[#E6EDF3]">
          {formatPrice(depth.symbol, depth.midPrice)}
        </span>
        <span className="text-xs text-[#8B949E] font-mono-num">
          Level aktif: {depth.totalBidLevels}B / {depth.totalAskLevels}A
        </span>
      </div>

      {/* Bids */}
      <div className="px-2 py-1.5 space-y-0.5">
        {topBids.length === 0 ? (
          <p className="text-xs text-[#8B949E] py-4 text-center">Menunggu sinkronisasi bid...</p>
        ) : (
          topBids.map((level) => {
            const pct = Math.min(100, (level.total / maxBidTotal) * 100);
            return (
              <div
                key={`bid-${level.price}`}
                className="relative grid grid-cols-3 px-2 py-1 text-xs font-mono-num rounded-sm overflow-hidden"
              >
                <div
                  className="absolute inset-y-0 right-0 bg-[#16A34A]/14 pointer-events-none"
                  style={{ width: `${pct}%` }}
                />
                <span className="relative text-[#4ADE80]">{formatPrice(depth.symbol, level.price)}</span>
                <span className="relative text-right text-[#CBD5E1]">{level.quantity.toFixed(4)}</span>
                <span className="relative text-right text-[#8B949E]">{level.total.toFixed(3)}</span>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
