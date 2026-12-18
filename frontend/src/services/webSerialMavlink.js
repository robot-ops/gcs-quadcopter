// Web Serial API + MAVLink v1/v2 minimal parser for direct browser-to-Pixhawk connection.
// ponytail: handles core telemetry messages (HEARTBEAT, SYS_STATUS, BATTERY_STATUS, ATTITUDE,
// GLOBAL_POSITION_INT, VFR_HUD, RADIO_STATUS, RC_CHANNELS); upgrade to full mavlink dialect
// generator if mission upload/param sync via browser is needed.

import { normalizeHeading } from "../utils/heading";

const RAD_TO_DEG = 180 / Math.PI;

// ArduCopter custom_mode ids. Used by the emergency-takeover path: sending a
// mode change is the only way to get stick authority back out of AUTO.
const COPTER_MODES = {
  STABILIZE: 0,
  ALT_HOLD: 2,
  AUTO: 3,
  GUIDED: 4,
  LOITER: 5,
  RTL: 6,
  LAND: 9,
  POSHOLD: 16,
};

// Timestamp of the last RADIO_STATUS frame; RC_CHANNELS is only used as an
// RSSI/LQ fallback when the radio does not inject RADIO_STATUS itself.
let lastRadioStatusAt = 0;

export function isWebSerialSupported() {
  return typeof navigator !== "undefined" && "serial" in navigator;
}

// Build a MAVLink v1 HEARTBEAT (msgId 0, CRC_EXTRA = 50) as GCS
function buildHeartbeatPacket(seq = 0) {
  const payloadLen = 9;
  const packet = new Uint8Array(6 + payloadLen + 2);
  const view = new DataView(packet.buffer);

  packet[0] = 0xfe;
  packet[1] = payloadLen;
  packet[2] = seq & 0xff;
  packet[3] = 255; // GCS sysid
  packet[4] = 190; // GCS compid
  packet[5] = 0;   // HEARTBEAT

  view.setUint32(6, 0, true); // custom_mode
  packet[10] = 6; // MAV_TYPE_GCS
  packet[11] = 8; // MAV_AUTOPILOT_INVALID
  packet[12] = 0; // base_mode
  packet[13] = 4; // MAV_STATE_ACTIVE
  packet[14] = 3; // mavlink_version

  let crc = 0xffff;
  const crcAccumulate = (b) => {
    let tmp = b ^ (crc & 0xff);
    tmp ^= (tmp << 4) & 0xff;
    crc = ((crc >> 8) ^ (tmp << 8) ^ (tmp << 3) ^ (tmp >> 4)) & 0xffff;
  };
  for (let i = 1; i < 6 + payloadLen; i++) crcAccumulate(packet[i]);
  crcAccumulate(50);

  view.setUint16(6 + payloadLen, crc, true);
  return packet;
}

// MAVLink v2 truncates trailing zero bytes; zero-pad to expected message length.
function padView(payload, expectedLen) {
  if (payload.byteLength >= expectedLen) {
    return new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  }
  const padded = new Uint8Array(expectedLen);
  padded.set(payload);
  return new DataView(padded.buffer);
}

// Build a MAVLink v1 REQUEST_DATA_STREAM (msgId 66) packet
function buildRequestDataStreamPacket(streamId, rateHz, seq = 0) {
  const payloadLen = 6;
  const packet = new Uint8Array(6 + payloadLen + 2);
  const view = new DataView(packet.buffer);

  packet[0] = 0xfe; // MAVLink v1 STX
  packet[1] = payloadLen;
  packet[2] = seq & 0xff;
  packet[3] = 255; // GCS sysid
  packet[4] = 190; // GCS compid
  packet[5] = 66;  // REQUEST_DATA_STREAM

  view.setUint16(6, rateHz, true); // req_message_rate
  packet[8] = 1; // target_system
  packet[9] = 1; // target_component
  packet[10] = streamId;
  packet[11] = 1; // start_stop = 1 (start)

  // X.25 CRC (CRC_EXTRA for msg 66 = 148)
  let crc = 0xffff;
  const crcAccumulate = (b) => {
    let tmp = b ^ (crc & 0xff);
    tmp ^= (tmp << 4) & 0xff;
    crc = ((crc >> 8) ^ (tmp << 8) ^ (tmp << 3) ^ (tmp >> 4)) & 0xffff;
  };
  for (let i = 1; i < 6 + payloadLen; i++) crcAccumulate(packet[i]);
  crcAccumulate(148);

  view.setUint16(6 + payloadLen, crc, true);
  return packet;
}

