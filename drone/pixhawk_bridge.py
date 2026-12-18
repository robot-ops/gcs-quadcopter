"""
pixhawk_bridge.py — AERO-LINK GCS Pixhawk 2.4.8 (433MHz Telemetry Radio Bridge)
Komunikasi dua arah antara Pixhawk (ArduPilot MAVLink) dan FastAPI Backend / Web GCS.

Usage:
    python drone/pixhawk_bridge.py --port COM8 --baud 57600
"""

import time
import math
import argparse
import sys
import threading
import json
import os
import asyncio
from datetime import datetime, timezone
import requests
import websockets
from pymavlink import mavutil

# --- DEFAULT CONFIG ---
DEFAULT_PORT = "COM8"
DEFAULT_BAUD = 57600
DEFAULT_BACKEND_URL = "http://127.0.0.1:8000"
USERNAME = os.getenv("GCS_USERNAME", "admin")
PASSWORD = os.getenv("GCS_PASSWORD", "admin123")
DRONE_ID = 1

# Power module defaults. ArduCopter ships BATT_MONITOR=0, so until Mission
# Planner runs its battery wizard the FC reports NO voltage/current at all.
# The bridge writes these itself so the GCS works without Mission Planner.
POWER_MODULE_DEFAULTS = {
    "BATT_MONITOR": 4.0,       # 4 = analog voltage + current
    "BATT_VOLT_PIN": 2.0,      # Pixhawk 2.4.8 power port
    "BATT_CURR_PIN": 3.0,
    "BATT_VOLT_MULT": 10.1,    # 3DR/Holybro PM default
    "BATT_AMP_PERVLT": 17.0,   # 3DR/Holybro PM default
    "BATT_CAPACITY": 5200.0,   # mAh
}

# Blackbox: one sample per second while armed, capped so a long flight cannot
# exhaust RAM. ~5.5 h at 1 Hz.
BLACKBOX_MAX_SAMPLES = 20000
BLACKBOX_INTERVAL = 1.0

# Shared state
shared_context = {
    "token": "",
    "headers": {},
    "backend_url": DEFAULT_BACKEND_URL,
    "running": True,
    "armed": False,
    "flight_mode": "STABILIZE",
    "uploading_mission": False,
    "mission_upload_phase": None,
    "mission_upload_started_at": None,
    "pending_waypoints": [],
    "flight_start_time": None,
    "max_alt": 0.0,
    "speed_sum": 0.0,
    "speed_count": 0,
    # --- power module / battery calibration ---
    "batt": dict(POWER_MODULE_DEFAULTS),
    "batt_cells": 3,
    "batt_params_seen": {},
    # --- takeoff safety ---
    "allow_no_gps": False,
    "takeoff_alt": 5.0,
    # MAVLink writes are serialised through the reader thread: pymavlink is not
    # thread-safe, and a command sent from the asyncio task at the same time as
    # a mission item corrupts the sequence numbers.
    "command_queue": [],
    "mission_upload_request": None,
    "mission_upload_last_progress": 0.0,
    # --- blackbox flight recorder ---
    "blackbox": [],
    "blackbox_last_at": 0.0,
    "min_voltage": None,
    "max_current": 0.0,
    "gps_fix": 0,
    "gps_sats": 0,
    "gps_hdop": 99.9,
    "last_radio_status_at": 0.0,
    # --- RC / flight-mode-switch diagnostics ---
    # The physical RC is the emergency override path, but ArduCopter only hands
    # control back when the FLIGHT MODE SWITCH moves (sticks are ignored in
    # AUTO). These fields let the bridge prove whether that switch reaches the FC.
    "mode_switch_ch": 5,      # FLTMODE_CH (ArduCopter default: channel 5)
    "mode_slots": {},         # slot 1..6 -> ArduCopter mode id (FLTMODE1..6)
    "rc_modeswitch_pwm": None,
    "rc_last_seen": 0.0,
    "mode_request": None      # pending mode change, used to verify it took effect
}

# Queue untuk mengirim event log ke frontend lewat WebSocket
ws_outgoing_queue = []
ws_queue_lock = threading.Lock()
command_lock = threading.Lock()

def queue_command(cmd, data=None):
    """Queue a MAVLink command for the reader thread (only writer thread)."""
    with command_lock:
        shared_context["command_queue"].append({"command": cmd, "data": data or {}})

def take_command():
    with command_lock:
        if shared_context["command_queue"]:
            return shared_context["command_queue"].pop(0)
    return None

def normalize_heading(degrees):
    """MAVLink yaw is -180..180; compass headings must be 0..359.9."""
    val = round(float(degrees) % 360.0, 1)
    return 0.0 if val >= 360.0 else val

# ArduCopter splits the flight-mode switch PWM into 6 slots (FLTMODE1..6).
RC_MODE_SWITCH_WINDOWS = ((1231, 1), (1361, 2), (1491, 3), (1621, 4), (1749, 5))

def rc_mode_slot(pwm):
    """Map a flight-mode switch PWM value (µs) to ArduCopter's slot 1..6."""
    for upper, slot in RC_MODE_SWITCH_WINDOWS:
        if pwm <= upper:
            return slot
    return 6

def mode_name_for_id(master, mode_id):
    """Resolve an ArduCopter custom_mode id to its name (STABILIZE, LOITER, ...)."""
    try:
        for name, mid in (master.mode_mapping() or {}).items():
            if mid == mode_id:
                return name
    except Exception:
        pass
    return f"MODE_{mode_id}"

# LiPo per-cell voltage -> percentage, used only when the flight controller
# reports a pack voltage but no battery_remaining (common with analog PMs).
LIPO_CURVE = [
    (4.20, 100), (4.10, 90), (4.00, 80), (3.90, 70), (3.80, 60),
    (3.70, 50), (3.60, 40), (3.50, 30), (3.40, 20), (3.30, 10),
    (3.20, 5), (3.00, 0),
]

def estimate_battery_percent(voltage_v):
    if not voltage_v or voltage_v <= 0:
        return None
    cells = max(1, min(8, round(voltage_v / 3.85)))
    cell_v = voltage_v / cells
    if cell_v >= 4.2:
        return 100
    if cell_v <= 3.0:
        return 0
    for (v1, p1), (v2, p2) in zip(LIPO_CURVE, LIPO_CURVE[1:]):
        if cell_v >= v2:
            return int(round(p2 + (p1 - p2) * (cell_v - v2) / (v1 - v2)))
    return 0

def apply_battery_fallback():
    if telemetry_data["battery"] < 0 and telemetry_data.get("voltage"):
        estimated = estimate_battery_percent(telemetry_data["voltage"])
        if estimated is not None:
            telemetry_data["battery"] = float(estimated)

def configure_power_module(master, overrides=None):
    """Enable/calibrate the analog power module on the flight controller.

    ArduCopter defaults BATT_MONITOR to 0 (disabled), which is exactly why the
    pack voltage/current only appear after Mission Planner's battery wizard has
    run once. Writing the params here removes that dependency.
    """
    params = dict(shared_context.get("batt") or POWER_MODULE_DEFAULTS)
    params.update({k: v for k, v in (overrides or {}).items() if v is not None})
    shared_context["batt"] = params

    # BATT_MONITOR first: the FC ignores the pin/multiplier params while the
    # monitor is disabled.
    set_pixhawk_param(master, "BATT_MONITOR", params["BATT_MONITOR"], mavutil.mavlink.MAV_PARAM_TYPE_REAL32)
    for name in ("BATT_VOLT_PIN", "BATT_CURR_PIN", "BATT_VOLT_MULT",
                 "BATT_AMP_PERVLT", "BATT_CAPACITY"):
        set_pixhawk_param(master, name, params[name], mavutil.mavlink.MAV_PARAM_TYPE_REAL32)

    queue_web_log(
        "[PIXHAWK] Power module enabled: BATT_MONITOR=4, "
        f"VOLT_MULT={params['BATT_VOLT_MULT']}, "
        f"AMP_PERVLT={params['BATT_AMP_PERVLT']}, "
        f"CAPACITY={int(params['BATT_CAPACITY'])}mAh. "
        "Reboot the FC if voltage still reads 0 (pin changes need a reboot).",
        "system"
    )
    request_battery_params(master)

