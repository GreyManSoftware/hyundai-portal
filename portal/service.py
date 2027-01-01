"""Portal orchestration: polling, command queue with confirm-by-state, trips cache, energy estimate."""

from __future__ import annotations

import datetime as dt
import logging
import queue
import re
import threading
import time
import uuid
from typing import Any, Callable
from zoneinfo import ZoneInfo

from . import autolock
from .appearance import PAINT, display_vehicle
from .config import Settings
from .diagnostics import ResponseHistory
from .energy import GAP_SECONDS, estimate_trips, recent_efficiency
from .hyundai import CALLS, LoginBlocked
from .store import Store
from .surround import CaptureTimeout, SurroundError, encode_capture

log = logging.getLogger("portal.service")
SURROUND_ACTIONS = ("surround_capture", "surround_load")


class BadRequest(Exception):
    pass


class RateLimited(Exception):
    def __init__(self, message: str, retry_after_s: int):
        super().__init__(message)
        self.retry_after_s = retry_after_s


def _iso(ts: float) -> str:
    return dt.datetime.fromtimestamp(ts, dt.UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _holiday_window(holiday: dict[str, Any]) -> tuple[float | None, float | None]:
    start, end = holiday["startAt"], holiday["endAt"]
    if start is None:
        return None, None
    return dt.datetime.fromisoformat(start).timestamp(), dt.datetime.fromisoformat(end).timestamp()


def _holiday_state(holiday: dict[str, Any], now: float) -> dict[str, Any]:
    start, end = _holiday_window(holiday)
    return {**holiday, "active": holiday["manual"] or (start is not None and start <= now < end)}


def _validate_holiday(holiday: dict[str, Any]) -> dict[str, Any]:
    if type(holiday["manual"]) is not bool:
        raise BadRequest("Holiday mode manual must be true or false.")
    start, end = holiday["startAt"], holiday["endAt"]
    if start is None and end is None:
        return holiday
    try:
        times = [dt.datetime.fromisoformat(value) for value in (start, end)]
        if any(t.tzinfo is None for t in times) or times[0] >= times[1]:
            raise ValueError
        start, end = (t.astimezone(dt.UTC).isoformat().replace("+00:00", "Z") for t in times)
        return {**holiday, "startAt": start, "endAt": end}
    except (ValueError, TypeError, OverflowError):
        raise BadRequest("Choose a holiday start and an end after it, both with a timezone.") from None


def _get(snap: dict[str, Any], section: str, key: str) -> Any:
    return (snap.get(section) or {}).get(key)


# action → (expected-state check, confirmation message). None = accepted is enough.
EXPECT: dict[str, tuple[Callable[[dict, dict], bool], str] | None] = {
    "lock": (lambda s, p: _get(s, "security", "locked") is True, "Car reports locked"),
    "unlock": (lambda s, p: _get(s, "security", "locked") is False, "Car reports unlocked"),
    "port_open": (lambda s, p: _get(s, "charging", "portOpen") is True, "Charge port open"),
    "port_close": (lambda s, p: _get(s, "charging", "portOpen") is False, "Charge port closed"),
    "charge_start": (lambda s, p: _get(s, "charging", "charging") is True, "Charging"),
    "charge_stop": (lambda s, p: _get(s, "charging", "charging") is False, "Charging stopped"),
    "battery_conditioning_start": (
        lambda s, p: _get(s, "charging", "batteryConditioningActive") is True, "Car reports battery conditioning active",
    ),
    "battery_conditioning_stop": (
        lambda s, p: _get(s, "charging", "batteryConditioningActive") is False, "Car reports battery conditioning stopped",
    ),
    "set_charge_limits": (
        lambda s, p: _get(s, "charging", "limitAc") == p["ac"] and _get(s, "charging", "limitDc") == p["dc"],
        "Charge limits updated",
    ),
    "set_ac_charge_speed": (
        lambda s, p: _get(s, "charging", "acSpeedPercent") == p["percent"], "AC charging speed updated",
    ),
    "climate_start": (lambda s, p: _get(s, "climate", "on") is True, "Climate on"),
    "climate_stop": (lambda s, p: _get(s, "climate", "on") is False, "Climate off"),
    "hazard": None,
    "hazard_horn": None,
    "surround_capture": None,
    "surround_load": None,
    "refresh": None,
}


# Charging fields some cars don't report: without one, Hyundai's acceptance is all we can confirm.
OPTIONAL_STATE = {
    "battery_conditioning_start": "batteryConditioningActive",
    "battery_conditioning_stop": "batteryConditioningActive",
    "set_ac_charge_speed": "acSpeedPercent",
}


def validate(action: str, params: dict[str, Any] | None) -> dict[str, Any]:
    if action not in EXPECT or action == "refresh":
        raise BadRequest(f"Unknown action '{action}'.")
    p = dict(params or {})
    if action == "surround_capture":
        if p.get("acknowledgedWarning") is not True:
            raise BadRequest("Confirm the car is parked before taking a Surround View capture.")
        return {"acknowledgedWarning": True}
    if action == "set_charge_limits":
        for k in ("ac", "dc"):
            v = p.get(k)
            if not isinstance(v, int) or v < 50 or v > 100 or v % 10:
                raise BadRequest(f"Charge limit '{k}' must be 50–100 in steps of 10.")
        return {"ac": p["ac"], "dc": p["dc"]}
    if action == "set_ac_charge_speed":
        if type(p.get("percent")) is not int or p["percent"] not in AC_SPEED_PERCENTS:
            raise BadRequest("AC charging speed must be 100, 90 or 60%.")
        return {"percent": p["percent"]}
    if action == "climate_start":
        t = p.get("tempC", 21)
        if not isinstance(t, (int, float)) or t < 16 or t > 30 or (t * 2) % 1:
            raise BadRequest("Temperature must be 16–30 °C in 0.5° steps.")
        d = p.get("durationMin", 10)
        if not isinstance(d, int) or d < 1 or d > 30:
            raise BadRequest("Duration must be 1–30 minutes.")
        seats = p.get("seats") or {}
        for k in SEATS:
            if seats.get(k, 0) not in (0, 1, 2, 3):
                raise BadRequest("Seat levels must be 0–3.")
        return {"tempC": t, "durationMin": d, "defrost": bool(p.get("defrost")),
                "steeringHeat": bool(p.get("steeringHeat")), "rearHeat": bool(p.get("rearHeat")),
                "seats": {k: seats.get(k, 0) for k in SEATS}}
    return {}


AC_SPEED_PERCENTS = (100, 90, 60)  # the only steps Hyundai offers
UNIT_CHOICES = {
    "distance": ("mi", "km"),          # also sets speed (mph / km/h)
    "temperature": ("C", "F"),
    "efficiency": ("distPerKwh", "kwhPer100"),  # mi/kWh or km/kWh, or kWh per 100 mi/km
    "clock": ("24h", "12h"),
}
SEATS = ("driver", "passenger", "rearLeft", "rearRight")
POLL_CHOICES = (15, 30, 60, 120, 240, 360)
POLL_DEFAULTS = {"pollMinutes": 360, "chargingPollMinutes": 60, "pluggedIdlePollMinutes": 360}
POLL_MINUTES_MIN, POLL_MINUTES_MAX = 15, 24 * 60
# Avoid drawing a line across widely spaced readings.
BATTERY_HISTORY_GAP_S = GAP_SECONDS
HOLIDAY_DEFAULTS = {"manual": False, "startAt": None, "endAt": None}
DEFAULT_UNITS = {"distance": "mi", "temperature": "C", "efficiency": "distPerKwh", "clock": "24h"}


def _valid_poll_minutes(value: Any) -> bool:
    return (type(value) in (int, float) and POLL_MINUTES_MIN <= value <= POLL_MINUTES_MAX
            and value == int(value))


class Portal:
    def __init__(self, settings: Settings, client: Any, store: Store, clock: Callable[[], float] = time.time,
                 sleep: Callable[[float], None] = time.sleep):
        self.s = settings
        self.client = client
        self.store = store
        self.clock = clock
        self.responses = ResponseHistory(settings.data_dir, clock)
        if hasattr(client, "responses"):
            client.responses = self.responses
        self.sleep = sleep
        self.tz = ZoneInfo(settings.timezone)
        cached = store.cache_get("latest_vehicle_status", None) or {}
        self._status: dict[str, Any] | None = cached.get("snapshot")
        self._fetched_at: float | None = cached.get("fetchedAt")
        # Older releases only retained the last GPS report. Preserve its original sample time.
        if self._status and self._fetched_at is not None:
            store.add_location(self._fetched_at, self._status.get("location"))
            store.recover_plug_state(self._fetched_at, _get(self._status, "charging", "pluggedIn"))
        self._next_poll: float = 0.0
        self._last_refresh: float = 0.0
        self._lock_window = None
        self._next_lock_check = 0.0
        self._last_odometer: Any = None
        self._error: str | None = None
        self._q: queue.Queue[str] = queue.Queue()
        self._wake = threading.Event()
        self._lock = threading.Lock()
        store.fail_unfinished("Service restarted before this command finished.")

    # ------------------------------------------------------------------ threads
    def start(self) -> None:
        threading.Thread(target=self._poll_loop, name="poll", daemon=True).start()
        threading.Thread(target=self._worker_loop, name="commands", daemon=True).start()

    # ------------------------------------------------------------------ automatic locking
    def suggested_places(self) -> list[dict]:
        end = self.clock()
        samples = self.store.locations_between(end - 90 * 86400, end)
        return autolock.common_places(samples, autolock.Schedule.model_validate(self.auto_lock()).places)

    def auto_lock(self) -> dict:
        saved = self.store.cache_get("auto_lock", None) or {}
        return saved.get("schedule") or {"revision": 0, "places": [], "rules": []}

    def save_auto_lock(self, schedule: autolock.Schedule) -> dict:
        with self._lock:
            saved = self.store.cache_get("auto_lock", None) or {}
            if schedule.revision != saved.get("schedule", {}).get("revision", 0):
                raise BadRequest("Schedules changed elsewhere. Reload this page before editing.")
            vehicle = _get(self._status or {}, "vehicle", "id")
            if any(rule.enabled for rule in schedule.rules):
                if not vehicle or saved.get("vehicle") not in (None, vehicle):
                    raise BadRequest("Check the linked car and disable existing schedules first.")
            data = {**schedule.model_dump(), "revision": schedule.revision + 1}
            self.store.cache_put("auto_lock", {"schedule": data, "vehicle": vehicle})
            self._wake.set()
            return data

    def _lock_window_at(self, now: float) -> tuple[tuple, list[autolock.Place]]:
        schedule = autolock.Schedule.model_validate(self.auto_lock())
        local = dt.datetime.fromtimestamp(now, self.tz)
        active = {r.id: r for r in schedule.rules if r.active(local)}
        window = tuple((r.id, r.start_day(local)) for r in active.values())
        ids = {r.place for r in active.values()}
        return (schedule.revision, window), [p for p in schedule.places if p.id in ids]

    def _lock_poll_at(self, now: float) -> float:
        window, places = self._lock_window_at(now)
        if not places:
            return float("inf")
        return self._next_lock_check if self._lock_window == window else now

    def _observe_doors(self, snap: dict, now: float) -> None:
        # Called under _lock for new reports only, never replay the saved snapshot.
        window, places = self._lock_window_at(now)
        if not places or self.settings()["holiday"]["active"]:
            return
        self._lock_window = window
        self._next_lock_check = now + 30 * 60
        vehicle = self.store.cache_get("auto_lock", None)["vehicle"]
        if not vehicle or _get(snap, "vehicle", "id") != vehicle:
            return
        matches = [p.id for p in places if autolock.inside(snap.get("location") or {}, p)]
        if not matches:
            return
        locked = _get(snap, "security", "locked")
        if locked is True:
            self._next_lock_check = float("inf")
            return
        if locked is not False or self.store.active_commands(("lock", "unlock", "auto_lock")):
            return
        occurrence = str(window)
        if snap.get("carUpdatedAt") and [occurrence, snap["carUpdatedAt"]] == self.store.cache_get("auto_lock_attempt", None):
            return  # Never wake or send again for the same unlocked vehicle report.
        cid = "auto_" + uuid.uuid4().hex[:12]
        self.store.save_command({"id": cid, "action": "auto_lock",
                                 "params": {"revision": window[0], "slot": now, "places": matches},
                                 "status": "queued", "createdAt": _iso(now)})
        self._q.put(cid)

    def _auto_lock_blocked(self, params: dict) -> str | None:
        settings = self.settings()
        if settings["holiday"]["active"]:
            return "Holiday mode is active."
        if not 0 <= self.clock() - params["slot"] < 120:
            return "Scheduled check expired."
        if self.auto_lock()["revision"] != params["revision"]:
            return "Schedule changed."
        if self.store.active_commands(("lock", "unlock")):
            return "Manual door command in progress."
        if self.store.calls(self._today()) + self.client.calls >= settings["dailyCallBudget"]:
            return "Portal daily call budget reached."
        return None

    def _check_auto_lock(self, params: dict, vehicle: str) -> str | None:
        if reason := self._auto_lock_blocked(params):
            return reason
        window, active = self._lock_window_at(self.clock())
        places = [p for p in active if p.id in params["places"]]
        snap = self._status or {}
        if reason := autolock.skip_reason(snap, vehicle, places, self.clock(), fresh=False):
            return reason
        if not snap.get("carUpdatedAt"):
            return "Missing vehicle report time."
        if not autolock.fresh_report(snap, self.clock()):
            with self._lock:
                if reason := self._auto_lock_blocked(params):
                    return reason
                if self._last_refresh and self.clock() - self._last_refresh < self.s.refresh_cooldown_s:
                    return "Wake cooldown active."
                self._last_refresh = self.clock()
            self.store.cache_put("auto_lock_attempt", [str(window), snap["carUpdatedAt"]])
            if not autolock.recent(snap.get("carUpdatedAt"), self.clock()):
                snap = self.client.force_refresh()
                self._set_status(snap)
            if reason := self._auto_lock_blocked(params):
                return reason
            if reason := autolock.skip_reason(snap, vehicle, places, self.clock(), fresh=False):
                return reason
            if not autolock.recent(snap.get("carUpdatedAt"), self.clock()):
                return "No recent vehicle report."
            if not autolock.recent((snap.get("location") or {}).get("updatedAt"), self.clock()):
                if not any(p in self._lock_window_at(self.clock())[1] for p in places):
                    return "Lock window ended."
                try:
                    fix = self.client.refresh_position(vehicle)
                except Exception:
                    return "Could not verify the GPS position."
                if not fix or not autolock.recent(fix.get("updatedAt"), self.clock()):
                    return "No recent GPS report."
                snap = {**snap, "location": fix}
                self._set_status(snap)
        if snap.get("carUpdatedAt"):
            self.store.cache_put("auto_lock_attempt", [str(window), snap["carUpdatedAt"]])
        if reason := self._auto_lock_blocked(params):
            return reason
        _, active = self._lock_window_at(self.clock())
        places = [p for p in active if p in places]
        if not places:
            return "Lock window ended."
        return autolock.skip_reason(snap, vehicle, places, self.clock(), fresh=True)

    # ------------------------------------------------------------------ threads
    def _poll_loop(self) -> None:
        while True:
            self._wake.clear()
            self.responses.prune()
            with self._lock:
                now = self.clock()
                holiday = self.settings()["holiday"]
                if holiday["active"] and not holiday["manual"]:
                    _, end = _holiday_window(holiday)
                    self._next_poll = min(self._next_poll, end)
                due = not holiday["active"] and now >= min(self._next_poll, self._lock_poll_at(now))
            if due:
                self.poll_once()
            self._wake.wait(timeout=30)

    def _worker_loop(self) -> None:
        while True:
            cid = self._q.get()
            try:
                self.run_command(cid)
            except Exception:  # never let the worker die
                log.exception("command %s crashed", cid)

    # ------------------------------------------------------------------ quota
    def _today(self) -> str:
        return dt.datetime.fromtimestamp(self.clock(), self.tz).strftime("%Y-%m-%d")

    def _account(self) -> int:
        n, self.client.calls = self.client.calls, 0
        return self.store.add_calls(self._today(), n) if n else self.store.calls(self._today())

    def _poll_interval_s(self, settings: dict[str, Any] | None = None) -> int:
        # Background reads only fetch Hyundai's stored status; they never wake the car.
        state = (self._status or {}).get("charging") or {}
        if state.get("charging") is True:
            key = "chargingPollMinutes"
        elif state.get("charging") is False and state.get("pluggedIn") is True:
            key = "pluggedIdlePollMinutes"
        else:
            key = "pollMinutes"
        return 60 * int((self.settings() if settings is None else settings)[key])

    # ------------------------------------------------------------------ status
    def _set_status(self, snap: dict[str, Any]) -> None:
        b, c, h = snap.get("battery") or {}, snap.get("charging") or {}, snap.get("health") or {}
        with self._lock:
            fetched_at = self.clock()
            self.store.add_reading(fetched_at, b.get("soc"), c.get("charging"), h.get("odometerValue"),
                                   b.get("aux12v"), plugged_in=c.get("pluggedIn"))
            self.store.add_location(fetched_at, snap.get("location"))
            self.store.cache_put("latest_vehicle_status", {"snapshot": snap, "fetchedAt": fetched_at})
            self._status = snap
            self._fetched_at = fetched_at
            self._next_poll = fetched_at + self._poll_interval_s()
            self._error = None
            self._observe_doors(snap, fetched_at)

    def poll_once(self) -> None:
        with self._lock:
            settings = self.settings()
            if settings["holiday"]["active"] or self.store.calls(self._today()) >= settings["dailyCallBudget"]:
                # Leave a missed check due so it runs when the budget resets or is raised.
                return
            # Retain the last observed mode when the current read fails.
            now = self.clock()
            self._next_poll = now + self._poll_interval_s(settings)
            self._lock_window, _ = self._lock_window_at(now)
            self._next_lock_check = now + 30 * 60
        try:
            snap = self.client.read_status()
            self._set_status(snap)
            odo = (snap.get("health") or {}).get("odometerValue")
            if odo is not None and self._last_odometer is not None and odo != self._last_odometer:
                self._safe_trips_today()
            self._last_odometer = odo
        except LoginBlocked as e:
            self._error = str(e)
        except Exception as e:
            log.warning("poll failed: %s", type(e).__name__)
            self._error = f"Hyundai unavailable ({type(e).__name__})"
        finally:
            self._account()

    def _safe_trips_today(self) -> None:
        try:
            self.trips_day(dt.datetime.fromtimestamp(self.clock(), self.tz).strftime("%Y-%m-%d"), max_age_s=0)
        except Exception as e:
            log.info("trip refresh failed: %s", type(e).__name__)

    def status(self) -> dict[str, Any]:
        if self._status is None and not self.settings()["holiday"]["active"]:
            self.poll_once()
        with self._lock:
            settings = self.settings()
            holiday = settings["holiday"]
            now = dt.datetime.fromtimestamp(self.clock(), self.tz)
            used = self.store.calls(now.date().isoformat())
            limit = settings["dailyCallBudget"]
            exhausted = used >= limit
            midnight = dt.datetime.combine(now.date() + dt.timedelta(days=1), dt.time(), self.tz).timestamp()
            if self._status is None and not holiday["active"] and not exhausted:
                if not self.client.login_ok:
                    raise LoginBlocked(self._error or self.client.last_error or "Hyundai login failed.")
                raise RuntimeError(self._error or "No data from Hyundai yet.")
            out = dict(self._status or {})
            fetched = self._fetched_at
            next_poll = min(self._next_poll, self._lock_poll_at(self.clock()))
            if exhausted:
                next_poll = max(next_poll, midnight)
        if vehicle := out.get("vehicle"):
            paint = self.store.cache_get("paint:" + vehicle["id"], None) if vehicle.get("id") else None
            out["vehicle"] = display_vehicle(vehicle, paint)
        out["fetchedAt"] = _iso(fetched) if fetched else None
        next_poll_at = _iso(next_poll) if next_poll else None
        if holiday["active"]:
            next_poll_at = None if holiday["manual"] else holiday["endAt"]
        out["service"] = {
            "loginOk": bool(self.client.login_ok),
            "lastError": self._error or self.client.last_error,
            "nextPollAt": next_poll_at,
            "holiday": holiday,
            "quota": {"usedToday": used, "softLimitToday": limit, "exhausted": exhausted, "resetAt": _iso(midnight)},
        }
        return out

    # ------------------------------------------------------------------ commands
    def submit(self, action: str, params: dict[str, Any] | None) -> str:
        if action == "refresh":
            wait = self.s.refresh_cooldown_s - (self.clock() - self._last_refresh)
            if self._last_refresh and wait > 0:
                raise RateLimited("Waking the car is limited to once every 10 minutes.", int(wait) + 1)
            self._last_refresh = self.clock()
            clean: dict[str, Any] = {}
        else:
            clean = validate(action, params)
        cid = "c_" + uuid.uuid4().hex[:12]
        with self._lock:
            if action in SURROUND_ACTIONS and self.store.active_commands(SURROUND_ACTIONS):
                raise RateLimited("A Surround View request is already in progress.", 5)
            self.store.save_command({"id": cid, "action": action, "params": clean, "status": "queued",
                                     "message": None, "createdAt": _iso(self.clock()), "finishedAt": None})
        self._q.put(cid)
        return cid

    def _update(self, cmd: dict[str, Any], status: str, message: str | None = None, done: bool = False) -> None:
        cmd["status"] = status
        cmd["message"] = message
        if done:
            cmd["finishedAt"] = _iso(self.clock())
        self.store.save_command(cmd)

    def run_command(self, cid: str) -> None:
        cmd = self.store.get_command(cid)
        if cmd is None or cmd["status"] != "queued":
            return
        action, params = cmd["action"], cmd["params"]
        self._update(cmd, "sending")
        try:
            if action == "auto_lock":
                vehicle = self.store.cache_get("auto_lock", None)["vehicle"]
                if reason := self._check_auto_lock(params, vehicle):
                    self._update(cmd, "skipped", reason, done=True)
                    return
                action, params = "lock", {"vehicle": vehicle}
            if action == "refresh":
                self._set_status(self.client.force_refresh())
                self._update(cmd, "confirmed", "Fresh data from the car", done=True)
                return
            if action in SURROUND_ACTIONS:
                capture = action == "surround_capture"
                self._update(cmd, "waiting", "Waiting for Hyundai to return the camera image")
                photo = encode_capture(self.client.surround_view(capture=capture), cid)
                previous = None if capture else self.surround_view()
                # Every new shutter request is distinct. Re-reading the same saved frame is not.
                duplicate = (previous and photo["capturedAt"] == previous["capturedAt"]
                             and photo["views"] == previous["views"])
                older = previous and previous["capturedAt"] and (
                    not photo["capturedAt"] or dt.datetime.fromisoformat(photo["capturedAt"])
                    < dt.datetime.fromisoformat(previous["capturedAt"]))
                if not duplicate and not older:
                    self.store.save_capture(photo)
                self._update(cmd, "confirmed", "Surround View image ready", done=True)
                return
            self.client.send(action, params)
        except CaptureTimeout as e:
            self._update(cmd, "unconfirmed", str(e), done=True)
            return
        except SurroundError as e:
            self._update(cmd, "failed", str(e), done=True)
            return
        except LoginBlocked as e:
            self._update(cmd, "failed", str(e), done=True)
            return
        except Exception as e:
            self._update(cmd, "failed", _friendly(e), done=True)
            return
        finally:
            self._account()

        expect = EXPECT.get(action)
        if action in OPTIONAL_STATE:
            with self._lock:
                if _get(self._status or {}, "charging", OPTIONAL_STATE[action]) is None:
                    expect = None
        if expect is None:
            self._update(cmd, "confirmed", "Hyundai accepted the command", done=True)
            return
        check, ok_msg = expect
        self._update(cmd, "waiting", "Sent; waiting for the car to report back")
        deadline = self.clock() + self.s.confirm_timeout_s
        while True:
            self.sleep(self.s.confirm_interval_s)
            if cmd["action"] == "auto_lock":
                settings = self.settings()
                if settings["holiday"]["active"] or self.store.calls(self._today()) >= settings["dailyCallBudget"]:
                    self._update(cmd, "unconfirmed", "Lock sent. Confirmation checks paused.", done=True)
                    return
            try:
                snap = self.client.read_status()
                self._set_status(snap)
                if check(snap, params):
                    self._update(cmd, "confirmed", ok_msg, done=True)
                    return
            except Exception as e:
                log.info("confirm read failed: %s", type(e).__name__)
            finally:
                self._account()
            if self.clock() >= deadline:
                if cmd["action"] == "auto_lock":
                    self._update(cmd, "unconfirmed", "Lock sent. No confirmation from the car.", done=True)
                    return
                # The stored status hasn't caught up: ask the car directly once (a user
                # command already woke it, so this costs little) before giving up.
                try:
                    snap = self.client.force_refresh()
                    self._set_status(snap)
                    if check(snap, params):
                        self._update(cmd, "confirmed", ok_msg + " (after a full refresh)", done=True)
                        return
                except Exception as e:
                    log.info("confirm refresh failed: %s", type(e).__name__)
                finally:
                    self._account()
                self._update(cmd, "unconfirmed",
                             "Hyundai accepted it, but the car hasn't reported the change yet.", done=True)
                return

    def command(self, cid: str) -> dict[str, Any] | None:
        return self.store.get_command(cid)

    def commands(self, limit: int) -> list[dict[str, Any]]:
        return self.store.list_commands(max(1, min(limit, 200)))

    def surround_view(self) -> dict[str, Any] | None:
        return self.store.cache_get("surround_view", None)

    # ------------------------------------------------------------------ settings
    def save_paint(self, body: dict) -> dict:
        with self._lock:
            vehicle = (self._status or {}).get("vehicle") or {}
            if not vehicle.get("id") or body.get("vehicleId") != vehicle["id"]:
                raise BadRequest("The linked car changed. Reload before choosing a colour.")
            code = body.get("paintCode")
            if "paintCode" not in body or (code is not None and
                    (not isinstance(code, str) or not PAINT.fullmatch(code))):
                raise BadRequest("Enter a Hyundai exterior paint code or reset to automatic.")
            result = display_vehicle(vehicle, code)
            if code and not result["appearance"]["imageUrl"]:
                raise BadRequest("Hyundai has no compatible image for this vehicle.")
            self.store.cache_put("paint:" + vehicle["id"], code)
            return result

    def settings(self) -> dict[str, Any]:
        saved = self.store.cache_get("settings", None) or {}
        units = {**DEFAULT_UNITS, **{k: v for k, v in (saved.get("units") or {}).items()
                                     if k in UNIT_CHOICES and v in UNIT_CHOICES[k]}}
        intervals = {key: int(saved[key]) if _valid_poll_minutes(saved.get(key)) else default
                     for key, default in POLL_DEFAULTS.items()}
        # Keep the old parked cadence on upgrade until the independent values are saved.
        if "pluggedIdlePollMinutes" not in saved:
            intervals["pluggedIdlePollMinutes"] = intervals["pollMinutes"]
        holiday = {**HOLIDAY_DEFAULTS, **(saved.get("holiday") or {})}
        return {"units": units, **intervals, "holiday": _holiday_state(holiday, self.clock()),
                "dailyCallBudget": saved.get("dailyCallBudget", self.s.soft_limit_per_day),
                "callsPerCheck": CALLS["read"] + CALLS["token_refresh"], "budgetTimezone": self.s.timezone,
                "ratePence": saved.get("ratePence"), "capacityKwh": self.s.capacity_kwh,
                "pollIntervalBounds": {"min": POLL_MINUTES_MIN, "max": POLL_MINUTES_MAX},
                "choices": {**{k: list(v) for k, v in UNIT_CHOICES.items()}, "pollMinutes": list(POLL_CHOICES)}}

    def save_settings(self, body: dict[str, Any]) -> dict[str, Any]:
        body = body or {}
        units = body.get("units", {})
        intervals = {key: body[key] for key in POLL_DEFAULTS if body.get(key) is not None}
        holiday_patch = body.get("holiday", {})
        if not isinstance(holiday_patch, dict) or holiday_patch.keys() - HOLIDAY_DEFAULTS.keys():
            raise BadRequest("Holiday mode accepts manual, startAt and endAt.")
        rate = body.get("ratePence")
        if rate is not None and (type(rate) not in (int, float) or not 0 <= rate <= 1000):
            raise BadRequest("Enter a rate from 0 to 1000 pence per kWh.")
        budget = body.get("dailyCallBudget")
        if "dailyCallBudget" in body and (type(budget) is not int or not 1 <= budget <= 2**53 - 1):
            raise BadRequest("Enter a positive whole number for the daily call budget.")
        if not isinstance(units, dict) or not (units or intervals or holiday_patch or "ratePence" in body or budget):
            raise BadRequest('Send "units", a polling interval, "dailyCallBudget", "ratePence" or "holiday".')
        for k, v in units.items():
            if k not in UNIT_CHOICES or v not in UNIT_CHOICES[k]:
                raise BadRequest(f"Unknown unit setting {k}={v}.")
        for key, value in intervals.items():
            if not _valid_poll_minutes(value):
                raise BadRequest(f"{key} must be a whole number of minutes from {POLL_MINUTES_MIN} to {POLL_MINUTES_MAX}.")
            intervals[key] = int(value)
        with self._lock:
            cur = self.settings()
            previous_interval = self._poll_interval_s(cur)
            updated = {**cur, **intervals, "units": {**cur["units"], **units}}
            if "ratePence" in body:
                updated["ratePence"] = rate
            if budget is not None:
                updated["dailyCallBudget"] = budget
            holiday = _validate_holiday({
                **{key: cur["holiday"][key] for key in HOLIDAY_DEFAULTS}, **holiday_patch,
            })
            updated["holiday"] = _holiday_state(holiday, self.clock())
            saved = {key: updated[key] for key in ("units", "ratePence", *POLL_DEFAULTS)}
            # Unrelated edits must leave the environment default in effect until explicitly overridden.
            if budget is not None or "dailyCallBudget" in (self.store.cache_get("settings", None) or {}):
                saved["dailyCallBudget"] = updated["dailyCallBudget"]
            self.store.cache_put("settings", {**saved, "holiday": holiday})
            change = self._poll_interval_s(updated) - previous_interval
            if self._next_poll and change:
                self._next_poll += change
            if cur["holiday"]["active"] and not updated["holiday"]["active"]:
                self._next_poll = 0
            if holiday_patch or change or budget is not None:
                self._wake.set()
            return updated

    # ------------------------------------------------------------------ history
    def location_history(self, days: int, offset: int) -> dict[str, Any]:
        end = self.clock() - offset * 86400
        start = end - days * 86400
        points = [{"t": _iso(r["ts"]), "lat": r["lat"], "lon": r["lon"], "updatedAt": r["updated_at"]}
                  for r in self.store.locations_between(start, end)]
        return {"from": _iso(start), "to": _iso(end), "points": points}

    def soc_history(self, days: int) -> dict[str, Any]:
        now = self.clock()
        since = now - max(1, min(days, 90)) * 86400
        points = [
            {"t": _iso(r["ts"]), "soc": r["soc"],
             "charging": None if r["charging"] is None else bool(r["charging"]),
             "pluggedIn": None if r["plugged_in"] is None else bool(r["plugged_in"])}
            for r in self.store.readings_since(since)
            if r["ts"] <= now
        ]
        return {"from": _iso(since), "to": _iso(now), "points": points}

    def aux12v_history(self, days: int) -> dict[str, Any]:
        days = max(1, min(days, 90))
        now = self.clock()
        since = now - days * 86400
        readings = [r for r in self.store.readings_since(since)
                    if r["ts"] <= now and r["aux12v"] is not None]
        points = []
        previous = None
        for i, reading in enumerate(readings):
            ts, level = reading["ts"], reading["aux12v"]
            gap_before = previous is not None and ts - previous["ts"] > BATTERY_HISTORY_GAP_S
            last = i == len(readings) - 1
            gap_after = not last and readings[i + 1]["ts"] - ts > BATTERY_HISTORY_GAP_S
            # Preserve both edges of a reporting gap before collapsing repeated percentages.
            if previous is None or last or gap_before or gap_after or level != previous["aux12v"]:
                point = {"t": _iso(ts), "v": level}
                if gap_before:
                    point["gapBefore"] = True
                points.append(point)
            previous = reading
        wakes = [{"t": c["createdAt"], "action": c["action"]} for c in self.store.commands_since(_iso(since))
                if c["status"] not in ("failed", "skipped")]
        return {"days": days, "from": _iso(since), "to": _iso(now),
                "points": points, "commands": wakes, "warnBelow": 70}

    # ------------------------------------------------------------------ climate profiles
    def profiles(self) -> list[dict[str, Any]]:
        return self.store.cache_get("climate_profiles", None) or []

    def save_profile(self, pid: str, body: dict[str, Any]) -> dict[str, Any]:
        if not re.fullmatch(r"[a-z0-9-]{1,40}", pid or ""):
            raise BadRequest("Profile id must be 1–40 lowercase letters, digits or dashes.")
        name = str((body or {}).get("name", "")).strip()
        if not name or len(name) > 40:
            raise BadRequest("Give the profile a name (up to 40 characters).")
        params = validate("climate_start", (body or {}).get("params"))
        items = [p for p in self.profiles() if p["id"] != pid]
        if len(items) >= 20:
            raise BadRequest("Up to 20 profiles.")
        profile = {"id": pid, "name": name, "params": params}
        existing = [p["id"] for p in self.profiles()]
        if pid in existing:  # keep its position when editing
            items.insert(existing.index(pid), profile)
        else:
            items.append(profile)
        self.store.cache_put("climate_profiles", items)
        return profile

    def delete_profile(self, pid: str) -> bool:
        items = self.profiles()
        kept = [p for p in items if p["id"] != pid]
        self.store.cache_put("climate_profiles", kept)
        return len(kept) != len(items)

    def start_profile(self, pid: str) -> str:
        for p in self.profiles():
            if p["id"] == pid:
                return self.submit("climate_start", p["params"])
        raise BadRequest(f"No climate profile '{pid}'.")

    # ------------------------------------------------------------------ trips
    def _local_iso(self, stamp: str) -> str:
        local = dt.datetime.strptime(stamp, "%Y%m%d%H%M%S").replace(tzinfo=self.tz)
        return local.astimezone(dt.UTC).isoformat().replace("+00:00", "Z")

    def _is_current(self, yyyymm_or_day: str) -> bool:
        today = dt.datetime.fromtimestamp(self.clock(), self.tz)
        return yyyymm_or_day.replace("-", "").startswith(today.strftime("%Y%m%d")[: len(yyyymm_or_day.replace("-", ""))])

    def _trip_energy(self, month: str) -> tuple[dict, float | None]:
        # Include adjacent days so a sample straddling midnight is not spent twice.
        start = dt.datetime.strptime(month, "%Y%m").replace(tzinfo=self.tz)
        end = (start + dt.timedelta(days=32)).replace(day=1)
        first, last = start - dt.timedelta(days=1), end + dt.timedelta(days=1)
        now = self.clock()
        readings = self.store.readings_between(first.timestamp() - GAP_SECONDS, min(now, last.timestamp() + GAP_SECONDS))
        recent = self.store.readings_between(now - 90 * 86400, now)
        average = recent_efficiency(recent, self.s.capacity_kwh)
        cached = self.store.cached_trip_days(first.strftime("%Y%m%d"), end.strftime("%Y%m%d"))
        trips = {}
        for entry in cached.values():
            for t in entry.get("tripList") or []:
                try:
                    trips[t["serviceTID"]] = {
                        "start": dt.datetime.fromisoformat(self._local_iso(t["tripStartTime"])).timestamp(),
                        "end": dt.datetime.fromisoformat(self._local_iso(t["tripEndTime"])).timestamp(),
                        "distance": t.get("tripDist"), "day": t["tripStartTime"][:8],
                    }
                except (KeyError, ValueError, TypeError):
                    continue
        estimate_trips(list(trips.values()), readings, self.s.capacity_kwh, average)
        return trips, average

    @staticmethod
    def _trip_totals(estimates: dict, prefix: str, distance: float | None, average: float | None) -> dict:
        covered = [t for t in estimates.values() if t["day"].startswith(prefix) and t["usedKwh"] is not None]
        known = sum(t["distance"] for t in covered)
        missing = max(0, round((distance or 0) - known, 6))
        used = sum(t["usedKwh"] for t in covered)
        if missing and average:
            used += missing / average
        elif missing > 0.1:
            used = None
        return {"usedKwh": used or None, "efficiency": distance / used if distance and used else None,
                "usesAverage": bool((missing and average) or any(t["energySource"] == "average" for t in covered))}

    def trips_month(self, month: str) -> dict[str, Any]:
        if len(month) != 6 or not month.isdigit() or not 1 <= int(month[4:]) <= 12 or not 2 <= int(month[:4]) <= 9998:
            raise BadRequest("Month must look like 202611.")
        key = f"trips_month:{month}"
        paused = self.settings()["holiday"]["active"]
        raw = self.store.cache_get(key, 900 if self._is_current(month) and not paused else None)
        if raw is None:
            if paused:
                raise BadRequest("No saved trips for this month. Holiday mode pauses trip updates.")
            try:
                raw = self.client.trips_month(month)
            finally:
                self._account()
            self.store.cache_put(key, raw)
        days = sorted(
            ({"date": f"{d['tripDayInMonth'][:4]}-{d['tripDayInMonth'][4:6]}-{d['tripDayInMonth'][6:]}",
              "trips": d.get("tripCntDay", 0)} for d in raw.get("tripDayList") or []),
            key=lambda d: d["date"], reverse=True,
        )
        estimates, average = self._trip_energy(month)
        return {
            "month": month, "unit": self.client.distance_unit(),
            "summary": {"trips": raw.get("monthTripDayCnt"), "distance": raw.get("tripDist"),
                        **self._trip_totals(estimates, month, raw.get("tripDist"), average),
                        "driveMin": raw.get("tripDrvTime"), "idleMin": raw.get("tripIdleTime"),
                        "avgSpeed": raw.get("tripAvgSpeed"), "maxSpeed": raw.get("tripMaxSpeed")},
            "days": days,
        }

    def trips_day(self, date: str, max_age_s: float | None = None) -> dict[str, Any]:
        try:
            day = dt.date.fromisoformat(date).strftime("%Y%m%d")
        except ValueError:
            raise BadRequest("Date must look like 2026-11-17.")
        key = f"trips_day:{day}"
        paused = self.settings()["holiday"]["active"]
        current = self._is_current(date) and not paused
        raw = self.store.cache_get(key, (900 if max_age_s is None else max_age_s) if current else None)
        if raw is None:
            if paused:
                raise BadRequest("No saved trips for this day. Holiday mode pauses trip updates.")
            try:
                raw = self.client.trips_day(day)
            finally:
                self._account()
            self.store.cache_put(key, raw)
        entry = (raw.get("dayTripList") or [{}])[0]
        estimates, average = self._trip_energy(day[:6])
        trips = []
        for t in sorted(entry.get("tripList") or [], key=lambda t: t["tripStartTime"]):
            detail = self._trip_detail(day, t, cached_only=paused)
            estimate = estimates.get(t["serviceTID"], {})
            trips.append({
                **{k: estimate.get(k) for k in ("usedKwh", "efficiency", "energySource")},
                "start": self._local_iso(t["tripStartTime"]), "end": self._local_iso(t["tripEndTime"]),
                "distance": t.get("tripDist"), "driveMin": t.get("tripDrvTime"),
                "idleMin": t.get("tripIdleTime"), "avgSpeed": t.get("tripAvgSpeed"),
                "maxSpeed": t.get("tripMaxSpeed"),
                "hardBraking": (detail or {}).get("tripHardBreakingTime"),
                "rapidAccel": (detail or {}).get("tripRapidAccelationTime"),
                "speeding": (detail or {}).get("tripExcessiveSpeedTime"),
            })
        month_data = self.store.cache_get("trips_month:" + day[:6], None)
        return {
            "date": date, "unit": self.client.distance_unit(),
            "monthEnergy": self._trip_totals(estimates, day[:6], month_data.get("tripDist"), average)
            if month_data else None,
            "summary": {"trips": entry.get("dayTripCnt", len(trips)), "distance": entry.get("tripDist"),
                        **self._trip_totals(estimates, day, entry.get("tripDist"), average),
                        "driveMin": entry.get("tripDrvTime"), "idleMin": entry.get("tripIdleTime"),
                        "avgSpeed": entry.get("tripAvgSpeed"), "maxSpeed": entry.get("tripMaxSpeed")},
            "trips": trips,
        }

    def _trip_detail(self, day: str, trip: dict[str, Any], *, cached_only: bool = False) -> dict[str, Any] | None:
        key = f"trip_detail:{trip['serviceTID']}"
        cached = self.store.cache_get(key, None)
        if cached is not None or cached_only:
            return cached
        try:
            detail = self.client.trip_detail(day, trip)
        except Exception as e:
            log.info("trip detail failed: %s", type(e).__name__)
            return None
        finally:
            self._account()
        self.store.cache_put(key, detail)  # a finished trip never changes
        return detail

    # ------------------------------------------------------------------ energy
    def energy(self, days: int) -> dict[str, Any]:
        days = max(1, min(days, 90))
        now_local = dt.datetime.fromtimestamp(self.clock(), self.tz)
        start_day = (now_local - dt.timedelta(days=days - 1)).date()
        start_ts = dt.datetime.combine(start_day, dt.time(), self.tz).timestamp()
        readings = self.store.readings_between(start_ts - GAP_SECONDS, self.clock())
        per: dict[str, dict[str, float]] = {}
        for prev, cur in zip(readings, readings[1:]):
            d = dt.datetime.fromtimestamp(cur["ts"], self.tz).date()
            if d < start_day or cur["ts"] - prev["ts"] > GAP_SECONDS:
                continue
            delta = cur["soc"] - prev["soc"]
            slot = per.setdefault(d.isoformat(), {"used": 0.0, "charged": 0.0})
            if delta < 0 and not cur["charging"]:  # a drop after charging ended still counts
                slot["used"] += -delta
            elif delta > 0 and (prev["charging"] or cur["charging"]):
                slot["charged"] += delta
        unit = self.client.distance_unit()
        out = []
        for iso, v in sorted(per.items(), reverse=True):
            used = round(v["used"] / 100 * self.s.capacity_kwh, 5)
            cached = self.store.cache_get(f"trips_day:{iso.replace('-', '')}", None)
            dist = ((cached or {}).get("dayTripList") or [{}])[0].get("tripDist") if cached else None
            out.append({
                "date": iso, "usedKwh": used,
                "chargedKwh": round(v["charged"] / 100 * self.s.capacity_kwh, 5),
                "distance": dist, "unit": unit,
                "efficiency": round(dist / used, 2) if dist and used else None,
                "efficiencyUnit": f"{unit}/kWh",
            })
        first = readings[0]["ts"] if readings else None
        return {"estimated": True, "capacityKwh": self.s.capacity_kwh,
                "since": dt.datetime.fromtimestamp(first, self.tz).date().isoformat() if first else None,
                "days": out}






def _friendly(e: Exception) -> str:
    text = str(e) or type(e).__name__
    low = text.lower()
    if "429" in low or "limit" in low:
        return "Hyundai's request limit was hit. Try again later."
    if "unsupported" in low or "404" in low:
        return "This car doesn't support that command."
    if "pin" in low:
        return "Hyundai wants the remote-control PIN for this command. Add HYUNDAI_PIN to the configuration."
    return f"Hyundai refused the command ({type(e).__name__})."
