"""Regression tests for the authentication hardening fixes.

Covers:
  * access tokens are accepted, refresh tokens are rejected as bearer creds
  * public self-registration cannot escalate to the ADMIN role
"""

from datetime import datetime

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app.models  # noqa: F401  (register all tables on Base.metadata)
from app.database.base import Base
from app.models.drone import Drone
from app.models.flight_log import FlightLog
from app.models.role import Role
from app.models.user import User
from app.core.security import (
    create_access_token,
    create_refresh_token,
    decode_access_token,
)
from app.schemas.auth import RegisterRequest
from app.services.auth_services import AuthService
from app.services.flight_log_services import FlightLogService


@pytest.fixture()
def db():
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    session = sessionmaker(bind=engine)()
    session.add_all([Role(name="ADMIN"), Role(name="OPERATOR")])
    session.commit()
    try:
        yield session
    finally:
        session.close()


def test_access_token_is_accepted():
    token = create_access_token({"sub": "1"})

    payload = decode_access_token(token)

    assert payload is not None
    assert payload["sub"] == "1"


def test_refresh_token_cannot_be_used_as_access_token():
    token = create_refresh_token({"sub": "1"})

    assert decode_access_token(token) is None


def test_public_registration_cannot_choose_admin_role(db):
    payload = RegisterRequest(
        username="mallory",
        email="mallory@example.com",
        password="password123",
        role="ADMIN",
    )

    with pytest.raises(HTTPException) as exc:
        AuthService.register(db, payload)

    assert exc.value.status_code == 400


def test_public_registration_defaults_to_operator(db):
    payload = RegisterRequest(
        username="operator1",
        email="operator1@example.com",
        password="password123",
    )

    user = AuthService.register(db, payload)

    assert user.role.name == "OPERATOR"


def _make_user(db, username, role):
    user = User(
        username=username,
        email=f"{username}@example.com",
        password_hash="not-used",
        role_id=role.id,
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    return user


def test_operator_cannot_delete_another_users_flight_log(db):
    admin_role = db.query(Role).filter(Role.name == "ADMIN").first()
    operator_role = db.query(Role).filter(Role.name == "OPERATOR").first()
    admin = _make_user(db, "admin", admin_role)
    operator = _make_user(db, "operator", operator_role)

    drone = Drone(user_id=admin.id, serial_number="SN-1", name="Admin Drone")
    db.add(drone)
    db.commit()
    db.refresh(drone)

    log = FlightLog(
        drone_id=drone.id,
        start_time=datetime.utcnow(),
        end_time=datetime.utcnow(),
    )
    db.add(log)
    db.commit()
    db.refresh(log)

    # A different user cannot delete the log (treated as not found).
    assert FlightLogService.delete(db, log.id, operator) is False
    assert db.query(FlightLog).filter(FlightLog.id == log.id).first() is not None

    # The owning/admin can.
    assert FlightLogService.delete(db, log.id, admin) is True
    assert db.query(FlightLog).filter(FlightLog.id == log.id).first() is None
