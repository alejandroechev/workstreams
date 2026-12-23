import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { FrequencyFields, frequencyFrom, presetOf } from "../FrequencyFields";

describe("FrequencyFields", () => {
  it("reads every preset back from its frequency", () => {
    for (const f of [
      { kind: "interval", minutes: 60 },
      { kind: "interval", minutes: 120 },
      { kind: "interval", minutes: 15 },
      { kind: "daily", time: "08:30" },
      { kind: "weekly", day: 3, time: "10:00" },
    ] as const) {
      const p = presetOf(f);
      expect(frequencyFrom(p.preset, p.every, p.time, p.day)).toEqual(f);
    }
  });

  it("reports each change as a frequency", () => {
    const onChange = vi.fn();
    render(<FrequencyFields value={{ kind: "daily", time: "09:00" }} onChange={onChange} />);
    fireEvent.change(screen.getByTestId("schedule-time"), { target: { value: "07:15" } });
    expect(onChange).toHaveBeenLastCalledWith({ kind: "daily", time: "07:15" });
    fireEvent.change(screen.getByTestId("schedule-frequency"), { target: { value: "weekly" } });
    fireEvent.change(screen.getByTestId("schedule-day"), { target: { value: "5" } });
    expect(onChange).toHaveBeenLastCalledWith({ kind: "weekly", day: 5, time: "07:15" });
    fireEvent.change(screen.getByTestId("schedule-frequency"), { target: { value: "hours" } });
    fireEvent.change(screen.getByTestId("schedule-every"), { target: { value: "4" } });
    expect(onChange).toHaveBeenLastCalledWith({ kind: "interval", minutes: 240 });
    fireEvent.change(screen.getByTestId("schedule-frequency"), { target: { value: "hourly" } });
    expect(onChange).toHaveBeenLastCalledWith({ kind: "interval", minutes: 60 });
  });
});
