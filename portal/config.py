"""Settings from environment variables (see .env.example)."""

from __future__ import annotations

import hashlib
import math
import os
from dataclasses import dataclass, field
from pathlib import Path


def _int(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    return int(raw) if raw else default


@dataclass
class Settings:
    username: str = ""
    password: str = ""
    pin: str = ""
    region: int = 9
    brand: int = 2
    vin: str = ""
    passcode: str = ""
    data_dir: Path = field(default_factory=lambda: Path("/data"))
    web_dir: Path = field(default_factory=lambda: Path(__file__).resolve().parent.parent / "web")
    fake: bool = False
    capacity_kwh: float = 84.0
    refresh_cooldown_s: int = 600
    login_cooldown_s: int = 900
    soft_limit_per_day: int = 150
    confirm_timeout_s: int = 90
    confirm_interval_s: int = 5
    timezone: str = "Europe/London"
    start_threads: bool = True

    @classmethod
    def from_env(cls) -> "Settings":
        mode = os.environ.get("PORTAL_FAKE", "1").strip().lower()
        if mode not in ("0", "1", "false", "true"):
            raise ValueError("Set PORTAL_FAKE to 1 for demo or 0 for a real vehicle.")
        fake = mode in ("1", "true")
        username = os.environ.get("HYUNDAI_USERNAME", "").strip()
        vin = os.environ.get("HYUNDAI_VIN", "").strip().upper()
        identity = f"{username.casefold()}\n{vin}".encode()
        folder = "demo" if fake else "live-" + hashlib.sha256(identity).hexdigest()
        return cls(
            username=username,
            password=os.environ.get("HYUNDAI_PASSWORD", ""),
            pin=os.environ.get("HYUNDAI_PIN", "").strip(),
            vin=vin,
            timezone=os.environ.get("PORTAL_TIMEZONE", "Europe/London"),
            passcode=os.environ.get("PORTAL_PASSCODE", "").strip(),
            data_dir=Path(os.environ.get("PORTAL_DATA", "/data")) / folder,
            fake=fake,
            capacity_kwh=float(os.environ.get("PORTAL_CAPACITY_KWH", "84") or 84),
            soft_limit_per_day=_int("PORTAL_SOFT_LIMIT", 150),
        )

    def validate(self) -> None:
        if len(self.passcode.strip()) < 12:
            raise ValueError("Set PORTAL_PASSCODE to a unique password of at least 12 characters.")
        if not self.fake and not (self.username and self.password):
            raise ValueError("Live mode requires HYUNDAI_USERNAME and HYUNDAI_PASSWORD.")
        if not math.isfinite(self.capacity_kwh) or self.capacity_kwh <= 0:
            raise ValueError("PORTAL_CAPACITY_KWH must be a positive number.")
