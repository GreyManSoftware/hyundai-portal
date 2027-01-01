"""SQLite persistence: battery and GPS readings, command log, cached Hyundai responses."""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any

from .surround import thumbnail

SCHEMA = """
CREATE TABLE IF NOT EXISTS readings (
    ts REAL PRIMARY KEY, soc INTEGER, charging INTEGER, odometer REAL
);
CREATE TABLE IF NOT EXISTS locations (
    ts REAL PRIMARY KEY, lat REAL NOT NULL, lon REAL NOT NULL, updated_at TEXT
);
CREATE TABLE IF NOT EXISTS commands (
    id TEXT PRIMARY KEY, action TEXT, params TEXT, status TEXT, message TEXT,
    created_at TEXT, finished_at TEXT
);
CREATE TABLE IF NOT EXISTS cache (
    key TEXT PRIMARY KEY, ts REAL, value TEXT
);
CREATE TABLE IF NOT EXISTS captures (
    seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, captured_at TEXT, saved_at REAL NOT NULL,
    preview TEXT, photo TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS usage (
    day TEXT PRIMARY KEY, calls INTEGER
);
"""


class Store:
    def __init__(self, path: Path | str):
        self._lock = threading.Lock()
        self._db = sqlite3.connect(str(path), check_same_thread=False)
        self._db.row_factory = sqlite3.Row
        with self._lock:
            self._db.executescript(SCHEMA)
            # Additive migrations only.
            cols = {r[1] for r in self._db.execute("PRAGMA table_info(readings)")}
            if "aux12v" not in cols:
                self._db.execute("ALTER TABLE readings ADD COLUMN aux12v REAL")
            if "plugged_in" not in cols:
                self._db.execute("ALTER TABLE readings ADD COLUMN plugged_in INTEGER")
            # Preserve the original save time, including after a rollback to a latest-only build.
            old = self._db.execute("SELECT ts,value FROM cache WHERE key='surround_view'").fetchone()
            if old:
                photo = json.loads(old["value"])
                if not self._db.execute("SELECT 1 FROM captures WHERE id=?", (photo["id"],)).fetchone():
                    self._insert_capture(photo, old["value"], old["ts"], thumbnail(photo))
            self._db.commit()

    def _exec(self, sql: str, args: tuple = ()) -> list[sqlite3.Row]:
        with self._lock:
            cur = self._db.execute(sql, args)
            rows = cur.fetchall()
            self._db.commit()
            return rows

    # readings
    def add_reading(self, ts: float, soc: int | None, charging: bool | None, odometer: float | None,
                    aux12v: float | None = None, *, plugged_in: bool | None = None) -> None:
        if soc is None and aux12v is None and charging is None and plugged_in is None:
            return
        self._exec(
            "INSERT OR REPLACE INTO readings (ts, soc, charging, odometer, aux12v, plugged_in) VALUES (?,?,?,?,?,?)",
            (ts, None if soc is None else float(soc), None if charging is None else int(bool(charging)),
             odometer, None if aux12v is None else float(aux12v), plugged_in if type(plugged_in) is bool else None),
        )

    def recover_plug_state(self, ts: float, plugged_in: bool | None) -> None:
        # Older versions kept one full report. Only enrich the matching sample.
        if type(plugged_in) is bool:
            self._exec("UPDATE readings SET plugged_in = ? WHERE ts = ? AND plugged_in IS NULL", (plugged_in, ts))

    def readings_since(self, ts: float) -> list[dict[str, Any]]:
        return [dict(r) for r in self._exec("SELECT * FROM readings WHERE ts >= ? ORDER BY ts", (ts,))]

    def readings_between(self, start: float, end: float) -> list[dict[str, Any]]:
        rows = self._exec("SELECT * FROM readings WHERE ts BETWEEN ? AND ? AND soc IS NOT NULL ORDER BY ts",
                          (start, end))
        return [dict(r) for r in rows]

    def cached_trip_days(self, first: str, last: str) -> dict[str, dict[str, Any]]:
        rows = self._exec("SELECT key, value FROM cache WHERE key BETWEEN ? AND ?",
                          ("trips_day:" + first, "trips_day:" + last))
        return {r["key"].split(":")[1]: (json.loads(r["value"]).get("dayTripList") or [{}])[0]
                for r in rows}

    def add_location(self, ts: float, location: dict[str, Any] | None) -> None:
        if not isinstance(location, dict):
            return
        lat, lon = location.get("lat"), location.get("lon")
        if type(lat) not in (int, float) or type(lon) not in (int, float):
            return
        if not (-90 <= lat <= 90 and -180 <= lon <= 180) or (lat == lon == 0):
            return
        # A repeated fix is still a new sample. Only replaying the same cached sample is a no-op.
        self._exec("INSERT OR IGNORE INTO locations (ts, lat, lon, updated_at) VALUES (?,?,?,?)",
                   (ts, lat, lon, location.get("updatedAt")))

    def locations_between(self, start: float, end: float) -> list[dict[str, Any]]:
        rows = self._exec("SELECT * FROM locations WHERE ts > ? AND ts <= ? ORDER BY ts DESC", (start, end))
        return [dict(r) for r in rows]

    def commands_since(self, iso: str) -> list[dict[str, Any]]:
        rows = self._exec("SELECT * FROM commands WHERE created_at >= ? ORDER BY created_at", (iso,))
        return [_cmd(r) for r in rows]

    # commands
    def save_command(self, cmd: dict[str, Any]) -> None:
        self._exec(
            "INSERT OR REPLACE INTO commands VALUES (?,?,?,?,?,?,?)",
            (cmd["id"], cmd["action"], json.dumps(cmd.get("params") or {}), cmd["status"],
             cmd.get("message"), cmd.get("createdAt"), cmd.get("finishedAt")),
        )

    def get_command(self, cid: str) -> dict[str, Any] | None:
        rows = self._exec("SELECT * FROM commands WHERE id = ?", (cid,))
        return _cmd(rows[0]) if rows else None

    def list_commands(self, limit: int) -> list[dict[str, Any]]:
        rows = self._exec("SELECT * FROM commands ORDER BY created_at DESC LIMIT ?", (limit,))
        return [_cmd(r) for r in rows]

    def active_commands(self, actions: tuple[str, ...] = ()) -> int:
        sql = "SELECT COUNT(*) AS n FROM commands WHERE status IN ('queued','sending','waiting')"
        if actions:
            sql += " AND action IN (" + ",".join("?" for _ in actions) + ")"
        rows = self._exec(sql, actions)
        return int(rows[0]["n"])

    def fail_unfinished(self, message: str) -> None:
        self._exec(
            "UPDATE commands SET status='failed', message=? WHERE status IN ('queued','sending','waiting')",
            (message,),
        )

    # cache
    def cache_get(self, key: str, max_age_s: float | None) -> Any | None:
        rows = self._exec("SELECT ts, value FROM cache WHERE key = ?", (key,))
        if not rows:
            return None
        if max_age_s is not None and time.time() - rows[0]["ts"] > max_age_s:
            return None
        return json.loads(rows[0]["value"])

    def cache_put(self, key: str, value: Any) -> None:
        self._exec("INSERT OR REPLACE INTO cache VALUES (?,?,?)", (key, time.time(), json.dumps(value)))

    # Surround View. Keep the old latest-image cache in sync for older releases.
    def _insert_capture(self, photo: dict, payload: str, saved: float, preview: str | None) -> None:
        self._db.execute(
            "INSERT INTO captures(id,captured_at,saved_at,preview,photo) VALUES (?,?,?,?,?)",
            (photo["id"], photo.get("capturedAt"), saved, preview, payload))
        self._trim_captures(self._capture_limit())

    def _capture_limit(self) -> int:
        row = self._db.execute("SELECT value FROM cache WHERE key='capture_limit'").fetchone()
        return int(row[0]) if row else 0

    def _trim_captures(self, keep: int) -> None:
        if keep:
            self._db.execute("DELETE FROM captures WHERE seq <= "
                             "(SELECT seq FROM captures ORDER BY seq DESC LIMIT 1 OFFSET ?)", (keep,))

    def set_capture_limit(self, keep: int) -> None:
        with self._lock, self._db:
            self._db.execute("INSERT OR REPLACE INTO cache VALUES ('capture_limit',?,?)", (time.time(), str(keep)))
            self._trim_captures(keep)

    def save_capture(self, photo: dict) -> None:
        payload, preview, now = json.dumps(photo), thumbnail(photo), time.time()
        with self._lock, self._db:
            self._insert_capture(photo, payload, now, preview)
            self._db.execute("INSERT OR REPLACE INTO cache VALUES ('surround_view',?,?)", (now, payload))

    def gallery(self, offset: int, limit: int) -> dict:
        with self._lock:
            total = self._db.execute("SELECT count(*) FROM captures").fetchone()[0]
            rows = self._db.execute(
                "SELECT id,captured_at AS capturedAt,saved_at AS savedAt,preview FROM captures "
                "ORDER BY seq DESC LIMIT ? OFFSET ?", (limit, offset))
            return {"items": [dict(r) for r in rows], "total": total, "keep": self._capture_limit()}

    def capture(self, cid: str) -> dict | None:
        rows = self._exec("SELECT photo FROM captures WHERE id=?", (cid,))
        return json.loads(rows[0][0]) if rows else None

    def delete_capture(self, cid: str) -> bool:
        with self._lock, self._db:
            if not self._db.execute("DELETE FROM captures WHERE id=?", (cid,)).rowcount:
                return False
            self._db.execute("DELETE FROM cache WHERE key='surround_view'")
            self._db.execute("INSERT INTO cache SELECT 'surround_view',saved_at,photo "
                             "FROM captures ORDER BY seq DESC LIMIT 1")
            return True

    # usage counter
    def add_calls(self, day: str, n: int) -> int:
        self._exec(
            "INSERT INTO usage VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET calls = calls + excluded.calls",
            (day, n),
        )
        return self.calls(day)

    def calls(self, day: str) -> int:
        rows = self._exec("SELECT calls FROM usage WHERE day = ?", (day,))
        return rows[0]["calls"] if rows else 0


def _cmd(r: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": r["id"], "action": r["action"], "params": json.loads(r["params"] or "{}"),
        "status": r["status"], "message": r["message"],
        "createdAt": r["created_at"], "finishedAt": r["finished_at"],
    }
