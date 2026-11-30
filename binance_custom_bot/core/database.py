import contextlib
import json
import os
import re
import sqlite3
import threading
import time
from typing import Any, Dict, List, Optional
from core.ops_readiness import format_backup_filename, select_backups_to_prune

SAFE_BACKUP_FILENAME_RE = re.compile(r"^bot_audit_\d{8}_\d{6}(?:_\d+)?\.db$")


class AuditDatabase:
    def __init__(self, db_path: str = "data/bot_audit.db"):
        self.db_path = db_path
        parent = os.path.dirname(db_path)
        if parent and db_path != ":memory:":
            os.makedirs(parent, exist_ok=True)
        self.default_backup_dir = (
            os.path.join(parent or "data", "backups") if db_path != ":memory:" else ""
        )
        self._lock = threading.Lock()
        self.conn = sqlite3.connect(db_path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        with self._lock:
            self.conn.execute("PRAGMA journal_mode=WAL;")
            self.conn.execute("PRAGMA busy_timeout=5000;")
        self.create_tables()

    def create_tables(self) -> None:
        with self._lock, self.conn:
            self.conn.execute(
                """
                CREATE TABLE IF NOT EXISTS trade_audit (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    order_id INTEGER UNIQUE,
                    client_order_id TEXT,
                    symbol TEXT NOT NULL,
                    side TEXT NOT NULL,
                    price REAL NOT NULL,
                    quantity REAL NOT NULL,
                    fee_usdt REAL DEFAULT 0,
                    pnl_usdt REAL,
                    status TEXT NOT NULL,
                    transport TEXT DEFAULT 'WS_API',
                    timestamp REAL NOT NULL
                )
                """
            )
            cols = {r["name"] for r in self.conn.execute("PRAGMA table_info(trade_audit)").fetchall()}
            if "client_order_id" not in cols:
                self.conn.execute("ALTER TABLE trade_audit ADD COLUMN client_order_id TEXT")
            if "trade_group_id" not in cols:
                self.conn.execute("ALTER TABLE trade_audit ADD COLUMN trade_group_id TEXT")
            if "exit_reason" not in cols:
                self.conn.execute("ALTER TABLE trade_audit ADD COLUMN exit_reason TEXT")
            if "is_partial" not in cols:
                self.conn.execute("ALTER TABLE trade_audit ADD COLUMN is_partial INTEGER DEFAULT 0")
            self.conn.execute(
                """
                CREATE TABLE IF NOT EXISTS open_positions (
                    symbol TEXT PRIMARY KEY,
                    entry_price REAL NOT NULL,
                    quantity REAL NOT NULL,
                    initial_quantity REAL,
                    highest_price REAL NOT NULL,
                    trailing_stop_price REAL NOT NULL,
                    take_profit_price REAL NOT NULL,
                    take_profit_order_id INTEGER,
                    executed_grid_steps_json TEXT DEFAULT '[]',
                    realized_partial_pnl_usdt REAL DEFAULT 0,
                    opened_at REAL NOT NULL
                )
                """
            )
            pos_cols = {r["name"] for r in self.conn.execute("PRAGMA table_info(open_positions)").fetchall()}
            if "initial_quantity" not in pos_cols:
                self.conn.execute("ALTER TABLE open_positions ADD COLUMN initial_quantity REAL")
            if "executed_grid_steps_json" not in pos_cols:
                self.conn.execute("ALTER TABLE open_positions ADD COLUMN executed_grid_steps_json TEXT DEFAULT '[]'")
            if "realized_partial_pnl_usdt" not in pos_cols:
                self.conn.execute("ALTER TABLE open_positions ADD COLUMN realized_partial_pnl_usdt REAL DEFAULT 0")
            if "trade_group_id" not in pos_cols:
                self.conn.execute("ALTER TABLE open_positions ADD COLUMN trade_group_id TEXT")
            if "breakeven_locked" not in pos_cols:
                self.conn.execute("ALTER TABLE open_positions ADD COLUMN breakeven_locked INTEGER DEFAULT 0")
            self.conn.execute(
                """
                CREATE TABLE IF NOT EXISTS pair_locks (
                    id TEXT PRIMARY KEY,
                    symbol TEXT NOT NULL,
                    reason TEXT NOT NULL,
                    guard TEXT NOT NULL,
                    locked_at REAL NOT NULL,
                    locked_until REAL NOT NULL
                )
                """
            )
            self.conn.execute(
                """
                CREATE TABLE IF NOT EXISTS symbol_overrides (
                    symbol TEXT PRIMARY KEY,
                    config_json TEXT NOT NULL,
                    updated_at REAL NOT NULL
                )
                """
            )

    def record_order(
        self,
        order_id: int,
        symbol: str,
        side: str,
        price: float,
        quantity: float,
        status: str,
        fee_usdt: float = 0.0,
        pnl_usdt: Optional[float] = None,
        transport: str = "WS_API",
        client_order_id: Optional[str] = None,
        trade_group_id: Optional[str] = None,
        exit_reason: Optional[str] = None,
        is_partial: bool = False,
    ) -> None:
        safe_order_id = int(order_id) if order_id and int(order_id) > 0 else None
        with self._lock, self.conn:
            self.conn.execute(
                """
                INSERT OR REPLACE INTO trade_audit
                (order_id, client_order_id, symbol, side, price, quantity, fee_usdt, pnl_usdt,
                 status, transport, timestamp, trade_group_id, exit_reason, is_partial)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    safe_order_id,
                    client_order_id,
                    symbol.upper(),
                    side.upper(),
                    float(price),
                    float(quantity),
                    float(fee_usdt),
                    None if pnl_usdt is None else float(pnl_usdt),
                    status,
                    transport,
                    time.time(),
                    trade_group_id,
                    exit_reason,
                    1 if is_partial else 0,
                ),
            )

    def upsert_position(
        self,
        symbol: str,
        entry_price: float,
        quantity: float,
        highest_price: float,
        trailing_stop_price: float,
        take_profit_price: float,
        take_profit_order_id: Optional[int],
        initial_quantity: Optional[float] = None,
        executed_grid_steps: Optional[List[int]] = None,
        realized_partial_pnl_usdt: float = 0.0,
        trade_group_id: Optional[str] = None,
        breakeven_locked: bool = False,
    ) -> None:
        init_qty = float(quantity) if initial_quantity is None or initial_quantity <= 0 else float(initial_quantity)
        with self._lock, self.conn:
            self.conn.execute(
                """
                INSERT INTO open_positions
                (symbol, entry_price, quantity, initial_quantity, highest_price, trailing_stop_price,
                 take_profit_price, take_profit_order_id, executed_grid_steps_json, realized_partial_pnl_usdt,
                 trade_group_id, breakeven_locked, opened_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(symbol) DO UPDATE SET
                    entry_price = excluded.entry_price,
                    quantity = excluded.quantity,
                    initial_quantity = excluded.initial_quantity,
                    highest_price = excluded.highest_price,
                    trailing_stop_price = excluded.trailing_stop_price,
                    take_profit_price = excluded.take_profit_price,
                    take_profit_order_id = excluded.take_profit_order_id,
                    executed_grid_steps_json = excluded.executed_grid_steps_json,
                    realized_partial_pnl_usdt = excluded.realized_partial_pnl_usdt,
                    trade_group_id = COALESCE(excluded.trade_group_id, open_positions.trade_group_id),
                    breakeven_locked = excluded.breakeven_locked
                """,
                (
                    symbol.upper(),
                    float(entry_price),
                    float(quantity),
                    init_qty,
                    float(highest_price),
                    float(trailing_stop_price),
                    float(take_profit_price),
                    take_profit_order_id,
                    json.dumps(list(executed_grid_steps or [])),
                    float(realized_partial_pnl_usdt),
                    trade_group_id,
                    1 if breakeven_locked else 0,
                    time.time(),
                ),
            )

    def remove_position(self, symbol: str) -> None:
        with self._lock, self.conn:
            self.conn.execute("DELETE FROM open_positions WHERE symbol = ?", (symbol.upper(),))

    def load_open_positions(self) -> List[Dict]:
        with self._lock:
            rows = self.conn.execute("SELECT * FROM open_positions").fetchall()
        out: List[Dict] = []
        for r in rows:
            d = dict(r)
            raw_steps = d.get("executed_grid_steps_json") or "[]"
            try:
                d["executed_grid_steps"] = [int(x) for x in json.loads(raw_steps)]
            except Exception:
                d["executed_grid_steps"] = []
            d["initial_quantity"] = float(d.get("initial_quantity") or d["quantity"])
            d["realized_partial_pnl_usdt"] = float(d.get("realized_partial_pnl_usdt") or 0.0)
            d["breakeven_locked"] = bool(d.get("breakeven_locked") or 0)
            out.append(d)
        return out

    def save_pair_locks(self, locks: List[Dict]) -> None:
        with self._lock, self.conn:
            self.conn.execute("DELETE FROM pair_locks")
            for lk in locks:
                self.conn.execute(
                    """
                    INSERT OR REPLACE INTO pair_locks
                    (id, symbol, reason, guard, locked_at, locked_until)
                    VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (
                        lk["id"],
                        lk["symbol"],
                        lk["reason"],
                        lk["guard"],
                        lk["locked_at"],
                        lk["locked_until"],
                    ),
                )

    def load_pair_locks(self) -> List[Dict]:
        now = time.time()
        with self._lock:
            rows = self.conn.execute(
                "SELECT * FROM pair_locks WHERE locked_until > ?", (now,)
            ).fetchall()
        return [dict(r) for r in rows]

    def recent_trades(self, limit: int = 50) -> List[Dict]:
        with self._lock:
            rows = self.conn.execute(
                "SELECT * FROM trade_audit ORDER BY timestamp DESC LIMIT ?", (int(limit),)
            ).fetchall()
        return [dict(r) for r in rows]

    def upsert_symbol_override(self, symbol: str, override: Dict) -> None:
        with self._lock, self.conn:
            self.conn.execute(
                """
                INSERT OR REPLACE INTO symbol_overrides (symbol, config_json, updated_at)
                VALUES (?, ?, ?)
                """,
                (symbol.upper(), json.dumps(override), time.time()),
            )

    def delete_symbol_override(self, symbol: str) -> None:
        with self._lock, self.conn:
            self.conn.execute("DELETE FROM symbol_overrides WHERE symbol = ?", (symbol.upper(),))

    def load_symbol_overrides(self) -> Dict[str, Dict]:
        with self._lock:
            rows = self.conn.execute("SELECT symbol, config_json FROM symbol_overrides").fetchall()
        out: Dict[str, Dict] = {}
        for r in rows:
            try:
                parsed = json.loads(r["config_json"])
                if isinstance(parsed, dict):
                    out[str(r["symbol"]).upper()] = parsed
            except Exception:
                continue
        return out

    def is_healthy(self) -> bool:
        try:
            with self._lock:
                row = self.conn.execute("SELECT 1 AS ok").fetchone()
            return bool(row and row["ok"] == 1)
        except Exception:
            return False

    def list_backups(self, backup_dir: Optional[str] = None) -> List[Dict[str, Any]]:
        target_dir = (
            os.path.realpath(backup_dir or self.default_backup_dir)
            if (backup_dir or self.default_backup_dir)
            else ""
        )
        if not target_dir or not os.path.isdir(target_dir):
            return []
        results: List[Dict[str, Any]] = []
        for name in os.listdir(target_dir):
            if not SAFE_BACKUP_FILENAME_RE.match(name):
                continue
            full = os.path.realpath(os.path.join(target_dir, name))
            if not full.startswith(target_dir + os.sep) or not os.path.isfile(full):
                continue
            st = os.stat(full)
            results.append(
                {
                    "filename": name,
                    "size_bytes": int(st.st_size),
                    "created_at": float(st.st_mtime),
                }
            )
        results.sort(key=lambda item: (item["created_at"], item["filename"]), reverse=True)
        return results

    def create_backup(self, backup_dir: Optional[str] = None, max_keep: int = 7) -> Dict[str, Any]:
        raw_dir = backup_dir or self.default_backup_dir
        if not raw_dir:
            raise RuntimeError("Direktori backup tidak tersedia untuk database in-memory.")
        os.makedirs(raw_dir, exist_ok=True)
        target_dir = os.path.realpath(raw_dir)

        base_name = format_backup_filename(time.time())
        filename = base_name
        suffix = 1
        while os.path.exists(os.path.join(target_dir, filename)):
            filename = base_name.replace(".db", f"_{suffix}.db")
            suffix += 1

        if not SAFE_BACKUP_FILENAME_RE.match(filename):
            raise ValueError("Nama file backup tidak memenuhi pola keamanan.")

        target_path = os.path.realpath(os.path.join(target_dir, filename))
        if not target_path.startswith(target_dir + os.sep):
            raise ValueError("Jalur backup berada di luar direktori yang diizinkan.")

        # Atomic WAL-safe online snapshot using Python sqlite3 native backup API
        with self._lock:
            with contextlib.closing(sqlite3.connect(target_path)) as dst:
                self.conn.backup(dst)

        st = os.stat(target_path)
        created = {
            "filename": filename,
            "size_bytes": int(st.st_size),
            "created_at": float(st.st_mtime),
        }

        all_backups = self.list_backups(target_dir)
        to_prune = select_backups_to_prune([b["filename"] for b in all_backups], max_keep=max_keep)
        pruned: List[str] = []
        for old_name in to_prune:
            if not SAFE_BACKUP_FILENAME_RE.match(old_name):
                continue
            old_path = os.path.realpath(os.path.join(target_dir, old_name))
            if not old_path.startswith(target_dir + os.sep):
                continue
            try:
                os.remove(old_path)
                pruned.append(old_name)
            except OSError:
                continue

        return {
            "created": created,
            "pruned": pruned,
            "backups": self.list_backups(target_dir),
        }

    def close(self) -> None:
        with self._lock:
            self.conn.close()
