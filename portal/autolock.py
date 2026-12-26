"""Local door-lock schedules. Only the command worker may act on a match."""

from __future__ import annotations

import datetime as dt
import math
from itertools import product
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, model_validator

Key = Annotated[str, Field(pattern=r"^[a-zA-Z0-9_-]{1,40}$")]
Time = Annotated[str, Field(pattern=r"^([01][0-9]|2[0-3]):[0-5][0-9]$")]


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)


class Place(StrictModel):
    id: Key
    name: str = Field(min_length=1, max_length=40)
    lat: float = Field(ge=-90, le=90)
    lon: float = Field(ge=-180, le=180)
    radius: int = Field(ge=25, le=1000)

    @model_validator(mode="after")
    def check_coordinates(self):
        if self.lat == self.lon == 0:
            raise ValueError("Choose a valid location.")
        return self


class Rule(StrictModel):
    id: Key
    place: Key
    enabled: bool
    start: Time
    end: Time
    date: str | None = Field(default=None, pattern=r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$")
    days: list[Annotated[int, Field(ge=0, le=6)]] = Field(default_factory=list, max_length=7)

    @model_validator(mode="after")
    def check_calendar(self):
        if self.start == self.end:
            raise ValueError("Choose different start and end times.")
        if bool(self.date) == bool(self.days) or len(set(self.days)) != len(self.days):
            raise ValueError("Choose one date or select weekdays.")
        if self.date:
            dt.date.fromisoformat(self.date)
        return self

    def start_day(self, local: dt.datetime) -> dt.date:
        if self.end < self.start and local.strftime("%H:%M") < self.end:
            return local.date() - dt.timedelta(days=1)
        return local.date()

    def active(self, local: dt.datetime) -> bool:
        if not self.enabled:
            return False
        clock = local.strftime("%H:%M")
        if self.end < self.start:
            if self.end <= clock < self.start:
                return False
        elif not self.start <= clock < self.end:
            return False
        day = self.start_day(local)
        return self.date == day.isoformat() or day.weekday() in self.days


class Schedule(StrictModel):
    revision: int = Field(ge=0)
    places: list[Place] = Field(max_length=50)
    rules: list[Rule] = Field(max_length=50)

    @model_validator(mode="after")
    def check_references(self):
        ids = {p.id for p in self.places}
        if (len(ids) != len(self.places) or len({p.name.casefold() for p in self.places}) != len(ids)
                or len({r.id for r in self.rules}) != len(self.rules)):
            raise ValueError("Use unique places and schedules.")
        if any(r.place not in ids for r in self.rules):
            raise ValueError("Remove the associated schedules before deleting a place.")
        return self


def inside(location: dict, place: Place) -> bool:
    lat, lon = location.get("lat"), location.get("lon")
    if (type(lat) not in (int, float) or type(lon) not in (int, float)
            or not (-90 <= lat <= 90 and -180 <= lon <= 180) or lat == lon == 0):
        return False
    a, b = math.radians(lat), math.radians(place.lat)
    h = math.sin((a-b)/2)**2 + math.cos(a) * math.cos(b) * math.sin(math.radians(lon-place.lon)/2)**2
    return h <= math.sin(place.radius / (2 * 6371000))**2


def common_places(samples: list[dict], saved: list[Place]) -> list[dict]:
    """Newest first. Count separate returns, merging GPS drift within 100 m."""
    # Cartesian cells keep the neighbour search small even near the date line.
    cells = {}
    previous = None
    for point in samples:
        lat, lon = math.radians(point["lat"]), math.radians(point["lon"])
        xyz = (math.cos(lat) * math.cos(lon), math.cos(lat) * math.sin(lon), math.sin(lat))
        pos = tuple(v * 6371000 for v in xyz)
        cell = tuple(math.floor(v / 100) for v in pos)
        nearby = (group for key in product(*(range(i-1, i+2) for i in cell))
                  for group in cells.get(key, ()))
        match = min(nearby, key=lambda g: math.dist(pos, g["pos"]), default=None)
        if match is None or math.dist(pos, match["pos"]) > 100:
            match = {"lat": point["lat"], "lon": point["lon"], "visits": 0,
                     "last": point["ts"], "pos": pos}
            cells.setdefault(cell, []).append(match)
        if previous is not match:
            match["visits"] += 1
        previous = match
    ranked = sorted((g for groups in cells.values() for g in groups if g["visits"] >= 2),
                    key=lambda g: (g["visits"], g["last"]), reverse=True)
    suggestions = []
    for group in ranked:
        if not any(inside(group, p) for p in saved):
            suggestions.append({k: group[k] for k in ("lat", "lon", "visits", "last")})
            if len(suggestions) == 5:
                break
    return suggestions


def recent(stamp: str | None, now: float) -> bool:
    try:
        report = dt.datetime.fromisoformat(stamp)
        # Allow for small differences between the portal and vehicle clocks.
        return report.tzinfo is not None and abs(now - report.timestamp()) <= 180
    except (TypeError, ValueError, OverflowError, OSError):
        return False


def fresh_report(snap: dict, now: float) -> bool:
    return recent(snap.get("carUpdatedAt"), now) and recent((snap.get("location") or {}).get("updatedAt"), now)


def skip_reason(snap: dict, vehicle: str, places: list[Place], now: float, *, fresh: bool) -> str | None:
    security = snap.get("security") or {}
    location = snap.get("location") or {}
    if not vehicle or (snap.get("vehicle") or {}).get("id") != vehicle:
        return "Vehicle changed. Review your schedules."
    if security.get("locked") is True:
        return "Already locked."
    if security.get("locked") is not False:
        return "Lock state unknown."
    if not any(inside(location, p) for p in places):
        return "Outside the scheduled area or GPS unavailable."
    if fresh:
        if not fresh_report(snap, now):
            return "No recent car and GPS report."
        if security.get("drivingReady") is not False:
            return "Car is on or power state unknown."
        doors = security.get("doorsOpen") or []
        if len(doors) != 4 or any(value is not False for value in [
                *doors, security.get("trunkOpen"), security.get("hoodOpen")]):
            return "Door, boot or bonnet open or unverified."
    return None
