"""Extract only display metadata from the EU account's normal vehicle list."""

from __future__ import annotations

import re
from typing import Any

# Only public, model-level assets. No signed URLs, account paths or query strings.
ASSET = re.compile(
    r"https://vehicle-assets\.hyundai\.com/vehicle_basic/[A-Za-z]{2,4}/[A-Za-z0-9]{2,6}/"
    r"[A-Za-z0-9_-]{1,8}/[A-Za-z0-9_-]{1,10}/20[0-9]{2}/"
    r"[A-Za-z0-9]{1,12}(?:[_-][A-Za-z0-9]{1,8}){0,3}\.(?:png|webp|jpe?g)"
)
PAINT_SLOT = re.compile(r"/[A-Za-z0-9]{1,5}_([A-Za-z0-9]{2,5})_[A-Za-z0-9]{1,5}\.png$")
PAINT = re.compile(r"[A-Z0-9]{2,5}")

# Last-resort illustrations from Hyundai UK's model overview and trim pages.
# These keys never gate the account images or the EU connector.
UK_IMAGES = {
    "IONIQ3": "Hyundai_IONIQ_3_Clearcut-2",
    "IONIQ3ADVANCE": "Hyundai_IONIQ_3_Trim_ENTRY_X5B",
    "IONIQ3PREMIUM": "Hyundai_IONIQ_3_Trim_MID_5UC",
    "IONIQ3ULTIMATE": "Hyundai_IONIQ_3_Trim_TOP_5RG",
    "IONIQ3NLINEEVO": "Hyundai_IONIQ_3_Trim_TOP_N_Line_RDD",
    "IONIQ5": "New_IONIQ_5",
    "IONIQ5N": "NE_N_Clear_Cut",
    "IONIQ5NLINE": "HME_NE_PE_NLine_360_EXT_PE2-Ecotronic+Gray+Pearl_001",
    "IONIQ6": "Hyundai_IONIQ6_Trim_GLS",
    "IONIQ6PREMIUM": "Hyundai_IONIQ6_Trim_GLS",
    "IONIQ6NLINE": "Hyundai_IONIQ6_Trim_GLS_NLINE",
    "IONIQ6NLINEEVO": "Hyundai_IONIQ6_Trim_TOP_NLINE",
    "IONIQ6N": "IONIQ_6_N_Clear_Cut",
    "IONIQ9": "ME_Clear_Cut",
    "IONIQ9PREMIUM": "Hyundai_IONIQ-9_Trim_GLS_reworked",
    "IONIQ9ULTIMATE": "Hyundai_IONIQ-9_Trim_TOP_reworked",
    "IONIQ9CALLIGRAPHY": "Hyundai_IONIQ-9_Trim_CALLIGRAPHY_reworked",
    "IONIQ9CALLIGRAPHYBLACKINK": "Hyundai_IONIQ-9_Trim_TOP_CALLIGRAPHY_BLACK_INK_4x3",
    "INSTER": "INSTER",
    "INSTER01": "Hyundai_INSTER_2024_Trims_L_4x3",
    "INSTER02": "Hyundai_INSTER_2024_Trims_TOP_4x3",
    "INSTERCROSS": "Hyundai_INSTER_Cross_2026_4x3",
    "STARIAELECTRIC": "STARIA_UK",
    "NEXO": "Hyundai_NEXO_MY24_2023",
    "I10": "HME_AC3_BASE_360_EXT_A7G_K7200_110",
    "I20": "i20_Clear_Cut",
    "BAYON": "BAYON_Clear_Cut",
    "KONA": "KONA_Clear_Cut_V2",
    "KONAELECTRIC": "SX2+EV+clear+cut",
    "KONAHYBRID": "KONA_HEV_Clear_Cut_V4",
    "TUCSON": "TUCSON_Clear_Cut_V2",
    "TUCSONHYBRID": "TUCSON_HEV_Clear_Cut",
    "TUCSONPLUGINHYBRID": "TUCSON_PHEV_Clear_Cut",
    "SANTAFEHYBRID": "SANTA_FE_HEV_Clear_Cut",
    "SANTAFEPLUGINHYBRID": "SANTA_FE_PHEV_Clear_Cut",
}


def _text(value: Any) -> str:
    return value.strip()[:80] if isinstance(value, str) else ""


def _dict(value: Any) -> dict:
    return value if isinstance(value, dict) else {}


