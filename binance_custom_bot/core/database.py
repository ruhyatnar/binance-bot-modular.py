import json
import os
import sqlite3
import time
from typing import Dict, List, Optional


class AuditDatabase:
    def __init__(self, db_path: str = "data/bot_audit.db"):
        parent = os.path.dirname(db_path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        self.conn = sqlite3.connect(db_path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA journal_mode=WAL;")
        self.create_tables()

    def create_tables(self) -> None:
        with self.conn:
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
    ) -> None:
        with self.conn:
            self.conn.execute(
                """
                INSERT OR REPLACE INTO trade_audit
                (order_id, client_order_id, symbol, side, price, quantity, fee_usdt, pnl_usdt, status, transport, timestamp)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    order_id,
                    client_order_id,
                    symbol,
                    side,
                    price,
                    quantity,
                    fee_usdt,
                    pnl_usdt,
                    status,
                    transport,
                    time.time(),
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
    ) -> None:
        with self.conn:
            self.conn.execute(
                """
                INSERT OR REPLACE INTO open_positions
                (symbol, entry_price, quantity, initial_quantity, highest_price, trailing_stop_price,
                 take_profit_price, take_profit_order_id, executed_grid_steps_json, realized_partial_pnl_usdt, opened_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    symbol.upper(),
                    entry_price,
                    quantity,
                    quantity if initial_quantity is None or initial_quantity <= 0 else float(initial_quantity),
                    highest_price,
                    trailing_stop_price,
                    take_profit_price,
                    take_profit_order_id,
                    json.dumps(list(executed_grid_steps or [])),
                    float(realized_partial_pnl_usdt),
                    time.time(),
                ),
            )

    def remove_position(self, symbol: str) -> None:
        with self.conn:
            self.conn.execute("DELETE FROM open_positions WHERE symbol = ?", (symbol.upper(),))

    def load_open_positions(self) -> List[Dict]:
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
            out.append(d)
        return out

    def save_pair_locks(self, locks: List[Dict]) -> None:
        with self.conn:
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
        rows = self.conn.execute(
            "SELECT * FROM pair_locks WHERE locked_until > ?", (now,)
        ).fetchall()
        return [dict(r) for r in rows]

    def recent_trades(self, limit: int = 50) -> List[Dict]:
        rows = self.conn.execute(
            "SELECT * FROM trade_audit ORDER BY timestamp DESC LIMIT ?", (limit,)
        ).fetchall()
        return [dict(r) for r in rows]
