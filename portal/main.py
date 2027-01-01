"""FastAPI app with a JSON API and static web UI."""

from __future__ import annotations

import hashlib
import hmac
import logging
import secrets
import time
import threading
from datetime import datetime, timezone
from tempfile import TemporaryDirectory
from pathlib import Path
from typing import Any

from fastapi import Body, FastAPI, Query, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from starlette.background import BackgroundTask
from fastapi.staticfiles import StaticFiles

from .autolock import Schedule
from .backup import snapshot
from .config import Settings
from .hyundai import LoginBlocked
from .manuals import ManualSearch
from .service import BadRequest, Portal, RateLimited
from .store import Store

COOKIE = "portal_session"
SESSION_S = 30 * 86400


def _err(status: int, message: str, **extra: Any) -> JSONResponse:
    return JSONResponse({"error": message, **extra}, status_code=status)


def create_app(settings: Settings | None = None, client: Any = None) -> FastAPI:
    s = settings or Settings.from_env()
    s.validate()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    s.data_dir.mkdir(parents=True, exist_ok=True)
    if client is None:
        if s.fake:
            from .fake import FakeClient
            client = FakeClient(s)
        else:
            from .hyundai import HyundaiClient
            client = HyundaiClient(s)
    portal = Portal(s, client, Store(s.data_dir / "portal.db"))
    manuals = ManualSearch(portal.store)
    # Restarting the portal or changing credentials invalidates existing sessions.
    secret = secrets.token_bytes(32)

    def sign(expiry: int) -> str:
        mac = hmac.new(secret, str(expiry).encode(), hashlib.sha256).hexdigest()
        return f"{expiry}.{mac}"

    def valid(token: str | None) -> bool:
        if not token or not token.isascii() or len(token) > 80 or "." not in token:
            return False
        exp, _, mac = token.partition(".")
        return exp.isdigit() and int(exp) > time.time() and hmac.compare_digest(sign(int(exp)), token)

    app = FastAPI(title="Hyundai Portal", docs_url=None, redoc_url=None, openapi_url=None)
    app.state.portal = portal

    @app.middleware("http")
    async def auth(request: Request, call_next):  # type: ignore[no-untyped-def]
        path = request.url.path
        if path.startswith("/api/") and path not in ("/api/session", "/api/login", "/api/health"):
            if not valid(request.cookies.get(COOKIE)):
                return _err(401, "Enter the passcode.")
        response = await call_next(request)
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["X-Content-Type-Options"] = "nosniff"
        if path.startswith("/api/"):
            response.headers["Cache-Control"] = "private, no-store"
        else:
            # Revalidate the UI on every load (cheap 304s via ETag) so an update shows at once.
            response.headers["Cache-Control"] = "no-cache"
        return response

    @app.exception_handler(BadRequest)
    async def _bad(_: Request, e: BadRequest) -> JSONResponse:
        return _err(400, str(e))

    @app.exception_handler(RateLimited)
    async def _rate(_: Request, e: RateLimited) -> JSONResponse:
        return _err(429, str(e), retryAfterS=e.retry_after_s)

    @app.exception_handler(LoginBlocked)
    async def _login(_: Request, e: LoginBlocked) -> JSONResponse:
        return _err(409, str(e))

    @app.exception_handler(Exception)
    async def _other(_: Request, e: Exception) -> JSONResponse:
        logging.getLogger("portal").warning("request failed: %s", type(e).__name__)
        return _err(503, f"Hyundai is unavailable right now ({type(e).__name__}).")

    @app.get("/api/health")
    def health() -> dict[str, Any]:
        return {"ok": True}

    @app.get("/api/update-safe")
    def update_safe() -> dict[str, Any]:
        busy = portal.store.active_commands()
        if busy:
            return {"safe": False, "reason": f"{busy} car command(s) in progress"}
        return {"safe": True}

    @app.get("/api/session")
    def session(request: Request) -> dict[str, Any]:
        return {"authenticated": valid(request.cookies.get(COOKIE)), "passcodeRequired": bool(s.passcode)}

    @app.post("/api/login")
    def login(request: Request, body: dict = Body(...)) -> Response:  # sync: the sleep runs off the event loop
        given = str(body.get("passcode", ""))
        if not s.passcode or not hmac.compare_digest(given.encode(), s.passcode.encode()):
            time.sleep(1)  # slows guessing
            return _err(401, "Wrong passcode")
        r = Response(status_code=204)
        r.set_cookie(COOKIE, sign(int(time.time()) + SESSION_S), max_age=SESSION_S,
                     httponly=True, samesite="strict", secure=request.url.scheme == "https")
        return r

    @app.post("/api/logout")
    def logout() -> Response:
        r = Response(status_code=204)
        r.delete_cookie(COOKIE)
        return r

    @app.get("/api/auto-lock")
    def auto_lock(response: Response) -> dict:
        response.headers["Cache-Control"] = "private, no-store"
        return {**portal.auto_lock(), "timezone": s.timezone}

    @app.put("/api/auto-lock")
    def save_auto_lock(schedule: Schedule) -> dict:
        return {**portal.save_auto_lock(schedule), "timezone": s.timezone}

    @app.get("/api/auto-lock/suggestions")
    def suggested_places(response: Response) -> dict:
        response.headers["Cache-Control"] = "private, no-store"
        return {"places": portal.suggested_places()}

    @app.get("/api/status")
    def status() -> dict[str, Any]:
        return portal.status()

    @app.get("/api/surround-view")
    def surround_view(response: Response) -> dict[str, Any]:
        response.headers["Cache-Control"] = "private, no-store"
        return {"capture": portal.surround_view()}

    @app.get("/api/surround-view/gallery")
    def gallery(response: Response, offset: int = Query(0, ge=0, le=1000000),
                limit: int = Query(6, ge=1, le=24)) -> dict:
        response.headers["Cache-Control"] = "private, no-store"
        page = portal.store.gallery(offset, limit)
        for item in page["items"]:
            item["savedAt"] = datetime.fromtimestamp(item["savedAt"], timezone.utc).isoformat()
        return page

    @app.get("/api/surround-view/gallery/{cid}")
    def saved_capture(cid: str, response: Response) -> Any:
        response.headers["Cache-Control"] = "private, no-store"
        photo = portal.store.capture(cid)
        if not photo:
            return _err(404, "This capture is no longer available.")
        return {"capture": photo}

    @app.delete("/api/surround-view/gallery/{cid}")
    def delete_capture(cid: str) -> Response:
        if not portal.store.delete_capture(cid):
            return _err(404, "This capture is no longer available.")
        return Response(status_code=204)

    @app.put("/api/surround-view/retention")
    def capture_retention(body: dict = Body(...)) -> Response:
        keep = body.get("keep")
        if type(keep) is not int or keep not in (0, 10, 25, 50, 100):
            raise BadRequest("Choose all captures or the latest 10, 25, 50 or 100.")
        portal.store.set_capture_limit(keep)
        return Response(status_code=204)

    @app.get("/api/manuals/search")
    def search_manual(q: str = "") -> Any:
        if len(q) > 120:
            return _err(400, "Manual searches are limited to 120 characters.")
        try:
            return {"items": manuals.search(q)}
        except (OSError, ValueError, TypeError) as exc:
            logging.getLogger("portal").warning("manual index unavailable: %s", exc)
            return _err(502, "Manual search is unavailable. You can still open Hyundai's manual.")

    @app.post("/api/refresh", status_code=202)
    def refresh() -> dict[str, Any]:
        return {"commandId": portal.submit("refresh", None)}

    @app.post("/api/commands", status_code=202)
    async def commands_post(request: Request) -> dict[str, Any]:
        body = await request.json()
        return {"commandId": portal.submit(str(body.get("action", "")), body.get("params"))}

    @app.get("/api/commands")
    def commands_list(limit: int = 50) -> dict[str, Any]:
        return {"items": portal.commands(limit)}

    @app.get("/api/commands/{cid}")
    def command_get(cid: str) -> Any:
        cmd = portal.command(cid)
        return cmd if cmd else _err(404, "No such command.")

    @app.get("/api/trips")
    def trips(month: str) -> dict[str, Any]:
        return portal.trips_month(month)

    @app.get("/api/trips/day")
    def trips_day(date: str) -> dict[str, Any]:
        return portal.trips_day(date)

    @app.get("/api/energy")
    def energy(days: int = 30) -> dict[str, Any]:
        return portal.energy(days)

    @app.get("/api/climate/profiles")
    def profiles_list() -> dict[str, Any]:
        return {"items": portal.profiles()}

    @app.put("/api/climate/profiles/{pid}")
    def profile_put(pid: str, body: dict = Body(...)) -> dict[str, Any]:
        return portal.save_profile(pid, body)

    @app.delete("/api/climate/profiles/{pid}")
    def profile_delete(pid: str) -> Response:
        return Response(status_code=204) if portal.delete_profile(pid) else _err(404, "No such profile.")

    @app.post("/api/climate/profiles/{pid}/start", status_code=202)
    def profile_start(pid: str) -> dict[str, Any]:
        return {"commandId": portal.start_profile(pid)}

    @app.get("/api/history/location")
    def location_history(response: Response, days: int = Query(7, ge=1, le=90),
                         offset: int = Query(0, ge=0, le=36500)) -> dict[str, Any]:
        response.headers["Cache-Control"] = "private, no-store"
        return portal.location_history(days, offset)

    @app.get("/api/history/aux12v")
    def aux12v_history(days: int = 7) -> dict[str, Any]:
        return portal.aux12v_history(days)

    @app.get("/api/history/soc")
    def soc_history(days: int = 7) -> dict[str, Any]:
        return portal.soc_history(days)

    @app.put("/api/settings/paint")
    def save_paint(body: dict = Body(...)) -> dict:
        return portal.save_paint(body)

    @app.get("/api/settings")
    def settings_get() -> dict[str, Any]:
        return portal.settings()

    @app.put("/api/settings")
    def settings_put(body: dict = Body(...)) -> dict[str, Any]:
        return portal.save_settings(body)

    exporting = threading.Lock()

    @app.post("/api/diagnostics")
    def diagnostics(request: Request):
        if request.headers.get("x-portal-diagnostics") != "1":
            return _err(400, "Use the diagnostics download in Settings.")
        if not exporting.acquire(blocking=False):
            return _err(409, "Another export is in progress.")
        try:
            stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%SZ")
            return Response(portal.responses.export(), media_type="application/json", headers={
                "Content-Disposition": f'attachment; filename="hyundai-diagnostics-{stamp}.json"',
                "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
            })
        except Exception:
            return _err(503, "Could not export diagnostics. Check storage.")
        finally:
            exporting.release()

    @app.post("/api/backup")
    def backup(request: Request):
        if request.headers.get("x-portal-backup") != "1":
            return _err(400, "Use the backup button in Settings.")
        if not exporting.acquire(blocking=False):
            return _err(409, "Another backup is in progress.")
        try:
            tmp = TemporaryDirectory(dir=s.data_dir, prefix=".export-")
            try:
                copy = Path(tmp.name) / "snapshot.sqlite3"
                snapshot(s.data_dir / "portal.db", copy)
                stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%SZ")
                output, suffix = copy, "sqlite3"
                return FileResponse(output, filename=f"hyundai-{stamp}.{suffix}",
                                    media_type="application/octet-stream",
                                    headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"},
                                    background=BackgroundTask(tmp.cleanup))
            except Exception:
                tmp.cleanup()
                raise
        except ValueError as exc:
            return _err(409, str(exc))
        except Exception as exc:
            logging.getLogger("portal").warning("backup failed (%s)", type(exc).__name__)
            return _err(503, "Could not create a verified backup. Check storage and configuration.")
        finally:
            exporting.release()

    if s.web_dir.exists():
        app.mount("/", StaticFiles(directory=str(s.web_dir), html=True), name="web")

    if s.start_threads:
        portal.start()
    return app


def app() -> FastAPI:  # uvicorn --factory portal.main:app
    import os
    os.umask(0o077)
    return create_app()