def request_battery_params(master):
    for name in ("BATT_MONITOR", "BATT_VOLT_MULT", "BATT_AMP_PERVLT",
                 "BATT_CAPACITY", "BATT_VOLT_PIN", "BATT_CURR_PIN",
                 "BATT_ARM_VOLT", "BATT_CRT_VOLT"):
        request_param(master, name)

def request_battery_stream(master):
    """Ask for BATTERY_STATUS/SYS_STATUS at 2 Hz.

    EXTENDED_STATUS does not include BATTERY_STATUS on every ArduPilot build, so
    current (A) never arrives without this explicit interval request.
    """
    try:
        for msg_id in (mavutil.mavlink.MAVLINK_MSG_ID_BATTERY_STATUS,
                       mavutil.mavlink.MAVLINK_MSG_ID_SYS_STATUS):
            master.mav.command_long_send(
                master.target_system,
                master.target_component,
                mavutil.mavlink.MAV_CMD_SET_MESSAGE_INTERVAL,
                0,
                msg_id,
                500000,  # microseconds -> 2 Hz
                0, 0, 0, 0, 0
            )
    except Exception as e:
        print(f"[!] Gagal request battery stream: {e}")

def log_battery_config():
    seen = shared_context.get("batt_params_seen") or {}
    if not seen:
        return
    queue_web_log(
        "[PIXHAWK] Battery config: "
        f"MONITOR={seen.get('BATT_MONITOR', '?')} "
        f"VOLT_MULT={seen.get('BATT_VOLT_MULT', '?')} "
        f"AMP_PERVLT={seen.get('BATT_AMP_PERVLT', '?')} "
        f"CAPACITY={seen.get('BATT_CAPACITY', '?')}mAh",
        "system"
    )

def record_battery_extremes():
    voltage = telemetry_data.get("voltage")
    current = telemetry_data.get("current")
    if voltage and voltage > 0:
        prev = shared_context.get("min_voltage")
        shared_context["min_voltage"] = voltage if prev is None else min(prev, voltage)
    if current and current > 0:
        shared_context["max_current"] = max(shared_context.get("max_current", 0.0), current)

def queue_web_log(text, log_type="info", drone_state=None, mission_upload_status=None):
    data = {
        "text": text,
        "type": log_type,
        "drone_state": drone_state
    }
    if mission_upload_status:
        data["mission_upload_status"] = mission_upload_status
    with ws_queue_lock:
        ws_outgoing_queue.append({"event": "event_log", "data": data})

# -1 / 0 sentinels mean "not received yet" so the GCS shows "--" instead of a
# fake value. They are overwritten as soon as the flight controller reports.
telemetry_data = {
    "drone_id": DRONE_ID,
    "latitude": 0.0,
    "longitude": 0.0,
    "altitude": 0.0,
    "roll": 0.0,
    "pitch": 0.0,
    "yaw": 0.0,
    "battery": -1.0,
    "voltage": None,
    "current": None,
    "speed": 0.0,
    "rssi": 0,
    "snr": 0.0,
    "lq": None
}

def get_jwt_token(backend_url):
    try:
        res = requests.post(
            f"{backend_url}/api/v1/auth/login",
            json={"username": USERNAME, "password": PASSWORD},
            timeout=3.0
        )
        if res.status_code == 200:
            return res.json().get("access_token")
    except Exception:
        pass
    return None

def refresh_token():
    token = get_jwt_token(shared_context["backend_url"])
    if token:
        shared_context["token"] = token
        shared_context["headers"] = {
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json"
        }
        return True
    return False

def request_message_streams(master):
    """Minta Pixhawk stream semua data telemetri secara berkelanjutan."""
    try:
        # Request stream umum (Attitude, Position, VFR HUD, System Status)
        streams = [
            (mavutil.mavlink.MAV_DATA_STREAM_EXTRA1, 20),  # Attitude 20Hz
            (mavutil.mavlink.MAV_DATA_STREAM_POSITION, 10), # Lat, Lon, Alt 10Hz
            (mavutil.mavlink.MAV_DATA_STREAM_EXTRA2, 10),  # VFR_HUD (speed, throttle)
            (mavutil.mavlink.MAV_DATA_STREAM_EXTENDED_STATUS, 4), # Sys Status, Battery, GPS_RAW_INT
            (mavutil.mavlink.MAV_DATA_STREAM_RAW_SENSORS, 2), # Raw IMU / GPS sensors
            (mavutil.mavlink.MAV_DATA_STREAM_RAW_CONTROLLER, 2),
            (mavutil.mavlink.MAV_DATA_STREAM_RC_CHANNELS, 5), # RC_CHANNELS (ELRS RSSI/LQ fallback)
        ]
        for stream_id, rate in streams:
            master.mav.request_data_stream_send(
                master.target_system,
                master.target_component,
                stream_id,
                rate,
                1
            )
        print("[+] Request data stream terkirim ke Pixhawk.")
    except Exception as e:
        print(f"[!] Gagal request data stream: {e}")

def request_param(master, name):
    """Read one parameter from the FC (used to learn FLTMODE_CH / FLTMODE1..6)."""
    try:
        master.mav.param_request_read_send(
            master.target_system,
            master.target_component,
            name.encode("utf-8"),
            -1
        )
    except Exception as e:
        print(f"[!] Gagal minta parameter {name}: {e}")

def set_arducopter_mode(master, mode_name):
    """Ganti flight mode ArduCopter (STABILIZE, ALT_HOLD, LOITER, LAND, RTL, dll)."""
    mode_map = master.mode_mapping()
    if not mode_map or mode_name not in mode_map:
        print(f"[!] Mode {mode_name} tidak ditemukan dalam mapping mode ArduCopter.")
        return False
    mode_id = mode_map[mode_name]
    master.mav.set_mode_send(
        master.target_system,
        mavutil.mavlink.MAV_MODE_FLAG_CUSTOM_MODE_ENABLED,
        mode_id
    )
    # Verify from HEARTBEAT after a few seconds; a rejected mode change (no 3D
    # fix, PreArm, AUTO still latched) is the #1 reason "RC tidak bisa menimpa".
    shared_context["mode_request"] = {"name": mode_name, "at": time.monotonic()}
    print(f"[+] Flight mode diubah ke: {mode_name} (ID: {mode_id})")
    return True

def set_pixhawk_param(master, param_name: str, param_value: float, param_type=mavutil.mavlink.MAV_PARAM_TYPE_INT8):
    """Ubah parameter di Pixhawk via MAVLink."""
    try:
        master.mav.param_set_send(
            master.target_system,
            master.target_component,
            param_name.encode('utf-8'),
            param_value,
            param_type
        )
        print(f"[+] Parameter Pixhawk di-set: {param_name} = {param_value}")
    except Exception as e:
        print(f"[!] Gagal set parameter {param_name}: {e}")

def calibrate_gyro(master):
    """Trigger kalibrasi Gyroscope Pixhawk (drone harus diam & rata)."""
    master.mav.command_long_send(
        master.target_system,
        master.target_component,
        mavutil.mavlink.MAV_CMD_PREFLIGHT_CALIBRATION,
        0,
        1,  # param1: 1 = gyro calibration
        0,  # param2: magnetometer
        0,  # param3: ground pressure (baro)
        0,  # param4: radio
        0,  # param5: accel
        0, 0
    )
    print("[+] Kalibrasi Gyroscope dikirim ke Pixhawk (pastikan drone diam)...")
    queue_web_log("[GCS] Triggered Gyro & Baro Calibration on Pixhawk (keep UAV still)...", "system")

