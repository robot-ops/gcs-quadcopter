import { Battery, BatteryCharging, BatteryWarning, BatteryLow } from "lucide-react";
import { useTelemetry } from "../../context/TelemetryContext";

export default function BatteryCard({ battery, voltage, current }) {
    const { droneState, settings } = useTelemetry();

    const hasBattery = Number.isFinite(Number(battery)) && Number(battery) >= 0;
    const batteryPct = hasBattery ? Math.round(Number(battery)) : null;
    const threshold = settings?.batteryThreshold ?? 20;

    const isCharging = hasBattery && droneState === "DISARMED" && batteryPct < 100;
    const isLow = hasBattery && batteryPct < threshold;
    const isCritical = hasBattery && batteryPct < Math.max(5, threshold / 2);

    const hasVoltage = Number.isFinite(Number(voltage)) && Number(voltage) > 0;
    const hasCurrent = Number.isFinite(Number(current)) && Number(current) >= 0;

    const getIcon = () => {
        if (!hasBattery) return <BatteryLow size={24} className="text-stone-400" />;
        if (isCharging) return <BatteryCharging size={24} className="text-emerald-500 animate-bounce" />;
        if (isCritical) return <BatteryWarning size={24} className="text-rose-500 animate-pulse" />;
        if (isLow) return <BatteryLow size={24} className="text-amber-500" />;
        return <Battery size={24} className="text-amber-500" />;
    };

    const getMeterColor = () => {
        if (!hasBattery) return "bg-stone-300";
        if (isCritical) return "bg-rose-500";
        if (isLow) return "bg-amber-500";
        return "bg-emerald-500";
    };

    const statusLabel = !hasBattery
        ? "No battery telemetry"
        : isCharging
            ? "AC Input Charging"
            : isCritical
                ? "Critical! Land Now"
                : isLow
                    ? "Low Battery"
                    : "Operational";

    return (
        <div className={`glass-card p-5 rounded-xl border flex flex-col justify-between relative overflow-hidden h-full ${
            isCritical ? "border-rose-400/35 bg-rose-500/5" : "border-amber-500/10"
        }`}>
            <div className="flex items-center justify-between">
                <div>
                    <h3 className="text-xs uppercase tracking-wider font-semibold text-stone-500 display-font">
                        Battery Status
                    </h3>
                    <div className="flex items-baseline gap-1 mt-2">
                        <span className={`text-3xl font-bold mono-font ${hasBattery ? "text-stone-800" : "text-stone-400"}`}>
                            {hasBattery ? `${batteryPct}%` : "—"}
                        </span>
                    </div>
                </div>
                <div className={`p-3 rounded-lg ${
                    isCharging ? "bg-emerald-500/10" : isCritical ? "bg-rose-500/10" : isLow ? "bg-amber-500/10" : "bg-amber-500/10"
                }`}>
                    {getIcon()}
                </div>
            </div>

            {/* Battery bar */}
            <div className="mt-4">
                <div className="w-full bg-stone-200/50 rounded-full h-2 overflow-hidden border border-stone-200/20">
                    <div
                        className={`h-full transition-all duration-500 ${getMeterColor()}`}
                        style={{ width: `${hasBattery ? batteryPct : 0}%` }}
                    ></div>
                </div>
                <div className="flex justify-between items-center text-[10px] text-stone-500 mt-2 font-medium gap-2">
                    <span>{statusLabel}</span>
                    <span className="mono-font font-semibold text-stone-600 whitespace-nowrap">
                        {hasVoltage ? `${Number(voltage).toFixed(2)} V` : "— V"}
                        {" · "}
                        {hasCurrent ? `${Number(current).toFixed(1)} A` : "— A"}
                    </span>
                </div>
            </div>

            {/* Background glowing circle */}
            <div className="absolute -bottom-8 -right-8 w-24 h-24 rounded-full bg-amber-500/5 blur-xl pointer-events-none"></div>
        </div>
    );
}
