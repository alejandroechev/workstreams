import "@testing-library/jest-dom/vitest";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { TopicMemory } from "../TopicMemory";
import type { LogEntry, Topic } from "../../domain/topics";

afterEach(cleanup);
const entry = (number: number, text: string): LogEntry => ({ number, text, replaces: null, replaced_by: null, author_workstream_id: "w", author_name: "Flights", created_at: "1", erased: false });
const topic = { id: "t", auto_remember: false } as Topic;

it("shows a line of each brief until it is opened, in a box that scrolls", () => {
  const onOpenLink = vi.fn();
  render(<TopicMemory topic={topic} log={[entry(1, "A note"), entry(2, "Booked\n\nFares rise.\n\nLinks:\n- Tracker: https://t.test/a")]} onAdd={vi.fn()} onErase={vi.fn()} onAuto={vi.fn()} onOpenLink={onOpenLink} />);
  expect(screen.getByTestId("topic-log-list")).toHaveStyle({ maxHeight: "320px", overflowY: "auto" });
  expect(screen.queryByTestId("log-open-1")).toBeNull();
  expect(screen.queryByText(/Fares rise/)).toBeNull();
  fireEvent.click(screen.getByTestId("log-open-2"));
  expect(screen.getByTestId("log-entry-2")).toHaveTextContent("Fares rise.");
  fireEvent.click(screen.getByText("https://t.test/a"));
  expect(onOpenLink).toHaveBeenCalledWith("https://t.test/a");
  fireEvent.click(screen.getByTestId("log-open-2"));
  expect(screen.queryByText(/Fares rise/)).toBeNull();
});

it("turns finishing without asking on", () => {
  const onAuto = vi.fn();
  render(<TopicMemory topic={topic} log={[]} onAdd={vi.fn()} onErase={vi.fn()} onAuto={onAuto} onOpenLink={vi.fn()} />);
  fireEvent.click(screen.getByTestId("topic-auto-remember"));
  expect(onAuto).toHaveBeenCalledWith(true);
});
