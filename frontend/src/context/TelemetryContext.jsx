import { createContext, useContext, useState, useEffect, useRef } from "react";
import { getLatestTelemetry, getTelemetryHistory, uploadMissionApi, getLatestMissionApi, getFlightLogsApi, deleteFlightLogApi } from "../api/telemetryApi";
import { connectWebSerial, isWebSerialSupported } from "../services/webSerialMavlink";
import { normalizeHeading } from "../utils/heading";

const TelemetryContext = createContext(null);

const DEFAULT_SETTINGS = {
  wsUrl: import.meta.env.VITE_WS_URL || (import.meta.env.DEV
    ? "ws://127.0.0.1:8000/ws/telemetry"
    : `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}/ws/telemetry`),
  batteryThreshold: 20,
  rssiThreshold: -90,
  rollOffset: 0.0,
  pitchOffset: 0.0,
  voltageOffset: 0.0,   // battery voltage trim (V) added in the GCS display
  currentScale: 1.0     // battery current multiplier applied in the GCS display
};

function loadSavedSettings() {
  try {
    const raw = localStorage.getItem("aerolink_gcs_settings");
    return raw ? { ...DEFAULT_SETTINGS, ...JSON.parse(raw) } : DEFAULT_SETTINGS;
  } catch {
    return DEFAULT_SETTINGS;
  }
}

// Reloading the page must not silently fall back to the simulator: that is how a
// live flight ends up with the GCS showing fake data. Persist the operator's mode
// so a refresh immediately reconnects to the same source.
function loadPersistedSimulation() {
  try {
    const raw = localStorage.getItem("aerolink_gcs_mode");
    if (raw === "live") return false;
    if (raw === "sim") return true;
  } catch { /* ignore storage errors */ }
  return true;
}

function loadPersistedBaudRate() {
  try {
    const raw = Number(localStorage.getItem("aerolink_serial_baud"));
    if (Number.isFinite(raw) && raw >= 1200) return raw;
  } catch { /* ignore storage errors */ }
  return 57600;
}

function formatDbFlightLog(log) {
  const start = new Date(log.start_time);
  const end = new Date(log.end_time);
  const diffSec = Math.max(1, Math.round((end - start) / 1000));
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return {
    id: log.id,
    date: start.toISOString().split("T")[0],
    duration: mins > 0 ? `${mins}m ${secs}s` : `${secs}s`,
    max_alt: `${(log.max_altitude || 0).toFixed(1)} m`,
    avg_speed: `${(log.avg_speed || 0).toFixed(1)} m/s`,
    min_voltage: log.min_voltage,
    max_current: log.max_current,
    sample_count: log.sample_count || 0,
    status: "Completed"
  };
}

const DEFAULT_TELEMETRY = {
  drone_id: 1,
  latitude: 0.0, // 0,0 = no GPS fix yet; never show a fake/default location
  longitude: 0.0,
  altitude: 0.0,
  roll: 0.0,
  pitch: 0.0,
  yaw: 0.0,
  battery: -1, // -1 = unknown until the FC reports a valid percentage
  voltage: null,
  current: null,
  speed: 0.0,
  rssi: 0, // 0 = unknown (RSSI dBm is always negative when a link is present)
  snr: 0.0,
  lq: null,
  created_at: new Date().toISOString()
};

function normalizeTelemetry(tel) {
  if (!tel || typeof tel !== "object") return tel;
  if (!Number.isFinite(Number(tel.yaw))) return tel;
  return { ...tel, yaw: normalizeHeading(tel.yaw) };
}

// WebSocket handshakes cannot carry an Authorization header, so attach the
// access token as a query param. The backend rejects the socket without it.
function buildAuthenticatedWsUrl(baseUrl) {
  try {
    const token = localStorage.getItem("access_token");
    if (!token) return baseUrl;
    const url = new URL(baseUrl);
    url.searchParams.set("token", token);
    return url.toString();
  } catch {
    return baseUrl;
  }
}

