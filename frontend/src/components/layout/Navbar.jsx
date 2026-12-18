import {
    Wifi,
    WifiOff,
    Battery,
    Compass,
    LogOut,
    Zap,
    Activity,
    Usb,
    Info,
} from "lucide-react";
import { useState } from "react";
import { useTelemetry } from "../../context/TelemetryContext";
import { useAuth } from "../../context/AuthContext";
import { isWebSerialSupported } from "../../services/webSerialMavlink";
import { isValidGps } from "../../utils/gps";

export default function Navbar() {
    const {
        currentTelemetry,
        isAirborne,
        isSocketConnected,
        droneState,
        commandDrone,
        useSimulation,
        setUseSimulation,
        isSerialConnected,
        serialBaudRate,
        setSerialBaudRate,
        connectSerial,
        disconnectSerial,
    } = useTelemetry();
    const { logout } = useAuth();
    const [showSerialInfo, setShowSerialInfo] = useState(false);
    const serialSupported = isWebSerialSupported();

    const handleSerialToggle = async () => {
        if (isSerialConnected) {
            await disconnectSerial();
            return;
        }
        try {
            await connectSerial();
        } catch (err) {
            alert(err?.message || "Gagal membuka port serial.");
        }
    };

    // Get battery color
    const getBatteryColor = (level) => {
        if (!Number.isFinite(Number(level)) || Number(level) < 0) return "text-stone-400";
        if (level < 20) return "text-red-500 fill-red-500/10";
        if (level < 50) return "text-amber-500 fill-amber-500/10";
        return "text-emerald-500 fill-emerald-500/10";
    };

    const hasGps = isValidGps(currentTelemetry?.latitude, currentTelemetry?.longitude);

    return (
        <header className="h-16 glass-panel border-b border-amber-500/15 flex items-center justify-between px-6 z-10">
            {/* Title / Info */}
            <div className="flex items-center gap-3">
                <h2 className="font-bold text-stone-800 text-lg tracking-wide display-font uppercase">
                    Ground Control
                </h2>
                <div className="hidden sm:flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-700 text-xs font-semibold display-font border border-amber-500/10">
                    <Activity size={12} className="animate-pulse" />
                    <span>SYS_OK</span>
                </div>
            </div>

            {/* Quick Status / Indicators */}
            <div className="flex items-center gap-4">
                {/* INAV-style Web Serial Connector */}
                <div className="relative flex items-center gap-1.5 bg-stone-900/5 border border-stone-300/60 rounded-lg px-2 py-1">
                    <select
                        value={serialBaudRate}
                        onChange={(e) => setSerialBaudRate(Number(e.target.value))}
                        disabled={isSerialConnected}
                        aria-label="Baud Rate"
                        className="bg-transparent text-xs font-mono font-semibold text-stone-700 focus:outline-none cursor-pointer disabled:opacity-50"
                    >
                        <option value={57600}>57600</option>
                        <option value={115200}>115200</option>
                        <option value={921600}>921600</option>
                        <option value={38400}>38400</option>
                        <option value={19200}>19200</option>
                        <option value={9600}>9600</option>
                    </select>

                    <button
                        onClick={handleSerialToggle}
                        disabled={!serialSupported}
                        title={serialSupported ? (isSerialConnected ? "Disconnect USB/Telemetry" : "Connect USB/Telemetry (Web Serial)") : "Browser tidak mendukung Web Serial"}
                        className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold uppercase tracking-wider display-font transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                            isSerialConnected
                                ? "bg-red-500 text-white hover:bg-red-600 shadow-xs"
                                : "bg-sky-500 text-white hover:bg-sky-600 shadow-xs"
                        }`}
                    >
                        <Usb size={13} />
                        <span>{isSerialConnected ? "Disconnect" : "Connect"}</span>
                    </button>

                    <button
                        type="button"
                        onClick={() => setShowSerialInfo((v) => !v)}
                        aria-label="Info Web Serial"
                        className="p-1 text-stone-500 hover:text-stone-800 cursor-pointer"
                    >
                        <Info size={14} />
                    </button>

                    {showSerialInfo && (
                        <div className="absolute right-0 top-11 w-72 p-3 rounded-lg bg-stone-900 text-stone-100 text-xs shadow-xl border border-stone-700 z-50 space-y-1.5">
                            <p className="font-semibold text-sky-400">Koneksi Langsung via Browser (Web Serial)</p>
                            <ul className="list-disc pl-4 space-y-1 text-stone-300">
                                <li>Wajib diakses via <b>HTTPS</b> (atau <code>localhost</code>).</li>
                                <li>Gunakan browser <b>Chrome, Edge, atau Opera</b>.</li>
                                <li>Pilih baud rate (default <code>57600</code> untuk radio 433MHz), klik <b>Connect</b>, lalu pilih port COM Pixhawk di popup browser.</li>
                            </ul>
                            {!serialSupported && (
                                <p className="text-amber-400 font-semibold">Browser ini tidak mendukung Web Serial API.</p>
                            )}
                        </div>
                    )}
                </div>

                {/* Simulation Toggle */}
                <button
                    onClick={() => setUseSimulation((prev) => !prev)}
                    className={`flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-semibold uppercase tracking-wider display-font border transition-all duration-200 cursor-pointer ${useSimulation
                            ? "bg-amber-500/15 text-amber-700 border-amber-500/25 shadow-xs"
                            : "bg-emerald-500/10 text-emerald-600 border-emerald-500/20"
                        }`}
                >
                    <Zap size={13} className={useSimulation ? "animate-bounce" : ""} />
                    {useSimulation ? "Simulator Mode" : "Live Server"}
                </button>

                {/* Connection Status */}
                <div className="hidden md:flex items-center gap-4 border-l border-amber-500/10 pl-4 text-xs font-medium text-stone-600">
                    <div className="flex items-center gap-1.5">
                        {isSocketConnected ? (
                            <>
                                <Wifi size={14} className="text-emerald-500 animate-pulse" />
                                <span className="text-emerald-600 font-semibold display-font uppercase">
                                    Server Connected
                                </span>
                            </>
                        ) : (
                            <>
                                <WifiOff size={14} className="text-stone-400" />
                                <span className="text-stone-400 font-semibold display-font uppercase">
                                    Server Offline
                                </span>
                            </>
                        )}
                    </div>

                    <div className="flex items-center gap-1.5">
                        <Compass
                            size={14}
                            className={
                                droneState === "FLYING"
                                    ? "text-amber-500 animate-spin"
                                    : "text-stone-400"
                            }
                            style={{ animationDuration: "4s" }}
                        />
                        <span
                            className={`font-semibold display-font uppercase ${hasGps ? "text-amber-600" : "text-stone-400"}`}
                        >
                            {hasGps ? "GPS LOCK (3D)" : "GPS ACQUIRING"}
                        </span>
                    </div>

                    <div className="flex items-center gap-1.5">
                        <Battery
                            size={16}
                            className={getBatteryColor(currentTelemetry?.battery)}
                        />
                        <span className="mono-font text-stone-700 font-bold">
                            {Number.isFinite(Number(currentTelemetry?.battery)) && Number(currentTelemetry?.battery) >= 0
                                ? `${Math.round(Number(currentTelemetry.battery))}%`
                                : "—"}
                        </span>
                    </div>
                </div>

                {/* Simulated Drone Commands */}
                <div className="flex items-center gap-2 border-l border-amber-500/10 pl-4">
                    {isAirborne ? (
                        <div className="flex items-center gap-1">
                            <button
                                onClick={() => commandDrone("LOITER")}
                                title="Emergency takeover: keluar dari AUTO (mode LOITER) supaya stik RC / kendali manual langsung aktif"
                                className="px-3 py-1 bg-amber-500 hover:bg-amber-600 text-white rounded text-xs font-semibold display-font uppercase tracking-wider transition-all duration-200 cursor-pointer shadow-xs"
                            >
                                Takeover
                            </button>
                            <button
                                onClick={() => commandDrone("LAND")}
                                className="px-3 py-1 bg-rose-500 hover:bg-rose-600 text-white rounded text-xs font-semibold display-font uppercase tracking-wider transition-all duration-200 cursor-pointer shadow-xs"
                            >
                                Land Drone
                            </button>
                        </div>
                    ) : droneState === "DISARMED" ? (
                        <button
                            onClick={() => commandDrone("ARM")}
                            className="px-3 py-1 bg-amber-500 hover:bg-amber-600 text-white rounded text-xs font-semibold display-font uppercase tracking-wider transition-all duration-200 cursor-pointer shadow-xs"
                        >
                            Arm Motor
                        </button>
                    ) : droneState === "ARMED" ? (
                        <div className="flex items-center gap-1">
                            <button
                                onClick={() => commandDrone("DISARM")}
                                className="px-3 py-1 bg-stone-200 hover:bg-stone-300 text-stone-700 rounded text-xs font-semibold display-font uppercase tracking-wider transition-all duration-200 cursor-pointer"
                            >
                                Disarm
                            </button>
                            <button
                                onClick={() => commandDrone("TAKEOFF")}
                                className="px-3 py-1 bg-emerald-500 hover:bg-emerald-600 text-white rounded text-xs font-semibold display-font uppercase tracking-wider transition-all duration-200 cursor-pointer shadow-xs"
                            >
                                Takeoff
                            </button>
                            {!useSimulation && (
                                <button
                                    onClick={() => commandDrone("LAND")}
                                    className="px-3 py-1 bg-rose-500 hover:bg-rose-600 text-white rounded text-xs font-semibold display-font uppercase tracking-wider transition-all duration-200 cursor-pointer shadow-xs"
                                >
                                    Land Drone
                                </button>
                            )}
                        </div>
                    ) : null}
                </div>

                {/* Log out */}
                <button
                    onClick={logout}
                    className="p-1.5 text-stone-500 hover:text-amber-600 hover:bg-amber-500/10 rounded-lg transition-all duration-200 cursor-pointer"
                    title="Log Out"
                >
                    <LogOut size={18} />
                </button>
            </div>
        </header>
    );
}