def arm_disarm(master, arm: bool, force: bool = True):
    """Kirim perintah ARM (1) atau DISARM (0) ke Pixhawk.
    Di ArduPilot, param2 = 21196 adalah magic code untuk Force Arm / Force Disarm dari GCS.
    """
    magic_force = 21196 if force else 0
    master.mav.command_long_send(
        master.target_system,
        master.target_component,
        mavutil.mavlink.MAV_CMD_COMPONENT_ARM_DISARM,
        0,
        1 if arm else 0,
        magic_force,
        0, 0, 0, 0, 0
    )
    print(f"[+] Command {'ARM (Force=21196)' if arm else 'DISARM'} dikirim ke Pixhawk.")
    if force and arm:
        # The 21196 magic code bypasses every PreArm check — including
        # "RC not calibrated" / "no RC receiver". Tell the operator, so a dead RC
        # link is never mistaken for a working emergency override.
        queue_web_log(
            "[GCS] ARM dikirim FORCE (21196): PreArm check dilewati, "
            "termasuk cek kalibrasi/sinyal RC. Pastikan RC benar-benar aktif.",
            "warn",
            "ARMED"
        )

def start_takeoff(master, alt=None):
    """Arm -> GUIDED -> NAV_TAKEOFF, one confirmed step at a time.

    The old code fired GUIDED and NAV_TAKEOFF back-to-back. If the FC had not
    switched mode yet (or refused GUIDED because GPS was not 3D-fixed) the
    takeoff was ignored or ran in a mode that cannot hold position: the copter
    hops, then drifts and the motors fight.

    The steps are advanced from the MAVLink reader loop (advance_takeoff) so the
    thread reading HEARTBEAT/PARAM_VALUE is never blocked waiting on itself.
    """
    try:
        target_alt = float(alt if alt is not None else shared_context.get("takeoff_alt") or 5.0)
    except (TypeError, ValueError):
        target_alt = 5.0
    target_alt = max(2.0, min(50.0, target_alt))

    if not shared_context["allow_no_gps"] and int(shared_context.get("gps_fix") or 0) < 3:
        queue_web_log(
            "[GCS] TAKEOFF DITOLAK: GPS belum 3D fix "
            f"(fix={shared_context.get('gps_fix')}, sat={shared_context.get('gps_sats')}). "
            "GUIDED tidak bisa menahan posisi tanpa 3D fix -> drone akan melayang/maju. "
            "Tunggu 3D fix atau jalankan bridge dengan --allow-no-gps.",
            "warn",
            "ARMED" if shared_context["armed"] else "DISARMED"
        )
        return False

    now = time.monotonic()
    seq = {"alt": target_alt, "step": "arm", "since": now}
    shared_context["takeoff_seq"] = seq
    if not shared_context["armed"]:
        # Non-forced arm: PreArm checks must pass. A forced arm on a bench is
        # exactly how an uncalibrated copter ends up hopping and flipping.
        arm_disarm(master, True, force=False)
    else:
        seq["step"] = "guided"
        set_arducopter_mode(master, "GUIDED")
    return True

def advance_takeoff(master):
    seq = shared_context.get("takeoff_seq")
    if not seq:
        return
    now = time.monotonic()
    elapsed = now - seq["since"]
    if seq["step"] == "arm":
        if shared_context["armed"]:
            seq["step"] = "guided"
            seq["since"] = now
            set_arducopter_mode(master, "GUIDED")
            queue_web_log("[GCS] TAKEOFF: ARMED terkonfirmasi, pindah ke mode GUIDED...", "system", "ARMED")
        elif elapsed > 5.0:
            shared_context["takeoff_seq"] = None
            queue_web_log(
                "[GCS] TAKEOFF dibatalkan: FC tidak mau ARM. Cek pesan PreArm "
                "di terminal (kalibrasi, RC, battery failsafe).",
                "warn",
                "DISARMED"
            )
    elif seq["step"] == "guided":
        if shared_context["flight_mode"] == "GUIDED":
            shared_context["takeoff_seq"] = None
            target_alt = seq["alt"]
            lat = telemetry_data.get("latitude") or 0.0
            lon = telemetry_data.get("longitude") or 0.0
            master.mav.command_long_send(
                master.target_system,
                master.target_component,
                mavutil.mavlink.MAV_CMD_NAV_TAKEOFF,
                0,
                0, 0, 0, 0,
                lat, lon,
                target_alt
            )
            print(f"[+] Command NAV_TAKEOFF ({target_alt:.1f}m) dikirim dari posisi {lat:.6f},{lon:.6f}.")
            queue_web_log(
                f"[GCS] TAKEOFF -> GUIDED, target {target_alt:.1f}m. "
                "Tunggu sampai altitude stabil sebelum ganti mode.",
                "info",
                "TAKEOFF"
            )
        elif elapsed > 3.0:
            shared_context["takeoff_seq"] = None
            queue_web_log(
                f"[GCS] TAKEOFF dibatalkan: mode GUIDED tidak aktif "
                f"(masih {shared_context['flight_mode']}).",
                "warn",
                "ARMED"
            )

def start_blackbox_session():
    shared_context["blackbox"] = []
    shared_context["blackbox_last_at"] = 0.0
    shared_context["min_voltage"] = None
    shared_context["max_current"] = 0.0

def record_blackbox_sample():
    """Append one 1 Hz snapshot while armed (the GCS 'blackbox')."""
    if not shared_context.get("flight_start_time"):
        return
    now = time.monotonic()
    if now - shared_context.get("blackbox_last_at", 0.0) < BLACKBOX_INTERVAL:
        return
    shared_context["blackbox_last_at"] = now
    samples = shared_context.get("blackbox")
    if samples is None or len(samples) >= BLACKBOX_MAX_SAMPLES:
        return
    samples.append({
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "latitude": telemetry_data.get("latitude"),
        "longitude": telemetry_data.get("longitude"),
        "altitude": telemetry_data.get("altitude"),
        "roll": telemetry_data.get("roll"),
        "pitch": telemetry_data.get("pitch"),
        "yaw": telemetry_data.get("yaw"),
        "speed": telemetry_data.get("speed"),
        "battery": telemetry_data.get("battery"),
        "voltage": telemetry_data.get("voltage"),
        "current": telemetry_data.get("current"),
        "rssi": telemetry_data.get("rssi"),
        "flight_mode": shared_context.get("flight_mode"),
    })

def haversine_m(lat1, lon1, lat2, lon2):
    radius = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * radius * math.asin(math.sqrt(a))

def blackbox_distance(samples):
    total = 0.0
    for prev, cur in zip(samples, samples[1:]):
        try:
            if prev["latitude"] and cur["latitude"]:
                total += haversine_m(prev["latitude"], prev["longitude"],
                                     cur["latitude"], cur["longitude"])
        except (TypeError, KeyError):
            continue
    return round(total, 2)

def save_flight_session(http_session):
    """Persist the flight (aggregate + 1 Hz blackbox samples) on DISARM."""
    start_dt = shared_context.get("flight_start_time")
    if not start_dt:
        return
    samples = list(shared_context.get("blackbox") or [])
    end_dt = datetime.now(timezone.utc)
    avg_spd = round(shared_context["speed_sum"] / max(1, shared_context["speed_count"]), 2)
    payload = {
        "drone_id": DRONE_ID,
        "start_time": start_dt.isoformat(),
        "end_time": end_dt.isoformat(),
        "max_altitude": round(shared_context.get("max_alt", 0.0), 2),
        "avg_speed": avg_spd,
        "distance": blackbox_distance(samples) or round(
            avg_spd * (end_dt - start_dt).total_seconds(), 2
        ),
        "min_voltage": shared_context.get("min_voltage"),
        "max_current": shared_context.get("max_current"),
        "samples": samples,
    }
    shared_context["flight_start_time"] = None
    if not shared_context["token"]:
        return
    try:
        http_session.post(
            f"{shared_context['backend_url']}/api/v1/flight-logs",
            json=payload,
            headers=shared_context["headers"],
            timeout=8.0
        )
        queue_web_log(
            f"[GCS] Flight session saved to database ({len(samples)} blackbox samples).",
            "info"
        )
    except Exception as exc:
        print(f"[!] Gagal menyimpan flight log: {exc}")

