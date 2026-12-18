from datetime import datetime

from sqlalchemy import (
    Float,
    Integer,
    String,
    DateTime,
    ForeignKey
)

from sqlalchemy.orm import (
    Mapped,
    mapped_column
)

from app.database.base import Base


class FlightLog(Base):

    __tablename__ = "flight_logs"

    id: Mapped[int] = mapped_column(
        primary_key=True
    )

    drone_id: Mapped[int] = mapped_column(
        ForeignKey("drones.id")
    )

    mission_id: Mapped[int] = mapped_column(
        ForeignKey("missions.id"),
        nullable=True
    )

    start_time: Mapped[datetime] = mapped_column(
        DateTime
    )

    end_time: Mapped[datetime] = mapped_column(
        DateTime
    )

    distance: Mapped[float] = mapped_column(
        Float,
        nullable=True
    )

    max_altitude: Mapped[float] = mapped_column(
        Float,
        nullable=True
    )

    avg_speed: Mapped[float] = mapped_column(
        Float,
        nullable=True
    )

    min_voltage: Mapped[float] = mapped_column(
        Float,
        nullable=True
    )

    max_current: Mapped[float] = mapped_column(
        Float,
        nullable=True
    )

    sample_count: Mapped[int] = mapped_column(
        Integer,
        default=0,
        nullable=True
    )


class FlightLogSample(Base):
    """1 Hz blackbox frame recorded while armed, for post-flight analysis."""

    __tablename__ = "flight_log_samples"

    id: Mapped[int] = mapped_column(primary_key=True)

    flight_log_id: Mapped[int] = mapped_column(
        ForeignKey("flight_logs.id"),
        index=True
    )

    timestamp: Mapped[datetime] = mapped_column(DateTime)

    latitude: Mapped[float] = mapped_column(Float, nullable=True)
    longitude: Mapped[float] = mapped_column(Float, nullable=True)
    altitude: Mapped[float] = mapped_column(Float, nullable=True)

    roll: Mapped[float] = mapped_column(Float, nullable=True)
    pitch: Mapped[float] = mapped_column(Float, nullable=True)
    yaw: Mapped[float] = mapped_column(Float, nullable=True)

    speed: Mapped[float] = mapped_column(Float, nullable=True)
    battery: Mapped[float] = mapped_column(Float, nullable=True)
    voltage: Mapped[float] = mapped_column(Float, nullable=True)
    current: Mapped[float] = mapped_column(Float, nullable=True)
    rssi: Mapped[int] = mapped_column(Integer, nullable=True)
    flight_mode: Mapped[str] = mapped_column(String(24), nullable=True)