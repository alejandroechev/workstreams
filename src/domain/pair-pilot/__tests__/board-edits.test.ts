import { describe, it, expect } from "vitest";
import { applyKeyEdit, keyEditFor, sketchEditRoute, takeoverScene } from "../board-edits";
import { emptyScene, parseScene, serializeScene, shapeElement } from "../sketch";

const boards = [
  { id: "s1", name: "login", type: "sketch" as const, createdAt: 0, updatedAt: 0 },
  { id: "n1", name: "plan", type: "notes" as const, createdAt: 0, updatedAt: 0 },
];

describe("review r1 f1: a canvas edit goes to the board it was made on, and only a sketch", () => {
  it("routes by the edit's own board, never the one shown now", () => {
    expect(sketchEditRoute({ path: "board:login" }, boards, { driving: false, drivingPath: null, own: true })).toBe("own");
    expect(sketchEditRoute({ path: "board:login" }, boards, { driving: false, drivingPath: null, own: false })).toBe("take");
    expect(sketchEditRoute({ path: "board:login" }, boards, { driving: true, drivingPath: "board:login", own: false })).toBe("drive");
    expect(sketchEditRoute({ path: "board:login" }, boards, { driving: true, drivingPath: "board:plan", own: false })).toBe("pending");
  });
  it("drops an edit for a note, a file, or a board that's gone", () => {
    expect(sketchEditRoute({ path: "board:plan" }, boards, { driving: false, drivingPath: null, own: true })).toBeNull();
    expect(sketchEditRoute({ path: "a.ts" }, boards, { driving: false, drivingPath: null, own: true })).toBeNull();
    expect(sketchEditRoute({ path: "board:gone" }, boards, { driving: false, drivingPath: null, own: true })).toBeNull();
  });
});

describe("review r1 f3: the drawing that took the wheel merges onto the board as it is then", () => {
  it("keeps the agent's last elements (added after my edit started) and mine", () => {
    const base = serializeScene({ ...emptyScene(), elements: [shapeElement("rectangle", "a", 0, 0, 10, 10)] });
    const agentFinal = serializeScene({ ...emptyScene(), elements: [shapeElement("rectangle", "a", 0, 0, 10, 10), shapeElement("rectangle", "agent-last", 50, 0, 10, 10)] });
    const mine = serializeScene({ ...emptyScene(), elements: [shapeElement("rectangle", "a", 0, 0, 10, 10), shapeElement("rectangle", "mine", 0, 50, 10, 10)] });
    const out = parseScene(takeoverScene({ base, scene: mine }, agentFinal)).elements.map((e) => e.id);
    expect(out.sort()).toEqual(["a", "agent-last", "mine"]);
  });
});

describe("review r1 f11: the keystroke that takes the wheel on a note isn't lost", () => {
  it("maps keys and paste to edits; ignores navigation and shortcuts", () => {
    expect(keyEditFor({ key: "x" })).toEqual({ kind: "insert", text: "x" });
    expect(keyEditFor({ key: "Enter" })).toEqual({ kind: "insert", text: "\n" });
    expect(keyEditFor({ key: "Backspace" })).toEqual({ kind: "backspace" });
    expect(keyEditFor({ key: "Delete" })).toEqual({ kind: "delete" });
    expect(keyEditFor({ key: "Tab" })).toEqual({ kind: "insert", text: "\t" });
    expect(keyEditFor({ key: "ArrowLeft" })).toBeNull();
    expect(keyEditFor({ key: "c", metaKey: true })).toBeNull();
    expect(keyEditFor({ key: "a", ctrlKey: true })).toBeNull();
    expect(keyEditFor({ key: "Shift" })).toBeNull();
  });
  it("applies it at the selection, clamped to the text", () => {
    expect(applyKeyEdit("hello", { from: 5, to: 5 }, { kind: "insert", text: "!" })).toEqual({ text: "hello!", caret: 6 });
    expect(applyKeyEdit("hello", { from: 1, to: 4 }, { kind: "insert", text: "E" })).toEqual({ text: "hEo", caret: 2 });
    expect(applyKeyEdit("hello", { from: 2, to: 2 }, { kind: "backspace" })).toEqual({ text: "hllo", caret: 1 });
    expect(applyKeyEdit("hello", { from: 0, to: 0 }, { kind: "backspace" })).toEqual({ text: "hello", caret: 0 });
    expect(applyKeyEdit("hello", { from: 2, to: 2 }, { kind: "delete" })).toEqual({ text: "helo", caret: 2 });
    expect(applyKeyEdit("hello", { from: 1, to: 3 }, { kind: "delete" })).toEqual({ text: "hlo", caret: 1 });
    expect(applyKeyEdit("hi", { from: 9, to: 9 }, { kind: "insert", text: "\n" })).toEqual({ text: "hi\n", caret: 3 });
  });
});

describe("review r3 f3: a canvas edit made on a board that was replaced since is dropped", () => {
  it("routes only an edit made on the board listed under that name now", () => {
    expect(sketchEditRoute({ path: "board:login", boardId: "old" }, boards, { driving: false, drivingPath: null, own: true })).toBeNull();
    expect(sketchEditRoute({ path: "board:login", boardId: "s1" }, boards, { driving: false, drivingPath: null, own: true })).toBe("own");
  });
});