export function TelemetryProvider({ children }) {
  const [currentTelemetry, setCurrentTelemetry] = useState(DEFAULT_TELEMETRY);
  const [telemetryHistory, setTelemetryHistory] = useState([DEFAULT_TELEMETRY]);
  const [isSocketConnected, setIsSocketConnected] = useState(false);
  const [droneState, setDroneState] = useState("DISARMED"); // DISARMED, ARMED, TAKEOFF, FLYING, LANDING
  const [activeDroneId, setActiveDroneId] = useState(1);
  const [useSimulation, setUseSimulationState] = useState(loadPersistedSimulation);
  const [waypoints, setWaypoints] = useState([]);
  const [targetWaypointIndex, setTargetWaypointIndex] = useState(0);
  const [settings, setSettings] = useState(loadSavedSettings);
  const socketRef = useRef(null);
  const simulatedTimerRef = useRef(null);
  const serialConnRef = useRef(null);
  // The simulator effect re-runs whenever the flight state changes, so keep the
  // simulated position/attitude in a ref; otherwise the drone teleports home.
  const simStateRef = useRef({
    lat: 0,
    lng: 0,
    alt: 0,
    battery: 100,
    speed: 0,
    yaw: 0,
    roll: 0,
    pitch: 0,
    angle: 0,
  });
  const [isSerialConnected, setIsSerialConnected] = useState(false);
  const [serialBaudRate, setSerialBaudRateState] = useState(loadPersistedBaudRate);
  const [missionUploadStatus, setMissionUploadStatus] = useState("idle");
  const missionUploadTimerRef = useRef(null);
  const lastSerialModeRef = useRef(null);

  // Keep the simulator/live choice and baud rate across reloads.
  const setUseSimulation = (value) => {
    setUseSimulationState((prev) => {
      const next = typeof value === "function" ? value(prev) : value;
      try {
        localStorage.setItem("aerolink_gcs_mode", next ? "sim" : "live");
      } catch { /* ignore storage errors */ }
      return next;
    });
  };

  const setSerialBaudRate = (value) => {
    setSerialBaudRateState((prev) => {
      const next = typeof value === "function" ? value(prev) : value;
      try {
        localStorage.setItem("aerolink_serial_baud", String(next));
      } catch { /* ignore storage errors */ }
      return next;
    });
  };

  // A drone that is DISARMED on the bench can still report a drifted barometric
  // altitude > 0.5 m, which used to flip the Arm button into Takeover/Land as
  // soon as live telemetry arrived. Only treat the UAV as airborne when the
  // flight controller says it is armed (or the state machine knows it flies).
  const airborneState = ["TAKEOFF", "FLYING", "LANDING"].includes(droneState);
  const isArmed = droneState === "ARMED" || airborneState;
  const isAirborne = airborneState || (isArmed && Number(currentTelemetry.altitude) > 2.0);

  // Flight log collection for the flight log page
  const [flightLogs, setFlightLogs] = useState([]);
  const [eventLogs, setEventLogs] = useState([
    { time: new Date().toLocaleTimeString(), text: "GCS Initialized. Waiting for telemetry stream...", type: "system" }
  ]);

  const addEventLog = (text, type = "info") => {
    const timeStr = new Date().toLocaleTimeString();
    setEventLogs(prev => {
      if (prev[0]?.text === text) return prev;
      return [{ time: timeStr, text, type }, ...prev.slice(0, 29)];
    });
  };

  // Display-side battery calibration trims. Hardware calibration lives on the
  // FC (BATT_VOLT_MULT / BATT_AMP_PERVLT, written from Settings).
  const applyBatteryCalibration = (tel) => {
    if (!tel || typeof tel !== "object") return tel;
    const next = { ...tel };
    const voltage = Number(next.voltage);
    if (Number.isFinite(voltage) && voltage > 0) {
      next.voltage = Number(Math.max(0, voltage + (Number(settings.voltageOffset) || 0)).toFixed(2));
    }
    const current = Number(next.current);
    if (Number.isFinite(current)) {
      next.current = Number((current * (Number(settings.currentScale) || 1)).toFixed(2));
    }
    return next;
  };

  useEffect(() => () => {
    if (missionUploadTimerRef.current) {
      clearTimeout(missionUploadTimerRef.current);
    }
  }, []);

  const connectSerial = async (baudOverride, portOverride) => {
    const baud = baudOverride ?? serialBaudRate;
    try {
      lastSerialModeRef.current = null;
      setUseSimulation(false);
      const conn = await connectWebSerial({
        baudRate: baud,
        port: portOverride,
        onTelemetry: (patch) => {
          setCurrentTelemetry((prev) => {
            const next = applyBatteryCalibration(
              normalizeTelemetry({ ...prev, ...patch, created_at: new Date().toISOString() })
            );
            setTelemetryHistory((h) => [...h.slice(-59), next]);
            return next;
          });
        },
        onStatus: ({ armed, commandAck, statusText, flightMode }) => {
          if (typeof armed === "boolean") {
            setDroneState((prev) => {
              if (armed && prev === "DISARMED") return "ARMED";
              if (!armed && prev !== "DISARMED") return "DISARMED";
              return prev;
            });
          }
          if (flightMode && flightMode !== lastSerialModeRef.current) {
            const prev = lastSerialModeRef.current || "UNKNOWN";
            lastSerialModeRef.current = flightMode;
            addEventLog(`[RC] Flight Mode ${prev} -> ${flightMode} (sinyal RC/saklar mode)`, "system");
          }
          if (commandAck) {
            const { cmdId, result } = commandAck;
            addEventLog(
              result === 0
                ? `[PIXHAWK] Command ${cmdId} ACCEPTED`
                : `[PIXHAWK] Command ${cmdId} REJECTED (code ${result})`,
              result === 0 ? "success" : "warning"
            );
          }
          if (statusText) {
            addEventLog(`[PIXHAWK] ${statusText}`, "warning");
          }
        },
        onLog: (text, type) => addEventLog(text, type),
        onDisconnect: () => {
          serialConnRef.current = null;
          setIsSerialConnected(false);
          try {
            localStorage.removeItem("aerolink_serial_auto");
          } catch { /* ignore storage errors */ }
        },
      });
      serialConnRef.current = conn;
      setIsSerialConnected(true);
      // Remember the intent so a page refresh can reopen the already-granted
      // serial port without the user having to click Connect again.
      try {
        localStorage.setItem("aerolink_serial_auto", "1");
      } catch { /* ignore storage errors */ }
    } catch (err) {
      addEventLog(err.message || "Gagal menghubungkan Web Serial", "error");
      throw err;
    }
  };

  const disconnectSerial = async () => {
    try {
      localStorage.removeItem("aerolink_serial_auto");
    } catch { /* ignore storage errors */ }
    if (serialConnRef.current) {
      await serialConnRef.current.disconnect();
      serialConnRef.current = null;
      setIsSerialConnected(false);
    }
  };

  // Browser serial permission survives a reload, so silently reopen the last
  // granted port on mount. A refresh mid-flight then costs a second of data
  // instead of leaving the aircraft uncontrolled until someone clicks Connect.
  const serialAutoTriedRef = useRef(false);
  useEffect(() => {
    // Guard against StrictMode's double effect invocation (dev) so the same port
    // is not opened twice.
    if (serialAutoTriedRef.current) return undefined;
    serialAutoTriedRef.current = true;

    let shouldRestore = false;
    try {
      shouldRestore = localStorage.getItem("aerolink_serial_auto") === "1";
    } catch { /* ignore storage errors */ }
    if (!shouldRestore || !isWebSerialSupported()) return undefined;

    (async () => {
      try {
        const ports = await navigator.serial.getPorts();
        if (!ports || ports.length === 0) return;
        await connectSerial(serialBaudRate, ports[0]);
      } catch (err) {
        addEventLog(
          `[SERIAL] Auto-reconnect gagal: ${err.message}. Klik Connect untuk memilih port lagi.`,
          "warn"
        );
      }
    })();

    return undefined;
    // Intentionally run once on mount; connectSerial closes over the persisted baud.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Warn before a reload/close while the GCS is actually in control of the UAV.
  useEffect(() => {
    if (!isSerialConnected && !isSocketConnected && !isAirborne) return undefined;
    const handler = (event) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [isSerialConnected, isSocketConnected, isAirborne]);

  // Fetch initial telemetry and history when switching to live mode
  useEffect(() => {
    if (useSimulation) return;

    const fetchInitialData = async () => {
      try {
        const latest = await getLatestTelemetry(activeDroneId);
        if (latest) {
          setCurrentTelemetry(applyBatteryCalibration(normalizeTelemetry(latest)));
        }
        const history = await getTelemetryHistory(activeDroneId, 40);
        if (history && history.length > 0) {
          setTelemetryHistory(history.reverse().map((t) => applyBatteryCalibration(normalizeTelemetry(t))));
        }
        const savedMission = await getLatestMissionApi(activeDroneId);
        if (savedMission && savedMission.waypoints && savedMission.waypoints.length > 0) {
          setWaypoints(savedMission.waypoints.map((w, i) => ({
            seq: w.seq || i + 1,
            lat: w.latitude,
            lng: w.longitude,
            alt: w.altitude
          })));
        }
        const logs = await getFlightLogsApi(activeDroneId, 50);
        if (logs && Array.isArray(logs)) {
          setFlightLogs(logs.map(formatDbFlightLog));
        }
      } catch (err) {
        console.error("Failed to fetch initial telemetry data:", err);
      }
    };

    fetchInitialData();
  }, [useSimulation, activeDroneId]);

  // Handle live WebSocket connection
  useEffect(() => {
    let isDisposed = false;
    let reconnectTimer = null;
    const wsUrl = settings.wsUrl || DEFAULT_SETTINGS.wsUrl;

    function connect() {
      if (isDisposed || useSimulation) return;

      try {
        const socket = new WebSocket(buildAuthenticatedWsUrl(wsUrl));
        socketRef.current = socket;

        socket.onopen = () => {
          if (isDisposed) { socket.close(); return; }
          setIsSocketConnected(true);
          console.log("WebSocket telemetry connected.");
        };

        socket.onmessage = (event) => {
          if (isDisposed) return;
          try {
            const msg = JSON.parse(event.data);
            if (msg.event === "telemetry" && msg.data) {
              const tel = applyBatteryCalibration(normalizeTelemetry({
                ...msg.data,
                roll: parseFloat(((msg.data.roll || 0) + (settings.rollOffset || 0)).toFixed(1)),
                pitch: parseFloat(((msg.data.pitch || 0) + (settings.pitchOffset || 0)).toFixed(1)),
                created_at: msg.data.created_at || new Date().toISOString()
              }));
              setCurrentTelemetry(tel);
              setTelemetryHistory(prev => {
                const next = [...prev, tel];
                return next.slice(-60);
              });
            } else if (msg.event === "event_log" && msg.data) {
              const { text, type, drone_state, mission_upload_status } = msg.data;
              if (text) {
                addEventLog(text, type || "info");
                if (text.includes("Flight session saved")) {
                  getFlightLogsApi(activeDroneId, 50)
                    .then(logs => logs && setFlightLogs(logs.map(formatDbFlightLog)))
                    .catch(() => {});
                }
              }
              if (drone_state) {
                setDroneState(drone_state);
              }
              if (mission_upload_status) {
                setMissionUploadStatus(mission_upload_status);
                if (mission_upload_status !== "pending" && missionUploadTimerRef.current) {
                  clearTimeout(missionUploadTimerRef.current);
                  missionUploadTimerRef.current = null;
                }
              }
            } else if (msg.event === "command" && msg.data) {
              const cmd = msg.data.command;
              addEventLog(`[UPLINK] Command sent to UAV: ${cmd}`, "system");
              if (cmd === "ARM") {
                setDroneState("ARMED");
              } else if (cmd === "DISARM") {
                setDroneState("DISARMED");
              } else if (cmd === "TAKEOFF") {
                setDroneState("TAKEOFF");
              } else if (cmd === "AUTO" || cmd === "START_MISSION") {
                setDroneState("FLYING");
              } else if (cmd === "LAND" || cmd === "RTL") {
                setDroneState("LANDING");
              }
            }
          } catch (err) {
            console.error("Error parsing telemetry message:", err);
          }
        };

        socket.onclose = (ev) => {
          setIsSocketConnected(false);
          if (isDisposed) return;
          if (ev && ev.code === 1008) {
            addEventLog("[WS] Koneksi ditolak: token tidak valid atau sesi berakhir. Silakan login ulang.", "error");
            return;
          }
          console.log("WebSocket telemetry disconnected. Reconnecting in 3s...");
          reconnectTimer = setTimeout(connect, 3000);
        };

        socket.onerror = (err) => {
          console.error("WebSocket telemetry error:", err);
          socket.close();
        };
      } catch (e) {
        console.error("WebSocket setup error:", e);
      }
    }

    if (!useSimulation) {
      connect();
    } else {
      setIsSocketConnected(false);
    }

    return () => {
      isDisposed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (socketRef.current) {
        socketRef.current.close();
        socketRef.current = null;
      }
    };
  }, [useSimulation, settings.wsUrl, settings.rollOffset, settings.pitchOffset, settings.voltageOffset, settings.currentScale, activeDroneId]);



  // Simulator Loop
  useEffect(() => {
    if (!useSimulation) {
      if (simulatedTimerRef.current) {
        clearInterval(simulatedTimerRef.current);
        simulatedTimerRef.current = null;
      }
      return;
    }

    const sim = simStateRef.current;

    simulatedTimerRef.current = setInterval(() => {
      // Simulate according to drone state
      if (droneState === "DISARMED") {
        sim.alt = Math.max(0, sim.alt - 1.0);
        sim.speed = Math.max(0, sim.speed - 0.5);
        sim.roll = 0;
        sim.pitch = 0;
        if (sim.battery < 100) sim.battery = Math.min(100, sim.battery + 0.1); // charging on ground
      } else if (droneState === "ARMED") {
        sim.alt = Math.max(0, sim.alt - 1.0);
        sim.speed = 0.0;
        sim.roll = 0;
        sim.pitch = 0;
        sim.battery = Math.max(0, sim.battery - 0.005);
      } else if (droneState === "TAKEOFF") {
        sim.speed = 1.2;
        const firstWpAlt = waypoints[0]?.alt || 15.0;
        sim.alt = Math.min(firstWpAlt, sim.alt + 0.8);
        sim.pitch = 6.0; // nose up while climbing
        sim.roll = 0;
        sim.battery = Math.max(0, sim.battery - 0.05);
        if (sim.alt >= firstWpAlt) {
          setDroneState("FLYING");
        }
      } else if (droneState === "FLYING") {
        sim.battery = Math.max(0, sim.battery - 0.03);
        if (sim.battery <= 10) {
          setDroneState("LANDING");
        }

        // Fly towards the active waypoint with the nose pointed along the actual
        // ground track and banking into turns. Previously the yaw just spun and
        // roll/pitch were unrelated sine waves, so the compass, map icon and 3D
        // twin never agreed with each other.
        const target = waypoints[targetWaypointIndex];
        if (target) {
          const targetAlt = target.alt || 15.0;
          const altError = targetAlt - sim.alt;
          sim.pitch = Math.max(-12, Math.min(12, altError * 1.5));
          sim.alt = Math.max(0, Math.min(targetAlt, sim.alt + Math.max(-0.5, Math.min(0.5, altError))));

          const dLat = target.lat - sim.lat;
          const dLng = target.lng - sim.lng;
          const distance = Math.sqrt(dLat * dLat + dLng * dLng);

          if (distance < 0.0002) {
            // Target reached, switch to next waypoint
            setTargetWaypointIndex(prev => (prev + 1) % waypoints.length);
          } else {
            const desiredHeading = (Math.atan2(dLng, dLat) * 180 / Math.PI + 360) % 360;
            // Shortest turn towards the target, limited to a realistic rate.
            let turn = ((desiredHeading - sim.yaw + 540) % 360) - 180;
            turn = Math.max(-10, Math.min(10, turn));
            sim.yaw = (sim.yaw + turn + 360) % 360;
            // Right turn (positive turn rate) = right bank (positive roll).
            sim.roll = Math.max(-22, Math.min(22, turn * 2.2));
            sim.speed = 5.4;

            const moveStep = 0.0001; // simulated step
            sim.lat += Math.cos(desiredHeading * Math.PI / 180) * moveStep;
            sim.lng += Math.sin(desiredHeading * Math.PI / 180) * moveStep;
          }
        } else {
          sim.alt = 15.0 + Math.sin(sim.angle * 2) * 1.5;
          sim.roll = 0;
          sim.pitch = 0;
        }
      } else if (droneState === "LANDING") {
        sim.speed = Math.max(1.0, sim.speed - 0.4);
        sim.alt = Math.max(0.0, sim.alt - 0.5);
        sim.roll = 0;
        sim.pitch = -5.0; // nose down while descending
        sim.battery = Math.max(0, sim.battery - 0.02);
        if (sim.alt <= 0.0) {
          sim.alt = 0.0;
          sim.pitch = 0;
          setDroneState("DISARMED");
        }
      }

      sim.angle += 0.05;

      const simTelemetry = {
        drone_id: activeDroneId,
        latitude: sim.lat,
        longitude: sim.lng,
        altitude: parseFloat(sim.alt.toFixed(2)),
        roll: parseFloat(sim.roll.toFixed(1)),
        pitch: parseFloat(sim.pitch.toFixed(1)),
        yaw: parseFloat(sim.yaw.toFixed(1)),
        battery: Math.round(sim.battery),
        // 3S pack approximation so the demo shows a plausible voltage.
        voltage: Number(((3.0 + (sim.battery / 100) * 1.2) * 3).toFixed(2)),
        current: Number((droneState === "FLYING" || droneState === "TAKEOFF" ? 9.5 : 0.4).toFixed(1)),
        speed: parseFloat(sim.speed.toFixed(2)),
        rssi: Math.round(-45 + Math.sin(sim.angle) * 5 - (droneState === "FLYING" ? 10 : 0)),
        snr: parseFloat((15.4 + Math.cos(sim.angle) * 2).toFixed(1)),
        lq: Math.max(0, Math.min(100, Math.round(92 - Math.abs(Math.sin(sim.angle)) * 12 - (droneState === "FLYING" ? 5 : 0)))),
        created_at: new Date().toISOString()
      };

      setCurrentTelemetry(simTelemetry);
      setTelemetryHistory(prev => {
        const next = [...prev, simTelemetry];
        return next.slice(-40);
      });
    }, 500);

    return () => {
      if (simulatedTimerRef.current) {
        clearInterval(simulatedTimerRef.current);
      }
    };
  }, [droneState, useSimulation, activeDroneId, waypoints, targetWaypointIndex]);

  const commandDrone = (cmd, extra = undefined) => {
    console.log(`Drone command sent: ${cmd}`, extra || "");
    addEventLog(`[GCS] Transmitting command: ${cmd}...`, "system");
    if (useSimulation) {
      if (cmd === "ARM") {
        setDroneState("ARMED");
      } else if (cmd === "DISARM") {
        setDroneState("DISARMED");
      } else if (cmd === "TAKEOFF" || cmd === "AUTO" || cmd === "START_MISSION") {
        if (droneState === "ARMED" || droneState === "DISARMED") {
          setDroneState("TAKEOFF");
        }
      } else if (cmd === "LAND" || cmd === "RTL") {
        if (droneState === "FLYING" || droneState === "TAKEOFF") {
          setDroneState("LANDING");
        }
      }
    } else if (isSerialConnected && serialConnRef.current) {
      serialConnRef.current.sendCommand(cmd).then((ok) => {
        if (!ok) addEventLog(`[SERIAL] Command ${cmd} belum didukung di Web Serial.`, "warning");
      }).catch((err) => {
        addEventLog(`[SERIAL] Gagal kirim ${cmd}: ${err.message}`, "error");
      });
    } else {
      if (socketRef.current && socketRef.current.readyState === WebSocket.OPEN) {
        socketRef.current.send(JSON.stringify({
          event: "command",
          data: { command: cmd, ...(extra || {}) }
        }));
      } else {
        console.warn("WebSocket not connected. Cannot send command.");
      }
    }
  };

  const addWaypoint = (lat, lng) => {
    setWaypoints(prev => [
      ...prev,
      { lat, lng, seq: prev.length + 1, alt: 15.0 }
    ]);
  };

  const removeWaypoint = (index) => {
    setWaypoints(prev => {
      const filtered = prev.filter((_, idx) => idx !== index);
      return filtered.map((wp, idx) => ({ ...wp, seq: idx + 1 }));
    });
    setTargetWaypointIndex(prev => {
      if (waypoints.length <= 1) return 0;
      return prev % (waypoints.length - 1);
    });
  };

  const updateWaypointAltitude = (index, alt) => {
    setWaypoints(prev => prev.map((wp, idx) => idx === index ? { ...wp, alt } : wp));
  };

  const clearWaypoints = () => {
    setWaypoints([]);
    setTargetWaypointIndex(0);
  };

  const uploadMissionToDrone = async () => {
    if (missionUploadTimerRef.current) {
      clearTimeout(missionUploadTimerRef.current);
      missionUploadTimerRef.current = null;
    }

    if (waypoints.length === 0) {
      addEventLog("[GCS] Cannot upload empty waypoint list.", "warn");
      setMissionUploadStatus("error");
      return false;
    }
    addEventLog(`[GCS] Saving & uploading ${waypoints.length} waypoints to Pixhawk...`, "system");

    if (useSimulation) {
      addEventLog(`[SIM] ${waypoints.length} waypoints loaded into simulator queue.`, "info");
      setMissionUploadStatus("success");
      return true;
    }

    if (isSerialConnected) {
      addEventLog("[GCS] Mission upload is not supported over the direct Web Serial connection.", "warn");
      setMissionUploadStatus("error");
      return false;
    }

    setMissionUploadStatus("pending");
    if (missionUploadTimerRef.current) {
      clearTimeout(missionUploadTimerRef.current);
    }
    missionUploadTimerRef.current = setTimeout(() => {
      missionUploadTimerRef.current = null;
      setMissionUploadStatus("error");
      addEventLog("[GCS] Timed out waiting for Pixhawk mission upload confirmation.", "error");
    }, 30000);

    try {
      await uploadMissionApi(activeDroneId, waypoints);
      return true;
    } catch (err) {
      console.error("REST mission upload failed, falling back to direct WebSocket:", err);
      if (socketRef.current && socketRef.current.readyState === WebSocket.OPEN) {
        socketRef.current.send(JSON.stringify({
          event: "upload_mission",
          data: { drone_id: activeDroneId, waypoints }
        }));
        return true;
      }
      addEventLog("[GCS] Failed to upload mission: Backend/WebSocket unreachable.", "warn");
      if (missionUploadTimerRef.current) {
        clearTimeout(missionUploadTimerRef.current);
        missionUploadTimerRef.current = null;
      }
      setMissionUploadStatus("error");
      return false;
    }
  };

  const updateSettings = (newPartial) => {
    setSettings(prev => {
      const next = { ...prev, ...newPartial };
      try {
        localStorage.setItem("aerolink_gcs_settings", JSON.stringify(next));
      } catch { /* ignore storage errors */ }
      return next;
    });
  };

  const deleteFlightLog = async (id) => {
    setFlightLogs(prev => prev.filter(log => log.id !== id));
    if (!useSimulation) {
      try {
        await deleteFlightLogApi(id);
      } catch (err) {
        console.error("Failed to delete flight log from DB:", err);
      }
    }
  };

  return (
    <TelemetryContext.Provider value={{
      currentTelemetry,
      telemetryHistory,
      isSocketConnected,
      droneState,
      activeDroneId,
      setActiveDroneId,
      useSimulation,
      setUseSimulation,
      waypoints,
      addWaypoint,
      removeWaypoint,
      updateWaypointAltitude,
      clearWaypoints,
      uploadMissionToDrone,
      commandDrone,
      flightLogs,
      setFlightLogs,
      deleteFlightLog,
      settings,
      updateSettings,
      eventLogs,
      addEventLog,
      isAirborne,
      missionUploadStatus,
      isSerialConnected,
      serialBaudRate,
      setSerialBaudRate,
      connectSerial,
      disconnectSerial
    }}>
      {children}
    </TelemetryContext.Provider>
  );
}

export function useTelemetry() {
  return useContext(TelemetryContext);
}
