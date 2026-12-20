/**
 * Shortcuts the app documents to users but does not dispatch itself.
 *
 * Everything here is owned by a third party — Monaco's own keybindings, a
 * browser/OS gesture, or a tile's local handler — so none of it reaches
 * {@link parseKeyAction} in `./keyboard`. They still belong in the user-facing
 * cheat sheet: a reader does not care which layer implements a key, only that
 * pressing it works. Keeping them in a registry rather than only in prose is
 * what stops the reference from drifting out of date.
 *
 * {@link EXTERNAL_KEY_BINDINGS} is the single source of truth for these keys,
 * and user-facing shortcut documentation is generated from it, so every entry
 * must carry a description written for a reader, not a restatement of the
 * combo.
 *
 * The shape deliberately mirrors `KeyBinding` in `./keyboard` and
 * `WalkthroughKeyBinding` in `./walkthrough-keys`, plus a {@link
 * ExternalKeyBinding.surface} field so the generated reference can group the
 * entries and make clear they are not dispatched by `parseKeyAction`.
 */

/** The component that owns and implements an external shortcut. */
export type ExternalKeySurface =
  | "Monaco editor"
  | "Repo Explorer"
  | "File editor"
  | "Pair Pilot"
  | "Tile shell";

/** One documented shortcut that some surface other than the app handles. */
export interface ExternalKeyBinding {
  /** Stable identifier, used to reference the entry from generated docs. */
  id: string;
  /** Human-readable combo label, e.g. `"Ctrl+Shift+F"`. */
  combo: string;
  /** Equivalent combo on macOS, when it differs from {@link combo}. */
  macCombo?: string;
  /** User-facing description of what pressing the combo does. */
  description: string;
  /** The surface that owns the key; used to group the generated reference. */
  surface: ExternalKeySurface;
}

