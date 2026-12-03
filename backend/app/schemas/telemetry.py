from datetime import datetime
from typing import Optional

from pydantic import BaseModel


class TelemetryCreate(BaseModel):

    drone_id: int

    latitude: float
    longitude: float
    altitude: float

    roll: float
    pitch: float
    yaw: float

    battery: float
    speed: float

    rssi: int
    snr: float

    # Live-only extras (broadcast over WebSocket, not persisted) so the GCS can
    # show real pack voltage and ELRS link quality.
    voltage: Optional[float] = None
    lq: Optional[int] = None


class TelemetryResponse(BaseModel):

    id: int

    drone_id: int

    latitude: float
    longitude: float
    altitude: float

    roll: float
    pitch: float
    yaw: float

    battery: float
    speed: float

    rssi: int
    snr: float

    created_at: datetime

    class Config:
        from_attributes = True