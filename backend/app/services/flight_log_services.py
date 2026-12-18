from sqlalchemy.orm import Session
from app.models.drone import Drone
from app.models.flight_log import FlightLog, FlightLogSample
from app.schemas.flight_log import FlightLogCreate


class FlightLogService:

    @staticmethod
    def create(db: Session, payload: FlightLogCreate):
        log = FlightLog(
            drone_id=payload.drone_id,
            mission_id=payload.mission_id,
            start_time=payload.start_time,
            end_time=payload.end_time,
            distance=payload.distance,
            max_altitude=payload.max_altitude,
            avg_speed=payload.avg_speed,
            min_voltage=payload.min_voltage,
            max_current=payload.max_current,
            sample_count=len(payload.samples or [])
        )
        db.add(log)
        db.flush()

        # Bulk insert the blackbox frames in one transaction; a long flight can
        # carry thousands of 1 Hz samples and per-row commits would crawl.
        for s in payload.samples or []:
            db.add(FlightLogSample(
                flight_log_id=log.id,
                timestamp=s.timestamp,
                latitude=s.latitude,
                longitude=s.longitude,
                altitude=s.altitude,
                roll=s.roll,
                pitch=s.pitch,
                yaw=s.yaw,
                speed=s.speed,
                battery=s.battery,
                voltage=s.voltage,
                current=s.current,
                rssi=s.rssi,
                flight_mode=s.flight_mode
            ))

        db.commit()
        db.refresh(log)
        return log

    @staticmethod
    def list(db: Session, drone_id: int = 1, limit: int = 50):
        return (
            db.query(FlightLog)
            .filter(FlightLog.drone_id == drone_id)
            .order_by(FlightLog.start_time.desc())
            .limit(limit)
            .all()
        )

    @staticmethod
    def _owned_log(db: Session, log_id: int, current_user=None):
        log = db.query(FlightLog).filter(FlightLog.id == log_id).first()
        if not log:
            return None
        # Prevent IDOR: a non-admin may only read logs belonging to a drone
        # they own. Return None (mapped to 404) instead of leaking existence.
        if current_user is not None and current_user.role.name != "ADMIN":
            drone = db.query(Drone).filter(Drone.id == log.drone_id).first()
            if not drone or drone.user_id != current_user.id:
                return None
        return log

    @staticmethod
    def samples(db: Session, log_id: int, limit: int = 20000, current_user=None):
        if not FlightLogService._owned_log(db, log_id, current_user):
            return None
        return (
            db.query(FlightLogSample)
            .filter(FlightLogSample.flight_log_id == log_id)
            .order_by(FlightLogSample.timestamp.asc())
            .limit(limit)
            .all()
        )

    @staticmethod
    def delete(db: Session, log_id: int, current_user=None):
        log = FlightLogService._owned_log(db, log_id, current_user)
        if not log:
            return False

        db.query(FlightLogSample).filter(
            FlightLogSample.flight_log_id == log_id
        ).delete(synchronize_session=False)
        db.delete(log)
        db.commit()
        return True
