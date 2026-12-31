"""Local, short-lived Hyundai telemetry. Never archive HTTP requests or auth responses."""

from __future__ import annotations

import datetime as dt
import json
import logging
import math
import re
import sqlite3
import time
from contextlib import closing, contextmanager
from pathlib import Path

log = logging.getLogger("portal.diagnostics")
WINDOW = 24 * 60 * 60
MAX_BYTES = 32 * 1024 * 1024
GROUPS = {"Green", "Body", "Cabin", "Chassis", "Drivetrain", "Electronics", "Powertrain", "Safety"}
PRIVATE = re.compile(
    r"token|passw|secret|authorization|cookie|session|credential|account|owner|email|phone|serial|"
    r"vehicleid|deviceid|carid|service(tid|no)|registration|license|plate|profile|address|apikey|pwd|pin(code)?$|"
    r"location|coord|latitude|longitude|gps|geofence|destination|route|waypoint|startpoint|endpoint|vin$|"
    r"navigation|camera|photo|image|media|url|(^|_)(lat|lon|lng|gps|vin|pin|id|key)($|_)", re.I)


def _clean(value, depth=0):
    # Keep nested measurements and timestamp strings. Never retain arbitrary text or binary data.
    if depth > 24:
        return None
    if isinstance(value, dict):
        return {k: _clean(v, depth + 1) for k, v in value.items()
                if isinstance(k, str) and re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,63}", k)
                and not PRIVATE.search(k) and not k.endswith(("Id", "ID", "Vin", "VIN", "Lat", "Lon", "Lng"))}
    if isinstance(value, list):
        return [_clean(v, depth + 1) for v in value]
    if isinstance(value, (int, float)) and math.isfinite(value):
        return value
    if isinstance(value, str) and re.fullmatch(r"[-+0-9.:TZ ]{1,35}|ON|OFF|AC|DC|EV|HEV|PHEV|LOCKED|UNLOCKED", value):
        return value
    return None


def _payload(source, data):
    if not isinstance(data, dict):
        return None
    if source == "status":
        state = data.get("state") or {}
        vehicle = state.get("Vehicle", state)
        return _clean({"lastUpdateTime": data.get("lastUpdateTime"),
                       "state": {"Vehicle": {k: v for k, v in vehicle.items() if k in GROUPS}}})
    if source in ("trips-month", "trips-day", "trip-detail"):
        return _clean({"resCode": data.get("resCode"),
                       "resMsg": data.get("resMsg") if data.get("retCode") == "S" else None})
    raise ValueError("Unsupported diagnostic source")


def _utc(timestamp):
    return dt.datetime.fromtimestamp(timestamp, dt.UTC).isoformat().replace("+00:00", "Z")


class ResponseHistory:
    """Keep diagnostics out of portal.db, including backups and normal history endpoints."""

    def __init__(self, folder: Path, clock=time.time):
        self.path = folder / "responses.db"
        self.clock = clock
        self.next_cleanup = 0
        self.prune()

    @contextmanager
    def _open(self, now):
        if not self.path.exists():
            self.path.touch(mode=0o600)
        with closing(sqlite3.connect(self.path, timeout=1)) as db, db:
            db.execute("PRAGMA secure_delete=ON")
            db.execute("CREATE TABLE IF NOT EXISTS responses (ts REAL, entry BLOB)")
            db.execute("DELETE FROM responses WHERE ts <= ? OR ts > ?", (now - WINDOW, now))
            yield db

    def prune(self):
        now = self.clock()
        if now < self.next_cleanup:
            return
        self.next_cleanup = now + 60
        try:
            if self.path.exists():
                with self._open(now):
                    pass
        except (sqlite3.Error, OSError):
            log.warning("Could not expire diagnostic samples")

    def record(self, source, data, *, failed=False):
        try:
            now = self.clock()
            entry = {"receivedAt": _utc(now), "source": source, "failed": failed,
                     "response": _payload(source, data)}
            raw = json.dumps(entry, separators=(",", ":"), allow_nan=False).encode()
            if len(raw) > 1024 * 1024:
                entry.update(response=None, omitted="size")
                raw = json.dumps(entry).encode()
            with self._open(now) as db:
                db.execute("INSERT INTO responses VALUES (?,?)", (now, raw))
                db.execute("""DELETE FROM responses WHERE rowid IN (
                    SELECT rowid FROM (SELECT rowid, SUM(length(entry)) OVER
                        (ORDER BY ts DESC, rowid DESC) AS bytes FROM responses)
                    WHERE bytes > ?)""", (MAX_BYTES,))
        except Exception:
            # A diagnostic failure must never block a status update or vehicle command.
            log.warning("Could not save a diagnostic sample")

    def export(self) -> bytes:
        now = self.clock()
        with self._open(now) as db:
            entries = b",".join(row[0] for row in db.execute("SELECT entry FROM responses ORDER BY ts, rowid"))
        return b'{"windowHours":24,"samples":[' + entries + b']}'

    def observe_status(self, api, selected_id):
        """Record the selected car's actual payload before the SDK maps its fields."""
        original = getattr(api, "get_stored_status", None)
        if original is None:
            return

        def read(token, vehicle):
            selected = selected_id()
            if not selected or getattr(vehicle, "id", None) != selected:
                return original(token, vehicle)
            try:
                data = original(token, vehicle)
            except Exception:
                self.record("status", None, failed=True)
                raise
            self.record("status", data, failed=not data)
            return data

        api.get_stored_status = read