def _illustration(model: str | None, trim: str | None, powertrain: str | None) -> str | None:
    def key(value):
        return re.sub("[^A-Z0-9]", "", _text(value).upper()).removeprefix("HYUNDAI")

    base, grade = key(model), key(trim)
    fuels = {"EV": "ELECTRIC", "ELEC": "ELECTRIC", "HEV": "HYBRID", "HV": "HYBRID",
             "PHEV": "PLUGINHYBRID"}
    if base.startswith(("IONIQ3", "IONIQ5", "IONIQ6", "IONIQ9", "INSTER")):
        base = base.removesuffix("EV").removesuffix("ELECTRIC")
    for family in ("KONA", "TUCSON", "SANTAFE", "STARIA"):
        if base == family:
            base += fuels.get(powertrain, "")
        elif base.startswith(family) and base[len(family):] in fuels:
            base = family + fuels[base[len(family):]]
    asset = UK_IMAGES.get(base + grade) or UK_IMAGES.get(base)
    if asset:
        return f"https://dmassets.hyundai.com/is/image/hyundaiautoever/{asset}?wid=640&fmt=png-alpha"
    return None


def vehicle_details(entry: dict) -> dict:
    ccsp = _dict(entry.get("ccspVehicle"))
    info = _dict(ccsp.get("detailInfo")) or _dict(entry.get("detailInfo"))
    sources = (entry, ccsp, info)

    def field(name):
        return next((value for source in sources if (value := _text(source.get(name)))), "")

    paint = (_text(info.get("outColor")) or field("outColor")).upper()
    powertrain = (_text(ccsp.get("carType")) or field("fuelType") or field("engineFuelCode")).upper()
    if not powertrain and entry.get("isEv") is True:
        powertrain = "EV"
    images = list(dict.fromkeys(url for name in ("vehicleImageUrl", "vehicleOuterImageUrl")
                                for source in sources if isinstance(url := source.get(name), str)
                                and ASSET.fullmatch(url)))
    # EU public model path when the list omits the URL. Only use factory codes.
    if not images:
        model_code = field("saleCarmdlCd").upper()
        year = next((str(s["prodYear"]) for s in sources if s.get("prodYear")), "")
        if (re.fullmatch("[A-Z0-9]{2,5}", model_code) and re.fullmatch("[A-Z0-9]{2,6}", powertrain)
                and re.fullmatch("(?:20)?[0-9]{2}", year) and PAINT.fullmatch(paint)):
            images.append(f"https://vehicle-assets.hyundai.com/vehicle_basic/EU/BLU/"
                          f"{model_code}/{powertrain}/20{year[-2:]}/F_{paint}_A.png")
    return {
        "factoryModel": field("saleCarmdlEnNm") or field("vehicleModelName") or field("modelName") or None,
        "trim": field("trimName") or field("gradeName") or None,
        "paintCode": paint if PAINT.fullmatch(paint) else None,
        "imageUrl": images[0] if images else None,
        **({"alternateUrls": images[1:]} if len(images) > 1 else {}),
        **({"powertrain": powertrain} if re.fullmatch("[A-Z0-9]{2,6}", powertrain) else {}),
    }


def capture_appearance(api: Any) -> None:
    """Extend this manager's parser before login, without a second request or global patch."""
    original = getattr(api, "_parse_vehicles_from_cci", None)
    if original is None:
        return

    def parse(data):
        vehicles = original(data)
        entries = data if isinstance(data, list) else data.get("contents", data.get("vehicles", []))
        if isinstance(entries, dict):
            entries = [entries]
        by_id = {v.id: v for v in vehicles if v.id}
        for entry in entries:
            vid = (entry.get("ccspCarId") or _dict(entry.get("ccspVehicle")).get("carId")
                   or entry.get("vehicleId"))
            if vid in by_id:
                by_id[vid].portal_appearance = vehicle_details(entry)
        return vehicles

    api._parse_vehicles_from_cci = parse


def display_vehicle(vehicle: dict, override: str | None) -> dict:
    """Use the selected paint on the exact model, trim, powertrain and year from Hyundai."""
    details = vehicle.get("appearance") or {}
    code = override or details.get("paintCode")
    urls = []
    for url in [details.get("imageUrl"), *details.get("alternateUrls", [])]:
        if not isinstance(url, str) or not ASSET.fullmatch(url):
            continue
        slot = PAINT_SLOT.search(url)
        if slot and code and PAINT.fullmatch(code):
            urls.append(url[:slot.start(1)] + code + url[slot.end(1):])
        if not override:
            urls.append(url)
    urls = list(dict.fromkeys(urls))
    illustration = _illustration(details.get("factoryModel") or vehicle.get("model"),
                                 details.get("trim"), details.get("powertrain"))
    return {**vehicle, "appearance": {
        **details, "imageUrl": urls[0] if urls else None, "alternateUrls": urls[1:],
        "illustrationUrl": illustration, "paintOverride": override,
    }}
