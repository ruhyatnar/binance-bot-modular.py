import fs from 'node:fs';
import Database from 'better-sqlite3';
import path from 'node:path';
import type { ActivePosition, BackupFileInfo, BotConfig, PairLock, TradeAuditRecord } from '../types/trading';
import { formatBackupFilename, selectBackupsToPrune } from '../engine/opsReadiness';

const SAFE_BACKUP_FILENAME_RE = /^bot_audit_\d{8}_\d{6}(?:_\d+)?\.db$/;

export class AuditDatabase {
  private db: Database.Database;
  private readonly dbPath: string;
  private readonly backupDir: string;

  constructor(dbPath = path.resolve(process.cwd(), 'bot_audit.db')) {
    this.dbPath = dbPath;
    this.backupDir = dbPath === ':memory:' ? '' : path.resolve(path.dirname(dbPath), 'backups');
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
    if (!cols.some((c) => c.name === 'trade_group_id')) {
      this.db.exec('ALTER TABLE trade_audit ADD COLUMN trade_group_id TEXT');
    }
    if (!cols.some((c) => c.name === 'exit_reason')) {
      this.db.exec('ALTER TABLE trade_audit ADD COLUMN exit_reason TEXT');
    }
    if (!cols.some((c) => c.name === 'is_partial')) {
      this.db.exec('ALTER TABLE trade_audit ADD COLUMN is_partial INTEGER NOT NULL DEFAULT 0');
    }

    const posCols = this.db.prepare('PRAGMA table_info(active_positions)').all() as Array<{ name: string }>;
    if (!posCols.some((c) => c.name === 'initial_quantity')) {
      this.db.exec('ALTER TABLE active_positions ADD COLUMN initial_quantity REAL');
    }
    if (!posCols.some((c) => c.name === 'executed_grid_steps_json')) {
      this.db.exec("ALTER TABLE active_positions ADD COLUMN executed_grid_steps_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!posCols.some((c) => c.name === 'realized_partial_pnl_usdt')) {
      this.db.exec('ALTER TABLE active_positions ADD COLUMN realized_partial_pnl_usdt REAL NOT NULL DEFAULT 0');
    }
    if (!posCols.some((c) => c.name === 'breakeven_locked')) {
      this.db.exec('ALTER TABLE active_positions ADD COLUMN breakeven_locked INTEGER NOT NULL DEFAULT 0');
    }
  }

  public recordTrade(record: TradeAuditRecord): void {
    const stmt = this.db.prepare(`
      INSERT INTO trade_audit (
        order_id, client_order_id, symbol, side, price, quantity,
        fee_usdt, pnl_usdt, status, transport, timestamp,
        trade_group_id, exit_reason, is_partial
      )
      VALUES (
        @orderId, @clientOrderId, @symbol, @side, @price, @quantity,
        @feeUsdt, @pnlUsdt, @status, @transport, @timestamp,
        @tradeGroupId, @exitReason, @isPartial
      )
      ON CONFLICT(order_id) DO UPDATE SET
        client_order_id = COALESCE(excluded.client_order_id, trade_audit.client_order_id),
        price = excluded.price,
        quantity = excluded.quantity,
        fee_usdt = excluded.fee_usdt,
        pnl_usdt = excluded.pnl_usdt,
        status = excluded.status,
        transport = excluded.transport,
        timestamp = excluded.timestamp,
        trade_group_id = COALESCE(excluded.trade_group_id, trade_audit.trade_group_id),
        exit_reason = COALESCE(excluded.exit_reason, trade_audit.exit_reason),
        is_partial = excluded.is_partial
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
      tradeGroupId: record.tradeGroupId ?? null,
      exitReason: record.exitReason ?? null,
      isPartial: record.isPartial ? 1 : 0,
    });
  }

  public listTrades(limit = 50): TradeAuditRecord[] {
    const rows = this.db
      .prepare(`
        SELECT id, order_id as orderId, client_order_id as clientOrderId, symbol, side, price, quantity,
               fee_usdt as feeUsdt, pnl_usdt as pnlUsdt, status, transport, timestamp,
               trade_group_id as tradeGroupId, exit_reason as exitReason, is_partial as isPartialRaw
        FROM trade_audit
        ORDER BY timestamp DESC
        LIMIT ?
      `)
      .all(limit) as Array<TradeAuditRecord & { isPartialRaw?: number }>;
    return rows.map(({ isPartialRaw, ...rest }) => ({
      ...rest,
      isPartial: Boolean(isPartialRaw),
    }));
  }

  public savePosition(pos: ActivePosition): void {
    const stmt = this.db.prepare(`
      INSERT INTO active_positions (
        id, symbol, entry_price, current_price, quantity, initial_quantity, quote_spent,
        highest_price, trailing_stop_price, breakeven_locked, take_profit_price, take_profit_order_id,
        executed_grid_steps_json, realized_partial_pnl_usdt,
        unrealized_pnl_usdt, unrealized_pnl_pct, opened_at
      ) VALUES (
        @id, @symbol, @entryPrice, @currentPrice, @quantity, @initialQuantity, @quoteSpent,
        @highestPrice, @trailingStopPrice, @breakevenLockedInt, @takeProfitPrice, @takeProfitOrderId,
        @executedGridStepsJson, @realizedPartialPnlUsdt,
        @unrealizedPnlUsdt, @unrealizedPnlPct, @openedAt
      )
      ON CONFLICT(symbol) DO UPDATE SET
        current_price = excluded.current_price,
        quantity = excluded.quantity,
        initial_quantity = excluded.initial_quantity,
        quote_spent = excluded.quote_spent,
        highest_price = excluded.highest_price,
        trailing_stop_price = excluded.trailing_stop_price,
        breakeven_locked = excluded.breakeven_locked,
        take_profit_price = excluded.take_profit_price,
        take_profit_order_id = excluded.take_profit_order_id,
        executed_grid_steps_json = excluded.executed_grid_steps_json,
        realized_partial_pnl_usdt = excluded.realized_partial_pnl_usdt,
        unrealized_pnl_usdt = excluded.unrealized_pnl_usdt,
        unrealized_pnl_pct = excluded.unrealized_pnl_pct
    `);
    stmt.run({
      ...pos,
      initialQuantity: pos.initialQuantity ?? pos.quantity,
      breakevenLockedInt: pos.breakevenLocked ? 1 : 0,
      executedGridStepsJson: JSON.stringify(pos.executedGridSteps ?? []),
      realizedPartialPnlUsdt: pos.realizedPartialPnlUsdt ?? 0,
    });
  }

  public deletePosition(symbol: string): void {
    this.db.prepare('DELETE FROM active_positions WHERE symbol = ?').run(symbol.toUpperCase());
  }

  public loadPositions(): ActivePosition[] {
    const rows = this.db
      .prepare(`
        SELECT id, symbol, entry_price as entryPrice, current_price as currentPrice,
               quantity, initial_quantity as initialQuantity, quote_spent as quoteSpent,
               highest_price as highestPrice,
               trailing_stop_price as trailingStopPrice, breakeven_locked as breakevenLockedRaw,
               take_profit_price as takeProfitPrice,
               take_profit_order_id as takeProfitOrderId,
               executed_grid_steps_json as executedGridStepsJson,
               realized_partial_pnl_usdt as realizedPartialPnlUsdt,
               unrealized_pnl_usdt as unrealizedPnlUsdt,
               unrealized_pnl_pct as unrealizedPnlPct,
               opened_at as openedAt
        FROM active_positions
        ORDER BY opened_at DESC
      `)
      .all() as Array<ActivePosition & { executedGridStepsJson?: string; breakevenLockedRaw?: number }>;

    return rows.map((row) => {
      let executedGridSteps: number[] = [];
      try {
        const parsed = JSON.parse(row.executedGridStepsJson ?? '[]');
        if (Array.isArray(parsed)) executedGridSteps = parsed.map((n) => Number(n)).filter(Number.isFinite);
      } catch {
        executedGridSteps = [];
      }
      const { executedGridStepsJson: _ignored, breakevenLockedRaw, ...rest } = row;
      return {
        ...rest,
        initialQuantity: rest.initialQuantity ?? rest.quantity,
        breakevenLocked: Boolean(breakevenLockedRaw),
        executedGridSteps,
        realizedPartialPnlUsdt: rest.realizedPartialPnlUsdt ?? 0,
      };
    });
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

  public isHealthy(): boolean {
    try {
      const row = this.db.prepare('SELECT 1 as ok').get() as { ok: number } | undefined;
      return row?.ok === 1;
    } catch {
      return false;
    }
  }

  public listBackups(overrideDir?: string): BackupFileInfo[] {
    const dir = overrideDir ? path.resolve(overrideDir) : this.backupDir;
    if (!dir || !fs.existsSync(dir)) return [];
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      const results: BackupFileInfo[] = [];
      for (const entry of entries) {
        if (!entry.isFile() || !SAFE_BACKUP_FILENAME_RE.test(entry.name)) continue;
        const full = path.resolve(dir, entry.name);
        if (!full.startsWith(dir + path.sep)) continue;
        const stat = fs.statSync(full);
        results.push({
          filename: entry.name,
          sizeBytes: stat.size,
          createdAt: Math.round(stat.mtimeMs),
        });
      }
      results.sort((a, b) => b.createdAt - a.createdAt || b.filename.localeCompare(a.filename));
      return results;
    } catch {
      return [];
    }
  }

  public createBackup(
    maxKeep = 7,
    overrideDir?: string
  ): { created: BackupFileInfo; pruned: string[]; backups: BackupFileInfo[] } {
    const dir = overrideDir ? path.resolve(overrideDir) : this.backupDir;
    if (!dir) {
      throw new Error('Direktori backup tidak tersedia untuk database in-memory.');
    }
    fs.mkdirSync(dir, { recursive: true });

    const baseName = formatBackupFilename(Date.now());
    let filename = baseName;
    let suffix = 1;
    while (fs.existsSync(path.join(dir, filename))) {
      filename = baseName.replace(/\.db$/, `_${suffix}.db`);
      suffix += 1;
    }

    if (!SAFE_BACKUP_FILENAME_RE.test(filename)) {
      throw new Error('Nama file backup tidak memenuhi pola keamanan.');
    }

    const targetPath = path.resolve(dir, filename);
    if (!targetPath.startsWith(dir + path.sep)) {
      throw new Error('Jalur target backup berada di luar direktori yang diizinkan.');
    }

    // Atomic WAL-safe online snapshot via SQLite VACUUM INTO
    const escapedPath = targetPath.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escapedPath}'`);

    const stat = fs.statSync(targetPath);
    const created: BackupFileInfo = {
      filename,
      sizeBytes: stat.size,
      createdAt: Math.round(stat.mtimeMs),
    };

    const allBackups = this.listBackups(dir);
    const toPrune = selectBackupsToPrune(
      allBackups.map((b) => b.filename),
      maxKeep
    );
    const pruned: string[] = [];
    for (const oldName of toPrune) {
      if (!SAFE_BACKUP_FILENAME_RE.test(oldName)) continue;
      const oldPath = path.resolve(dir, oldName);
      if (!oldPath.startsWith(dir + path.sep)) continue;
      try {
        fs.unlinkSync(oldPath);
        pruned.push(oldName);
      } catch {
        // Ignore if already removed
      }
    }

    const backups = this.listBackups(dir);
    return { created, pruned, backups };
  }

  public close(): void {
    this.db.close();
  }
}
