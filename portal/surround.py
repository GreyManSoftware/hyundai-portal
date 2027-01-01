"""EU Bluelink Surround View request and image handling."""

from __future__ import annotations

import base64
import datetime as dt
import io
import time
from urllib.parse import quote
from typing import Any, Callable

import requests
from PIL import Image
from hyundai_kia_connect_api.GspaApiEU import parse_svm_detail
from hyundai_kia_connect_api.svm import SVMDetails
from hyundai_kia_connect_api.svm_image import camera_fov_deg, render_views


class SurroundError(Exception):
    """A safe message for the portal command log."""


class CaptureTimeout(SurroundError):
    pass


def request_eu_capture(api: Any, token: Any, vehicle: Any, account: Callable[[], None],
                       *, clock: Callable[[], float] = time.monotonic,
                       sleep: Callable[[float], None] = time.sleep) -> SVMDetails:
    # Camera requests use GSPA's message ID and image endpoint for completion.
    # Wire format: Hyundai-Kia-Connect/hyundai_kia_connect_api issue #1444.
    api._validate_ccs_token(token)
    endpoint = f"{api.CCSP_API_URL}/gspa/v1/svm/vehicles/{quote(vehicle.id, safe='')}/image"
    deadline = clock() + 90

    def send(method: str, params: dict[str, str] | None = None) -> tuple[int, dict, dict]:
        headers = api._get_authenticated_headers(token, vehicle.ccu_ccs2_protocol_support or 0)
        remaining = max(1, deadline - clock())
        try:
            account()
            response = requests.request(method, endpoint, headers=headers, params=params,
                                        timeout=(min(5, remaining), min(10, remaining)),
                                        allow_redirects=False)
            payload = response.json()
        except (requests.RequestException, ValueError):
            raise SurroundError("Could not get a camera response from Hyundai.") from None
        meta = payload.get("metaInfo") if isinstance(payload, dict) else None
        data = payload.get("data") if isinstance(payload, dict) else None
        return response.status_code, meta if isinstance(meta, dict) else {}, data if isinstance(data, dict) else {}

    status, meta, data = send("POST")
    if status == 429:
        raise SurroundError("Hyundai's camera capture limit was reached. Try again later.")
    if not 200 <= status < 300 or meta.get("retCode") != "S":
        raise SurroundError(f"Hyundai rejected the camera request (HTTP {status}).")
    message_id = meta.get("msgId") or data.get("SID")
    if not isinstance(message_id, str) or not message_id:
        raise SurroundError("Hyundai accepted the request without returning a camera request ID.")

    while (remaining := deadline - clock()) > 0:
        sleep(min(5, remaining))
        if clock() >= deadline:
            break
        status, meta, data = send("GET", {"msgId": message_id})
        detail = data.get("scsDetail")
        if 200 <= status < 300 and meta.get("retCode") == "S":
            # Some responses put the bytes and dimensions alongside scsDetail.
            result = {**data, **detail} if isinstance(detail, dict) else data
            if result.get("svmImage"):
                image = parse_svm_detail(result)
                if image.image_bytes:
                    return image
                raise SurroundError("Hyundai returned an unreadable camera image.")
            continue
        if status == 404 and meta.get("resCode") == "404-003":
            continue
        if status == 429:
            raise SurroundError("Hyundai's camera request limit was reached. Try again later.")
        raise SurroundError(f"Hyundai could not deliver the camera image (HTTP {status}).")
    raise CaptureTimeout("Hyundai accepted the request, but the camera image did not arrive in time.")


def thumbnail(photo: dict[str, Any]) -> str | None:
    """Make a small preview once, without loading full images on gallery reads."""
    try:
        views = photo["views"]
        data = views.get("front") or views.get("top") or next(iter(views.values()))
        with Image.open(io.BytesIO(base64.b64decode(data)), formats=("JPEG",)) as image:
            if image.width * image.height > 12_000_000:
                return None
            image.thumbnail((360, 240))
            out = io.BytesIO()
            image.convert("RGB").save(out, "JPEG", quality=80)
            return base64.b64encode(out.getvalue()).decode("ascii")
    except (OSError, ValueError, TypeError, KeyError, StopIteration, Image.DecompressionBombError):
        return None  # A missing preview must not lose a capture.


def encode_capture(details: SVMDetails, command_id: str) -> dict[str, Any]:
    image = details.image_bytes
    if not image or len(image) > 8 * 1024 * 1024:
        raise SurroundError("Hyundai did not return a usable camera image.")
    try:
        with Image.open(io.BytesIO(image), formats=("JPEG", "PNG")) as composite:
            if composite.width * composite.height > 12_000_000:
                raise SurroundError("Hyundai returned an unexpectedly large camera image.")
            composite.load()
            views = render_views(details)
            if not views:
                # A complete image is still usable when Hyundai omits crop dimensions.
                output = io.BytesIO()
                composite.convert("RGB").save(output, "JPEG", quality=90)
                views = {"composite": output.getvalue()}
    except (OSError, Image.DecompressionBombError):
        raise SurroundError("Hyundai returned an unreadable camera image.") from None
    captured_at = details.captured_at
    if captured_at is not None:
        captured_at = captured_at.replace(tzinfo=captured_at.tzinfo or dt.UTC).astimezone(dt.UTC)
    frame = {
        "id": command_id,
        "capturedAt": captured_at.isoformat() if captured_at else None,
        "views": {name: base64.b64encode(data).decode("ascii") for name, data in views.items()},
    }
    camera_fov = {}
    for index, name in enumerate(("front", "rear", "left", "right")):
        fov = camera_fov_deg(details.valid_angle_of_view, index)
        if name in views and fov is not None:
            camera_fov[name] = fov
    if camera_fov:
        frame["cameraFov"] = camera_fov
    return frame