// Build a MAVLink v1 COMMAND_LONG (msgId 76, CRC_EXTRA = 152)
function buildCommandLongPacket(commandId, params = [], seq = 0) {
  const payloadLen = 33;
  const packet = new Uint8Array(6 + payloadLen + 2);
  const view = new DataView(packet.buffer);

  packet[0] = 0xfe;
  packet[1] = payloadLen;
  packet[2] = seq & 0xff;
  packet[3] = 255; // GCS sysid
  packet[4] = 190; // GCS compid
  packet[5] = 76;  // COMMAND_LONG

  for (let i = 0; i < 7; i++) {
    view.setFloat32(6 + i * 4, params[i] ?? 0, true);
  }
  view.setUint16(34, commandId, true);
  packet[36] = 1; // target_system
  packet[37] = 1; // target_component
  packet[38] = 0; // confirmation

  let crc = 0xffff;
  const crcAccumulate = (b) => {
    let tmp = b ^ (crc & 0xff);
    tmp ^= (tmp << 4) & 0xff;
    crc = ((crc >> 8) ^ (tmp << 8) ^ (tmp << 3) ^ (tmp >> 4)) & 0xffff;
  };
  for (let i = 1; i < 6 + payloadLen; i++) crcAccumulate(packet[i]);
  crcAccumulate(152);

  view.setUint16(6 + payloadLen, crc, true);
  return packet;
}

// LiPo voltage -> percentage curve (per cell). Used only as a fallback when the
// flight controller does not report SYS_STATUS/BATTERY_STATUS.battery_remaining.
const LIPO_CURVE = [
  [4.20, 100], [4.10, 90], [4.00, 80], [3.90, 70], [3.80, 60],
  [3.70, 50], [3.60, 40], [3.50, 30], [3.40, 20], [3.30, 10],
  [3.20, 5], [3.00, 0],
];

function estimateBatteryPercent(voltageMv) {
  if (!voltageMv || voltageMv <= 0) return null;
  const packV = voltageMv / 1000;
  const cells = Math.max(1, Math.min(8, Math.round(packV / 3.85)));
  const cellV = packV / cells;
  if (cellV >= 4.2) return 100;
  if (cellV <= 3.0) return 0;
  for (let i = 0; i < LIPO_CURVE.length - 1; i++) {
    const [v1, p1] = LIPO_CURVE[i];
    const [v2, p2] = LIPO_CURVE[i + 1];
    if (cellV >= v2) {
      return Math.round(p2 + ((p1 - p2) * (cellV - v2)) / (v1 - v2));
    }
  }
  return 0;
}

