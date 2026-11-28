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
                    highest_price REAL NOT NULL,
                    trailing_stop_price REAL NOT NULL,
                    take_profit_price REAL NOT NULL,
                    take_profit_order_id INTEGER,
                    opened_at REAL NOT NULL
                )
                """
            )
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
    ) -> None:
        with self.conn:
            self.conn.execute(
                """
                INSERT OR REPLACE INTO open_positions
                (symbol, entry_price, quantity, highest_price, trailing_stop_price,
                 take_profit_price, take_profit_order_id, opened_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    symbol.upper(),
                    entry_price,
                    quantity,
                    highest_price,
                    trailing_stop_price,
                    take_profit_price,
                    take_profit_order_id,
                    time.time(),
                ),
            )

    def remove_position(self, symbol: str) -> None:
        with self.conn:
            self.conn.execute("DELETE FROM open_positions WHERE symbol = ?", (symbol.upper(),))

    def load_open_positions(self) -> List[Dict]:
        rows = self.conn.execute("SELECT * FROM open_positions").fetchall()
        return [dict(r) for r in rows]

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
