"""Portable SQLite snapshots. The database is the only file in an export."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import sqlite3
import sys
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

TABLES = ("readings", "locations", "commands", "cache", "usage")


def readonly(path: Path):
    return sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=10)


def verify(db: sqlite3.Connection) -> dict:
    db.execute("PRAGMA trusted_schema=OFF")
    if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
        raise ValueError("Database integrity check failed.")
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if not set(TABLES).issubset(tables):
        raise ValueError("Expected a Hyundai Portal database.")
    if db.execute("SELECT 1 FROM commands WHERE status IN ('queued','sending','waiting')").fetchone():
        raise ValueError("Wait for active car commands to finish.")
    counts = {name: db.execute(f"SELECT count(*) FROM {name}").fetchone()[0] for name in TABLES}
    if "captures" in tables:
        counts["captures"] = db.execute("SELECT count(*) FROM captures").fetchone()[0]
    counts["aux12v"], counts["soc"] = db.execute("SELECT count(aux12v),count(soc) FROM readings").fetchone()
    counts["tripDays"] = db.execute("SELECT count(*) FROM cache WHERE key GLOB 'trips_day:*'").fetchone()[0]
    for key in ("settings", "climate_profiles", "surround_view", "latest_vehicle_status"):
        counts[key] = bool(db.execute("SELECT 1 FROM cache WHERE key=?", (key,)).fetchone())
    return counts


def snapshot(source: Path, target: Path) -> dict:
    """Use SQLite's online backup API, including committed WAL data."""
    target.touch(mode=0o600, exist_ok=False)
    with closing(readonly(source)) as src, closing(sqlite3.connect(target)) as dest:
        src.backup(dest, pages=256)
        dest.execute("PRAGMA journal_mode=DELETE")
        return verify(dest)


def restore(source: Path, folder: Path, *, fake: bool) -> dict:
    """Restore only into an empty per-vehicle directory with the service stopped."""
    folder.mkdir(parents=True, mode=0o700, exist_ok=True)
    if any(folder.iterdir()):
        raise FileExistsError("Destination already contains data. Use a new volume.")
    with TemporaryDirectory(dir=folder) as tmp:
        temp = Path(tmp) / "restoring.db"
        with source.open("rb") as reader, temp.open("xb") as writer:
            shutil.copyfileobj(reader, writer)
        temp.chmod(0o600)
        with closing(readonly(temp)) as db:
            counts = verify(db)
            row = db.execute("SELECT value FROM cache WHERE key='latest_vehicle_status'").fetchone()
            vehicle = (json.loads(row[0])["snapshot"].get("vehicle") or {}).get("id") if row else None
        if not vehicle or (vehicle == "fake-vehicle") != fake:
            raise ValueError("Backup has no vehicle or the wrong demo/live mode.")
        if not fake:
            with (folder / "vehicle.sha256").open("x") as marker:
                marker.write(hashlib.sha256(vehicle.encode()).hexdigest())
        os.link(temp, folder / "portal.db")
        return counts


if __name__ == "__main__":
    from .config import Settings

    if len(sys.argv) != 3 or sys.argv[1] != "restore":
        raise SystemExit("Usage: python -m portal.backup restore /path/to/backup.sqlite3")
    settings = Settings.from_env()
    settings.validate()
    print(json.dumps(restore(Path(sys.argv[2]), settings.data_dir, fake=settings.fake)))