function parseMavlinkPayload(msgId, payload, onTelemetry, onStatus) {
  if (payload.byteLength < 1) return;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);

  switch (msgId) {
    case 0: { // HEARTBEAT (len >= 9)
      if (payload.byteLength < 7) break;
      // Ignore HEARTBEATs from non-autopilot nodes (GCS, companion, radio). Only
      // the flight controller may change the armed state, otherwise one stray
      // frame can flip the GCS into "disarmed" or back mid-flight.
      const autopilot = view.getUint8(5);
      if (autopilot === 8 /* MAV_AUTOPILOT_INVALID */) break;
      const customMode = view.getUint32(0, true);
      const baseMode = view.getUint8(6);
      const armed = (baseMode & 128) !== 0;
      const modeName = Object.keys(COPTER_MODES).find((k) => COPTER_MODES[k] === customMode) || `MODE_${customMode}`;
      onStatus?.({ armed, flightMode: modeName });
      break;
    }
    case 1: { // SYS_STATUS (wire order: voltage@14, current@16, ..., battery_remaining@30)
      if (payload.byteLength < 16) break;
      const v = padView(payload, 31);
      const voltageMv = v.getUint16(14, true);
      const currentCa = v.getInt16(16, true);
      const battery = payload.byteLength >= 31 ? v.getInt8(30) : -1;
      const patch = {};
      if (battery >= 0 && battery <= 100) patch.battery = battery;
      if (currentCa >= 0 && currentCa < 32767) patch.current = Number((currentCa / 100).toFixed(2));
      if (voltageMv > 0 && voltageMv !== 0xffff) {
        patch.voltage = Number((voltageMv / 1000).toFixed(2));
        if (patch.battery === undefined) {
          const estimated = estimateBatteryPercent(voltageMv);
          if (estimated !== null) patch.battery = estimated;
        }
      }
      if (Object.keys(patch).length) onTelemetry?.(patch);
      break;
    }
    case 147: { // BATTERY_STATUS (wire order: voltages[10]@10, current@30, remaining@35)
      if (payload.byteLength < 12) break;
      const v = padView(payload, 36);
      const patch = {};
      let totalMv = 0;
      for (let i = 0; i < 10; i++) {
        const cellMv = v.getUint16(10 + i * 2, true);
        if (cellMv > 0 && cellMv !== 0xffff) totalMv += cellMv;
      }
      const currentCa = payload.byteLength >= 32 ? v.getInt16(30, true) : -1;
      if (currentCa >= 0 && currentCa < 32767) patch.current = Number((currentCa / 100).toFixed(2));
      const remaining = payload.byteLength >= 36 ? v.getInt8(35) : -1;
      if (remaining >= 0 && remaining <= 100) patch.battery = remaining;
      if (totalMv > 0) {
        patch.voltage = Number((totalMv / 1000).toFixed(2));
        if (patch.battery === undefined) {
          const estimated = estimateBatteryPercent(totalMv);
          if (estimated !== null) patch.battery = estimated;
        }
      }
      if (Object.keys(patch).length) onTelemetry?.(patch);
      break;
    }
    case 30: { // ATTITUDE
      if (payload.byteLength < 16) break;
      const roll = Number((view.getFloat32(4, true) * RAD_TO_DEG).toFixed(2));
      const pitch = Number((view.getFloat32(8, true) * RAD_TO_DEG).toFixed(2));
      const yaw = normalizeHeading(view.getFloat32(12, true) * RAD_TO_DEG);
      onTelemetry?.({ roll, pitch, yaw });
      break;
    }
    case 33: { // GLOBAL_POSITION_INT
      if (payload.byteLength < 28) break;
      const lat = view.getInt32(4, true) / 1e7;
      const lon = view.getInt32(8, true) / 1e7;
      const alt = Number((view.getInt32(16, true) / 1000).toFixed(2));
      const hdg = view.getUint16(26, true);
      const patch = { altitude: alt };
      if (lat !== 0 || lon !== 0) {
        patch.latitude = lat;
        patch.longitude = lon;
      }
      if (hdg !== 0xffff) patch.yaw = normalizeHeading(hdg / 100);
      onTelemetry?.(patch);
      break;
    }
    case 74: { // VFR_HUD
      if (payload.byteLength < 20) break;
      const speed = Number(view.getFloat32(4, true).toFixed(2));
      const heading = view.getInt16(8, true);
      const patch = { speed };
      if (heading >= 0 && heading < 360) patch.yaw = normalizeHeading(heading);
      onTelemetry?.(patch);
      break;
    }
    case 109: { // RADIO_STATUS (v2 truncates trailing remnoise=0 in ELRS to 8 bytes)
      if (payload.byteLength < 5) break;
      const v = padView(payload, 9);
      lastRadioStatusAt = Date.now();
      const rssiRaw = v.getUint8(4);
      const remRssi = v.getUint8(5);
      const noiseRaw = v.getUint8(7);
      const remNoise = v.getUint8(8);

      // ExpressLRS MAVLink mode: rssi = uplink LQ (0-255), remrssi = uplink RSSI
      // magnitude (positive dBm), noise = uplink SNR (int8), remnoise = 0.
      if (remNoise === 0 && remRssi > 0 && remRssi <= 130 && (noiseRaw <= 40 || noiseRaw >= 216)) {
        const rssi = remRssi > 0 ? -remRssi : 0;
        const snr = noiseRaw > 127 ? noiseRaw - 256 : noiseRaw;
        const lq = Math.round(rssiRaw / 2.55);
        onTelemetry?.({ rssi, snr, lq });
      } else {
        // SiK / RFD 433MHz telemetry radio.
        const rssi = rssiRaw > 0 ? Math.round(rssiRaw / 1.9 - 127) : 0;
        const snr = Number(((rssiRaw - noiseRaw) / 1.9).toFixed(1));
        onTelemetry?.({ rssi, snr });
      }
      break;
    }
    case 35: { // RC_CHANNELS_RAW (fallback)
      if (payload.byteLength < 22) break;
      if (Date.now() - lastRadioStatusAt < 3000) break;
      const rcRssi = view.getUint8(21);
      if (rcRssi > 0 && rcRssi < 255) {
        onTelemetry?.({
          rssi: Math.round(-120 + (rcRssi / 254) * 70),
          lq: Math.round((rcRssi / 254) * 100),
        });
      }
      break;
    }
    case 65: { // RC_CHANNELS
      if (payload.byteLength < 42) break;
      // Only a fallback: ArduPilot scales receiver RSSI to 0..254 (254 = best).
      if (Date.now() - lastRadioStatusAt < 3000) break;
      const rcRssi = view.getUint8(41);
      if (rcRssi > 0 && rcRssi < 255) {
        onTelemetry?.({
          rssi: Math.round(-120 + (rcRssi / 254) * 70),
          lq: Math.round((rcRssi / 254) * 100),
        });
      }
      break;
    }
    case 77: { // COMMAND_ACK
      if (payload.byteLength < 3) break;
      const cmdId = view.getUint16(0, true);
      const result = view.getUint8(2);
      onStatus?.({ commandAck: { cmdId, result } });
      break;
    }
    case 253: { // STATUSTEXT (severity @ 0, text @ 1..50)
      if (payload.byteLength < 2) break;
      const bytes = payload.subarray(1, Math.min(payload.byteLength, 51));
      const nullIdx = bytes.indexOf(0);
      const text = new TextDecoder().decode(nullIdx >= 0 ? bytes.subarray(0, nullIdx) : bytes).trim();
      if (text) onStatus?.({ statusText: text });
      break;
    }
    default:
      break;
  }
}

