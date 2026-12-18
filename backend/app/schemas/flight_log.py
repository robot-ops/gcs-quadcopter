from datetime import datetime
from typing import List, Optional
from pydantic import BaseModel


class FlightLogSampleCreate(BaseModel):
    timestamp: datetime
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    altitude: Optional[float] = None
    roll: Optional[float] = None
    pitch: Optional[float] = None
    yaw: Optional[float] = None
    speed: Optional[float] = None
    battery: Optional[float] = None
    voltage: Optional[float] = None
    current: Optional[float] = None
    rssi: Optional[int] = None
    flight_mode: Optional[str] = None


class FlightLogSampleResponse(FlightLogSampleCreate):
    id: int
    flight_log_id: int

    class Config:
        from_attributes = True


class FlightLogCreate(BaseModel):
    drone_id: int = 1
    mission_id: Optional[int] = None
    start_time: datetime
    end_time: datetime
    distance: Optional[float] = 0.0
    max_altitude: Optional[float] = 0.0
    avg_speed: Optional[float] = 0.0
    min_voltage: Optional[float] = None
    max_current: Optional[float] = None
    samples: List[FlightLogSampleCreate] = []


class FlightLogResponse(BaseModel):
    id: int
    drone_id: int
    mission_id: Optional[int] = None
    start_time: datetime
    end_time: datetime
    distance: Optional[float] = 0.0
    max_altitude: Optional[float] = 0.0
    avg_speed: Optional[float] = 0.0
    min_voltage: Optional[float] = None
    max_current: Optional[float] = None
    sample_count: Optional[int] = 0

    class Config:
        from_attributes = True
