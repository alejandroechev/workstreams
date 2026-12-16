import { useState } from "react";
import { SHORTCUTS, comboFromEvent, comboLabel, defaultKeymap, rebind, type Keymap, type ShortcutId } from "../../domain/pair-pilot/shortcuts";

const GROUPS = ["Player", "Editor", "Panes", "Ask"] as const;

const btn: React.CSSProperties = { background: "#2a2b3d", color: "#cdd6f4", border: "1px solid #45475a", borderRadius: 4, fontSize: 11, padding: "2px 8px", cursor: "pointer" };

/** The Shortcuts pane: every action's key, rebindable (click Change, press the keys; Esc cancels). */
export function ShortcutsPane({ keymap, mac, onChange }: { keymap: Keymap; mac: boolean; onChange(next: Keymap): void }) {
  const [recording, setRecording] = useState<ShortcutId | null>(null);
  const onKey = (id: ShortcutId) => (e: React.KeyboardEvent) => {
    if (recording !== id) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.code === "Escape") {
      setRecording(null);
      return;
    }
    const combo = comboFromEvent(e);
    if (!combo) return;
    setRecording(null);
    onChange(rebind(keymap, id, combo));
  };
  return (
    <div data-testid="pp-shortcuts" data-pp-keep-focus style={{ display: "flex", flexDirection: "column", gap: 8, padding: 8, overflowY: "auto", fontSize: 11, color: "#a6adc8" }}>
      {GROUPS.map((group) => (
        <div key={group} style={{ display: "flex", flexDirection: "column", gap: 3 }}>
          <div data-testid="pp-shortcut-group" style={{ color: "#7f849c", fontSize: 10, letterSpacing: "0.08em", textTransform: "uppercase" }}>
            {group}
          </div>
          {SHORTCUTS.filter((s) => s.group === group).map((s) => {
            const combo = keymap[s.id];
            const isRec = recording === s.id;
            return (
              <div key={s.id} data-testid={`pp-shortcut-${s.id}`} data-pp-recording={isRec ? "true" : undefined} style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <span style={{ flex: 1, minWidth: 0 }}>{s.label}</span>
                <kbd data-testid="pp-shortcut-key" style={{ color: isRec ? "#f9e2af" : "#cdd6f4", fontFamily: "ui-monospace, monospace", whiteSpace: "nowrap" }}>
                  {isRec ? "Press a key…" : combo ? comboLabel(combo, mac) : "—"}
                </kbd>
                <button data-testid="pp-shortcut-change" aria-label={`Change the key for ${s.label}`} onClick={() => setRecording(isRec ? null : s.id)} onKeyDown={onKey(s.id)} onBlur={() => isRec && setRecording(null)} style={btn}>
                  {isRec ? "Cancel" : "Change"}
                </button>
              </div>
            );
          })}
        </div>
      ))}
      <button data-testid="pp-shortcuts-reset" onClick={() => onChange(defaultKeymap(mac))} style={{ ...btn, alignSelf: "flex-start" }}>
        Reset all
      </button>
    </div>
  );
}