def start_mission_upload(master, waypoints):
    """
    Memulai protokol MAVLink Mission Upload secara asynchronous.
    Respon MISSION_REQUEST_INT & MISSION_ACK ditangani oleh mavlink_reader_thread.
    """
    if not waypoints:
        print("[!] Daftar waypoint kosong. Mengabaikan upload.")
        return
    shared_context["pending_waypoints"] = list(waypoints)
    shared_context["uploading_mission"] = True
    shared_context["mission_upload_phase"] = "clearing"
    shared_context["mission_upload_started_at"] = time.monotonic()
    shared_context["mission_upload_last_progress"] = time.monotonic()
    total_count = len(waypoints) + 1  # Index 0 adalah Home Location / Takeoff
    print(f"\n[MISSION] Memulai upload {len(waypoints)} waypoint ke Pixhawk (Total item: {total_count})...")
    queue_web_log(f"[GCS] Uploading {len(waypoints)} waypoints to Pixhawk EEPROM...", "system", mission_upload_status="pending")
    try:
        master.mav.mission_clear_all_send(
            master.target_system,
            master.target_component,
            mavutil.mavlink.MAV_MISSION_TYPE_MISSION
        )
    except Exception as e:
        print(f"[!] Error inisiasi upload waypoint: {e}")
        finish_mission_upload(
            "error",
            f"[GCS] Mission Upload Error: {e}",
            "warn"
        )

def send_mission_count(master):
    """Move to the 'uploading' phase and announce the item count."""
    total_count = len(shared_context["pending_waypoints"]) + 1
    shared_context["mission_upload_phase"] = "uploading"
    shared_context["mission_upload_last_progress"] = time.monotonic()
    try:
        master.mav.mission_count_send(
            master.target_system,
            master.target_component,
            total_count,
            mavutil.mavlink.MAV_MISSION_TYPE_MISSION
        )
        print(f"[MISSION] Sending {total_count} mission items.")
    except Exception as exc:
        finish_mission_upload(
            "error",
            f"[GCS] Failed to send mission count: {exc}",
            "warn"
        )

def finish_mission_upload(status, message, log_type):
    shared_context["uploading_mission"] = False
    shared_context["mission_upload_phase"] = None
    shared_context["mission_upload_started_at"] = None
    shared_context["mission_upload_last_progress"] = 0.0
    shared_context["pending_waypoints"] = []
    queue_web_log(message, log_type, mission_upload_status=status)

def handle_mission_ack(master, msg):
    phase = shared_context.get("mission_upload_phase")
    if phase == "clearing":
        if msg.type != mavutil.mavlink.MAV_MISSION_ACCEPTED:
            finish_mission_upload(
                "error",
                f"[PIXHAWK] Mission clear rejected (ACK: {msg.type}).",
                "warn"
            )
            return
        send_mission_count(master)
    elif phase == "uploading":
        waypoints = shared_context.get("pending_waypoints", [])
        if msg.type == mavutil.mavlink.MAV_MISSION_ACCEPTED:
            print(f"\n[+] ✅ SEMUA {len(waypoints)} WAYPOINT BERHASIL DISIMPAN KE PIXHAWK!")
            finish_mission_upload(
                "success",
                f"[PIXHAWK] Mission Loaded Successfully ({len(waypoints)} Waypoints)",
                "info"
            )
        else:
            print(f"\n[!] ❌ Gagal upload mission: MAV_MISSION_ACK type = {msg.type}")
            finish_mission_upload(
                "error",
                f"[PIXHAWK] Mission Upload Failed (ACK: {msg.type})",
                "warn"
            )

def execute_command(master, cmd, data=None):
    data = data or {}
    cmd = cmd.strip().upper()
    print(f"\n[COMMAND DARI GCS]: >>> {cmd} <<<")
    if cmd == "ARM":
        # Non-forced by default: bypassing PreArm (21196) hides calibration,
        # RC and battery faults that make the motors unstable after takeoff.
        arm_disarm(master, True, force=bool(data.get("force")))
    elif cmd == "FORCE_ARM":
        arm_disarm(master, True, force=True)
    elif cmd == "DISARM":
        arm_disarm(master, False)
    elif cmd in ("CALIBRATE", "CALIBRATE_GYRO"):
        calibrate_gyro(master)
    elif cmd == "INIT_POWER_MODULE":
        configure_power_module(master, data or None)
    elif cmd in ("SET_BATT_CALIBRATION", "CALIBRATE_BATTERY"):
        overrides = {
            "BATT_VOLT_MULT": data.get("volt_mult"),
            "BATT_AMP_PERVLT": data.get("amp_per_volt"),
            "BATT_CAPACITY": data.get("capacity"),
        }
        shared_context["batt"].update({k: float(v) for k, v in overrides.items() if v is not None})
        if data.get("cells"):
            shared_context["batt_cells"] = int(data["cells"])
        configure_power_module(master, overrides)
    elif cmd == "TAKEOFF":
        start_takeoff(master, data.get("altitude"))
    elif cmd in ("START_MISSION", "AUTO"):
        if not shared_context["armed"]:
            queue_web_log(
                "[GCS] AUTO dibatalkan: drone belum ARM.",
                "warn",
                "DISARMED"
            )
            return
        set_arducopter_mode(master, "AUTO")
        queue_web_log("[PIXHAWK] Auto Mission Started (Mode: AUTO)", "info", "FLYING")
    elif cmd == "LAND":
        set_arducopter_mode(master, "LAND")
    elif cmd in ("RTL", "RTH"):
        set_arducopter_mode(master, "RTL")
    elif cmd in ("TAKEOVER", "FORCE_MANUAL", "MANUAL", "LOITER", "ALT_HOLD", "STABILIZE", "POSHOLD", "GUIDED"):
        # Emergency takeover path. In ArduCopter AUTO the roll/pitch/throttle
        # sticks are ignored by design, so the ONLY way to force control is to
        # leave AUTO first; after that the RC sticks (or RC_CHANNELS_OVERRIDE)
        # drive the aircraft. LOITER keeps altitude+position, ALT_HOLD/STABILIZE
        # are the fallback when GPS is degraded.
        target_mode = "LOITER" if cmd in ("TAKEOVER", "FORCE_MANUAL", "MANUAL") else cmd
        set_arducopter_mode(master, target_mode)
        if target_mode != "GUIDED":
            queue_web_log(
                f"[GCS] EMERGENCY TAKEOVER -> {target_mode}. AUTO dibatalkan, "
                f"kendali manual (stik RC) aktif.",
                "warn",
                "FLYING"
            )
    else:
        print(f"[!] Command tidak dikenal: {cmd}")

