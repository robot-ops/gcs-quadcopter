from datetime import datetime
from datetime import timedelta
from typing import Optional

from jose import jwt
from jose import JWTError

import bcrypt

from app.core.config import settings


def hash_password(password: str) -> str:
    pwd_bytes = password.encode('utf-8')
    salt = bcrypt.gensalt()
    hashed = bcrypt.hashpw(pwd_bytes, salt)
    return hashed.decode('utf-8')


def verify_password(plain_password: str, hashed_password: str) -> bool:
    try:
        return bcrypt.checkpw(
            plain_password.encode('utf-8'),
            hashed_password.encode('utf-8')
        )
    except Exception:
        return False


def create_access_token( data: dict, expires_delta: Optional[timedelta] = None ):
    to_encode = data.copy()
    expire = (
        datetime.utcnow()
        + (
            expires_delta
            or timedelta(
                minutes=settings.ACCESS_TOKEN_EXPIRE_MINUTES
            )
        )
    )
    to_encode.update(
        {
            "exp": expire,
            "type": "access"
        }
    )
    return jwt.encode( to_encode, settings.SECRET_KEY, algorithm=settings.ALGORITHM)


def create_refresh_token( data: dict, expires_delta: Optional[timedelta] = None ):
    to_encode = data.copy()
    expire = (
        datetime.utcnow()
        + (
            expires_delta
            or timedelta(
                days=settings.REFRESH_TOKEN_EXPIRE_DAYS
            )
        )
    )
    to_encode.update(
        {
            "exp": expire,
            "type": "refresh"
        }
    )
    return jwt.encode( to_encode, settings.SECRET_KEY, algorithm=settings.ALGORITHM )


def decode_token(token: str):
    try:
        payload = jwt.decode(
            token,
            settings.SECRET_KEY,
            algorithms=[settings.ALGORITHM]
        )
        return payload
    except JWTError:
        return None


def decode_access_token(token: str):
    """Decode a token and only accept access tokens.

    Refresh tokens are long-lived and must never be usable as bearer
    credentials on protected REST/WebSocket endpoints.
    """
    payload = decode_token(token)
    if not payload or payload.get("type") != "access":
        return None
    return payload