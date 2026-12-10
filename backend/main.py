import json
from fastapi import FastAPI
from fastapi import WebSocket
from fastapi import WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware

from app.websocket.manager import manager
from app.core.config import settings
from app.core.security import decode_access_token
from app.database.session import SessionLocal
from app.models.user import User

from app.api.v1.auth import (router as auth_router)
from app.api.v1.admin import (router as admin_router)
from app.api.v1.operator import (router as operator_router)
from app.api.v1.telemetry import (router as telemetry_router)
from app.api.v1.mission import (router as mission_router)
from app.api.v1.flight_log import (router as flight_log_router)

app = FastAPI(
    title="Digital Twin Quadcopter API",
    version="1.0.0"
)

# Wildcard origins cannot be combined with credentialed requests, and exposing
# the command API to every origin is unsafe. Keep an explicit allowlist.
allowed_origins = [
    origin.strip()
    for origin in settings.CORS_ORIGINS.split(",")
    if origin.strip()
]

app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(auth_router)
app.include_router(admin_router)
app.include_router(operator_router)
app.include_router(telemetry_router)
app.include_router(mission_router)
app.include_router(flight_log_router)


@app.get("/")
def root():
    return {
        "status": "running"
    }


def _authenticate_websocket(websocket: WebSocket):
    """Return the User for a valid access token in the query string, else None.

    Browsers cannot send an Authorization header on a WebSocket handshake, so the
    short-lived access token is passed as ``?token=``. This closes the previous
    hole where anyone could open the socket and issue ARM/TAKEOFF commands.
    """
    token = (
        websocket.query_params.get("token")
        or websocket.query_params.get("access_token")
    )
    if not token:
        return None

    payload = decode_access_token(token)
    if not payload:
        return None

    try:
        user_id = int(payload.get("sub"))
    except (TypeError, ValueError):
        return None

    db = SessionLocal()
    try:
        return db.query(User).filter(User.id == user_id).first()
    except Exception:
        # A DB outage must not crash the handshake; treat it as unauthorized.
        return None
    finally:
        db.close()


@app.websocket("/ws/telemetry")
async def telemetry_ws(websocket: WebSocket):
    if _authenticate_websocket(websocket) is None:
        # 1008 = policy violation; reject the handshake before accepting.
        await websocket.close(code=1008)
        return

    await manager.connect(websocket)
    try:
        while True:
            data = await websocket.receive_text()
            try:
                msg = json.loads(data)
                if msg.get("event") in ("command", "event_log", "upload_mission"):
                    await manager.broadcast(msg)
            except Exception:
                pass
    except WebSocketDisconnect:
        manager.disconnect(websocket)