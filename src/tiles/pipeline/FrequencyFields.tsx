import { useState } from "react";
import { DAY_NAMES, type ScheduleFrequency } from "../../domain/schedules";
import { inputStyle } from "../../schedules/styles";

type Preset = "hourly" | "hours" | "minutes" | "daily" | "weekly";

export function presetOf(frequency: ScheduleFrequency): { preset: Preset; every: number; time: string; day: number } {
  const base = { every: 2, time: "09:00", day: 1 };
  if (frequency.kind === "daily") return { preset: "daily", ...base, time: frequency.time };
  if (frequency.kind === "weekly") return { preset: "weekly", ...base, time: frequency.time, day: frequency.day };
  if (frequency.minutes === 60) return { preset: "hourly", ...base };
  if (frequency.minutes % 60 === 0) return { preset: "hours", ...base, every: frequency.minutes / 60 };
  return { preset: "minutes", ...base, every: frequency.minutes };
}

export function frequencyFrom(preset: Preset, every: number, time: string, day: number): ScheduleFrequency {
  switch (preset) {
    case "hourly": return { kind: "interval", minutes: 60 };
    case "hours": return { kind: "interval", minutes: every * 60 };
    case "minutes": return { kind: "interval", minutes: every };
    case "daily": return { kind: "daily", time };
    case "weekly": return { kind: "weekly", day, time };
  }
}

const label = { display: "flex", flexDirection: "column", gap: 4, fontSize: 11, color: "#a6adc8" } as const;

/** The schedule presets (the Periodic ones, ADR 044): at least every 5 minutes, in local time. */
export function FrequencyFields({ value, onChange }: { value: ScheduleFrequency; onChange: (frequency: ScheduleFrequency) => void }) {
  const start = presetOf(value);
  const [preset, setPreset] = useState<Preset>(start.preset);
  const [every, setEvery] = useState(start.every);
  const [time, setTime] = useState(start.time);
  const [day, setDay] = useState(start.day);
  const set = (next: { preset?: Preset; every?: number; time?: string; day?: number }) => {
    const merged = { preset, every, time, day, ...next };
    setPreset(merged.preset);
    setEvery(merged.every);
    setTime(merged.time);
    setDay(merged.day);
    onChange(frequencyFrom(merged.preset, merged.every, merged.time, merged.day));
  };
  return (
    <div data-testid="pipeline-frequency" style={{ display: "flex", gap: 8, alignItems: "flex-end", flexWrap: "wrap" }}>
      <label style={label}>
        Frequency
        <select data-testid="schedule-frequency" value={preset} onChange={(e) => set({ preset: e.target.value as Preset })} style={inputStyle}>
          <option value="hourly">Hourly</option>
          <option value="hours">Every N hours</option>
          <option value="minutes">Every N minutes</option>
          <option value="daily">Daily at</option>
          <option value="weekly">Weekly on</option>
        </select>
      </label>
      {(preset === "hours" || preset === "minutes") && (
        <label style={label}>
          {preset === "hours" ? "Hours" : "Minutes"}
          <input data-testid="schedule-every" type="number" min={1} value={every} onChange={(e) => set({ every: Number(e.target.value) })} style={{ ...inputStyle, width: 70 }} />
        </label>
      )}
      {preset === "weekly" && (
        <label style={label}>
          Day
          <select data-testid="schedule-day" value={day} onChange={(e) => set({ day: Number(e.target.value) })} style={inputStyle}>
            {DAY_NAMES.map((name, index) => <option key={name} value={index}>{name}</option>)}
          </select>
        </label>
      )}
      {(preset === "daily" || preset === "weekly") && (
        <label style={label}>
          Time (laptop's local time)
          <input data-testid="schedule-time" type="time" value={time} onChange={(e) => set({ time: e.target.value })} style={inputStyle} />
        </label>
      )}
    </div>
  );
}