async def websocket_command_task(master, backend_url):
    ws_base = backend_url.rstrip("/").replace("https://", "wss://").replace("http://", "ws://") + "/ws/telemetry"
    while shared_context["running"]:
        try:
            # The command channel now requires a valid access token. Make sure we
            # have a fresh one before (re)connecting so authentication succeeds.
            if not shared_context.get("token"):
                refresh_token()
            token = shared_context.get("token")
            ws_url = f"{ws_base}?token={token}" if token else ws_base
            print(f"[WS] Menghubungkan ke backend command channel: {ws_base}...")
            async with websockets.connect(ws_url) as ws:
                print("[WS] Terhubung! Siap menerima tombol kontrol dari Web GCS.")
                queue_web_log("Pixhawk 2.4.8 (433MHz Telemetry) connected to GCS.", "system", "ARMED" if shared_context["armed"] else "DISARMED")

                async def sender_loop():
                    while shared_context["running"]:
                        items = []
                        with ws_queue_lock:
                            if ws_outgoing_queue:
                                items = list(ws_outgoing_queue)
                                ws_outgoing_queue.clear()
                        for item in items:
                            await ws.send(json.dumps(item))
                        await asyncio.sleep(0.05)

                sender_task = asyncio.create_task(sender_loop())
                try:
                    async for message in ws:
                        if not shared_context["running"]:
                            break
                        try:
                            msg = json.loads(message)
                            if msg.get("event") == "command":
                                cmd_data = msg.get("data", {})
                                cmd = cmd_data.get("command")
                                if cmd:
                                    # Hand off to the MAVLink reader thread: it is
                                    # the only thread allowed to write to the FC.
                                    queue_command(cmd, cmd_data)
                            elif msg.get("event") == "upload_mission":
                                mission_data = msg.get("data", {})
                                wps = mission_data.get("waypoints", [])
                                if wps:
                                    shared_context["mission_upload_request"] = wps
                        except Exception as e:
                            print(f"[WS] Error parsing: {e}")
                finally:
                    sender_task.cancel()
        except Exception:
            if shared_context["running"]:
                # The access token may have expired while disconnected; re-login
                # before the next attempt, otherwise the handshake keeps failing.
                refresh_token()
                await asyncio.sleep(2.0)

