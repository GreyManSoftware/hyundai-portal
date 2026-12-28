"""PORTAL_FAKE=1: same interface as HyundaiClient, built-in sample data, no network."""

from __future__ import annotations

import copy
import datetime as dt
import io
import random
from typing import Any


def _now() -> str:
    return dt.datetime.now(dt.UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")


BASE: dict[str, Any] = {
    "vehicle": {"id": "fake-vehicle", "name": "Demo IONIQ 5 N", "model": "IONIQ 5N", "year": 2025},
    "carUpdatedAt": None,
    "battery": {"soc": 93, "rangeValue": 182, "rangeUnit": "mi", "aux12v": 82},
    "charging": {"charging": False, "pluggedIn": None, "powerKw": 0.0,
                 "remainingMinutes": None, "batteryConditioningActive": False,
                 "limitAc": 100, "limitDc": 80, "acSpeedPercent": 100, "portOpen": False},
    "security": {"locked": True, "hoodOpen": False, "trunkOpen": False,
                 "drivingReady": False, "doorsOpen": [False] * 4,
                 "windowsOpen": {"frontLeft": False, "frontRight": False,
                                 "rearLeft": False, "rearRight": False}},
    "health": {"tyreWarning": False, "warnings": [], "odometerValue": 5000,
               "odometerUnit": "km", "otaAvailable": None},
    "climate": {"on": False, "setTempC": None, "insideTempC": None},
    "location": {"lat": 51.5007, "lon": -0.1246, "updatedAt": None},
    "schedules": {
        "offPeak": {"start": "00:00", "end": "06:00", "chargeOnlyOffPeak": None},
        "departures": [
            {"slot": 1, "enabled": True, "days": [1, 2, 3, 4, 5], "time": "07:45", "climate": True, "tempC": 20},
            {"slot": 2, "enabled": False, "days": [], "time": None, "climate": False, "tempC": None},
        ],
        "scheduledChargeEnabled": False,
    },
}

EFFECTS = {
    "lock": ("security", "locked", True), "unlock": ("security", "locked", False),
    "port_open": ("charging", "portOpen", True), "port_close": ("charging", "portOpen", False),
    "charge_start": ("charging", "charging", True), "charge_stop": ("charging", "charging", False),
    "battery_conditioning_start": ("charging", "batteryConditioningActive", True),
    "battery_conditioning_stop": ("charging", "batteryConditioningActive", False),
    "climate_start": ("climate", "on", True), "climate_stop": ("climate", "on", False),
}


class FakeClient:
    def __init__(self, settings: Any = None):
        self.state = copy.deepcopy(BASE)
        self.state["vehicle"]["appearance"] = {
            "factoryModel": "IONIQ 5 N", "paintCode": "A2B",
            "imageUrl": "https://vehicle-assets.hyundai.com/vehicle_basic/EU/BLU/9I/EV/2024/F_A2B_A.png",
        }
        self.state["carUpdatedAt"] = _now()
        self.state["location"]["updatedAt"] = _now()
        self.login_ok = True
        self.last_error: str | None = None
        self.calls = 0
        self.fail_next: str | None = None  # tests: make the next command raise this message
        rnd = random.Random(42)
        self._rnd = rnd

    def read_status(self) -> dict[str, Any]:
        return copy.deepcopy(self.state)

    def force_refresh(self) -> dict[str, Any]:
        self.state["carUpdatedAt"] = _now()
        self.state["location"]["updatedAt"] = _now()
        return self.read_status()

    def refresh_position(self, vehicle_id: str) -> dict | None:
        return None  # The demo already updates GPS during force_refresh.

    def surround_view(self, *, capture: bool):
        from PIL import Image, ImageDraw
        from hyundai_kia_connect_api.svm import SVMDetails

        image = Image.new("RGB", (1600, 220), "#1b2530")
        draw = ImageDraw.Draw(image)
        for index, label in enumerate(("Front", "Rear", "Left", "Right", "Bird's-eye")):
            start = index * 320
            draw.rectangle((start + 4, 4, start + 315, 215), fill="#344b61")
            draw.text((start + 24, 102), f"Sample {label} view", fill="white")
        buffer = io.BytesIO()
        image.save(buffer, "JPEG")
        return SVMDetails(image_bytes=buffer.getvalue(), captured_at=dt.datetime.now(dt.UTC),
                          image_sizes=(1600, 220, 320, 220, 320, 220))

    def send(self, action: str, params: dict[str, Any]) -> str | None:
        if self.fail_next:
            msg, self.fail_next = self.fail_next, None
            raise RuntimeError(msg)
        if action in EFFECTS:
            section, key, value = EFFECTS[action]
            self.state[section][key] = value
            if action == "climate_start":
                self.state["climate"]["setTempC"] = params.get("tempC", 21)
        elif action == "set_charge_limits":
            self.state["charging"]["limitAc"] = int(params["ac"])
            self.state["charging"]["limitDc"] = int(params["dc"])
        elif action == "set_ac_charge_speed":
            self.state["charging"]["acSpeedPercent"] = int(params["percent"])
        self.state["carUpdatedAt"] = _now()
        return f"fake:{action}"

    def _days(self, yyyymm: str) -> list[str]:
        y, m = int(yyyymm[:4]), int(yyyymm[4:])
        today = dt.date.today()
        last = today.day if (y, m) == (today.year, today.month) else 28
        return [f"{yyyymm}{d:02d}" for d in range(1, last + 1) if (d * 7 + m) % 5 not in (0, 3)]

    def trips_month(self, yyyymm: str) -> dict[str, Any]:
        days = self._days(yyyymm)
        return {
            "tripDayList": [{"tripDayInMonth": d, "tripCntDay": 1 + int(d[-1]) % 3} for d in days],
            "monthTripDayCnt": sum(1 + int(d[-1]) % 3 for d in days),
            "tripDist": round(len(days) * 24.3, 1), "tripDrvTime": len(days) * 38,
            "tripIdleTime": len(days) * 6, "tripAvgSpeed": 41.2, "tripMaxSpeed": 121.0,
        }

    def trips_day(self, yyyymmdd: str) -> dict[str, Any]:
        n = 1 + int(yyyymmdd[-1]) % 3
        trips = []
        for i in range(n):
            start = dt.datetime.strptime(yyyymmdd, "%Y%m%d") + dt.timedelta(hours=8 + i * 4, minutes=12)
            end = start + dt.timedelta(minutes=18 + i * 7)
            trips.append({
                "serviceTID": int(start.strftime("%Y%m%d%H%M%S")),
                "tripStartTime": start.strftime("%Y%m%d%H%M%S"),
                "tripEndTime": end.strftime("%Y%m%d%H%M%S"),
                "tripTime": start.strftime("%H%M%S"), "tripDrvTime": 16 + i * 6,
                "tripIdleTime": 2, "tripDist": round(9.5 + i * 6.2, 1),
                "tripAvgSpeed": 33.0 + i * 4, "tripMaxSpeed": 72.0 + i * 15,
            })
        return {"dayTripList": [{
            "tripDay": yyyymmdd, "dayTripCnt": n,
            "tripDist": round(sum(t["tripDist"] for t in trips), 1),
            "tripDrvTime": sum(t["tripDrvTime"] for t in trips),
            "tripIdleTime": 2 * n, "tripAvgSpeed": 36.0, "tripMaxSpeed": max(t["tripMaxSpeed"] for t in trips),
            "tripList": trips,
        }]}

    def trip_detail(self, yyyymmdd: str, trip: dict[str, Any]) -> dict[str, Any]:
        k = int(str(trip["serviceTID"])[-4:-2])
        return {"tripHardBreakingTime": round((k % 4) * 0.1, 1),
                "tripRapidAccelationTime": round((k % 3) * 0.2, 1),
                "tripExcessiveSpeedTime": 0}

    def distance_unit(self) -> str:
        return "km"
