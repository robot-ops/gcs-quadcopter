// Web Serial API + MAVLink v1/v2 minimal parser for direct browser-to-Pixhawk connection.
// ponytail: handles core telemetry messages (HEARTBEAT, SYS_STATUS, BATTERY_STATUS, ATTITUDE,
// GLOBAL_POSITION_INT, VFR_HUD, RADIO_STATUS, RC_CHANNELS); upgrade to full mavlink dialect
// generator if mission upload/param sync via browser is needed.

import { normalizeHeading } from "../utils/heading";

const RAD_TO_DEG = 180 / Math.PI;

// Timestamp of the last RADIO_STATUS frame; RC_CHANNELS is only used as an
// RSSI/LQ fallback when the radio does not inject RADIO_STATUS itself.
let lastRadioStatusAt = 0;

export function isWebSerialSupported() {
  return typeof navigator !== "undefined" && "serial" in navigator;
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
      const baseMode = view.getUint8(6);
      const armed = (baseMode & 128) !== 0;
      onStatus?.({ armed });
      break;
    }
    case 1: { // SYS_STATUS
      if (payload.byteLength < 31) break;
      const voltageMv = view.getUint16(14, true);
      const battery = view.getInt8(30);
      const patch = {};
      if (battery >= 0 && battery <= 100) patch.battery = battery;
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
    case 147: { // BATTERY_STATUS
      if (payload.byteLength < 36) break;
      const patch = {};
      let totalMv = 0;
      for (let i = 0; i < 10; i++) {
        const cellMv = view.getUint16(10 + i * 2, true);
        if (cellMv > 0 && cellMv !== 0xffff) totalMv += cellMv;
      }
      const remaining = view.getInt8(35);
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
    case 109: { // RADIO_STATUS
      if (payload.byteLength < 9) break;
      lastRadioStatusAt = Date.now();
      const rssiRaw = view.getUint8(4);
      const remRssi = view.getUint8(5);
      const noiseRaw = view.getUint8(7);
      const remNoise = view.getUint8(8);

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
  onTelemetry,
  onStatus,
  onLog,
  onDisconnect,
}) {
  if (!isWebSerialSupported()) {
    throw new Error("Browser tidak mendukung Web Serial API. Gunakan Chrome, Edge, atau Opera via HTTPS.");
  }

  const port = await navigator.serial.requestPort();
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

  // Request telemetry streams from Pixhawk
  if (port.writable) {
    writer = port.writable.getWriter();
    const streams = [
      [10, 10], // EXTRA1 (Attitude)
      [6, 5],   // POSITION
      [11, 5],  // EXTRA2 (VFR_HUD)
      [2, 2],   // EXTENDED_STATUS (SYS_STATUS / battery)
      [12, 2],  // EXTRA3 (BATTERY_STATUS)
      [3, 5],   // RC_CHANNELS (ELRS RSSI/LQ fallback)
    ];
    for (let i = 0; i < streams.length; i++) {
      await writer.write(buildRequestDataStreamPacket(streams[i][0], streams[i][1], i));
    }
    writer.releaseLock();
    writer = null;
  }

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
      if (active) {
        active = false;
        try { await port.close(); } catch {}
        onDisconnect?.();
      }
    }
  })();

  let txSeq = 0;

  return {
    sendCommand: async (cmd) => {
      if (!active || !port.writable) return false;
      const map = {
        ARM: [400, [1]],
        DISARM: [400, [0]],
        TAKEOFF: [22, [0, 0, 0, 0, 0, 0, 10]],
        LAND: [21, []],
        RTL: [20, []],
      };
      const entry = map[cmd];
      if (!entry) return false;
      const w = port.writable.getWriter();
      try {
        await w.write(buildCommandLongPacket(entry[0], entry[1], txSeq++));
        return true;
      } finally {
        w.releaseLock();
      }
    },
    disconnect: async () => {
      active = false;
      try { await reader?.cancel(); } catch {}
      try { await port.close(); } catch {}
      onLog?.("Web Serial terputus", "info");
      onDisconnect?.();
    },
  };
}