def mavlink_reader_thread(master):
    """Membaca paket MAVLink dari Telemetry 433MHz."""
    print("[+] MAVLink reader thread aktif. Membaca telemetri dari Pixhawk...")
    last_disp = 0
    http_session = requests.Session()

    while shared_context["running"]:
        try:
            # MAVLink commands arrive from the asyncio WebSocket task; execute
            # them here so there is exactly one writer to the FC.
            pending_cmd = take_command()
            if pending_cmd:
                execute_command(master, pending_cmd["command"], pending_cmd.get("data"))

            pending_upload = shared_context.get("mission_upload_request")
            if pending_upload and not shared_context.get("uploading_mission"):
                shared_context["mission_upload_request"] = None
                start_mission_upload(master, pending_upload)

            advance_takeoff(master)

            upload_started_at = shared_context.get("mission_upload_started_at")
            if upload_started_at and time.monotonic() - upload_started_at > 30:
                finish_mission_upload(
                    "error",
                    "[PIXHAWK] Mission upload timed out waiting for a MAVLink response.",
                    "warn"
                )
            # Some ArduCopter builds never ACK MISSION_CLEAR_ALL. Waiting forever
            # is why the upload used to hang; fall through to MISSION_COUNT after
            # 3 s of silence.
            elif (shared_context.get("mission_upload_phase") == "clearing"
                  and upload_started_at
                  and time.monotonic() - upload_started_at > 3.0):
                queue_web_log(
                    "[PIXHAWK] No ACK for mission clear; sending mission count anyway.",
                    "system",
                    mission_upload_status="pending"
                )
                send_mission_count(master)
            elif (shared_context.get("mission_upload_phase") == "uploading"
                  and time.monotonic() - shared_context.get("mission_upload_last_progress", 0.0) > 5.0):
                queue_web_log(
                    "[PIXHAWK] Waiting for next MISSION_REQUEST from FC...",
                    "system",
                    mission_upload_status="pending"
                )
                shared_context["mission_upload_last_progress"] = time.monotonic()

            # Verify that the last mode change actually took effect. A silently
            # rejected mode change is exactly what makes "RC tidak bisa menimpa"
            # look like a dead RC link.
            mode_req = shared_context.get("mode_request")
            if mode_req and time.monotonic() - mode_req["at"] > 3.0:
                shared_context["mode_request"] = None
                if shared_context["flight_mode"] != mode_req["name"]:
                    queue_web_log(
                        f"[PIXHAWK] Mode {mode_req['name']} TIDAK diterapkan "
                        f"(masih {shared_context['flight_mode']}). Cek: posisi saklar "
                        f"FLTMODE_CH={shared_context.get('mode_switch_ch')} di RC, "
                        f"3D GPS fix, atau PreArm message di atas.",
                        "warn"
                    )
                else:
                    queue_web_log(
                        f"[PIXHAWK] Mode {mode_req['name']} aktif - kendali manual siap.",
                        "info"
                    )

            # Re-request the RC mode-switch params a few times: PARAM_VALUE frames
            # are easily lost on a noisy 433MHz link, and without them the takeover
            # diagnostics cannot say which switch slot maps to which mode.
            if shared_context.get("fltmode_param_tries", 0) < 6:
                rc_params_known = (
                    shared_context.get("mode_switch_ch") is not None
                    and len(shared_context.get("mode_slots") or {}) >= 6
                )
                if not rc_params_known and time.monotonic() - shared_context.get("fltmode_param_at", 0.0) > 5.0:
                    shared_context["fltmode_param_tries"] = shared_context.get("fltmode_param_tries", 0) + 1
                    shared_context["fltmode_param_at"] = time.monotonic()
                    request_param(master, "FLTMODE_CH")
                    for slot in range(1, 7):
                        request_param(master, f"FLTMODE{slot}")

            msg = master.recv_match(blocking=True, timeout=0.5)
            if not msg:
                continue

            msg_type = msg.get_type()

            if msg_type in ('MISSION_REQUEST', 'MISSION_REQUEST_INT'):
                if shared_context.get("mission_upload_phase") == "uploading" and shared_context.get("pending_waypoints"):
                    shared_context["mission_upload_last_progress"] = time.monotonic()
                    seq = msg.seq
                    wps = shared_context["pending_waypoints"]
                    total_count = len(wps) + 1
                    if seq == 0:
                        lat0 = telemetry_data["latitude"] if telemetry_data["latitude"] != 0.0 else wps[0].get("lat", 0.0)
                        lon0 = telemetry_data["longitude"] if telemetry_data["longitude"] != 0.0 else wps[0].get("lng", 0.0)
                        master.mav.mission_item_int_send(
                            master.target_system,
                            master.target_component,
                            0,
                            mavutil.mavlink.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT,
                            mavutil.mavlink.MAV_CMD_NAV_TAKEOFF,
                            1, 1, 0, 0, 0, 0,
                            int(lat0 * 1e7),
                            int(lon0 * 1e7),
                            float(wps[0].get("alt", 15.0)),
                            mavutil.mavlink.MAV_MISSION_TYPE_MISSION
                        )
                        print(f"  -> Terkirim WP #0 (Home/Takeoff): Alt {wps[0].get('alt', 15.0)}m")
                    elif seq < total_count:
                        wp = wps[seq - 1]
                        master.mav.mission_item_int_send(
                            master.target_system,
                            master.target_component,
                            seq,
                            mavutil.mavlink.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT,
                            mavutil.mavlink.MAV_CMD_NAV_WAYPOINT,
                            0, 1, 0, 2.0, 0, 0,
                            int(wp["lat"] * 1e7),
                            int(wp["lng"] * 1e7),
                            float(wp.get("alt", 15.0)),
                            mavutil.mavlink.MAV_MISSION_TYPE_MISSION
                        )
                        print(f"  -> Terkirim WP #{seq}: Lat {wp['lat']:.6f}, Lng {wp['lng']:.6f}, Alt {wp.get('alt', 15.0)}m")
                    if seq == 0 or seq == total_count - 1 or seq % 10 == 0:
                        queue_web_log(
                            f"[GCS] Mission item {seq + 1}/{total_count} sent to Pixhawk...",
                            "system",
                            mission_upload_status="pending"
                        )

            elif msg_type == 'MISSION_ACK':
                handle_mission_ack(master, msg)

            elif msg_type == 'HEARTBEAT':
                if msg.autopilot == mavutil.mavlink.MAV_AUTOPILOT_INVALID:
                    continue
                # Custom flight mode name first, so state change logs can name it.
                mode_map = master.mode_mapping() or {}
                current_mode_name = None
                for name, mid in mode_map.items():
                    if mid == msg.custom_mode:
                        current_mode_name = name
                        break
                if current_mode_name and current_mode_name != shared_context["flight_mode"]:
                    prev_mode = shared_context["flight_mode"]
                    shared_context["flight_mode"] = current_mode_name
                    pwm = shared_context.get("rc_modeswitch_pwm")
                    ch = shared_context.get("mode_switch_ch") or 5
                    if pwm:
                        slot = rc_mode_slot(pwm)
                        source = f"saklar RC CH{ch}={pwm}us, slot {slot}"
                    else:
                        source = f"saklar RC CH{ch} (belum ada sinyal RC)"
                    queue_web_log(
                        f"[RC] Flight Mode {prev_mode} -> {current_mode_name} ({source})",
                        "system"
                    )
                # Status armed / disarmed
                is_armed = bool(msg.base_mode & mavutil.mavlink.MAV_MODE_FLAG_SAFETY_ARMED)
                if is_armed != shared_context["armed"]:
                    shared_context["armed"] = is_armed
                    state_str = "ARMED" if is_armed else "DISARMED"
                    queue_web_log(
                        f"[PIXHAWK] Motor State Changed -> {state_str}",
                        "info" if is_armed else "warn",
                        state_str
                    )
                    if is_armed:
                        shared_context["flight_start_time"] = datetime.now(timezone.utc)
                        shared_context["max_alt"] = telemetry_data["altitude"]
                        shared_context["speed_sum"] = 0.0
                        shared_context["speed_count"] = 0
                        start_blackbox_session()
                    else:
                        shared_context["takeoff_seq"] = None
                        save_flight_session(http_session)
                record_blackbox_sample()

            elif msg_type == 'ATTITUDE':
                # Convert radians ke derajat; yaw dinormalisasi ke 0..360
                telemetry_data["roll"] = round(math.degrees(msg.roll), 1)
                telemetry_data["pitch"] = round(math.degrees(msg.pitch), 1)
                telemetry_data["yaw"] = normalize_heading(math.degrees(msg.yaw))

            elif msg_type == 'GLOBAL_POSITION_INT':
                lat_val = round(msg.lat / 1e7, 6)
                lon_val = round(msg.lon / 1e7, 6)
                if lat_val != 0.0 or lon_val != 0.0:
                    telemetry_data["latitude"] = lat_val
                    telemetry_data["longitude"] = lon_val
                telemetry_data["altitude"] = round(msg.relative_alt / 1000.0, 2)  # mm ke meter
                # hdg: compass heading in centidegrees, 65535 = unknown
                if getattr(msg, "hdg", 65535) != 65535:
                    telemetry_data["yaw"] = normalize_heading(msg.hdg / 100.0)
                if shared_context.get("flight_start_time"):
                    shared_context["max_alt"] = max(shared_context.get("max_alt", 0.0), telemetry_data["altitude"])

            elif msg_type == 'GPS_RAW_INT':
                # Pembacaan langsung dari modul GPS fisik (u-blox M8N/M9N/Here)
                fix_type = msg.fix_type  # 0:No GPS, 1:No Fix, 2:2D Fix, 3:3D Fix, 4:DGPS, 5:RTK
                sats = msg.satellites_visible if msg.satellites_visible != 255 else 0
                hdop = round(msg.eph / 100.0, 2) if getattr(msg, "eph", 65535) != 65535 else 99.9
                raw_lat = round(msg.lat / 1e7, 6)
                raw_lon = round(msg.lon / 1e7, 6)

                # Update koordinat dari modul GPS jika EKF GLOBAL_POSITION_INT belum keluar
                if raw_lat != 0.0 or raw_lon != 0.0:
                    telemetry_data["latitude"] = raw_lat
                    telemetry_data["longitude"] = raw_lon

                fix_names = {
                    0: "NO_GPS_MODULE (Cek Kabel Port GPS)",
                    1: "NO_FIX (Mencari Satelit...)",
                    2: "2D_FIX",
                    3: "3D_FIX (GPS Ready)",
                    4: "DGPS_FIX",
                    5: "RTK_FLOAT",
                    6: "RTK_FIXED"
                }
                prev_fix = shared_context.get("gps_fix", -1)
                prev_sats = shared_context.get("gps_sats", -1)
                shared_context["gps_fix"] = fix_type
                shared_context["gps_sats"] = sats
                shared_context["gps_hdop"] = hdop

                # Kirim log ke Web GCS setiap kali status fix berubah atau jumlah satelit naik/turun
                if fix_type != prev_fix or abs(sats - prev_sats) >= 2:
                    fix_label = fix_names.get(fix_type, f"FIX_{fix_type}")
                    log_level = "info" if fix_type >= 3 else ("warn" if fix_type == 0 else "system")
                    print(f"\n[GPS MODULE] Status: {fix_label} | Satelit: {sats} | HDOP: {hdop} | Lat: {raw_lat}, Lon: {raw_lon}")
                    queue_web_log(
                        f"[GPS] {fix_label} | Satellites: {sats} | HDOP: {hdop} ({raw_lat:.6f}, {raw_lon:.6f})",
                        log_level
                    )

            elif msg_type == 'VFR_HUD':
                telemetry_data["speed"] = round(msg.groundspeed, 1)
                # heading: 0..359 degrees (VFR_HUD uses this as compass heading)
                if 0 <= msg.heading < 360:
                    telemetry_data["yaw"] = normalize_heading(msg.heading)
                if shared_context.get("flight_start_time"):
                    shared_context["speed_sum"] += telemetry_data["speed"]
                    shared_context["speed_count"] += 1
                # Jika altitude GPS belum valid, pakai barometric altitude dari VFR_HUD
                if telemetry_data["altitude"] == 0.0:
                    telemetry_data["altitude"] = round(msg.alt, 2)

            elif msg_type == 'SYS_STATUS':
                if msg.battery_remaining != -1:
                    telemetry_data["battery"] = float(msg.battery_remaining)
                voltage_mv = getattr(msg, "voltage_battery", 0xFFFF)
                if 0 < voltage_mv < 0xFFFF:
                    telemetry_data["voltage"] = round(voltage_mv / 1000.0, 2)
                # SYS_STATUS.current_battery is in centi-amps; -1 = unsupported.
                current_ca = getattr(msg, "current_battery", -1)
                if 0 <= current_ca < 32767:
                    telemetry_data["current"] = round(current_ca / 100.0, 2)
                apply_battery_fallback()
                record_battery_extremes()

            elif msg_type == 'BATTERY_STATUS':
                remaining = getattr(msg, "battery_remaining", -1)
                if 0 <= remaining <= 100:
                    telemetry_data["battery"] = float(remaining)
                voltages = [v for v in getattr(msg, "voltages", []) if 0 < v < 0xFFFF]
                if voltages:
                    telemetry_data["voltage"] = round(sum(voltages) / 1000.0, 2)
                current_ca = getattr(msg, "current_battery", -1)
                if 0 <= current_ca < 32767:
                    telemetry_data["current"] = round(current_ca / 100.0, 2)
                apply_battery_fallback()
                record_battery_extremes()

            elif msg_type == 'RADIO_STATUS':
                # Dikirim oleh modem telemetri (SiK 433MHz) atau receiver ELRS
                # (ExpressLRS MAVLink mode, ~100Hz) langsung ke link MAVLink.
                shared_context["last_radio_status_at"] = time.time()
                raw_rssi = msg.rssi
                raw_noise = msg.noise
                rem_rssi = getattr(msg, "remrssi", 0)
                rem_noise = getattr(msg, "remnoise", 0)

                # ExpressLRS encoding:
                #   rssi      = uplink Link Quality * 2.55 (0..255)
                #   remrssi   = uplink RSSI magnitude (positive dBm)
                #   noise     = uplink SNR (int8)
                #   remnoise  = 0
                if rem_noise == 0 and 0 < rem_rssi <= 130 and (raw_noise <= 40 or raw_noise >= 216):
                    telemetry_data["rssi"] = -int(rem_rssi)
                    snr = raw_noise - 256 if raw_noise > 127 else raw_noise
                    telemetry_data["snr"] = float(snr)
                    telemetry_data["lq"] = int(round(raw_rssi / 2.55))
                else:
                    # SiK / RFD 433MHz: rssi & noise 0..255, dBm = (raw / 1.9) - 127
                    telemetry_data["rssi"] = int((raw_rssi / 1.9) - 127) if raw_rssi > 0 else 0
                    telemetry_data["snr"] = round(float(raw_rssi - raw_noise) / 1.9, 1)
                    telemetry_data["lq"] = None

            elif msg_type == 'RC_CHANNELS':
                # Fallback: ArduPilot mengirim RSSI receiver (0..254, 254 = terbaik)
                # di RC_CHANNELS.rssi bila tidak ada RADIO_STATUS (mis. CRSF/ELRS
                # tanpa mode MAVLink penuh). Nilai dBm adalah estimasi.
                shared_context["rc_last_seen"] = time.time()
                if time.time() - shared_context.get("last_radio_status_at", 0.0) > 3.0:
                    rc_rssi = getattr(msg, "rssi", 0)
                    if 0 < rc_rssi < 255:
                        telemetry_data["rssi"] = int(round(-120 + (rc_rssi / 254.0) * 70))
                        telemetry_data["lq"] = int(round(rc_rssi / 254.0 * 100))

                # Flight-mode switch watch: proves the physical RC is (a) received
                # by the FC and (b) actually mapped to a mode change.
                switch_ch = int(shared_context.get("mode_switch_ch") or 5)
                pwm = getattr(msg, f"chan{switch_ch}_raw", 0)
                if pwm > 0:
                    prev_pwm = shared_context.get("rc_modeswitch_pwm")
                    if prev_pwm is None or abs(pwm - prev_pwm) > 20:
                        shared_context["rc_modeswitch_pwm"] = pwm
                        slot = rc_mode_slot(pwm)
                        mode_id = shared_context.get("mode_slots", {}).get(slot)
                        mode_label = mode_name_for_id(master, mode_id) if mode_id is not None else "belum diketahui"
                        queue_web_log(
                            f"[RC] Mode switch CH{switch_ch} = {pwm}us -> slot {slot} "
                            f"({mode_label})",
                            "system"
                        )

            elif msg_type == 'PARAM_VALUE':
                pname = msg.param_id
                if isinstance(pname, bytes):
                    pname = pname.decode("utf-8", errors="ignore")
                pname = pname.strip("\x00").strip()
                pvalue = getattr(msg, "param_value", 0)
                if pname == "FLTMODE_CH" and 0 < int(pvalue) <= 16:
                    shared_context["mode_switch_ch"] = int(pvalue)
                    print(f"\n[RC] Saklar flight mode fisik ada di channel {int(pvalue)} (FLTMODE_CH).")
                elif len(pname) == 9 and pname.startswith("FLTMODE") and pname[-1] in "123456":
                    slot = int(pname[-1])
                    mode_id = int(pvalue)
                    shared_context["mode_slots"][slot] = mode_id
                    # mode_id 0 is STABILIZE — a valid slot value, so log it too.
                    queue_web_log(
                        f"[RC] Slot saklar {slot} -> {mode_name_for_id(master, mode_id)}",
                        "system"
                    )
                elif pname in ("BATT_MONITOR", "BATT_VOLT_MULT", "BATT_AMP_PERVLT",
                               "BATT_CAPACITY", "BATT_VOLT_PIN", "BATT_CURR_PIN"):
                    shared_context.setdefault("batt_params_seen", {})[pname] = round(float(pvalue), 3)
                    shared_context.setdefault("batt", {})[pname] = float(pvalue)
                    if len(shared_context["batt_params_seen"]) >= 4 and not shared_context.get("batt_config_logged"):
                        shared_context["batt_config_logged"] = True
                        log_battery_config()

            elif msg_type == 'COMMAND_ACK':
                ack_map = {
                    0: "ACCEPTED (Berhasil!)",
                    1: "TEMPORARILY_REJECTED (Ditolak Sementara)",
                    2: "DENIED (Ditolak!)",
                    3: "UNSUPPORTED (Tidak Didukung)",
                    4: "FAILED (Gagal! Cek pesan PreArm)",
                    5: "IN_PROGRESS (Sedang Diproses)",
                    6: "CANCELLED (Dibatalkan)"
                }
                cmd_names = {
                    400: "ARM/DISARM",
                    22: "TAKEOFF",
                    21: "LAND",
                    20: "RTL",
                    176: "SET_MODE"
                }
                cmd_label = cmd_names.get(msg.command, f"CMD_{msg.command}")
                res_str = ack_map.get(msg.result, f"RESULT_{msg.result}")
                print(f"\n[PIXHAWK ACK] {cmd_label} ({msg.command}) -> {res_str}")
                log_type = "info" if msg.result == 0 else "warn"
                state_str = "ARMED" if shared_context["armed"] else "DISARMED"
                queue_web_log(f"[PIXHAWK ACK] {cmd_label} -> {res_str}", log_type, state_str)

            elif msg_type == 'STATUSTEXT':
                text = msg.text.strip() if isinstance(msg.text, str) else msg.text.decode('utf-8', errors='ignore').strip()
                if text:
                    print(f"\n[PIXHAWK MSG] {text}")
                    is_warn = any(k in text.lower() for k in ("prearm", "failsafe", "disarm", "error", "fail", "bad", "not"))
                    state_str = "ARMED" if shared_context["armed"] else "DISARMED"
                    queue_web_log(f"[PIXHAWK] {text}", "warn" if is_warn else "system", state_str)
                    
                    # Auto trigger gyro calibration jika terdeteksi uncalibrated
                    if "gyros not calibrated" in text.lower() and not shared_context.get("gyro_calibrated"):
                        shared_context["gyro_calibrated"] = True
                        calibrate_gyro(master)

            # Display status ke console per 100ms & kirim GCS heartbeat per 1s
            now = time.time()
            if int(now) != int(last_disp):
                try:
                    master.mav.heartbeat_send(
                        mavutil.mavlink.MAV_TYPE_GCS,
                        mavutil.mavlink.MAV_AUTOPILOT_INVALID,
                        0, 0, mavutil.mavlink.MAV_STATE_ACTIVE
                    )
                except Exception:
                    pass
            if now - last_disp >= 0.1:
                arm_str = "ARMED" if shared_context["armed"] else "DISARMED"
                mode_str = shared_context["flight_mode"]
                rc_age = now - shared_context.get("rc_last_seen", 0.0)
                if rc_age < 3.0:
                    rc_str = f"RC:{shared_context.get('rc_modeswitch_pwm') or '?'}us"
                else:
                    rc_str = "RC:NONE!"
                fix_short = {0: "NoGPS", 1: "NoFix", 2: "2DFix", 3: "3DFix", 4: "DGPS", 5: "RTK"}.get(shared_context.get("gps_fix", 0), "GPS?")
                sats_num = shared_context.get("gps_sats", 0)
                v = telemetry_data.get("voltage")
                c = telemetry_data.get("current")
                batt_extra = f"{v:.2f}V" if v else "?.??V"
                batt_extra += f" {c:.1f}A" if c is not None else " ?.?A"
                print(
                    f"\r[{arm_str:8s}|{mode_str:9s}] "
                    f"R:{telemetry_data['roll']:5.1f}° P:{telemetry_data['pitch']:5.1f}° Y:{telemetry_data['yaw']:5.1f}° | "
                    f"GPS:{fix_short}({sats_num}sat) {telemetry_data['latitude']:.5f},{telemetry_data['longitude']:.5f} | "
                    f"Alt:{telemetry_data['altitude']:5.1f}m Spd:{telemetry_data['speed']:4.1f}m/s | "
                    f"Bat:{telemetry_data['battery']:3.0f}% {batt_extra} | "
                    f"RSSI:{telemetry_data['rssi']}dBm {rc_str}  ",
                    end="", flush=True
                )
                last_disp = now
                record_blackbox_sample()

                # POST ke backend (auto-login / retry jika backend baru menyala)
                if not shared_context["token"]:
                    if int(now) % 5 == 0:  # Coba login ulang tiap 5 detik
                        refresh_token()
                if shared_context["token"]:
                    try:
                        res = http_session.post(
                            f"{shared_context['backend_url']}/api/v1/telemetry",
                            json=telemetry_data,
                            headers=shared_context["headers"],
                            timeout=0.5  # ponytail: blocking POST in reader thread; queue it if VPS latency high
                        )
                        if res.status_code == 401:
                            refresh_token()
                    except requests.exceptions.RequestException:
                        pass

        except Exception as e:
            if shared_context["running"]:
                time.sleep(0.01)

