from datetime import datetime, timedelta

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app.models  # noqa: F401
from app.database.base import Base
from app.models.flight_log import FlightLog
from app.models.role import Role
from app.models.user import User
from app.schemas.flight_log import FlightLogCreate
from app.services.flight_log_services import FlightLogService


def make_db():
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    session = sessionmaker(bind=engine)()
    admin_role = Role(name="ADMIN")
    session.add(admin_role)
    session.flush()
    session.add(User(
        username="admin",
        email="admin@example.com",
        password_hash="x",
        role_id=admin_role.id,
    ))
    session.commit()
    return session


def make_payload(sample_count=3):
    start = datetime(2026, 12, 18, 1, 0, 0)
    samples = [
        {
            "timestamp": start + timedelta(seconds=i),
            "latitude": -6.2 + i * 0.0005,
            "longitude": 106.8,
            "altitude": 10.0 + i,
            "roll": 1.0,
            "pitch": 2.0,
            "yaw": 90.0,
            "speed": 3.0,
            "battery": 95.0 - i,
            "voltage": 12.4 - i * 0.1,
            "current": 12.0 + i,
            "rssi": -55,
            "flight_mode": "GUIDED",
        }
        for i in range(sample_count)
    ]
    return FlightLogCreate(
        drone_id=1,
        start_time=start,
        end_time=start + timedelta(seconds=sample_count),
        max_altitude=12.0,
        avg_speed=3.0,
        distance=100.0,
        min_voltage=12.2,
        max_current=14.0,
        samples=samples,
    )


def test_flight_log_stores_blackbox_samples():
    db = make_db()
    log = FlightLogService.create(db, make_payload(3))

    assert log.sample_count == 3
    assert log.min_voltage == 12.2
    assert log.max_current == 14.0

    samples = FlightLogService.samples(db, log.id)
    assert len(samples) == 3
    assert samples[0].flight_mode == "GUIDED"
    assert samples[2].current == 14.0
    db.close()


def test_delete_flight_log_removes_samples():
    db = make_db()
    log = FlightLogService.create(db, make_payload(2))
    log_id = log.id

    assert FlightLogService.delete(db, log_id) is True
    assert FlightLogService.samples(db, log_id) is None
    assert db.query(FlightLog).filter(FlightLog.id == log_id).first() is None
    db.close()
