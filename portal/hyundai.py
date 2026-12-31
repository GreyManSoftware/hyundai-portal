"""Hyundai access: hyundai_kia_connect_api (CCI region) plus the legacy trip endpoints.

All library calls go through one lock: VehicleManager isn't thread-safe.
"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import logging
import re
import threading
import time
from pathlib import Path
from typing import Any

from .appearance import capture_appearance
from .config import Settings
from .surround import SurroundError, request_eu_capture

log = logging.getLogger("portal.hyundai")

# Approximate Hyundai HTTP calls per operation, for the daily quota counter.
CALLS = {"read": 3, "refresh": 4, "command": 2, "trips": 1, "login": 6, "token_refresh": 1}


class LoginBlocked(Exception):
    """Login is broken or cooling down; carries a user-facing message."""


class HyundaiClient:
    def __init__(self, settings: Settings):
        self.s = settings
        self._lock = threading.RLock()
        self._vm = None
        self._legacy = None
        self.responses = None
        self._vid: str | None = None
        self.login_ok = False
        self.last_error: str | None = None
        self._last_login_attempt = 0.0
        self._login_failures = 0
        self.calls = 0  # incremented per Hyundai call estimate; service reads and resets
        self._patch_library()

    # ------------------------------------------------------------------ setup
    def _patch_library(self) -> None:
        from hyundai_kia_connect_api.HyundaiCciApiEU import HyundaiCciApiEU

        # driving-info / driving-history return HTTP 500 for this car; skip them so
        # each status read costs fewer calls. Keep the GSPA extras (breakdowns etc).
        def extras(self_api, token, vehicle):  # type: ignore[no-untyped-def]
            self_api._update_vehicle_gspa_data(token, vehicle)

        HyundaiCciApiEU._update_vehicle_extras = extras

    @property
    def _token_file(self) -> Path:
        return self.s.data_dir / "token.json"

    def _save_token(self) -> None:
        if self._vm is not None and self._vm.token is not None:
            self._token_file.write_text(json.dumps(self._vm.token.to_dict()))
            self._token_file.chmod(0o600)

    def _ensure(self) -> None:
        """Connected VehicleManager with a valid token, or LoginBlocked."""
        from hyundai_kia_connect_api import VehicleManager
        from hyundai_kia_connect_api.Token import Token

        if not (self.s.username and self.s.password):
            self.login_ok = False
            self.last_error = "Hyundai username or password is missing from the configuration."
            raise LoginBlocked(self.last_error)

        if self._vm is None:
            token = None
            if self._token_file.exists():
                try:
                    token = Token.from_dict(json.loads(self._token_file.read_text()))
                except Exception:  # corrupt token file: fall back to a login
                    token = None
            self._vm = VehicleManager(
                region=self.s.region, brand=self.s.brand, username=self.s.username,
                password=self.s.password, pin=self.s.pin, token=token, language="en",
            )
            capture_appearance(self._vm.api)
            if self.responses:
                self.responses.observe_status(self._vm.api, lambda: self._vid)

        vm = self._vm
        try:
            if vm.token is None:
                self._full_login()
            else:
                self.calls += CALLS["token_refresh"]
                vm.check_and_refresh_token()
            if not vm.vehicles:
                vm.initialize_vehicles()
        except LoginBlocked:
            raise
        except Exception as e:
            self._login_failed(e)
        if not vm.vehicles:
            self._login_failed(RuntimeError("Hyundai lists no vehicles for this account."))
        try:
            self._vid = self._select_vehicle(vm.vehicles)
        except LoginBlocked as exc:
            self.login_ok = False
            self.last_error = str(exc)
            raise
        self.login_ok = True
        self.last_error = None
        self._login_failures = 0
        self._save_token()

    def _select_vehicle(self, vehicles: dict) -> str:
        matches = [key for key, car in vehicles.items()
                   if not self.s.vin or (car.VIN or "").upper() == self.s.vin]
        if len(matches) != 1:
            raise LoginBlocked("Set HYUNDAI_VIN to select exactly one car on this account.")
        selected = matches[0]
        marker = self.s.data_dir / "vehicle.sha256"
        fingerprint = hashlib.sha256(selected.encode()).hexdigest()
        if marker.exists():
            if marker.read_text().strip() != fingerprint:
                raise LoginBlocked("The linked vehicle changed. Use a fresh data volume for a different car.")
        else:
            marker.write_text(fingerprint)
        return selected

    def _full_login(self) -> None:
        wait = self.s.login_cooldown_s * (2 ** min(self._login_failures, 4))
        since = time.time() - self._last_login_attempt
        if self._last_login_attempt and since < wait:
            raise LoginBlocked(
                f"Hyundai login is paused for {int((wait - since) / 60) + 1} min after a failure "
                f"(protects the account from lockout). Last error: {self.last_error}"
            )
        self._last_login_attempt = time.time()
        self.calls += CALLS["login"]
        result = self._vm.login()
        if result is not True:
            raise LoginBlocked(
                "Hyundai requested a one-time code. Interactive verification is not supported." if result is not False else "Hyundai rejected the username or password."
            )

    def _login_failed(self, e: Exception) -> None:
        self._login_failures += 1
        self.login_ok = False
        self.last_error = f"Hyundai login failed ({type(e).__name__}). Check your account and configuration."
        # Drop the token so the next attempt does a (cooled-down) full login.
        if self._vm is not None:
            self._vm.token = None
        raise LoginBlocked(self.last_error) from e

    @property
    def vehicle(self):  # type: ignore[no-untyped-def]
        return self._vm.get_vehicle(self._vid)

    # ------------------------------------------------------------------ reads
    def read_status(self) -> dict[str, Any]:
        with self._lock:
            self._ensure()
            self.calls += CALLS["read"]
            self._vm.update_vehicle_with_cached_state(self._vid)
            self._save_token()
            return snapshot(self.vehicle)

    def force_refresh(self) -> dict[str, Any]:
        with self._lock:
            self._ensure()
            self.calls += CALLS["refresh"]
            self._vm.force_refresh_vehicle_state(self._vid)
            self._vm.update_vehicle_with_cached_state(self._vid)
            self._save_token()
            return snapshot(self.vehicle)

    # ------------------------------------------------------------------ commands
    def send(self, action: str, params: dict[str, Any]) -> str | None:
        from hyundai_kia_connect_api.ApiImpl import ClimateRequestOptions

        with self._lock:
            self._ensure()
            vm, vid = self._vm, self._vid
            self.calls += CALLS["command"]
            if action == "lock":
                if "vehicle" in params and self.vehicle.id != params["vehicle"]:
                    raise ValueError("Vehicle changed before locking.")
                return vm.lock(vid)
            if action == "unlock":
                return vm.unlock(vid)
            if action == "port_open":
                return vm.open_charge_port(vid)
            if action == "port_close":
                return vm.close_charge_port(vid)
            if action == "charge_start":
                return vm.start_charge(vid)
            if action == "charge_stop":
                return vm.stop_charge(vid)
            if action == "battery_conditioning_start":
                return vm.start_battery_conditioning(vid)
            if action == "battery_conditioning_stop":
                return vm.stop_battery_conditioning(vid)
            if action == "set_charge_limits":
                return vm.set_charge_limits(vid, ac=int(params["ac"]), dc=int(params["dc"]))
            if action == "set_ac_charge_speed":
                return vm.set_charging_current(vid, AC_SPEED_LEVELS[int(params["percent"])])
            if action == "climate_start":
                steering = bool(params.get("steeringHeat"))
                rear = bool(params.get("rearHeat"))
                heating = 1 if (steering and rear) else 2 if rear else 4 if steering else 0
                seats = params.get("seats") or {}
                opts = ClimateRequestOptions(
                    set_temp=float(params.get("tempC", 21)),
                    duration=int(params.get("durationMin", 10)),
                    defrost=bool(params.get("defrost")),
                    climate=True,
                    heating=heating,
                    steering_wheel=1 if steering else 0,
                    front_left_seat=_seat(seats.get("driver", 0)),
                    front_right_seat=_seat(seats.get("passenger", 0)),
                    rear_left_seat=_seat(seats.get("rearLeft", 0)),
                    rear_right_seat=_seat(seats.get("rearRight", 0)),
                    temp_unit=0,
                )
                return vm.start_climate(vid, opts)
            if action == "climate_stop":
                return vm.stop_climate(vid)
            if action == "hazard":
                return vm.start_hazard_lights(vid)
            if action == "hazard_horn":
                return vm.start_hazard_lights_and_horn(vid)
            raise ValueError(f"Unknown action {action}")

    def refresh_position(self, vehicle_id: str) -> dict | None:
        """Request live GPS, then use the UTC stored fix (live time uses the car clock)."""
        from hyundai_kia_connect_api.GspaApiEU import GspaApiEU, _parse_gspa_svm_timestamp

        with self._lock:
            self._ensure()
            vm, vehicle = self._vm, self.vehicle
            if vehicle.id != vehicle_id or not isinstance(vm.api, GspaApiEU):
                return None
            self.calls += 1
            data = vm.api._gspa_get(vm.token, vehicle, "location/vehicles/{carId}/update-status")
            if not data:
                return None
            self.calls += 1
            fix = vm.api._get_location_stored_status(vm.token, vehicle) or {}
            coord = fix.get("coord") or {}
            return {"lat": coord.get("lat"), "lon": coord.get("lon"),
                    "updatedAt": _iso(_parse_gspa_svm_timestamp(fix.get("time")))}

    def surround_view(self, *, capture: bool):
        from hyundai_kia_connect_api.exceptions import APIError

        with self._lock:
            self._ensure()
            vm = self._vm
            assert vm is not None and self._vid is not None
            if capture:
                from hyundai_kia_connect_api.GspaApiEU import GspaApiEU

                if not isinstance(vm.api, GspaApiEU):
                    raise SurroundError("Camera capture requires the European Bluelink connection.")

                def account() -> None:
                    self.calls += 1

                return request_eu_capture(vm.api, vm.token, self.vehicle, account)
            self.calls += 2
            try:
                return vm.get_svm_details(self._vid)
            except APIError as error:
                # Expose just Hyundai's status codes, since some errors contain response data.
                message = str(error)
                if "No SVM media available for this vehicle" in message:
                    raise SurroundError("Hyundai has no saved capture available for this car.") from None
                code = re.search(r"\bHTTP (\d{3})(?: (\d{3}-\d{3}))?\b", message)
                if code:
                    status = code[1] + (f" / {code[2]}" if code[2] else "")
                    raise SurroundError(f"Hyundai’s saved-image service returned {status}.") from None
                raise SurroundError("Hyundai returned an incomplete saved capture.") from None
            except Exception as error:
                log.info("Surround View saved-image request failed (%s)", type(error).__name__)
                raise SurroundError("The portal could not retrieve a saved capture from Hyundai.") from None

    # ------------------------------------------------------------------ trips (legacy host)
    def _legacy_headers(self) -> dict[str, str]:
        from hyundai_kia_connect_api.KiaUvoApiEU import KiaUvoApiEU

        if self._legacy is None:
            self._legacy = KiaUvoApiEU(1, self.s.brand, "en")
        dev_file = self.s.data_dir / "legacy_device_id"
        if dev_file.exists():
            dev = dev_file.read_text().strip()
        else:
            # Unauthenticated push registration on the legacy host; the trip endpoints
            # reject requests without a registered device id (4002).
            self.calls += 1
            dev = self._legacy._get_device_id(self._legacy._get_stamp())
            dev_file.write_text(dev)
        v = self.vehicle
        h = self._legacy._get_authenticated_headers(self._vm.token, v.ccu_ccs2_protocol_support)
        h["ccsp-device-id"] = dev
        return h

    def _legacy_post(self, path: str, body: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            self._ensure()
            self.calls += CALLS["trips"]
            h = self._legacy_headers()
            url = self._legacy.SPA_API_URL + f"vehicles/{self.vehicle.id}/{path}"
            source = ("trip-detail" if path == "tripinfo/detail" else
                      "trips-month" if "setTripMonth" in body else "trips-day")
            try:
                r = self._legacy.session.post(url, json=body, headers=h, timeout=(5, 30))
                data = r.json()
            except Exception:
                if self.responses:
                    self.responses.record(source, None, failed=True)
                raise
            if self.responses:
                self.responses.record(source, data, failed=data.get("retCode") != "S")
            if data.get("retCode") != "S":
                if data.get("resCode") == "4002":
                    (self.s.data_dir / "legacy_device_id").unlink(missing_ok=True)
                raise RuntimeError(f"Hyundai trip service: {data.get('resCode')} {data.get('resMsg')}")
            return data["resMsg"]

    def trips_month(self, yyyymm: str) -> dict[str, Any]:
        return self._legacy_post("tripinfo", {"tripPeriodType": 0, "setTripMonth": yyyymm})

    def trips_day(self, yyyymmdd: str) -> dict[str, Any]:
        return self._legacy_post("tripinfo", {"tripPeriodType": 1, "setTripDay": yyyymmdd})

    def trip_detail(self, yyyymmdd: str, trip: dict[str, Any]) -> dict[str, Any]:
        body = {
            "tripPeriodType": 1, "setTripDay": yyyymmdd,
            "setTripStartTime": trip["tripStartTime"], "setServiceTID": trip["serviceTID"],
            "tripStartTime": trip["tripStartTime"], "tripEndTime": trip["tripEndTime"],
        }
        return self._legacy_post("tripinfo/detail", body)["tripInfo"]

    def distance_unit(self) -> str:
        try:
            return getattr(self.vehicle, "odometer_unit", None) or "km"
        except Exception:
            return "km"


def _seat(level: Any) -> int:
    """UI seat level 0-3 (off/low/mid/high) → library heat code (0 off, 6/7/8 heat low/mid/high)."""
    return {0: 0, 1: 6, 2: 7, 3: 8}.get(int(level or 0), 0)


# Hyundai's AC charging current levels, keyed by the share of maximum current.
AC_SPEED_LEVELS = {100: 1, 90: 2, 60: 3}


def _ac_speed_percent(level: Any) -> int | None:
    return next((percent for percent, value in AC_SPEED_LEVELS.items() if value == level), None)


def _iso(value: Any) -> str | None:
    if isinstance(value, dt.datetime):
        if value.tzinfo is None:
            value = value.replace(tzinfo=dt.UTC)
        return value.astimezone(dt.UTC).isoformat().replace("+00:00", "Z")
    return None


def _hhmm(value: Any) -> str | None:
    return value.strftime("%H:%M") if isinstance(value, dt.time) else None


def _battery_conditioning_active(data: Any) -> bool | None:
    # BatteryPreCondition.Status is a setting, separate from this operating flag.
    for key in ("Green", "BatteryManagement", "BatteryConditioning"):
        data = data.get(key) if isinstance(data, dict) else None
    return bool(data) if type(data) in (int, bool) and data in (0, 1) else None


def snapshot(v: Any) -> dict[str, Any]:
    """Vehicle → the /api/status shape in docs/api.md (minus the service block)."""
    g = lambda name, default=None: getattr(v, name, default)  # noqa: E731
    warnings = [
        label for attr, label in [
            ("washer_fluid_warning_is_on", "Washer fluid low"),
            ("brake_fluid_warning_is_on", "Brake fluid"),
            ("smart_key_battery_warning_is_on", "Key battery low"),
            ("battery_auxiliary_fail_warning_is_on", "12 V battery fault"),
            ("auto_cut_battery_prewarning_on", "12 V battery saver warning"),
        ] if g(attr)
    ]
    deps = []
    for slot, prefix in ((1, "ev_first_departure"), (2, "ev_second_departure")):
        deps.append({
            "slot": slot,
            "enabled": bool(g(f"{prefix}_enabled")),
            "days": list(g(f"{prefix}_days") or []),
            "time": _hhmm(g(f"{prefix}_time")),
            "climate": bool(g(f"{prefix}_climate_enabled")),
            "tempC": g(f"{prefix}_climate_temperature"),
        })
    lat, lon = g("location_latitude"), g("location_longitude")
    remaining = g("ev_estimated_current_charge_duration")
    return {
        "vehicle": {"id": g("id"), "name": g("name"), "model": g("model"), "year": g("year"),
                    "appearance": g("portal_appearance") or {}},
        "carUpdatedAt": _iso(g("last_updated_at")),
        "battery": {
            "soc": g("ev_battery_percentage"),
            "rangeValue": round(g("ev_driving_range")) if g("ev_driving_range") is not None else None,
            "rangeUnit": g("ev_driving_range_unit") or g("odometer_unit"),
            "aux12v": g("car_battery_percentage"),
        },
        "charging": {
            "charging": g("ev_battery_is_charging"),
            "pluggedIn": g("ev_battery_is_plugged_in"),
            "powerKw": g("ev_charging_power"),
            "remainingMinutes": remaining if type(remaining) is int and remaining > 0 else None,
            "batteryConditioningActive": _battery_conditioning_active(g("data")),
            "limitAc": g("ev_charge_limits_ac"),
            "limitDc": g("ev_charge_limits_dc"),
            "acSpeedPercent": _ac_speed_percent(g("ev_charging_current")),
            "portOpen": g("ev_charge_port_door_is_open"),
        },
        "security": {
            "locked": g("is_locked"),
            "drivingReady": _flag(g("engine_is_running")),
            "doorsOpen": [_flag(g(f"{side}_door_is_open")) for side in
                          ("front_left", "front_right", "back_left", "back_right")],
            "hoodOpen": _b(g("hood_is_open")),
            "trunkOpen": _b(g("trunk_is_open")),
            "windowsOpen": {
                "frontLeft": _b(g("front_left_window_is_open")),
                "frontRight": _b(g("front_right_window_is_open")),
                "rearLeft": _b(g("back_left_window_is_open")),
                "rearRight": _b(g("back_right_window_is_open")),
            },
        },
        "health": {
            "tyreWarning": _b(g("tire_pressure_all_warning_is_on")),
            "warnings": warnings,
            "odometerValue": round(g("odometer")) if g("odometer") is not None else None,
            "odometerUnit": g("odometer_unit"),
            "otaAvailable": g("ota_update_available"),
        },
        "climate": {
            "on": _b(g("air_control_is_on")),
            "setTempC": g("air_temperature"),
            "insideTempC": None,
        },
        "location": {
            "lat": lat, "lon": lon, "updatedAt": _iso(g("location_last_updated_at")),
        } if lat is not None and lon is not None else None,
        "schedules": {
            "offPeak": {
                "start": _hhmm(g("ev_off_peak_start_time")),
                "end": _hhmm(g("ev_off_peak_end_time")),
                "chargeOnlyOffPeak": g("ev_off_peak_charge_only_enabled"),
            },
            "departures": deps,
            "scheduledChargeEnabled": g("ev_schedule_charge_enabled"),
        },
    }


def _b(value: Any) -> bool | None:
    return None if value is None else bool(value)


def _flag(value: Any) -> bool | None:
    return bool(value) if type(value) in (int, bool) and value in (0, 1) else None