def resolve_connection(args):
    """Return (mavlink_connection_string, is_network).

    Serial: COM8 / /dev/ttyUSB0.
    WiFi module (UDP): --udp-port 14550 -> udpin:0.0.0.0:14550, or an explicit
    --port udpin:0.0.0.0:14550 | udpout:192.168.4.1:14550 | tcp:192.168.4.1:5760.
    """
    if getattr(args, "udp_port", None):
        return f"udpin:0.0.0.0:{int(args.udp_port)}", True
    port = (args.port or "").strip()
    if port.startswith("udp:"):
        rest = port[4:]
        if rest.isdigit():
            return f"udpin:0.0.0.0:{rest}", True
        return f"udpout:{rest}", True
    scheme = port.split(":", 1)[0].lower()
    if scheme in ("udpin", "udpout", "udpbcast", "udp", "tcp", "tcpin", "tcpout"):
        return port, True
    return port, False

def main():
    parser = argparse.ArgumentParser(description="Aero-Link GCS - Pixhawk Telemetry Bridge (Serial 433MHz / WiFi UDP)")
    parser.add_argument("--port", type=str, default=DEFAULT_PORT, help="COM port (default: COM8), or udpin:0.0.0.0:14550 / udpout:IP:PORT / tcp:IP:PORT")
    parser.add_argument("--baud", type=int, default=DEFAULT_BAUD, help="Baud rate for serial port (default: 57600)")
    parser.add_argument("--udp-port", type=int, default=None, help="Listen for MAVLink over WiFi UDP on 0.0.0.0:<port> (e.g. 14550)")
    parser.add_argument("--url", type=str, default=DEFAULT_BACKEND_URL, help="Backend URL (default: http://127.0.0.1:8000)")
    parser.add_argument("--disarm-delay", type=int, default=0, help="Auto disarm delay in seconds (0 = disabled, default: 0)")
    parser.add_argument("--takeoff-alt", type=float, default=5.0, help="Default TAKEOFF altitude in meters (default: 5)")
    parser.add_argument("--allow-no-gps", action="store_true", help="Allow GUIDED takeoff without 3D GPS fix (dangerous)")
    parser.add_argument("--batt-monitor", type=int, default=4, help="BATT_MONITOR value written at start (4 = analog volt+current, default 4)")
    parser.add_argument("--batt-volt-mult", type=float, default=10.1, help="BATT_VOLT_MULT calibration (default 10.1)")
    parser.add_argument("--batt-amp-pervlt", type=float, default=17.0, help="BATT_AMP_PERVLT calibration (default 17.0)")
    parser.add_argument("--batt-capacity", type=float, default=5200.0, help="BATT_CAPACITY in mAh (default 5200)")
    parser.add_argument("--batt-cells", type=int, default=3, help="LiPo cell count for voltage->%% estimate (default 3)")
    parser.add_argument("--no-power-init", action="store_true", help="Do not write power module params at startup")
    args = parser.parse_args()

    args.url = args.url.rstrip("/")
    shared_context["backend_url"] = args.url
    shared_context["allow_no_gps"] = args.allow_no_gps
    shared_context["takeoff_alt"] = args.takeoff_alt
    shared_context["batt_cells"] = args.batt_cells
    shared_context["batt"].update({
        "BATT_MONITOR": float(args.batt_monitor),
        "BATT_VOLT_MULT": float(args.batt_volt_mult),
        "BATT_AMP_PERVLT": float(args.batt_amp_pervlt),
        "BATT_CAPACITY": float(args.batt_capacity),
    })

    conn_str, is_network = resolve_connection(args)
    print("=" * 68)
    print("  AERO-LINK GCS: Pixhawk Telemetry Bridge")
    print(f"  Link: {conn_str} ({'WiFi UDP/TCP' if is_network else f'Serial @ {args.baud}'})")
    print(f"  Backend: {args.url}")
    print(f"  Power module: {'disabled (--no-power-init)' if args.no_power_init else f'auto-init BATT_MONITOR={args.batt_monitor}'}")
    print("=" * 68)

    # Auth backend
    if not refresh_token():
        print("[!] Backend FastAPI tidak terdeteksi atau login gagal. Bridge tetap berjalan membaca telemetri...")
    else:
        print("[+] Berhasil terotentikasi dengan backend FastAPI.")

    # Hubungkan ke flight controller: serial radio / WiFi UDP
    if is_network:
        print(f"[~] Membuka link jaringan: {conn_str}...")
        try:
            master = mavutil.mavlink_connection(conn_str)
        except Exception as e:
            print(f"[-] Gagal membuka link {conn_str}: {e}")
            sys.exit(1)
    else:
        print(f"[~] Membuka port {conn_str} @ {args.baud} baud...")
        try:
            master = mavutil.mavlink_connection(conn_str, baud=args.baud)
        except Exception as e:
            print(f"[-] Gagal membuka port {conn_str}: {e}")
            sys.exit(1)

    print("[~] Menunggu Heartbeat dari flight controller...")
    hb = master.wait_heartbeat(timeout=15)
    if not hb:
        print("[-] Timeout: Tidak menerima Heartbeat dari FC. Periksa kabel/radio/port UDP.")
        sys.exit(1)

    print(f"[+] Heartbeat terdeteksi! Autopilot Type: {hb.autopilot}, System: {master.target_system}")
    request_message_streams(master)
    request_battery_stream(master)
    # Learn which RC channel carries the flight-mode switch + what each switch
    # slot selects. This is what the operator needs to know for an RC takeover.
    request_param(master, "FLTMODE_CH")
    for slot in range(1, 7):
        request_param(master, f"FLTMODE{slot}")
    # DISARM_DELAY is an INT16 param; send it as REAL32 so the FC accepts it.
    set_pixhawk_param(master, "DISARM_DELAY", args.disarm_delay, mavutil.mavlink.MAV_PARAM_TYPE_REAL32)
    request_battery_params(master)
    if not args.no_power_init:
        configure_power_module(master)

    # Thread pembaca MAVLink
    reader_thread = threading.Thread(target=mavlink_reader_thread, args=(master,), daemon=True)
    reader_thread.start()

    # Async task WebSocket untuk command di thread utama
    try:
        asyncio.run(websocket_command_task(master, args.url))
    except KeyboardInterrupt:
        print("\n[!] Bridge dihentikan oleh pengguna.")
    finally:
        shared_context["running"] = False
        # Save the flight in progress so a Ctrl-C mid-flight is not lost.
        if shared_context.get("flight_start_time"):
            save_flight_session(requests.Session())
        master.close()
        print("[+] Link ditutup. Selesai.")

if __name__ == "__main__":
    main()
