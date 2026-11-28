import Database from 'better-sqlite3';
import path from 'node:path';
import type { ActivePosition, BotConfig, PairLock, TradeAuditRecord } from '../types/trading';

export class AuditDatabase {
  private db: Database.Database;

  constructor(dbPath = path.resolve(process.cwd(), 'bot_audit.db')) {
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS trade_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER UNIQUE NOT NULL,
        client_order_id TEXT,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        price REAL NOT NULL,
        quantity REAL NOT NULL,
        fee_usdt REAL NOT NULL DEFAULT 0,
        pnl_usdt REAL,
        status TEXT NOT NULL,
        transport TEXT NOT NULL,
        timestamp INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS active_positions (
        id TEXT PRIMARY KEY,
        symbol TEXT UNIQUE NOT NULL,
        entry_price REAL NOT NULL,
        current_price REAL NOT NULL,
        quantity REAL NOT NULL,
        quote_spent REAL NOT NULL,
        highest_price REAL NOT NULL,
        trailing_stop_price REAL NOT NULL,
        take_profit_price REAL NOT NULL,
        take_profit_order_id INTEGER,
        unrealized_pnl_usdt REAL NOT NULL DEFAULT 0,
        unrealized_pnl_pct REAL NOT NULL DEFAULT 0,
        opened_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS app_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    const cols = this.db.prepare('PRAGMA table_info(trade_audit)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'client_order_id')) {
      this.db.exec('ALTER TABLE trade_audit ADD COLUMN client_order_id TEXT');
    }
  }

  public recordTrade(record: TradeAuditRecord): void {
    const stmt = this.db.prepare(`
      INSERT INTO trade_audit (order_id, client_order_id, symbol, side, price, quantity, fee_usdt, pnl_usdt, status, transport, timestamp)
      VALUES (@orderId, @clientOrderId, @symbol, @side, @price, @quantity, @feeUsdt, @pnlUsdt, @status, @transport, @timestamp)
      ON CONFLICT(order_id) DO UPDATE SET
        client_order_id = COALESCE(excluded.client_order_id, trade_audit.client_order_id),
        price = excluded.price,
        quantity = excluded.quantity,
        fee_usdt = excluded.fee_usdt,
        pnl_usdt = excluded.pnl_usdt,
        status = excluded.status,
        transport = excluded.transport,
        timestamp = excluded.timestamp
    `);
    stmt.run({
      orderId: record.orderId,
      clientOrderId: record.clientOrderId ?? null,
      symbol: record.symbol,
      side: record.side,
      price: record.price,
      quantity: record.quantity,
      feeUsdt: record.feeUsdt,
      pnlUsdt: record.pnlUsdt,
      status: record.status,
      transport: record.transport,
      timestamp: record.timestamp,
    });
  }

  public listTrades(limit = 50): TradeAuditRecord[] {
    const rows = this.db
      .prepare(`
        SELECT id, order_id as orderId, client_order_id as clientOrderId, symbol, side, price, quantity,
               fee_usdt as feeUsdt, pnl_usdt as pnlUsdt, status, transport, timestamp
        FROM trade_audit
        ORDER BY timestamp DESC
        LIMIT ?
      `)
      .all(limit) as TradeAuditRecord[];
    return rows;
  }

  public savePosition(pos: ActivePosition): void {
    const stmt = this.db.prepare(`
      INSERT INTO active_positions (
        id, symbol, entry_price, current_price, quantity, quote_spent,
        highest_price, trailing_stop_price, take_profit_price, take_profit_order_id,
        unrealized_pnl_usdt, unrealized_pnl_pct, opened_at
      ) VALUES (
        @id, @symbol, @entryPrice, @currentPrice, @quantity, @quoteSpent,
        @highestPrice, @trailingStopPrice, @takeProfitPrice, @takeProfitOrderId,
        @unrealizedPnlUsdt, @unrealizedPnlPct, @openedAt
      )
      ON CONFLICT(symbol) DO UPDATE SET
        current_price = excluded.current_price,
        highest_price = excluded.highest_price,
        trailing_stop_price = excluded.trailing_stop_price,
        take_profit_price = excluded.take_profit_price,
        take_profit_order_id = excluded.take_profit_order_id,
        unrealized_pnl_usdt = excluded.unrealized_pnl_usdt,
        unrealized_pnl_pct = excluded.unrealized_pnl_pct
    `);
    stmt.run(pos);
  }

  public deletePosition(symbol: string): void {
    this.db.prepare('DELETE FROM active_positions WHERE symbol = ?').run(symbol.toUpperCase());
  }

  public loadPositions(): ActivePosition[] {
    return this.db
      .prepare(`
        SELECT id, symbol, entry_price as entryPrice, current_price as currentPrice,
               quantity, quote_spent as quoteSpent, highest_price as highestPrice,
               trailing_stop_price as trailingStopPrice, take_profit_price as takeProfitPrice,
               take_profit_order_id as takeProfitOrderId,
               unrealized_pnl_usdt as unrealizedPnlUsdt,
               unrealized_pnl_pct as unrealizedPnlPct,
               opened_at as openedAt
        FROM active_positions
        ORDER BY opened_at DESC
      `)
      .all() as ActivePosition[];
  }

  public getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM app_meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row ? row.value : null;
  }

  public setMeta(key: string, value: string): void {
    this.db
      .prepare(
        'INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      )
      .run(key, value);
  }

  public loadConfig(): Partial<BotConfig> | null {
    const raw = this.getMeta('bot_config');
    if (!raw) return null;
    try {
      return JSON.parse(raw) as Partial<BotConfig>;
    } catch {
      return null;
    }
  }

  public saveConfig(config: BotConfig): void {
    this.setMeta('bot_config', JSON.stringify(config));
  }

  public loadPairLocks(): PairLock[] {
    const raw = this.getMeta('pair_locks');
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as PairLock[]) : [];
    } catch {
      return [];
    }
  }

  public savePairLocks(locks: PairLock[]): void {
    this.setMeta('pair_locks', JSON.stringify(locks));
  }
}
