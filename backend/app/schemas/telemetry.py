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
    voltage: Optional[float] = None
    current: Optional[float] = None
    speed: float

    rssi: int
    snr: float

    # Live-only link quality (broadcast + persisted)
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
    voltage: Optional[float] = None
    current: Optional[float] = None
    speed: float

    rssi: int
    snr: float
    lq: Optional[int] = None

    created_at: datetime

    class Config:
        from_attributes = True