"""Service and API tests against FakeClient (no network)."""

from __future__ import annotations

import datetime as dt
import base64
import secrets
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from portal.autolock import Rule, Schedule
from portal.appearance import capture_appearance, display_vehicle, vehicle_details
from portal.config import Settings
from portal.diagnostics import ResponseHistory
from portal.energy import estimate_trips
from portal.fake import FakeClient
from portal.hyundai import HyundaiClient, LoginBlocked, snapshot
from portal.main import create_app
from portal.manuals import MANUAL_URL
from portal.service import BadRequest, Portal, RateLimited, validate
from portal.store import Store
from portal.surround import CaptureTimeout, SurroundError, encode_capture, request_eu_capture


TEST_PASSWORD = secrets.token_hex()


def demo_settings(tmp_path):
    return Settings(data_dir=tmp_path, fake=True, start_threads=False, passcode=TEST_PASSWORD)


def signed_in(app):
    api = TestClient(app)
    assert api.post("/api/login", json={"passcode": TEST_PASSWORD}).status_code == 204
    return api


class Clock:
    def __init__(self, t: float = dt.datetime(2026, 11, 17, 12, tzinfo=dt.UTC).timestamp()):
        self.t = t

    def __call__(self) -> float:
        return self.t

    def sleep(self, s: float) -> None:
        self.t += s


@pytest.mark.parametrize("duration,expected", [(95, 95), (None, None), (0, None), (-1, None)])
def test_snapshot_reports_positive_charging_estimate(duration, expected):
    vehicle = SimpleNamespace(ev_battery_is_charging=True, ev_estimated_current_charge_duration=duration)
    assert snapshot(vehicle)["charging"]["remainingMinutes"] == expected


@pytest.mark.parametrize("level,percent", [(1, 100), (2, 90), (3, 60), (0, None), (None, None)])
def test_ac_charge_speed_maps_to_hyundai_levels(tmp_path, level, percent):
    assert snapshot(SimpleNamespace(ev_charging_current=level))["charging"]["acSpeedPercent"] == percent
    if percent is None:
        return
    client = HyundaiClient(Settings(data_dir=tmp_path))
    sent = []
    client._ensure = lambda: None
    client._vid = "car"
    client._vm = SimpleNamespace(set_charging_current=lambda vid, value: sent.append((vid, value)))
    client.send("set_ac_charge_speed", {"percent": percent})
    assert sent == [("car", level)]


@pytest.mark.parametrize("operating_flag,expected", [(1, True), (0, False), (None, None), (2, None)])
def test_snapshot_uses_the_conditioning_operating_flag(operating_flag, expected):
    battery = {"BatteryPreCondition": {"Status": 3}}
    if operating_flag is not None:
        battery["BatteryConditioning"] = operating_flag
    vehicle = SimpleNamespace(data={"Green": {"BatteryManagement": battery}})
    assert snapshot(vehicle)["charging"]["batteryConditioningActive"] is expected


ASSET_BASE = "https://vehicle-assets.hyundai.com/vehicle_basic/EU/BLU/"


def test_vehicle_list_keeps_factory_assets_separate_by_id():
    from hyundai_kia_connect_api.HyundaiCciApiEU import HyundaiCciApiEU
    api = HyundaiCciApiEU(region=9, brand=2, language="en")
    capture_appearance(api)
    # Different trims with the same nickname. Only the factory fields determine the photo.
    entries = [
        {"ccspCarId": "a", "vehicleNameView": "My car", "vehicleModelName": "IONIQ 5N",
         "vehicleImageUrl": ASSET_BASE + "9I/EV/2024/F_SFB_A.png",
         "ccspVehicle": {"detailInfo": {"saleCarmdlEnNm": "IONIQ 5 N", "outColor": "sfb", "inColor": "NNB"}}},
        {"vehicleNameView": "My car", "vehicleModelName": "IONIQ 5", "trimName": "N Line",
         "vehicleOuterImageUrl": ASSET_BASE + "XX/EV/2025/F_SAW_B.png",
         "ccspVehicle": {"carId": "b", "detailInfo": {"inColor": "SFB"}}},
    ]
    cars = api._parse_vehicles_from_cci({"contents": entries})
    a, b = [snapshot(v)["vehicle"] for v in cars]
    assert a["appearance"] == {"factoryModel": "IONIQ 5 N", "paintCode": "SFB",
                               "imageUrl": entries[0]["vehicleImageUrl"], "trim": None}
    assert b["appearance"]["trim"] == "N Line" and b["appearance"]["paintCode"] is None
    assert display_vehicle(b, None)["appearance"]["imageUrl"] == entries[1]["vehicleOuterImageUrl"]
    assert display_vehicle(a, "XGE")["appearance"]["imageUrl"].endswith("/9I/EV/2024/F_XGE_A.png")
    assert display_vehicle(a, None)["appearance"]["imageUrl"].endswith("/F_SFB_A.png")
    assert display_vehicle({"model": "unknown"}, None)["appearance"]["imageUrl"] is None


@pytest.mark.parametrize("model, trim, expected", [
    ("Hyundai IONIQ 3", "Advance", "Hyundai_IONIQ_3_Trim_ENTRY_X5B"),
    ("IONIQ 3 EV", "Premium", "Hyundai_IONIQ_3_Trim_MID_5UC"),
    ("IONIQ-3", "Ultimate", "Hyundai_IONIQ_3_Trim_TOP_5RG"),
    ("ioniq3", "N-Line Evo", "Hyundai_IONIQ_3_Trim_TOP_N_Line_RDD"),
    ("IONIQ 5 N", None, "NE_N_Clear_Cut"),
    ("IONIQ 5", "N Line", "HME_NE_PE_NLine_360_EXT_PE2-Ecotronic+Gray+Pearl_001"),
    ("TUCSON PHEV", None, "TUCSON_PHEV_Clear_Cut"),
    ("KONA", None, "SX2+EV+clear+cut"),
    ("Future Model", "New Edition", None),
])
def test_model_illustration_is_optional_and_independent_of_factory_photo(model, trim, expected):
    image = ASSET_BASE + "XY/EV/2027/front.webp"
    outer = ASSET_BASE + "XY/EV/2027/F_SAW_A.png"
    entry = {"modelName": model, "nickname": "IONIQ 5 N", "vehicleImageUrl": image,
             "ccspVehicle": {"carType": "EV", "vehicleOuterImageUrl": outer, "gradeName": trim}}
    car = {"appearance": vehicle_details(entry)}
    result = display_vehicle(car, None)["appearance"]
    assert result["imageUrl"] == image
    assert result["alternateUrls"] == [outer]
    assert display_vehicle(car, "SFB")["appearance"]["imageUrl"] == outer.replace("SAW", "SFB")
    if expected:
        assert result["illustrationUrl"] == (
            f"https://dmassets.hyundai.com/is/image/hyundaiautoever/{expected}?wid=640&fmt=png-alpha")
    else:
        assert result["illustrationUrl"] is None


@pytest.mark.parametrize("fuel, year, model, paint, expected", [
    ("EV", "24", "9I", "sfb", "9I/EV/2024/F_SFB_A.png"),
    ("PHEV", 2025, "ZZ", "ABC", "ZZ/PHEV/2025/F_ABC_A.png"),
    ("HEV", 2026, "XY", "ZZ", "XY/HEV/2026/F_ZZ_A.png"),
    ("ICE", "22", "AA", "R10", "AA/ICE/2022/F_R10_A.png"),
    ("EV", None, "9I", "SFB", None),
    ("EV", 2024, "9I", None, None),
    ("EV", 2024, "../", "SFB", None),
    ("EV", 2024, "KMH00000000000000", "SFB", None),
    ("EV/../", 2024, "9I", "SFB", None),
])
def test_missing_account_image_uses_only_complete_factory_codes(fuel, year, model, paint, expected):
    info = {"saleCarmdlCd": model, "outColor": paint}
    data = vehicle_details({"prodYear": year, "ccspVehicle": {"detailInfo": info, "carType": fuel}})
    assert data["imageUrl"] == (ASSET_BASE + expected if expected else None)


