import { beforeEach, describe, expect, it, vi } from "vitest";
import { TauriPairBoards } from "../tauri-pair-boards";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));

describe("TauriPairBoards (ADR 062)", () => {
  beforeEach(() => {
    invoke.mockReset();
    invoke.mockResolvedValue(undefined);
  });

  it("maps every board operation to its command", async () => {
    const port = new TauriPairBoards();
    invoke.mockResolvedValueOnce([]).mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "1" }).mockResolvedValueOnce({ id: "1" }).mockResolvedValueOnce(undefined).mockResolvedValueOnce({ status: "saved", hash: "h", updatedAt: 1 });
    expect(await port.listBoards("/w")).toEqual([]);
    expect(await port.getBoard("/w", "plan")).toBeNull();
    await port.createBoard("/w", "plan", "notes");
    await port.renameBoard("/w", "1", "roadmap");
    await port.deleteBoard("/w", "1");
    expect(await port.saveBoard("/w", { id: "1", type: "notes", content: "x", expectedHash: "h0" })).toEqual({ status: "saved", hash: "h", updatedAt: 1 });
    await port.writeBinaryFile("/w", "/w/design/a.png", "AA==");
    expect(invoke.mock.calls).toEqual([
      ["pair_boards_list", { root: "/w" }],
      ["pair_board_get", { root: "/w", name: "plan" }],
      ["pair_board_create", { root: "/w", name: "plan", boardType: "notes" }],
      ["pair_board_rename", { root: "/w", id: "1", name: "roadmap" }],
      ["pair_board_delete", { root: "/w", id: "1" }],
      ["pair_board_save", { root: "/w", id: "1", boardType: "notes", content: "x", expectedHash: "h0" }],
      ["pair_board_write_binary", { root: "/w", path: "/w/design/a.png", base64: "AA==" }],
    ]);
  });

  it("a missing list or board reads as empty", async () => {
    const port = new TauriPairBoards();
    invoke.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
    expect(await port.listBoards("/w")).toEqual([]);
    expect(await port.getBoard("/w", "x")).toBeNull();
  });
});
