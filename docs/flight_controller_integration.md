# Flight Controller Integration - Aero-Link GCS

Aero-Link terintegrasi dengan Flight Controller fisik berbasis firmware **ArduPilot (ArduCopter)** menggunakan protokol komunikasi standar **MAVLink (Micro Air Vehicle Link)**.

---

## 1. Pesan MAVLink yang Digunakan

Sistem jembatan telemetri (`drone/sitl_bridge.py`) memfilter aliran data MAVLink dari flight controller dan mengekstrak pesan spesifik berikut:

### 1.1. `GLOBAL_POSITION_INT` (Message ID: #33)
Digunakan untuk melacak posisi koordinat dan ketinggian drone berdasarkan kalkulasi sensor EKF (Extended Kalman Filter).
* **`lat`**: Latitude ($\text{derajat} \times 10^7$).
* **`lon`**: Longitude ($\text{derajat} \times 10^7$).
* **`relative_alt`**: Ketinggian relatif di atas titik home takeoff (milimeter, dikonversi ke meter).

### 1.2. `ATTITUDE` (Message ID: #30)
Digunakan untuk menyinkronkan sikap kemiringan fisik drone dengan model visual 3D Digital Twin.
* **`roll`**: Sudut kemiringan lateral (Radian, dikonversi ke derajat).
* **`pitch`**: Sudut kemiringan membujur (Radian, dikonversi ke derajat).
* **`yaw`**: Sudut hadap kompas (Radian, dikonversi ke derajat kompas).

### 1.3. `VFR_HUD` (Message ID: #74)
Digunakan untuk membaca data navigasi instrumen utama penerbangan.
* **`groundspeed`**: Kecepatan gerak drone relatif terhadap tanah (m/s).

### 1.4. `SYS_STATUS` (Message ID: #1)
Digunakan untuk memantau status daya kelistrikan utama sistem wahana.
* **`voltage_battery`**: Tegangan pack baterai (mV).
* **`current_battery`**: Arus baterai (centi-amp; `-1` = tidak tersedia).
* **`battery_remaining`**: Kapasitas sisa baterai (persentase, 0-100%).

### 1.4.1. `BATTERY_STATUS` (Message ID: #147)
* **`voltages[10]`**: Tegangan sel (mV, dijumlahkan).
* **`current_battery`**: Arus baterai (centi-amp).
* **`battery_remaining`**: Kapasitas sisa (%).

### 1.5. `RADIO_STATUS` (Message ID: #109)
Digunakan untuk membaca kualitas tautan radio frekuensi langsung dari modul telemetry SiK 433MHz.
* **`rssi`**: Indikator kekuatan sinyal radio yang dikonversi ke satuan dBm (`(raw / 1.9) - 127`).
* **`noise`**: Tingkat derau sinyal untuk menghitung nilai `SNR` (Signal-to-Noise Ratio) dalam satuan dB.

### 1.6. `HEARTBEAT` (#0), `COMMAND_ACK` (#77), `STATUSTEXT` (#253), & `MISSION_ACK` (#47)
Digunakan oleh `drone/pixhawk_bridge.py` untuk komunikasi dua arah:
* **`HEARTBEAT`**: Mendeteksi status motor (`ARMED` / `DISARMED`) dan perubahan mode terbang (`STABILIZE`, `ALT_HOLD`, `LOITER`, `AUTO`, `RTL`, `LAND`).
* **`COMMAND_ACK` & `STATUSTEXT`**: Meneruskan pesan status PreArm check, kalibrasi sensor, dan hasil eksekusi perintah langsung ke Live Event Terminal di Web GCS.
* **`MISSION_REQUEST_INT` & `MISSION_ACK`**: Menangani protokol unggah daftar waypoint misi secara asynchronous dari peta Web GCS ke EEPROM Pixhawk.

---

## 2. Topologi Integrasi Perangkat Keras Fisik

```
  [ Flight Controller (Pixhawk/Orange Cube) ]
                      │
                      │ (MAVLink over Telem1/Telem2 Serial port)
                      ▼
        [ Companion Computer (Raspberry Pi) ]
                      │
                      │ (Koneksi WiFi, Ethernet, atau Radio Modul LoRa)
                      ▼
        [ Ground Station Laptop / GCS Bridge ]
                      │
                      │ (HTTP POST JSON payload)
                      ▼
            [ FastAPI Backend Server ]
```