@pytest.mark.parametrize("url", [None, "https://example.org/car.png", "javascript:alert(1)",
                                 ASSET_BASE + "XX/EV/2027/KMH00000000000000.jpg",
                                 ASSET_BASE + "../EV/2024/F_SFB_A.png",
                                 ASSET_BASE + "9I/EV/2024/F_SFB_A.png?signature=hidden",
                                 ASSET_BASE + "account-identifier/EV/2024/F_SFB_A.png"])
def test_display_ignores_untrusted_and_private_images(url):
    assert vehicle_details({"vehicleImageUrl": url})["imageUrl"] is None


def make(tmp_path, **kw):
    s = Settings(data_dir=tmp_path, start_threads=False, confirm_timeout_s=20, confirm_interval_s=5, **kw)
    clock = Clock()
    client = FakeClient(s)
    return Portal(s, client, Store(tmp_path / "t.db"), clock=clock, sleep=clock.sleep), client, clock


@pytest.mark.parametrize("action,params,ok", [
    ("lock", None, True),
    ("set_charge_limits", {"ac": 80, "dc": 90}, True),
    ("set_charge_limits", {"ac": 85, "dc": 90}, False),
    ("set_charge_limits", {"ac": 40, "dc": 90}, False),
    ("set_ac_charge_speed", {"percent": 60}, True),
    ("set_ac_charge_speed", {"percent": 80}, False),
    ("set_ac_charge_speed", {"percent": True}, False),
    ("set_ac_charge_speed", None, False),
    ("climate_start", {"tempC": 21.5, "durationMin": 10}, True),
    ("climate_start", {"tempC": 21.3}, False),
    ("climate_start", {"tempC": 35}, False),
    ("climate_start", {"seats": {"driver": 4}}, False),
    ("climate_start", {"seats": {"rearLeft": 3, "rearRight": 1}}, True),
    ("climate_start", {"seats": {"rearRight": 5}}, False),
    ("open_sunroof", None, False),
    ("refresh", None, False),
])
def test_validate(action, params, ok):
    if ok:
        validate(action, params)
    else:
        with pytest.raises(BadRequest):
            validate(action, params)


@pytest.mark.parametrize("action,params,field,expected", [
    ("unlock", {}, ("security", "locked"), False),
    ("port_open", {}, ("charging", "portOpen"), True),
    ("set_charge_limits", {"ac": 80, "dc": 70}, ("charging", "limitDc"), 70),
    ("set_ac_charge_speed", {"percent": 60}, ("charging", "acSpeedPercent"), 60),
    ("climate_start", {"tempC": 22}, ("climate", "on"), True),
    ("battery_conditioning_start", {}, ("charging", "batteryConditioningActive"), True),
    ("battery_conditioning_stop", {}, ("charging", "batteryConditioningActive"), False),
])
def test_command_confirmed_by_state(tmp_path, action, params, field, expected):
    p, client, _ = make(tmp_path)
    if field == ("charging", "batteryConditioningActive"):
        client.state["charging"]["batteryConditioningActive"] = not expected
        p.poll_once()
    cid = p.submit(action, params)
    p.run_command(cid)
    cmd = p.command(cid)
    assert cmd["status"] == "confirmed" and cmd["finishedAt"]
    assert p.status()[field[0]][field[1]] == expected
    assert p.location_history(1, 0)["points"][0]["t"] == p.status()["fetchedAt"]


@pytest.mark.parametrize("action,params,field", [
    ("battery_conditioning_start", {}, "batteryConditioningActive"),
    ("battery_conditioning_stop", {}, "batteryConditioningActive"),
    ("set_ac_charge_speed", {"percent": 90}, "acSpeedPercent"),
])
def test_unreported_state_is_confirmed_by_acceptance(tmp_path, action, params, field):
    p, client, _ = make(tmp_path)
    client.state["charging"][field] = None
    p.poll_once()
    sent = []
    client.send = lambda name, params: sent.append((name, params))
    client.read_status = lambda: pytest.fail("acceptance does not require a vehicle status read")
    cid = p.submit(action, params)
    p.run_command(cid)
    assert sent == [(action, params)]
    cmd = p.command(cid)
    assert cmd["status"] == "confirmed"
    assert cmd["message"] == "Hyundai accepted the command"


def test_command_unconfirmed_when_state_never_changes(tmp_path):
    p, client, clock = make(tmp_path)
    client.send = lambda a, prm: "accepted"  # accepted, but state never changes
    refreshes = []
    client.force_refresh = lambda: refreshes.append(1) or client.read_status()
    cid = p.submit("unlock", None)
    p.run_command(cid)
    assert p.command(cid)["status"] == "unconfirmed"
    assert refreshes == [1]  # one full refresh before giving up


def test_command_confirmed_by_final_full_refresh(tmp_path):
    p, client, clock = make(tmp_path)
    client.send = lambda a, prm: "accepted"
    def refresh():
        client.state["security"]["locked"] = False  # only a real read from the car shows it
        return client.read_status()
    client.force_refresh = refresh
    cid = p.submit("unlock", None)
    p.run_command(cid)
    assert p.command(cid)["status"] == "confirmed" and "full refresh" in p.command(cid)["message"]


def lock_config(client):
    point = client.state["location"]
    return Schedule(revision=0, places=[{"id": "p", "name": "Test", "radius": 100,
                                         "lat": point["lat"], "lon": point["lon"]}],
                    rules=[Rule(id="r", place="p", enabled=True, start="12:00", end="16:00", days=[1])])


def fresh(client, clock):
    stamp = dt.datetime.fromtimestamp(clock(), dt.UTC).isoformat()
    client.state["carUpdatedAt"] = client.state["location"]["updatedAt"] = stamp
    return client.read_status()


@pytest.mark.parametrize("calendar", [{"days": [1]}, {"date": "2026-11-17"}])
def test_lock_window_uses_start_day(calendar):
    r = Rule(id="r", place="p", enabled=True, start="22:00", end="07:00", **calendar)
    for value, expected in [("17T21:59", False), ("17T22:00", True), ("18T06:59", True),
                            ("18T07:00", False), ("18T22:00", False)]:
        assert r.active(dt.datetime.fromisoformat("2026-11-" + value)) == expected


