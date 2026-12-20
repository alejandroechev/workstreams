/**
 * Pair Pilot design boards over the native `pair_board_*` commands (ADR 062):
 * the app database, keyed by the canonical workspace folder.
 */
import { invoke } from "@tauri-apps/api/core";
import type { BoardMeta, BoardType } from "../domain/pair-pilot/boards";
import type { PairBoardRecord, PairBoardSaveOutcome, PairBoardsPort } from "../domain/pair-pilot/types";

export class TauriPairBoards implements PairBoardsPort {
  async listBoards(root: string): Promise<BoardMeta[]> {
    return (await invoke<BoardMeta[]>("pair_boards_list", { root })) ?? [];
  }

  async getBoard(root: string, name: string): Promise<PairBoardRecord | null> {
    return (await invoke<PairBoardRecord | null>("pair_board_get", { root, name })) ?? null;
  }

  createBoard(root: string, name: string, type: BoardType): Promise<BoardMeta> {
    return invoke<BoardMeta>("pair_board_create", { root, name, boardType: type });
  }

  renameBoard(root: string, id: string, name: string): Promise<BoardMeta> {
    return invoke<BoardMeta>("pair_board_rename", { root, id, name });
  }

  async deleteBoard(root: string, id: string): Promise<void> {
    await invoke("pair_board_delete", { root, id });
  }

  saveBoard(root: string, req: { id: string; type: BoardType; content: string; expectedHash: string }): Promise<PairBoardSaveOutcome> {
    return invoke<PairBoardSaveOutcome>("pair_board_save", { root, id: req.id, boardType: req.type, content: req.content, expectedHash: req.expectedHash });
  }

  async writeBinaryFile(root: string, path: string, base64: string): Promise<void> {
    await invoke("pair_board_write_binary", { root, path, base64 });
  }
}