### 2.1. Koneksi Serial Pixhawk ke Raspberry Pi
Untuk menghubungkan Pixhawk dengan Raspberry Pi pendamping:
1. Hubungkan pin **TX** telemetry port Pixhawk ke pin **RX (GPIO 15 - Pin 10)** Raspberry Pi.
2. Hubungkan pin **RX** telemetry port Pixhawk ke pin **TX (GPIO 14 - Pin 8)** Raspberry Pi.
3. Hubungkan pin **GND** Pixhawk ke pin **GND** Raspberry Pi.
4. Di sisi ArduPilot, atur parameter baud rate telemetry:
   * `SERIAL1_PROTOCOL` = `2` (MAVLink 2)
   * `SERIAL1_BAUD` = `57` (57600 baud rate) atau `921` (921600 baud rate) untuk transfer data berkecepatan tinggi.

---

## 3. Ekstraksi Data via Python Bridge
Bridge telemetri menggunakan library `pymavlink` untuk menangkap data MAVLink dari port serial atau UDP stream:
```python
from pymavlink import mavutil

# Koneksi ke port serial Raspberry Pi
master = mavutil.mavlink_connection('/dev/ttyAMA0', baud=57600)

# Menunggu pesan telemetri masuk
msg = master.recv_match(type='ATTITUDE', blocking=True)
if msg:
    roll_deg = math.degrees(msg.roll)
    pitch_deg = math.degrees(msg.pitch)
    yaw_deg = math.degrees(msg.yaw)
```
Data yang diekstrak kemudian dikirim melalui request HTTP ke API FastAPI untuk diperbarui secara real-time di UI.

### 3.1. Menjalankan Bridge Hardware Pixhawk 2.4.8 (433MHz)
Untuk wahana fisik Pixhawk 2.4.8 dengan modul radio telemetri 433MHz:
```bash
python drone/pixhawk_bridge.py --port COM8 --baud 57600 --url http://127.0.0.1:8000
```
Argumen yang didukung:
* `--port`: Port serial (`COM8`, `/dev/ttyUSB0`) atau string koneksi pymavlink (`udpin:0.0.0.0:14550`, `udpout:192.168.4.1:14550`, `tcp:...`).
* `--udp-port`: Shortcut WiFi UDP, listen di `0.0.0.0:<port>` (misal `14550`).
* `--baud`: Baud rate radio telemetri (default: `57600`).
* `--url`: URL server backend FastAPI (lokal `http://127.0.0.1:8000` atau URL/IP VPS produksi).
* `--disarm-delay`: Durasi auto-disarm Pixhawk dalam detik (`0` untuk menonaktifkan auto-disarm saat pengujian darat).
* `--takeoff-alt`: Target altitude TAKEOFF (default `5` m).
* `--allow-no-gps`: Izinkan TAKEOFF meski GPS belum 3D fix (berisiko; default ditolak).
* `--batt-monitor`, `--batt-volt-mult`, `--batt-amp-pervlt`, `--batt-capacity`, `--batt-cells`, `--no-power-init`: inisialisasi power module dan estimasi kapasitas baterai.

Contoh WiFi UDP:
```bash
python drone/pixhawk_bridge.py --udp-port 14550 --url http://127.0.0.1:8000
```

Catatan keamanan TAKEOFF: bridge menjalankan urutan ARM non-forced → konfirmasi `ARMED` → pindah `GUIDED` → konfirmasi mode `GUIDED` → baru mengirim `MAV_CMD_NAV_TAKEOFF`. Jika GPS belum 3D fix atau PreArm gagal, TAKEOFF dibatalkan.

## 4. Pengambilalihan RC saat misi AUTO

Gerakan stik RC tidak mengambil alih kendali saat ArduCopter menjalankan misi dalam mode `AUTO`. Untuk pengambilalihan darurat, konfigurasi sakelar mode pada transmitter agar pilot dapat berpindah langsung ke mode kendali yang sesuai dengan wahana dan kondisi operasi. Jangan mengandalkan deteksi gerakan stik oleh GCS sebagai pemicu otomatis; GCS tidak mengubah mode hanya karena stik bergerak. Uji pemetaan sakelar dan perpindahan mode di SITL atau di darat dengan propeler dilepas sebelum operasi terbang.
