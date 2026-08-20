"""SQLite connection helpers with transaction and deterministic close semantics."""

from __future__ import annotations

import sqlite3


class ClosingConnection(sqlite3.Connection):
    """Unlike sqlite3.Connection, close after the context-managed transaction."""

    def __exit__(self, exc_type, exc_value, traceback):
        try:
            return super().__exit__(exc_type, exc_value, traceback)
        finally:
            self.close()


def connect(path: str, *, timeout: float = 30) -> ClosingConnection:
    return sqlite3.connect(path, timeout=timeout, factory=ClosingConnection)