export const EXTERNAL_KEY_BINDINGS: readonly ExternalKeyBinding[] = [
  {
    id: "save-file",
    combo: "Ctrl+S",
    macCombo: "Cmd+S",
    description:
      "Save the file you are editing, whether that is a file editor tab or an unstaged diff edit, straight to the working file",
    surface: "File editor",
  },
  {
    id: "quick-open-filename",
    combo: "Ctrl+P",
    description:
      "Jump to a file by typing part of its name, without walking the folder tree",
    surface: "Repo Explorer",
  },
  {
    id: "open-file-switcher",
    combo: "Ctrl+Tab",
    description:
      "Cycle through the explorer's open files, most recently used first; release Ctrl to open the highlighted one (add Shift to go backwards)",
    surface: "Repo Explorer",
  },
  {
    id: "close-open-file",
    combo: "Ctrl+W",
    description: "Close the open file tab shown in the focused explorer; terminals still receive Ctrl+W",
    surface: "Repo Explorer",
  },
  {
    id: "jump-to-open-file",
    combo: "Ctrl+1…9",
    macCombo: "Cmd+1…9",
    description: "Show the first to ninth open file tab of the focused explorer",
    surface: "Repo Explorer",
  },
  {
    id: "find-in-file",
    combo: "Ctrl+F",
    description: "Find and highlight text inside the file currently open in the editor",
    surface: "Monaco editor",
  },
  {
    id: "search-all-files",
    combo: "Ctrl+Shift+F",
    description:
      "Search the whole repository for a string, with optional case-sensitive or regular expression matching",
    surface: "Repo Explorer",
  },
  {
    id: "toggle-markdown-preview",
    combo: "Ctrl+Shift+V",
    description:
      "Flip a markdown file between the rendered preview and the raw editor, matching VS Code",
    surface: "File editor",
  },
  {
    id: "pair-play-pause",
    combo: "Alt+Space",
    macCombo: "Option+Space",
    description: "Play or pause the Pair Pilot player (the live agent holds while paused)",
    surface: "Pair Pilot",
  },
  {
    id: "pair-speed",
    combo: "Alt+- / Alt+=",
    macCombo: "Option+- / Option+=",
    description: "Make the Pair Pilot player slower or faster, from 0.5× to 16×; the voice speaks only at 1× (other speeds: subtitles only)",
    surface: "Pair Pilot",
  },
  {
    id: "pair-normal-speed",
    combo: "Alt+0 (Pair Pilot)",
    macCombo: "Option+0",
    description: "Put the Pair Pilot player back to 1×, where the agent's voice plays (at other speeds: subtitles only)",
    surface: "Pair Pilot",
  },
  {
    id: "pair-restart-edit",
    combo: "Alt+ArrowLeft (Pair Pilot)",
    macCombo: "Option+←",
    description: "Replay the agent's current edit from its chapter card; press it twice quickly for the edit before. In the tile it wins over tile navigation",
    surface: "Pair Pilot",
  },
  {
    id: "pair-next-edit",
    combo: "Alt+ArrowRight (Pair Pilot)",
    macCombo: "Option+→",
    description: "Jump to the start of the agent's next edit, or back to live after the last one",
    surface: "Pair Pilot",
  },
  {
    id: "pair-live",
    combo: "Alt+L (Pair Pilot)",
    macCombo: "Option+L",
    description: "Go back to live and play, unless the ask box holds the pause",
    surface: "Pair Pilot",
  },
  {
    id: "pair-next-change",
    combo: "Alt+ArrowDown / Alt+ArrowUp (Pair Pilot)",
    macCombo: "Option+↓ / Option+↑",
    description: "Move to the next or previous line the agent changed in the shown file",
    surface: "Pair Pilot",
  },
  {
    id: "pair-take-wheel",
    combo: "Alt+H (Pair Pilot)",
    macCombo: "Option+H",
    description: "Take the wheel from the Pair Pilot agent (it finishes its step, then waits while you edit); while handing over, take it now; while you drive, hand back with the note in the box (also Cmd/Ctrl+Enter there)",
    surface: "Pair Pilot",
  },
  {
    id: "pair-open-file",
    combo: "Ctrl+P (Pair Pilot)",
    macCombo: "Cmd+P",
    description: "Open the Pair Pilot file explorer (the Files pane: the workspace as a tree, recent files on top) with its search focused, to open a file by typing part of its name",
    surface: "Pair Pilot",
  },
  {
    id: "pair-follow-file",
    combo: "Alt+Shift+F (Pair Pilot)",
    macCombo: "Shift+Option+F",
    description: "Turn Pair Pilot's Follow file on or off (the editor shows the file the agent works on)",
    surface: "Pair Pilot",
  },
  {
    id: "pair-follow-scroll",
    combo: "Alt+Shift+S (Pair Pilot)",
    macCombo: "Shift+Option+S",
    description: "Turn Pair Pilot's Follow scroll on or off (on, it jumps to the agent)",
    surface: "Pair Pilot",
  },
  {
    id: "pair-marks",
    combo: "Alt+Shift+M (Pair Pilot)",
    macCombo: "Shift+Option+M",
    description: "Cycle Pair Pilot's change marks: marks, inline diff, off",
    surface: "Pair Pilot",
  },
  {
    id: "pair-baseline",
    combo: "Alt+Shift+B (Pair Pilot)",
    macCombo: "Shift+Option+B",
    description: "Cycle what Pair Pilot's changes are measured from: session start, your last message, this edit",
    surface: "Pair Pilot",
  },
  {
    id: "pair-mute",
    combo: "Alt+Shift+V (Pair Pilot)",
    macCombo: "Shift+Option+V",
    description: "Mute or unmute Pair Pilot's voice",
    surface: "Pair Pilot",
  },
  {
    id: "pair-panes",
    combo: "Alt+Shift+D / Alt+Shift+T / Alt+Shift+R (Pair Pilot)",
    macCombo: "Shift+Option+D / T / R",
    description: "Open or close Pair Pilot's Changes, Chat or Tools pane",
    surface: "Pair Pilot",
  },
  {
    id: "pair-boards-pane",
    combo: "Alt+Shift+G (Pair Pilot)",
    macCombo: "Shift+Option+G",
    description: "Open or close Pair Pilot's Boards pane (design boards: Notes and Sketch)",
    surface: "Pair Pilot",
  },
  {
    id: "pair-settings-pane",
    combo: "Alt+, (Pair Pilot)",
    macCombo: "Option+,",
    description: "Open or close Pair Pilot's Settings pane",
    surface: "Pair Pilot",
  },
  {
    id: "pair-shortcuts-pane",
    combo: "Alt+/ (Pair Pilot)",
    macCombo: "Option+/",
    description: "Open or close Pair Pilot's Shortcuts pane, where every Pair Pilot key above can be changed",
    surface: "Pair Pilot",
  },
  {
    id: "pair-open-explorer",
    combo: "Alt+Shift+O (Pair Pilot)",
    macCombo: "Shift+Option+O",
    description: "Open the file Pair Pilot shows in the Repo Explorer",
    surface: "Pair Pilot",
  },
  {
    id: "pair-remove-chip",
    combo: "Alt+Shift+K (Pair Pilot)",
    macCombo: "Shift+Option+K",
    description: "Remove the last selection chip waiting to go with your next Pair Pilot message",
    surface: "Pair Pilot",
  },
  {
    id: "pair-focus",
    combo: "Alt+Shift+A / Alt+Shift+W (Pair Pilot)",
    macCombo: "Shift+Option+A / W",
    description: "Move focus to Pair Pilot's ask box or to its editor",
    surface: "Pair Pilot",
  },
  {
    id: "dismiss-overlay",
    combo: "Escape",
    description:
      "Leave fullscreen, close the open modal, dismiss a context menu or search overlay, or release focus from a terminal",
    surface: "Tile shell",
  },
];