export async function connectWebSerial({
  baudRate = 57600,
  // Pass a port returned by navigator.serial.getPorts() to reopen an already
  // authorised port after a reload without showing the browser picker again.
  port: providedPort = null,
  onTelemetry,
  onStatus,
  onLog,
  onDisconnect,
}) {
  if (!isWebSerialSupported()) {
    throw new Error("Browser tidak mendukung Web Serial API. Gunakan Chrome, Edge, atau Opera via HTTPS.");
  }

  const port = providedPort || await navigator.serial.requestPort();
  await port.open({
    baudRate: Number(baudRate),
    dataBits: 8,
    stopBits: 1,
    parity: "none",
    flowControl: "none",
  });
  onLog?.(`Web Serial terhubung (baud ${baudRate})`, "success");

  let active = true;
  let reader = null;
  let writer = null;
  let txSeq = 0;

  // Send GCS HEARTBEAT + request telemetry streams from Pixhawk
  if (port.writable) {
    writer = port.writable.getWriter();
    await writer.write(buildHeartbeatPacket(txSeq++));
    const streams = [
      [10, 10], // EXTRA1 (Attitude)
      [6, 5],   // POSITION
      [11, 5],  // EXTRA2 (VFR_HUD)
      [2, 2],   // EXTENDED_STATUS (SYS_STATUS / battery)
      [12, 2],  // EXTRA3 (BATTERY_STATUS)
      [3, 5],   // RC_CHANNELS (ELRS RSSI/LQ fallback)
    ];
    for (let i = 0; i < streams.length; i++) {
      await writer.write(buildRequestDataStreamPacket(streams[i][0], streams[i][1], txSeq++));
    }
    writer.releaseLock();
    writer = null;
  }

  // Periodic GCS HEARTBEAT (1 Hz) so Pixhawk & ELRS MAVLink keep streaming
  const hbTimer = setInterval(async () => {
    if (!active || !port.writable || port.writable.locked) return;
    try {
      const w = port.writable.getWriter();
      try {
        await w.write(buildHeartbeatPacket(txSeq++));
      } finally {
        w.releaseLock();
      }
    } catch {}
  }, 1000);

  // Background read loop
  (async () => {
    let buffer = new Uint8Array(0);
    let loggedParityWarn = false;
    try {
      while (active && port.readable) {
        reader = port.readable.getReader();
        try {
          while (active) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value || value.length === 0) continue;

            const merged = new Uint8Array(buffer.length + value.length);
            merged.set(buffer);
            merged.set(value, buffer.length);
            buffer = merged;

            // Parse MAVLink v1 (0xFE) & v2 (0xFD) frames
            let idx = 0;
            while (idx < buffer.length) {
              const stx = buffer[idx];
              if (stx !== 0xfe && stx !== 0xfd) {
                idx++;
                continue;
              }
              if (stx === 0xfe) {
                if (idx + 8 > buffer.length) break;
                const len = buffer[idx + 1];
                const frameLen = 6 + len + 2;
                if (idx + frameLen > buffer.length) break;
                const msgId = buffer[idx + 5];
                const payload = buffer.subarray(idx + 6, idx + 6 + len);
                parseMavlinkPayload(msgId, payload, onTelemetry, onStatus);
                idx += frameLen;
              } else {
                // MAVLink v2
                if (idx + 12 > buffer.length) break;
                const len = buffer[idx + 1];
                const incompatFlags = buffer[idx + 2];
                const sigLen = (incompatFlags & 0x01) ? 13 : 0;
                const frameLen = 10 + len + 2 + sigLen;
                if (idx + frameLen > buffer.length) break;
                const msgId = buffer[idx + 7] | (buffer[idx + 8] << 8) | (buffer[idx + 9] << 16);
                const payload = buffer.subarray(idx + 10, idx + 10 + len);
                parseMavlinkPayload(msgId, payload, onTelemetry, onStatus);
                idx += frameLen;
              }
            }
            buffer = buffer.slice(idx);
          }
        } catch (readErr) {
          const msg = readErr?.message || "";
          const isTransient =
            readErr?.name === "ParityError" ||
            readErr?.name === "FramingError" ||
            readErr?.name === "BreakError" ||
            /parity|framing|break/i.test(msg);
          if (active && isTransient) {
            if (!loggedParityWarn) {
              loggedParityWarn = true;
              onLog?.(`Serial noise/parity (${msg}) — lanjut baca. Jika data tidak masuk, cek baud rate (57600 radio / 115200 USB).`, "warning");
            }
            buffer = new Uint8Array(0);
            continue;
          }
          throw readErr;
        } finally {
          reader.releaseLock();
          reader = null;
        }
      }
    } catch (err) {
      if (active) {
        onLog?.(`Web Serial error: ${err.message}`, "error");
      }
    } finally {
      clearInterval(hbTimer);
      if (active) {
        active = false;
        try { await port.close(); } catch {}
        onDisconnect?.();
      }
    }
  })();

  return {
    sendCommand: async (cmd) => {
      if (!active || !port.writable) return false;
      const map = {
        ARM: [400, [1]],
        DISARM: [400, [0]],
        LAND: [21, []],
        RTL: [20, []],
        START_MISSION: [176, [1, COPTER_MODES.AUTO]],
        AUTO: [176, [1, COPTER_MODES.AUTO]],
      };
      // Emergency takeover: ArduCopter ignores roll/pitch/throttle sticks while
      // in AUTO, so the only way to hand control back to the pilot is a MODE
      // CHANGE. MAV_CMD_DO_SET_MODE (176) with MAV_MODE_FLAG_CUSTOM_MODE_ENABLED
      // and the ArduCopter custom_mode id does exactly what the FC's mode
      // switch does over the air.
      const copterMode = COPTER_MODES[cmd === "TAKEOVER" || cmd === "FORCE_MANUAL" || cmd === "MANUAL" ? "LOITER" : cmd];
      const w = port.writable.getWriter();
      try {
        if (cmd === "TAKEOFF") {
          // ArduCopter only accepts NAV_TAKEOFF in GUIDED. Firing the takeoff
          // while still in STABILIZE made the copter hop and drift; switch
          // mode first, give the FC time to ACK it, then send the takeoff.
          await w.write(buildCommandLongPacket(176, [1, COPTER_MODES.GUIDED], txSeq++));
          await new Promise((r) => setTimeout(r, 300));
          await w.write(buildCommandLongPacket(22, [0, 0, 0, 0, 0, 0, 10], txSeq++));
          return true;
        }
        if (cmd === "SET_BATT_CALIBRATION" || cmd === "INIT_POWER_MODULE") {
          return false;
        }
        const entry = map[cmd] || (copterMode !== undefined ? [176, [1, copterMode]] : null);
        if (!entry) return false;
        await w.write(buildCommandLongPacket(entry[0], entry[1], txSeq++));
        return true;
      } finally {
        w.releaseLock();
      }
    },
    disconnect: async () => {
      active = false;
      clearInterval(hbTimer);
      try { await reader?.cancel(); } catch {}
      try { await port.close(); } catch {}
      onLog?.("Web Serial terputus", "info");
      onDisconnect?.();
    },
  };
}