def test_auto_lock_lifecycle(tmp_path):
    p, client, clock = make(tmp_path)
    client.state["security"]["locked"] = False
    p.poll_once()
    assert not p.commands(1)
    config = lock_config(client)
    config.rules.append(config.rules[0].model_copy(update={"id": "other"}))
    p.save_auto_lock(config)
    assert p._lock_poll_at(clock()) == clock()
    client.state["location"]["lat"] += .01
    p.poll_once()
    assert not p.commands(1)
    assert p._lock_poll_at(clock()) == clock() + 1800
    clock.sleep(1800)
    client.state["location"]["lat"] -= .01
    client.force_refresh = lambda: fresh(client, clock)
    p.poll_once()
    p.poll_once()
    assert len(p.commands(5)) == 1
    cid = p._q.get_nowait()
    p.run_command(cid)
    assert p.command(cid)["status"] == "confirmed"
    assert client.state["security"]["locked"] is True
    assert p.status()["service"]["nextPollAt"] == dt.datetime.fromtimestamp(
        clock() + 21600, dt.UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    assert p._lock_poll_at(clock() + 7 * 86400) == clock() + 7 * 86400
    client.state["security"]["locked"] = False
    clock.sleep(1200)
    p.poll_once()
    assert p._q.get_nowait() != cid
    assert p._lock_poll_at(clock()) == clock() + 1800
    with pytest.raises(BadRequest):
        p.submit("auto_lock", {})


@pytest.mark.parametrize("case", ["driving", "unknown", "door", "boot", "stale", "away", "changed",
                                  "holiday", "disabled", "quota", "expired", "manual", "ended"])
def test_auto_lock_fails_closed(tmp_path, case):
    p, client, clock = make(tmp_path)
    p.poll_once()
    config = lock_config(client)
    if case == "ended":
        config.rules[0].end = "12:01"
    p.save_auto_lock(config)
    client.state["security"]["locked"] = False
    client.state["location"]["updatedAt"] = None
    p.poll_once()
    cid = p._q.get_nowait()
    if case == "quota":
        p.save_settings({"dailyCallBudget": 12})
        p.store.add_calls(p._today(), 12)
    if case == "expired":
        clock.sleep(120)
    if case == "manual":
        p.submit("unlock", {})

    def refresh():
        assert case not in ("quota", "manual", "expired")
        snap = fresh(client, clock)
        if case == "driving":
            snap["security"]["drivingReady"] = True
        if case == "unknown":
            snap["security"].pop("drivingReady")
        if case == "door":
            snap["security"]["doorsOpen"][2] = True
        if case == "boot":
            snap["security"]["trunkOpen"] = True
        if case == "stale":
            snap["location"]["updatedAt"] = "2026-11-17T11:30:00Z"
        if case == "away":
            snap["location"]["lat"] += .02
        if case == "changed":
            snap["vehicle"]["id"] = "different"
        if case == "holiday":
            p.save_settings({"holiday": {"manual": True}})
        if case == "disabled":
            config.revision = 1
            config.rules[0].enabled = False
            p.save_auto_lock(config)
        if case == "ended":
            clock.sleep(60)
        return snap

    client.force_refresh = refresh
    client.send = lambda *_: pytest.fail("Unsafe lock")
    p.run_command(cid)
    assert p.command(cid)["status"] == "skipped"
    assert p.command(cid)["message"]


def test_frequent_places_merge_drift_and_count_returns(tmp_path):
    p, client, clock = make(tmp_path)
    assert p.suggested_places() == []
    loc = client.state["location"]
    for index, delta in enumerate([0, .0001, .0002, .02, .02, 0, .01, .0003]):
        p.store.add_location(clock() - index, {**loc, "lat": loc["lat"] + delta})
    suggestions = p.suggested_places()
    assert len(suggestions) == 1 and suggestions[0]["visits"] == 3
    p.poll_once()
    p.save_auto_lock(lock_config(client))
    assert p.suggested_places() == []


@pytest.mark.parametrize("offset,expected", [(0, "confirmed"), (.01, "skipped"), (None, "skipped")])
def test_auto_lock_checks_gps_separately_when_only_location_is_stale(tmp_path, offset, expected):
    p, client, clock = make(tmp_path)
    p.poll_once()
    p.save_auto_lock(lock_config(client))
    client.state["security"]["locked"] = False
    location = fresh(client, clock)["location"]
    client.state["location"]["updatedAt"] = None
    client.force_refresh = lambda: pytest.fail("Already have current car data")
    client.refresh_position = lambda vid: None if offset is None else {**location, "lat": location["lat"] + offset}
    p.poll_once()
    cid = p._q.get_nowait()
    p.run_command(cid)
    assert p.command(cid)["status"] == expected
    assert client.state["security"]["locked"] == (expected == "confirmed")


def test_position_verification_uses_utc_fix_and_bound_vehicle(tmp_path):
    from hyundai_kia_connect_api.GspaApiEU import GspaApiEU
    from unittest.mock import Mock

    api = Mock(spec=GspaApiEU)
    api._gspa_get.return_value = {"time": "20260701120000.000"}
    api._get_location_stored_status.return_value = {"time": "20260701110000.000", "coord": {"lat": 52, "lon": 1}}
    client = HyundaiClient(Settings(data_dir=tmp_path))
    client._ensure = lambda: None
    client._vm = SimpleNamespace(api=api, token=None, get_vehicle=lambda _: SimpleNamespace(id="x"))
    assert client.refresh_position("y") is None
    assert client.refresh_position("x") == {"lat": 52, "lon": 1, "updatedAt": "2026-07-01T11:00:00Z"}
    api._gspa_get.assert_called_once()


def test_auto_lock_avoids_repeat_wakes_for_unchanged_reports(tmp_path):
    p, client, clock = make(tmp_path)
    p.poll_once()
    p.save_auto_lock(lock_config(client))
    client.state["security"]["locked"] = False
    client.state["location"]["updatedAt"] = None
    client.force_refresh = client.read_status
    p.poll_once()
    p.run_command(p._q.get_nowait())
    assert p.commands(1)[0]["status"] == "skipped"
    clock.sleep(1800)
    p.poll_once()
    assert p._q.empty()
    client.force_refresh = lambda: pytest.fail("Fresh reports need no extra wake")
    fresh(client, clock)
    p.poll_once()
    p.run_command(p._q.get_nowait())
    assert p.commands(1)[0]["status"] == "confirmed"


def test_poll_interval_follows_setting(tmp_path):
    p, client, clock = make(tmp_path)
    assert p._poll_interval_s() == 21600
    p.store.cache_put("settings", {"pollMinutes": 90, "chargingPollMinutes": 60})
    assert p.settings()["pluggedIdlePollMinutes"] == 90
    assert p.save_settings({"pollMinutes": 30})["pluggedIdlePollMinutes"] == 90
    p.poll_once()
    assert p._next_poll == clock.t + 1800
    p.save_settings({"pollMinutes": 360})
    assert p._next_poll == clock.t + 21600

    clock.t = p._next_poll
    client.state["charging"]["charging"] = True
    p.poll_once()
    assert p._next_poll == clock.t + 3600
    p.save_settings({"pollMinutes": 495})
    assert p._next_poll == clock.t + 3600
    p.save_settings({"chargingPollMinutes": 75})
    assert p._next_poll == clock.t + 4500

    p.save_settings({"pluggedIdlePollMinutes": 45})
    assert p._next_poll == clock.t + 4500
    clock.t += 600
    client.state["charging"].update(charging=False, pluggedIn=True)
    p.run_command(p.submit("refresh", None))
    assert p._next_poll == clock.t + 2700
    p.save_settings({"pluggedIdlePollMinutes": 15})
    assert p._next_poll == clock.t + 900

    for charging, plugged, minutes in ((True, True, 75), (False, True, 15), (None, True, 495),
                                       (False, None, 495), (False, False, 495)):
        client.state["charging"].update(charging=charging, pluggedIn=plugged)
        clock.t = p._next_poll
        p.poll_once()
        assert p._next_poll == clock.t + minutes * 60


def test_holiday_skips_scheduled_reads_and_keeps_last_report_across_restart(tmp_path):
    p, vehicle, clock = make(tmp_path)
    start, end = "2026-11-17T13:00:00Z", "2026-11-17T14:00:00Z"
    p.save_settings({"holiday": {"startAt": start, "endAt": end}})
    p.poll_once()
    last_report = p.status()["fetchedAt"]
    assert p.status()["service"]["holiday"]["active"] is False

    clock.t += 3600
    read_status = vehicle.read_status
    vehicle.read_status = lambda: pytest.fail("Holiday mode must skip the vehicle poll")
    restarted = Portal(p.s, vehicle, Store(tmp_path / "t.db"), clock=clock, sleep=clock.sleep)
    restarted.poll_once()
    status = restarted.status()
    assert status["service"]["holiday"]["active"] is True
    assert status["service"]["nextPollAt"] == end
    assert status["fetchedAt"] == last_report
    assert [r["t"] for r in restarted.location_history(1, 0)["points"]] == [last_report]
    with pytest.raises(BadRequest, match="Holiday mode pauses trip updates"):
        restarted.trips_month("202611")

    vehicle.read_status = read_status
    clock.t += 3600
    restarted.poll_once()
    assert restarted.status()["service"]["holiday"]["active"] is False
    assert restarted.status()["fetchedAt"] == end


def test_manual_holiday_without_saved_status_allows_an_explicit_refresh(tmp_path):
    p, vehicle, _ = make(tmp_path)
    p.save_settings({"holiday": {"manual": True}})
    read_status = vehicle.read_status
    vehicle.read_status = lambda: pytest.fail("Opening the dashboard must not poll during Holiday mode")
    assert p.status()["fetchedAt"] is None
    assert p.status()["service"]["nextPollAt"] is None

    vehicle.read_status = read_status
    cid = p.submit("refresh", None)
    p.run_command(cid)
    assert p.command(cid)["status"] == "confirmed"
    assert p.status()["service"]["holiday"]["active"] is True
    assert len(p.location_history(1, 0)["points"]) == 1
    assert p.save_settings({"holiday": {"manual": False}})["holiday"]["active"] is False
    assert p._next_poll == 0


def test_command_failure_is_friendly_and_logged(tmp_path):
    p, client, _ = make(tmp_path)
    client.fail_next = "GSPA hourly request limit 429-003"
    cid = p.submit("lock", None)
    p.run_command(cid)
    cmd = p.command(cid)
    assert cmd["status"] == "failed" and "limit" in cmd["message"]
    assert p.commands(10)[0]["id"] == cid


def test_restart_fails_unfinished_commands(tmp_path):
    p, _, _ = make(tmp_path)
    cid = p.submit("lock", None)
    p2 = Portal(p.s, FakeClient(), Store(tmp_path / "t.db"))
    assert p2.command(cid)["status"] == "failed"


def test_refresh_rate_limited(tmp_path):
    p, _, clock = make(tmp_path)
    p.run_command(p.submit("refresh", None))
    with pytest.raises(RateLimited):
        p.submit("refresh", None)
    clock.t += 601
    p.submit("refresh", None)


def test_soft_limit_pauses_polling(tmp_path):
    p, client, clock = make(tmp_path, soft_limit_per_day=5)
    assert p.settings()["dailyCallBudget"] == 5
    read = client.read_status
    p.store.add_calls(p._today(), 5)
    client.read_status = lambda: pytest.fail("should not poll")  # type: ignore[assignment]
    p.poll_once()
    service = p.status()["service"]
    assert service["lastError"] is None
    assert service["quota"] == {"usedToday": 5, "softLimitToday": 5, "exhausted": True,
                                "resetAt": "2026-11-18T00:00:00Z"}
    assert service["nextPollAt"] == service["quota"]["resetAt"]
    p.save_settings({"dailyCallBudget": 200})
    assert p._wake.is_set() and p._next_poll <= clock.t
    client.read_status = read
    p.poll_once()
    assert p.status()["fetchedAt"] and not p.status()["service"]["quota"]["exhausted"]
    p.save_settings({"dailyCallBudget": 4})
    assert p.status()["service"]["quota"]["exhausted"]
    assert p.status()["service"]["quota"]["usedToday"] == 5
    clock.sleep(12 * 3600)
    assert p.status()["service"]["quota"]["usedToday"] == 0
    assert not p.status()["service"]["quota"]["exhausted"]
    restarted, _, _ = make(tmp_path, soft_limit_per_day=5)
    assert restarted.settings()["dailyCallBudget"] == 4


def test_status_raises_login_blocked(tmp_path):
    p, client, _ = make(tmp_path)

    def broken():
        raise LoginBlocked("Hyundai rejected the username or password.")

    client.read_status = broken  # type: ignore[assignment]
    client.login_ok = False
    with pytest.raises(LoginBlocked):
        p.status()


def test_energy_estimate_ignores_charging(tmp_path):
    p, _, clock = make(tmp_path, capacity_kwh=80)
    t0 = clock.t
    for dt_s, soc, charging in [(0, 90, False), (3600, 85, False), (7200, 95, True), (10800, 92, False)]:
        p.store.add_reading(t0 + dt_s, soc, charging, None)
    clock.t = t0 + 10800
    day = p.energy(1)["days"][0]
    assert day["usedKwh"] == round(8 / 100 * 80, 1)   # 5% + 3% drops, not the charging rise
    assert day["chargedKwh"] == 8.0
    p.store.add_reading(clock.t + 60, 93, False, None)  # parked rise
    p.store.add_reading(clock.t + 10 * 3600, 80, False, None)  # long gap
    clock.t += 10 * 3600
    assert p.energy(2)["days"] == [day]


@pytest.mark.parametrize("middle_soc,charging,gap,average,source,kwh", [
    (85, 0, 3600, None, "battery", 8),
    (85, 1, 3600, None, None, None),
    (85, 1, 3600, 4, "average", 5),
    (85, 0, 36000, None, None, None),
    (95, 0, 3600, None, None, None),
])
def test_trip_spanning_checks(middle_soc, charging, gap, average, source, kwh):
    readings = [{"ts": 0, "soc": 90, "charging": 0},
                {"ts": 600, "soc": middle_soc, "charging": charging},
                {"ts": gap, "soc": 80, "charging": 0}]
    trip = {"start": 50, "end": 1200, "distance": 20}
    estimate_trips([trip], readings, 80, average)
    assert (trip["energySource"], trip["usedKwh"]) == (source, kwh)


def test_aux12v_history(tmp_path):
    p, client, clock = make(tmp_path)
    start = clock.t
    for hours, v in [(0, 91), (6, 91), (12, 91), (18, 88), (24, 88), (90, 88), (91, 81)]:
        clock.t = start + hours * 3600
        client.state["battery"]["aux12v"] = v
        p.poll_once()
    clock.t += 3600
    p.run_command(p.submit("lock", None))
    h = p.aux12v_history(7)
    assert (dt.datetime.fromisoformat(h["to"]) - dt.datetime.fromisoformat(h["from"])).days == 7
    samples = [(round((dt.datetime.fromisoformat(x["t"]).timestamp() - start) / 3600, 2),
                x["v"], x.get("gapBefore", False)) for x in h["points"]]
    assert samples[:5] == [
        (0, 91, False), (18, 88, False), (24, 88, False), (90, 88, True), (91, 81, False),
    ]
    assert samples[-1][1:] == (81, False)
    assert [c["action"] for c in h["commands"]] == ["lock"]


def test_store_migrates_old_readings_table(tmp_path):
    import sqlite3
    db = sqlite3.connect(tmp_path / "old.db")
    db.execute("CREATE TABLE readings (ts REAL PRIMARY KEY, soc INTEGER, charging INTEGER, odometer REAL)")
    db.execute("INSERT INTO readings VALUES (1, 90, 0, 100)")
    db.commit(); db.close()
    s = Store(tmp_path / "old.db")
    s.add_reading(2, 89, False, 101, 85, plugged_in=False)
    assert [r["aux12v"] for r in s.readings_since(0)] == [None, 85.0]
    assert [r["plugged_in"] for r in s.readings_since(0)] == [None, 0]
    s.recover_plug_state(2, True)
    assert [r["plugged_in"] for r in s.readings_since(0)] == [None, 0]


def test_soc_history_reads_saved_samples_without_polling(tmp_path):
    clock = Clock()
    store = Store(tmp_path / "portal.db")
    for seconds_ago, soc, charging, plugged in [
        (7 * 86400 + 1, 30, False, True),
        (2 * 86400, 45, None, None),
        (7200, 55, True, True),
        (3600, None, True, None),
        (1800, 65, False, False),
        (900, 65, False, None),
    ]:
        store.add_reading(clock.t - seconds_ago, soc, charging, None, aux12v=90, plugged_in=plugged)
    store.cache_put("latest_vehicle_status", {"fetchedAt": clock.t - 900,
                    "snapshot": {"charging": {"charging": False, "pluggedIn": True}}})

    client = FakeClient()
    app = create_app(demo_settings(tmp_path), client=client)
    app.state.portal.clock = clock
    api = signed_in(app)
    for days, expected in [
        (1, [(55, True, True), (None, True, None), (65, False, False), (65, False, True)]),
        (7, [(45, None, None), (55, True, True), (None, True, None), (65, False, False), (65, False, True)]),
    ]:
        response = api.get("/api/history/soc", params={"days": days})
        assert response.status_code == 200
        data = response.json()
        assert (dt.datetime.fromisoformat(data["to"]) - dt.datetime.fromisoformat(data["from"])).days == days
        assert [(p["soc"], p["charging"], p["pluggedIn"]) for p in data["points"]] == expected
    assert client.calls == 0
    client.state["charging"].update(charging=False, pluggedIn=True)
    app.state.portal.poll_once()
    latest = api.get("/api/history/soc").json()["points"][-1]
    assert latest["pluggedIn"] is True and latest["charging"] is False
    clock.t += 60
    client.state["charging"].update(pluggedIn=None, portOpen=True, powerKw=0)
    app.state.portal.poll_once()
    assert api.get("/api/history/soc").json()["points"][-1]["pluggedIn"] is None


def test_rolling_responses_filter_selected_vehicle_and_expire(tmp_path):
    import json
    import sqlite3

    clock = Clock()
    history = ResponseHistory(tmp_path, clock)
    raw = {"serviceNo": 999999, "lastUpdateTime": "2026-11-17T12:00:00Z",
           "state": {"Vehicle": {"Green": {"ChargingInformation": {"ConnectorFastening": {"State": 1}},
                                           "newMeasurement": 42, "access_token": "999999",
                                           "VehicleId": 999999, "message": "private note"},
                                 "Location": {"lat": 999999}, "Camera": {"photo": "private"}}}}
    calls = []

    def status(token, vehicle):
        calls.append(vehicle.id)
        if len(calls) == 3:
            raise RuntimeError("private upstream error")
        return raw

    api = SimpleNamespace(get_stored_status=status)
    history.observe_status(api, lambda: "selected")
    for vid in ["other", "selected"]:
        assert api.get_stored_status(None, SimpleNamespace(id=vid)) is raw
    clock.t += 60
    with pytest.raises(RuntimeError):
        api.get_stored_status(None, SimpleNamespace(id="selected"))
    assert calls == ["other", "selected", "selected"]
    history.record("trips-day", {"retCode": "S", "resMsg": {"dayTripList": [
        {"serviceTID": 999999, "tripDist": 14.5, "longitude": 999999, "tripStartTime": "1037"}]}})
    exported = history.export()
    assert b"999999" not in exported and b"private" not in exported
    first, failed, last = json.loads(exported)["samples"]
    green = first["response"]["state"]["Vehicle"]["Green"]
    assert green["ChargingInformation"]["ConnectorFastening"]["State"] == 1
    assert green["newMeasurement"] == 42 and raw["state"]["Vehicle"]["Green"]["message"] == "private note"
    assert failed["failed"] and failed["response"] is None
    assert last["response"]["resMsg"]["dayTripList"] == [{"tripDist": 14.5, "tripStartTime": "1037"}]
    clock.t += 86400 - 60
    reopened = ResponseHistory(tmp_path, clock)
    assert json.loads(reopened.export())["samples"] == [failed, last]
    clock.t += 60
    reopened.prune()
    with sqlite3.connect(reopened.path) as db:
        assert db.execute("SELECT count(*) FROM responses").fetchone()[0] == 0


def test_diagnostic_size_limit_and_storage_failure_leave_live_status_usable(tmp_path, monkeypatch):
    import json
    from portal import diagnostics

    history = ResponseHistory(tmp_path, Clock())
    history.record("status", None, failed=True)
    first = json.loads(history.export())["samples"][0]
    monkeypatch.setattr(diagnostics, "MAX_BYTES", len(json.dumps(first)))
    history.record("status", None, failed=True)
    assert json.loads(history.export())["samples"] == [first]

    history.path = tmp_path  # a directory cannot be opened as a database
    api = SimpleNamespace(get_stored_status=lambda token, vehicle: {"state": {"Green": {}}})
    history.observe_status(api, lambda: "selected")
    assert api.get_stored_status(None, SimpleNamespace(id="selected")) == {"state": {"Green": {}}}


def test_location_history_recovers_cached_report_and_keeps_repeated_fixes(tmp_path):
    clock = Clock()
    settings = demo_settings(tmp_path)
    store = Store(tmp_path / "portal.db")
    vehicle = FakeClient()
    fix = {**vehicle.state["location"], "updatedAt": "2026-11-16T09:00:00Z"}
    store.cache_put("latest_vehicle_status", {"snapshot": {"location": fix}, "fetchedAt": clock.t - 86400})
    portal = Portal(settings, vehicle, store, clock=clock)
    vehicle.state["location"] = fix
    vehicle.state["battery"] = {}
    portal.poll_once()
    for location in [None, {"lat": 20}, {"lat": 91, "lon": 0}, {"lat": 0, "lon": 0},
                     {"lat": 10, "lon": "invalid"}, {"lat": 20, "lon": -181}]:
        clock.t += 1
        vehicle.state["location"] = location
        portal.poll_once()
    clock.t += 60
    vehicle.state["location"] = {"lat": 51.5, "lon": 0}
    portal.poll_once()
    vehicle.read_status = lambda: pytest.fail("Viewing history must not poll Hyundai")
    app = create_app(settings, client=vehicle)
    app.state.portal.clock = clock
    api = signed_in(app)
    path = "/api/history/location"
    result = api.get(path)
    assert result.headers["Cache-Control"] == "private, no-store"
    points = result.json()["points"]
    assert points == [
        {"lat": 51.5, "lon": 0.0, "updatedAt": None, "t": "2026-11-17T12:01:06Z"},
        {**fix, "t": "2026-11-17T12:00:00Z"},
        {**fix, "t": "2026-11-16T12:00:00Z"},
    ]
    assert api.get(path + "?days=1").json()["points"] == points[:2]
    assert api.get(path + "?days=1&offset=1").json()["points"] == points[2:]
    for invalid in ("days=0", "days=91", "offset=-1"):
        assert api.get(path + "?" + invalid).status_code == 422


def test_trips_month_and_day(tmp_path):
    p, client, _ = make(tmp_path)
    month = p.trips_month("202611")
    assert month["days"] and month["days"][0]["date"] > month["days"][-1]["date"]
    day = p.trips_day(month["days"][0]["date"])
    t = day["trips"][0]
    assert t["start"].endswith("Z") and t["hardBraking"] is not None
    assert t["efficiency"] is None and t["usedKwh"] is None
    calls = []
    client.trip_detail = lambda d, trip: calls.append(1) or {}  # detail is cached forever
    p.trips_day(month["days"][0]["date"])
    assert calls == []
    with pytest.raises(BadRequest):
        p.trips_month("2026-11")


def test_trip_estimates_share_one_drop_and_use_cached_average(tmp_path):
    p, vehicle, clock = make(tmp_path)
    clock.t += 2 * 3600
    p.store.add_reading(clock.t - 4 * 3600, 99.5, False, 1000)
    p.store.add_reading(clock.t, 80.5, False, 1060.0)
    raw = vehicle.trips_day("20261118")  # three trips
    entry = raw["dayTripList"][0]
    entry["tripDist"] = 60.0
    for row, (start, end, distance) in zip(entry["tripList"], [
        ("110000", "111000", 5), ("112000", "112100", 0), ("113000", "123000", 55),
    ]):
        row.update(tripStartTime="20261117" + start, tripEndTime="20261117" + end, tripDist=distance)
    p.store.cache_put("trips_day:20261117", raw)
    p.store.cache_put("trips_month:202611", {"tripDist": 60.0})
    p.save_settings({"holiday": {"manual": True}})
    day = p.trips_day("2026-11-17")
    small, stopped, main = day["trips"]
    assert stopped["usedKwh"] is None
    assert main["energySource"] == small["energySource"] == "shared"
    assert main["usedKwh"] + small["usedKwh"] == pytest.approx(15.96)
    assert main["efficiency"] == pytest.approx(60.0 / 15.96)
    assert day["summary"]["usedKwh"] == pytest.approx(15.96)
    assert p.trips_month("202611")["summary"]["usedKwh"] == pytest.approx(15.96)
    p.store.cache_put("trips_month:202610", {"tripDist": 30.0})
    earlier = p.trips_month("202610")["summary"]
    assert earlier["usesAverage"] and earlier["usedKwh"] == pytest.approx(7.98)
    assert vehicle.calls == 0


def test_api_auth_and_flow(tmp_path):
    s = demo_settings(tmp_path)
    app = create_app(s)
    c = TestClient(app)
    assert c.get("/api/status").status_code == 401
    assert c.get("/api/history/soc").status_code == 401
    assert c.post("/api/backup", headers={"X-Portal-Backup": "1"}).status_code == 401
    assert c.post("/api/diagnostics", headers={"X-Portal-Diagnostics": "1"}).status_code == 401
    assert c.get("/api/history/location").status_code == 401
    assert c.get("/api/auto-lock").status_code == 401
    assert c.put("/api/settings/paint", json={}).status_code == 401
    assert c.get("/api/auto-lock/suggestions").status_code == 401
    assert c.put("/api/auto-lock", json={}).status_code == 401
    assert c.post("/api/login", json={"passcode": "nope"}).status_code == 401
    assert c.post("/api/login", json={"passcode": TEST_PASSWORD}).status_code == 204
    assert c.get("/api/session").json() == {"authenticated": True, "passcodeRequired": True}
    st = c.get("/api/status").json()
    assert st["battery"]["soc"] == 93 and st["service"]["loginOk"] is True
    assert c.post("/api/diagnostics").status_code == 400
    exported = c.post("/api/diagnostics", headers={"X-Portal-Diagnostics": "1"})
    assert exported.status_code == 200 and exported.json() == {"windowHours": 24, "samples": []}
    assert "no-store" in exported.headers["cache-control"]
    assert 'attachment;' in exported.headers["content-disposition"]
    url = "/api/settings/paint"
    car = st["vehicle"]
    paint = {"vehicleId": car["id"], "paintCode": "XGE"}
    assert c.put(url, json={**paint, "vehicleId": "another"}).status_code == 400
    assert c.put(url, json={**paint, "paintCode": "../"}).status_code == 400
    assert c.put(url, json=paint).status_code == 200
    assert c.get("/api/status").json()["vehicle"]["appearance"]["imageUrl"].endswith("/F_XGE_A.png")
    assert c.put(url, json={**paint, "paintCode": None}).json() == car
    data = lock_config(app.state.portal.client).model_dump()
    assert c.get("/api/auto-lock").json()["rules"] == []
    assert c.put("/api/auto-lock", json={**data, "places": []}).status_code == 422
    assert c.put("/api/auto-lock", json=data).json()["revision"] == 1
    assert c.put("/api/auto-lock", json=data).status_code == 400
    assert c.get("/api/auto-lock").json()["rules"] == data["rules"]
    r = c.post("/api/commands", json={"action": "set_charge_limits", "params": {"ac": 85, "dc": 80}})
    assert r.status_code == 400 and "error" in r.json()
    r = c.post("/api/commands", json={"action": "lock"})
    assert r.status_code == 202
    assert c.get(f"/api/commands/{r.json()['commandId']}").json()["status"] == "queued"
    assert c.get("/api/trips", params={"month": "202611"}).status_code == 200
    assert c.get("/api/energy").json()["estimated"] is True
    assert c.get("/api/update-safe").json()["safe"] is False
    assert c.post("/api/logout").status_code == 204
    assert c.get("/api/update-safe").status_code == 401
    assert c.post("/api/commands", json={"action": "lock"}).status_code == 401


def test_api_settings(tmp_path):
    c = signed_in(create_app(demo_settings(tmp_path), client=FakeClient()))
    assert c.get("/api/settings").json()["units"]["distance"] == "mi"
    r = c.put("/api/settings", json={"units": {"distance": "km", "temperature": "F"}})
    assert r.json()["units"] == {"distance": "km", "temperature": "F", "efficiency": "distPerKwh", "clock": "24h"}
    assert c.put("/api/settings", json={"units": {"distance": "furlongs"}}).status_code == 400
    assert c.get("/api/settings").json()["units"]["temperature"] == "F"
    defaults = c.get("/api/settings").json()
    assert defaults["ratePence"] is None and defaults["capacityKwh"] == 84
    for invalid in (-1, 1001, "9.5", True):
        assert c.put("/api/settings", json={"ratePence": invalid}).status_code == 400
    for rate in (0, None, 9.5):
        assert c.put("/api/settings", json={"ratePence": rate}).json()["ratePence"] == rate
    assert (defaults["pollMinutes"], defaults["chargingPollMinutes"], defaults["pluggedIdlePollMinutes"]) == (360, 60, 360)
    assert defaults["pollIntervalBounds"] == {"min": 15, "max": 1440}
    assert defaults["dailyCallBudget"] == 150 and defaults["callsPerCheck"] == 4
    for invalid in (None, 0, -1, True, 1.5, "200", 2**53):
        assert c.put("/api/settings", json={"dailyCallBudget": invalid}).status_code == 400
    assert c.put("/api/settings", json={"dailyCallBudget": 200}).json()["dailyCallBudget"] == 200
    assert c.put("/api/settings", json={"pollMinutes": 15}).json()["pollMinutes"] == 15
    settings = c.put("/api/settings", json={"chargingPollMinutes": 120}).json()
    assert (settings["pollMinutes"], settings["chargingPollMinutes"]) == (15, 120)
    assert c.put("/api/settings", json={"pollMinutes": 1440}).json()["pollMinutes"] == 1440
    assert c.put("/api/settings", json={"chargingPollMinutes": 75}).json()["chargingPollMinutes"] == 75
    assert c.put("/api/settings", json={"pluggedIdlePollMinutes": 35}).json()["pluggedIdlePollMinutes"] == 35
    for key in ("pollMinutes", "chargingPollMinutes", "pluggedIdlePollMinutes"):
        for value in (14, 1441, 60.5, "60", True):
            assert c.put("/api/settings", json={key: value}).status_code == 400
    saved = c.get("/api/settings").json()
    assert saved["ratePence"] == 9.5
    assert saved["dailyCallBudget"] == 200
    assert (saved["pollMinutes"], saved["chargingPollMinutes"], saved["pluggedIdlePollMinutes"]) == (1440, 75, 35)
    assert c.get("/api/settings").json()["units"]["temperature"] == "F"  # untouched by a poll-only save
    assert c.put("/api/settings", json={"holiday": {"startAt": "2026-11-24T10:00:00"}}).status_code == 400
    assert c.put("/api/settings", json={"holiday": {"manual": "yes"}}).status_code == 400


def test_surround_view_queues_and_archives_captures(tmp_path):
    app = create_app(demo_settings(tmp_path), client=FakeClient())
    c = TestClient(app)
    path = "/api/surround-view"
    gallery = path + "/gallery"
    assert c.get(path).status_code == 401
    assert c.get(gallery).status_code == c.delete(gallery + "/old").status_code == 401
    assert c.post("/api/login", json={"passcode": TEST_PASSWORD}).status_code == 204
    assert c.get(path).json() == {"capture": None}
    assert c.post("/api/commands", json={"action": "surround_capture"}).status_code == 400
    r = c.post("/api/commands", json={"action": "surround_capture", "params": {"acknowledgedWarning": True}})
    assert r.status_code == 202
    cid = r.json()["commandId"]
    assert c.post("/api/commands", json={"action": "surround_load"}).status_code == 429
    assert c.get("/api/update-safe").json()["safe"] is False
    app.state.portal.run_command(cid)
    assert c.get(f"/api/commands/{cid}").json()["status"] == "confirmed"
    snapshot = c.get(path)
    photo = snapshot.json()["capture"]
    assert snapshot.headers["Cache-Control"] == "private, no-store"
    assert photo["id"] == cid
    assert set(photo["views"]) == {"top", "front", "rear", "left", "right"}
    assert base64.b64decode(photo["views"]["top"]).startswith(b"\xff\xd8")
    assert set(photo) == {"id", "capturedAt", "views"}
    client = app.state.portal.client
    same = client.surround_view(capture=False)
    client.surround_view = lambda **kwargs: same
    retry = c.post("/api/commands", json={"action": "surround_load"}).json()["commandId"]
    app.state.portal.run_command(retry)
    app.state.portal.run_command(app.state.portal.submit("surround_load", None))
    assert c.get(path).json()["capture"]["id"] == retry
    page = c.get(gallery, params={"limit": 1})
    assert page.headers["cache-control"] == "private, no-store"
    assert page.json()["total"] == 2 and page.json()["keep"] == 0
    latest, = page.json()["items"]
    assert latest["id"] == retry and "views" not in latest
    assert base64.b64decode(latest["preview"]).startswith(b"\xff\xd8")
    assert c.get(gallery + "?offset=1").json()["items"][0]["id"] == cid
    detail = c.get(f"{gallery}/{cid}")
    assert detail.headers["cache-control"] == "private, no-store"
    assert detail.json()["capture"] == photo
    assert c.delete(f"{gallery}/{retry}").status_code == 204
    assert c.get(path).json()["capture"] == photo
    assert c.get(f"{gallery}/{retry}").status_code == 404
    assert c.delete(f"{gallery}/{cid}").status_code == 204
    assert c.get(path).json()["capture"] is None
    assert c.get(gallery).json()["items"] == []

    for i in range(11):
        app.state.portal.store.save_capture({**photo, "id": str(i)})
    retention = path + "/retention"
    assert c.put(retention, json={"keep": -1}).status_code == 400
    assert c.put(retention, json={"keep": 10}).status_code == 204
    assert c.get(gallery + "/0").status_code == 404
    app.state.portal.store.save_capture(photo)
    assert c.get(gallery + "/1").status_code == 404
    assert c.get(gallery).json()["total"] == 10
    assert c.put(retention, json={"keep": 0}).status_code == 204
    app.state.portal.store.save_capture({**photo, "id": "extra"})
    assert c.get(gallery).json()["total"] == 11


def test_gallery_imports_latest_once_and_preserves_undated_capture(tmp_path):
    path = tmp_path / "portal.db"
    legacy = Store(path)
    photo = encode_capture(FakeClient().surround_view(capture=True), "old")
    photo.update(capturedAt=None, cameraFov={"front": 160})
    legacy.cache_put("surround_view", photo)
    assert Store(path).capture("old") == photo
    store = Store(path)
    assert store.gallery(0, 6)["total"] == 1
    assert store.delete_capture("old")
    assert Store(path).gallery(0, 6)["total"] == 0


@pytest.mark.parametrize("upstream_message,expected", [
    ("GSPA error: HTTP 500 500-000 private payload", "Hyundai’s saved-image service returned 500 / 500-000."),
    ("No SVM media available for this vehicle", "Hyundai has no saved capture available for this car."),
    ("SVM media detail: missing scsDetail", "Hyundai returned an incomplete saved capture."),
])
def test_surround_saved_capture_reports_safe_error(tmp_path, monkeypatch, upstream_message, expected):
    from hyundai_kia_connect_api.exceptions import APIError

    def saved_capture(_vehicle_id):
        raise APIError(upstream_message)

    client = HyundaiClient(Settings(data_dir=tmp_path))
    monkeypatch.setattr(client, "_ensure", lambda: None)
    client._vid = "vehicle"
    client._vm = SimpleNamespace(get_svm_details=saved_capture)
    with pytest.raises(SurroundError) as error:
        client.surround_view(capture=False)
    assert str(error.value) == expected


@pytest.mark.parametrize("returns_image", [True, False])
def test_eu_surround_capture_polls_message_id_without_resending(monkeypatch, returns_image):
    sample = FakeClient().surround_view(capture=True)
    calls = []
    account = []
    fake_api = SimpleNamespace(CCSP_API_URL="https://test.invalid",
                              _validate_ccs_token=lambda token: None,
                              _get_authenticated_headers=lambda token, proto: {"test": "signed"})
    vehicle = SimpleNamespace(id="vehicle", ccu_ccs2_protocol_support=2)

    def respond(method, url, *, params, headers, **kwargs):
        calls.append(method)
        assert url.endswith("/gspa/v1/svm/vehicles/vehicle/image")
        assert headers == {"test": "signed"}
        if method == "POST":
            assert params is None
            status, meta, data = 202, {"retCode": "S", "msgId": "capture-id"}, {}
        else:
            assert params == {"msgId": "capture-id"}
            if returns_image and len(calls) > 2:
                status, meta, data = 200, {"retCode": "S"}, {
                    "scsDetail": {"gpsDetail": {"time": "20260101120000"}},
                    "svmImage": base64.b64encode(sample.image_bytes).decode(),
                    "imageSize": list(sample.image_sizes),
                    "validAngleofView": [v for i, fov in enumerate((76, 78, 87, 81))
                                         for v in (i, fov, 60, 0, 0, 0, 0)],
                }
            else:
                status, meta, data = 404, {"resCode": "404-003"}, {}
        return SimpleNamespace(status_code=status, json=lambda: {"metaInfo": meta, "data": data})

    monkeypatch.setattr("portal.surround.requests.request", respond)
    clock = Clock()
    capture = lambda: request_eu_capture(fake_api, object(), vehicle, lambda: account.append(1),
                                         clock=clock, sleep=clock.sleep)
    if returns_image:
        result = capture()
        assert result.image_bytes == sample.image_bytes
        assert result.captured_at == dt.datetime(2026, 1, 1, 12, 0, 0, tzinfo=dt.UTC)
        assert encode_capture(result, "capture-id")["cameraFov"] == {
            "front": 76, "rear": 78, "left": 87, "right": 81,
        }
        assert calls == ["POST", "GET", "GET"]
    else:
        with pytest.raises(CaptureTimeout):
            capture()
        assert calls[0] == "POST" and calls[1:] == ["GET"] * 17
    assert len(account) == len(calls)


def test_climate_profiles(tmp_path):
    c = signed_in(create_app(demo_settings(tmp_path), client=FakeClient()))
    body = {"name": "Morning", "params": {"tempC": 22, "durationMin": 15, "steeringHeat": True, "seats": {"driver": 2}}}
    assert c.put("/api/climate/profiles/morning", json=body).json()["params"]["seats"] == {"driver": 2, "passenger": 0, "rearLeft": 0, "rearRight": 0}
    c.put("/api/climate/profiles/defrost", json={"name": "Defrost", "params": {"tempC": 27, "defrost": True}})
    c.put("/api/climate/profiles/morning", json={**body, "name": "Morning commute"})  # edit keeps position
    assert [p["name"] for p in c.get("/api/climate/profiles").json()["items"]] == ["Morning commute", "Defrost"]
    for bad in ({"name": "", "params": {}}, {"name": "Hot", "params": {"tempC": 40}}):
        assert c.put("/api/climate/profiles/x", json=bad).status_code == 400
    assert c.put("/api/climate/profiles/Bad Id", json=body).status_code == 400
    cid = c.post("/api/climate/profiles/morning/start").json()["commandId"]
    cmd = c.get(f"/api/commands/{cid}").json()
    assert cmd["action"] == "climate_start" and cmd["params"]["tempC"] == 22
    assert c.post("/api/climate/profiles/nope/start").status_code == 400
    assert c.delete("/api/climate/profiles/defrost").status_code == 204
    assert c.delete("/api/climate/profiles/defrost").status_code == 404


def test_public_setup_requires_credentials_and_isolates_data(tmp_path, monkeypatch):
    monkeypatch.setenv("PORTAL_DATA", str(tmp_path))
    monkeypatch.delenv("PORTAL_FAKE", raising=False)
    monkeypatch.setenv("PORTAL_PASSCODE", "")
    with pytest.raises(ValueError, match="PORTAL_PASSCODE"):
        create_app()
    monkeypatch.setenv("PORTAL_PASSCODE", TEST_PASSWORD)
    demo = Settings.from_env()
    assert demo.fake
    monkeypatch.setenv("PORTAL_FAKE", "0")
    monkeypatch.setenv("HYUNDAI_USERNAME", "")
    with pytest.raises(ValueError, match="HYUNDAI_USERNAME"):
        create_app()
    monkeypatch.setenv("HYUNDAI_USERNAME", "owner")
    monkeypatch.setenv("HYUNDAI_PASSWORD", secrets.token_hex())
    live = Settings.from_env()
    live.validate()
    assert not live.fake
    monkeypatch.setenv("HYUNDAI_VIN", "another")
    assert len({demo.data_dir, live.data_dir, Settings.from_env().data_dir}) == 3


def test_vehicle_selection_is_stable_across_restart(tmp_path):
    s = Settings(data_dir=tmp_path)
    client = HyundaiClient(s)
    cars = {"one": SimpleNamespace(VIN="A"), "two": SimpleNamespace(VIN="B")}
    with pytest.raises(LoginBlocked, match="HYUNDAI_VIN"):
        client._select_vehicle(cars)
    s.vin = "B"
    assert client._select_vehicle(cars) == "two"
    assert HyundaiClient(s)._select_vehicle(dict(reversed(cars.items()))) == "two"
    s.vin = ""
    with pytest.raises(LoginBlocked, match="changed"):
        HyundaiClient(s)._select_vehicle({"one": cars["one"]})


def test_manual_search_uses_cached_index_without_vehicle_access(tmp_path, monkeypatch):
    hosts = {
        "tocData": {"1": ["Charging", "charging.html", {
            "1_2": ["Electric vehicle functions", "functions.html", ""],
            "1_3": ["Battery conditioning indicator", "indicator.html", ""],
            "1_4": ["Unsafe URL", "//example.org/other.html", ""],
            "1_5": ["Tyres and wheels", "wheels.html", ""],
            "1_6": ["Owner maintenance schedule", "maintenance.html", ""],
        }]},
        "searchData": {
            "1_2": ["Using battery conditioning"],
            "1_3": ["Battery conditioning is active"],
            "1_4": ["Battery conditioning"],
            "1_5": ["Wheel nut torque"],
            "1_6": ["Check the wheel nuts"],
        },
    }
    downloads = []

    def download(name):
        downloads.append(name)
        return hosts[name]

    monkeypatch.setattr("portal.manuals._download_index", download)
    vehicle = FakeClient()
    vehicle.read_status = lambda: pytest.fail("Manual search must not contact the vehicle")
    settings = demo_settings(tmp_path)
    client = signed_in(create_app(settings, client=vehicle))
    assert client.get("/api/manuals/search").json() == {"items": []}
    assert downloads == []
    matches = client.get("/api/manuals/search", params={"q": "Battery-conditioning"}).json()["items"]
    assert [item["url"] for item in matches] == [MANUAL_URL + "indicator.html", MANUAL_URL + "functions.html"]
    assert matches[1]["section"] == "Charging"
    assert downloads == ["tocData", "searchData"]

    offline = signed_in(create_app(settings, client=vehicle))
    assert offline.get("/api/manuals/search", params={"q": "BATTERY conditioning"}).json()["items"] == matches
    assert offline.get("/api/manuals/search", params={"q": "nonexistent"}).json() == {"items": []}
    for query in ("wheel bolt torque", "wheel bolts tightening torque", "lug nut torque"):
        wheels = offline.get("/api/manuals/search", params={"q": query}).json()["items"]
        assert [item["url"] for item in wheels] == [MANUAL_URL + "wheels.html"]
    wheels = offline.get("/api/manuals/search", params={"q": "wheel nuts"}).json()["items"]
    assert [item["url"] for item in wheels] == [MANUAL_URL + "wheels.html", MANUAL_URL + "maintenance.html"]
    assert downloads == ["tocData", "searchData"]


def test_manual_search_reports_unavailable_index(tmp_path, monkeypatch):
    def unavailable(_):
        raise TimeoutError("test unavailable")

    monkeypatch.setattr("portal.manuals._download_index", unavailable)
    client = signed_in(create_app(demo_settings(tmp_path), client=FakeClient()))
    response = client.get("/api/manuals/search", params={"q": "V2L"})
    assert response.status_code == 502
    assert "open Hyundai's manual" in response.json()["error"]

def test_backup_round_trip(tmp_path, monkeypatch):
    from portal.backup import restore

    c = signed_in(create_app(demo_settings(tmp_path)))
    assert c.get("/api/status").status_code == 200
    assert c.put("/api/settings", json={"ratePence": 12.5}).is_success
    frame = encode_capture(FakeClient().surround_view(capture=True), "first")
    c.app.state.portal.store.save_capture(frame)
    c.app.state.portal.store.save_capture({**frame, "id": "second"})
    (tmp_path / "token.json").write_text("excluded-from-snapshot")
    assert c.post("/api/backup").status_code == 400
    headers = {"X-Portal-Backup": "1"}
    response = c.post("/api/backup", headers=headers)
    assert response.status_code == 200
    assert "no-store" in response.headers["cache-control"]
    assert not list(tmp_path.glob(".export-*"))
    path = tmp_path / "saved.sqlite3"
    path.write_bytes(response.content)
    assert b"excluded-from-snapshot" not in path.read_bytes()
    with pytest.raises(ValueError, match="mode"):
        restore(path, tmp_path / "wrong-mode", fake=False)
    restored = tmp_path / "restored"
    result = restore(path, restored, fake=True)
    assert result["soc"] == result["aux12v"] == result["locations"] == 1
    assert result["captures"] == 2
    assert Store(restored / "portal.db").capture("first") == frame
    assert Store(restored / "portal.db").cache_get("settings", None)["ratePence"] == 12.5
    with pytest.raises(FileExistsError):
        restore(path, restored, fake=True)
    assert c.post("/api/commands", json={"action": "lock"}).status_code == 202
    assert c.post("/api/backup", headers=headers).status_code == 409
    assert not list(tmp_path.glob(".export-*"))
