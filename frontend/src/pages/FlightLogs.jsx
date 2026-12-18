import { useState } from "react";
import { useTelemetry } from "../context/TelemetryContext";
import { getFlightLogSamplesApi } from "../api/telemetryApi";
import { FileText, Calendar, Clock, Trophy, Trash2, Download, Database, X, Loader2 } from "lucide-react";

function downloadCsv(filename, rows) {
    const csv = rows.map((r) => r.map((v) => (v === null || v === undefined ? "" : String(v))).join(",")).join("\n");
    const blob = new Blob(["\ufeff" + csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
}

export default function FlightLogs() {
    const { flightLogs, deleteFlightLog, useSimulation } = useTelemetry();
    const [blackbox, setBlackbox] = useState(null); // { log, samples, loading, error }

    const handleDeleteLog = (id) => {
        deleteFlightLog(id);
    };

    const handleDownloadLog = (log) => {
        downloadCsv(`flight_log_${log.date}_${log.id}.csv`, [
            ["Parameter", "Value"],
            ["Log Date", log.date],
            ["Duration", log.duration],
            ["Max Altitude", log.max_alt],
            ["Average Speed", log.avg_speed],
            ["Min Voltage", log.min_voltage ?? "—"],
            ["Max Current", log.max_current ?? "—"],
            ["Blackbox Samples", log.sample_count],
            ["Flight Status", log.status],
            ["UAV model", "Quadcopter X-1"],
        ]);
    };

    const fetchSamples = async (log) => {
        if (useSimulation) return [];
        return await getFlightLogSamplesApi(log.id);
    };

    const handleOpenBlackbox = async (log) => {
        setBlackbox({ log, samples: [], loading: true, error: null });
        try {
            const samples = await fetchSamples(log);
            setBlackbox({ log, samples: samples || [], loading: false, error: null });
        } catch (err) {
            setBlackbox({
                log,
                samples: [],
                loading: false,
                error: err?.message || "Failed to load blackbox samples.",
            });
        }
    };

    const handleDownloadBlackbox = async (log) => {
        try {
            const samples = await fetchSamples(log);
            if (!samples.length) return;
            downloadCsv(
                `blackbox_${log.date}_${log.id}.csv`,
                [
                    ["timestamp", "latitude", "longitude", "altitude_m", "roll_deg", "pitch_deg", "yaw_deg", "speed_mps", "battery_pct", "voltage_v", "current_a", "rssi_dbm", "flight_mode"],
                    ...samples.map((s) => [
                        s.timestamp, s.latitude, s.longitude, s.altitude,
                        s.roll, s.pitch, s.yaw, s.speed,
                        s.battery, s.voltage, s.current, s.rssi, s.flight_mode,
                    ]),
                ]
            );
        } catch (err) {
            console.error("Failed to download blackbox:", err);
        }
    };

    return (
        <div className="space-y-6">
            {/* Header */}
            <div className="glass-panel p-6 rounded-2xl border border-amber-500/15">
                <h2 className="text-3xl font-extrabold tracking-tight text-stone-800 display-font uppercase">
                    Completed Flight History
                </h2>
                <p className="text-sm text-stone-500 mt-1">
                    Review post-flight analysis telemetry graphs, export flight paths, and clean telemetry registers.
                </p>
            </div>

            {/* List Table */}
            <div className="glass-panel p-5 rounded-2xl border border-amber-500/15">
                <h3 className="text-xs uppercase tracking-widest font-bold text-stone-500 display-font mb-4 flex items-center gap-2">
                    <FileText size={16} />
                    <span>Historical Flight Log Register</span>
                </h3>

                <div className="overflow-x-auto rounded-xl border border-amber-500/10">
                    <table className="w-full text-left border-collapse bg-white/30 text-xs">
                        <thead>
                            <tr className="bg-amber-500/10 border-b border-amber-500/15 text-stone-700 display-font font-bold uppercase tracking-wider">
                                <th className="p-3.5"><span className="flex items-center gap-1"><Calendar size={13} /> Mission Date</span></th>
                                <th className="p-3.5"><span className="flex items-center gap-1"><Clock size={13} /> Flight Duration</span></th>
                                <th className="p-3.5"><span className="flex items-center gap-1"><Trophy size={13} /> Peak Altitude</span></th>
                                <th className="p-3.5">Average Speed</th>
                                <th className="p-3.5">Min Voltage / Max Current</th>
                                <th className="p-3.5"><span className="flex items-center gap-1"><Database size={13} /> Blackbox</span></th>
                                <th className="p-3.5">Flight Outcome</th>
                                <th className="p-3.5 text-center">Telemetry Action</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-amber-500/5 text-stone-600 font-medium">
                            {flightLogs.length === 0 ? (
                                <tr>
                                    <td colSpan={8} className="p-6 text-center text-stone-400">
                                        No flight records found in Ground Station flash registry.
                                    </td>
                                </tr>
                            ) : (
                                flightLogs.map((log) => (
                                    <tr key={log.id} className="hover:bg-amber-500/5 transition-colors">
                                        <td className="p-3.5 font-semibold text-stone-800">{log.date}</td>
                                        <td className="p-3.5 mono-font text-stone-800">{log.duration}</td>
                                        <td className="p-3.5 mono-font text-stone-800">{log.max_alt}</td>
                                        <td className="p-3.5 mono-font text-stone-800">{log.avg_speed}</td>
                                        <td className="p-3.5 mono-font text-stone-800">
                                            {log.min_voltage ? `${Number(log.min_voltage).toFixed(2)} V` : "—"}
                                            {" / "}
                                            {log.max_current ? `${Number(log.max_current).toFixed(1)} A` : "—"}
                                        </td>
                                        <td className="p-3.5">
                                            <button
                                                onClick={() => handleOpenBlackbox(log)}
                                                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-amber-500/10 text-amber-700 border border-amber-500/15 hover:bg-amber-500/20 text-[10px] font-bold display-font uppercase tracking-wider cursor-pointer"
                                                title="View 1 Hz blackbox samples"
                                            >
                                                <Database size={12} />
                                                {log.sample_count || 0} samples
                                            </button>
                                        </td>
                                        <td className="p-3.5">
                                            <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold border display-font ${
                                                log.status === "Completed" 
                                                    ? "bg-emerald-500/10 text-emerald-700 border-emerald-500/15" 
                                                    : "bg-amber-500/10 text-amber-700 border-amber-500/15"
                                            }`}>
                                                {log.status}
                                            </span>
                                        </td>
                                        <td className="p-3.5">
                                            <div className="flex items-center justify-center gap-2">
                                                <button
                                                    onClick={() => handleDownloadBlackbox(log)}
                                                    disabled={!log.sample_count}
                                                    className="p-1.5 bg-sky-500/10 text-sky-700 hover:bg-sky-500/20 border border-sky-500/10 rounded-lg transition-colors cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
                                                    title="Download Blackbox CSV (1 Hz)"
                                                >
                                                    <Database size={14} />
                                                </button>
                                                <button
                                                    onClick={() => handleDownloadLog(log)}
                                                    className="p-1.5 bg-amber-500/10 text-amber-700 hover:bg-amber-500/20 border border-amber-500/10 rounded-lg transition-colors cursor-pointer"
                                                    title="Download Telemetry Log"
                                                >
                                                    <Download size={14} />
                                                </button>
                                                <button
                                                    onClick={() => handleDeleteLog(log.id)}
                                                    className="p-1.5 bg-rose-500/10 text-rose-700 hover:bg-rose-500/20 border border-rose-500/10 rounded-lg transition-colors cursor-pointer"
                                                    title="Purge Log"
                                                >
                                                    <Trash2 size={14} />
                                                </button>
                                            </div>
                                        </td>
                                    </tr>
                                ))
                            )}
                        </tbody>
                    </table>
                </div>
            </div>

            {/* Blackbox detail modal */}
            {blackbox && (
                <div className="fixed inset-0 z-[2000] bg-stone-900/50 backdrop-blur-sm flex items-center justify-center p-4">
                    <div className="glass-panel rounded-2xl border border-amber-500/20 w-full max-w-5xl max-h-[85vh] flex flex-col overflow-hidden">
                        <div className="flex items-center justify-between p-4 border-b border-amber-500/10">
                            <div>
                                <h3 className="text-sm font-bold text-stone-800 display-font uppercase tracking-wider flex items-center gap-2">
                                    <Database size={16} className="text-amber-600" />
                                    Blackbox — {blackbox.log.date} ({blackbox.samples.length} samples)
                                </h3>
                                <p className="text-[10px] text-stone-500 mt-0.5">
                                    1 Hz flight recorder for post-flight analysis.
                                </p>
                            </div>
                            <div className="flex items-center gap-2">
                                <button
                                    onClick={() => handleDownloadBlackbox(blackbox.log)}
                                    disabled={!blackbox.samples.length}
                                    className="glass-btn-secondary px-3 py-1.5 text-[10px] uppercase font-bold display-font tracking-wider cursor-pointer disabled:opacity-40 flex items-center gap-1.5"
                                >
                                    <Download size={12} /> CSV
                                </button>
                                <button
                                    onClick={() => setBlackbox(null)}
                                    className="p-1.5 rounded-lg bg-stone-500/10 text-stone-600 hover:bg-stone-500/20 cursor-pointer"
                                >
                                    <X size={16} />
                                </button>
                            </div>
                        </div>
                        <div className="flex-1 overflow-auto p-4">
                            {blackbox.loading ? (
                                <div className="p-8 flex items-center justify-center text-stone-500 text-xs gap-2">
                                    <Loader2 size={14} className="animate-spin" /> Loading blackbox...
                                </div>
                            ) : blackbox.error ? (
                                <div className="p-8 text-center text-rose-600 text-xs">{blackbox.error}</div>
                            ) : blackbox.samples.length === 0 ? (
                                <div className="p-8 text-center text-stone-400 text-xs">
                                    No blackbox samples stored for this flight.
                                </div>
                            ) : (
                                <table className="w-full text-left border-collapse text-[10px] mono-font">
                                    <thead>
                                        <tr className="bg-amber-500/10 text-stone-700 display-font uppercase tracking-wider">
                                            <th className="p-2">Time</th>
                                            <th className="p-2">Lat</th>
                                            <th className="p-2">Lng</th>
                                            <th className="p-2">Alt (m)</th>
                                            <th className="p-2">R / P / Y</th>
                                            <th className="p-2">Speed</th>
                                            <th className="p-2">Batt</th>
                                            <th className="p-2">V / A</th>
                                            <th className="p-2">Mode</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-amber-500/5 text-stone-700">
                                        {blackbox.samples.slice(0, 500).map((s, idx) => (
                                            <tr key={idx}>
                                                <td className="p-2">{new Date(s.timestamp).toLocaleTimeString()}</td>
                                                <td className="p-2">{s.latitude != null ? Number(s.latitude).toFixed(5) : "—"}</td>
                                                <td className="p-2">{s.longitude != null ? Number(s.longitude).toFixed(5) : "—"}</td>
                                                <td className="p-2">{s.altitude != null ? Number(s.altitude).toFixed(1) : "—"}</td>
                                                <td className="p-2">
                                                    {s.roll != null ? Number(s.roll).toFixed(0) : "—"}° / {s.pitch != null ? Number(s.pitch).toFixed(0) : "—"}° / {s.yaw != null ? Number(s.yaw).toFixed(0) : "—"}°
                                                </td>
                                                <td className="p-2">{s.speed != null ? Number(s.speed).toFixed(1) : "—"}</td>
                                                <td className="p-2">{s.battery != null && s.battery >= 0 ? `${Math.round(s.battery)}%` : "—"}</td>
                                                <td className="p-2">
                                                    {s.voltage ? `${Number(s.voltage).toFixed(2)}V` : "—"}
                                                    {" / "}
                                                    {s.current != null ? `${Number(s.current).toFixed(1)}A` : "—"}
                                                </td>
                                                <td className="p-2">{s.flight_mode || "—"}</td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            )}
                            {blackbox.samples.length > 500 && (
                                <p className="text-[10px] text-stone-400 text-center mt-2">
                                    Showing first 500 of {blackbox.samples.length} samples — download CSV for all.
                                </p>
                            )}
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
