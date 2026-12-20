/**
 * A fake Monaco for jsdom tests of Pair Pilot's editor: enough model and
 * editor for PairEditor's minimal edits, caret clearance, visible lines and
 * selections. `fakeMonaco.editor` is the last mounted editor.
 */
import { useEffect } from "react";

type Range = { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number };

export class FakeModel {
  constructor(public value: string) {}
  edits: Array<{ text: string }> = [];
  /** Monaco's default end of line can be CRLF (Chromium off macOS); PairEditor must make it LF. */
  eol = "\r\n";
  getEOL() {
    return this.eol;
  }
  setEOL(sequence: number) {
    this.eol = sequence === 0 ? "\n" : "\r\n";
  }
  getValue() {
    return this.value;
  }
  getLineCount() {
    return this.value.split("\n").length;
  }
  /** Decoration id → its current range (set by the fake editor). */
  ranges = new Map<string, Range>();
  getDecorationRange(id: string) {
    return this.ranges.get(id) ?? null;
  }
  setValue(v: string) {
    this.value = v;
  }
  getPositionAt(offset: number) {
    const before = this.value.slice(0, offset).split("\n");
    return { lineNumber: before.length, column: before[before.length - 1]!.length + 1 };
  }
  offsetAt(line: number, column: number) {
    const lines = this.value.split("\n");
    let o = 0;
    for (let i = 0; i < line - 1; i++) o += lines[i]!.length + 1;
    return o + column - 1;
  }
  getOffsetAt(p: { lineNumber: number; column: number }) {
    return this.offsetAt(p.lineNumber, p.column);
  }
  getValueInRange(r: Range) {
    return this.value.slice(this.offsetAt(r.startLineNumber, r.startColumn), this.offsetAt(r.endLineNumber, r.endColumn));
  }
  applyEdits(edits: Array<{ range: Range; text: string }>) {
    for (const e of edits) {
      this.edits.push({ text: e.text });
      const a = this.offsetAt(e.range.startLineNumber, e.range.startColumn);
      const b = this.offsetAt(e.range.endLineNumber, e.range.endColumn);
      this.value = this.value.slice(0, a) + e.text + this.value.slice(b);
    }
  }
}

class MonacoRange {
  constructor(
    public startLineNumber: number,
    public startColumn: number,
    public endLineNumber: number,
    public endColumn: number,
  ) {}
}

export function createFakeEditor() {
  const model = new FakeModel("");
  const handlers: Record<string, (e: unknown) => void> = {};
  const editor = {
    model,
    handlers,
    scrollTop: 0,
    focused: 0,
    focus: () => void editor.focused++,
    /** Editor actions run (e.g. "actions.find"). */
    actionsRun: [] as string[],
    getAction: (id: string) => ({ run: () => (editor.actionsRun.push(id), Promise.resolve()) }),
    visible: null as null | { top: number; height: number },
    options: {} as Record<string, unknown>,
    getModel: () => model,
    decorations: [] as Array<{ range: Range; options?: Record<string, unknown> }>,
    /** Every decoration collection by its ids' prefix, as the editor holds them now. */
    collections: new Map<string, Array<{ range: Range; options?: Record<string, unknown> }>>(),
    seq: 0,
    deltaDecorations: (old: string[], next: Array<{ range: Range; options?: Record<string, unknown> }>) => {
      for (const id of old) model.ranges.delete(id);
      const prefix = old[0]?.split("-")[0] ?? `c${++editor.seq}`;
      editor.collections.set(prefix, next);
      editor.decorations = next;
      return next.map((d, i) => {
        const id = `${prefix}-${i}`;
        model.ranges.set(id, d.range);
        return id;
      });
    },
    zoneMap: new Map<string, { afterLineNumber: number; heightInLines: number; domNode: HTMLElement }>(),
    get zones() {
      return [...editor.zoneMap.values()];
    },
    changeViewZones: (fn: (acc: { addZone(z: { afterLineNumber: number; heightInLines: number; domNode: HTMLElement }): string; removeZone(id: string): void }) => void) => {
      fn({
        addZone: (z) => {
          const id = `z${++editor.seq}`;
          editor.zoneMap.set(id, z);
          return id;
        },
        removeZone: (id) => void editor.zoneMap.delete(id),
      });
    },
    revealed: [] as Array<{ start: number; end: number }>,
    revealLinesInCenter: (start: number, end: number) => editor.revealed.push({ start, end }),
    revealLineInCenter: (line: number) => editor.revealed.push({ start: line, end: line }),
    revealPositionInCenterIfOutsideViewport: (p: { lineNumber: number }) => void editor.revealed.push({ start: p.lineNumber, end: p.lineNumber }),
    getScrolledVisiblePosition: () => editor.visible,
    getVisibleRanges: () => [{ startLineNumber: 2, endLineNumber: 9 }],
    getLayoutInfo: () => ({ height: 300 }),
    getScrollTop: () => editor.scrollTop,
    setScrollTop: (v: number) => (editor.scrollTop = v),
    updateOptions: (o: Record<string, unknown>) => Object.assign(editor.options, o),
    onMouseDown: (fn: (e: unknown) => void) => ((handlers.mousedown = fn), { dispose: () => delete handlers.mousedown }),
    onDidChangeCursorSelection: (fn: (e: unknown) => void) => ((handlers.selection = fn), { dispose: () => delete handlers.selection }),
    onKeyDown: (fn: (e: unknown) => void) => ((handlers.keydown = fn), { dispose: () => delete handlers.keydown }),
    onDidChangeModelContent: (fn: (e: unknown) => void) => ((handlers.content = fn), { dispose: () => delete handlers.content }),
    /** Types into the editor the way you would: the model changes, then the content event fires (read-only: nothing happens). */
    type(value: string) {
      if (editor.options.readOnly === true) return;
      model.value = value;
      handlers.content?.({});
    },
    /** Makes a selection the way the keyboard would. */
    select(startLine: number, startColumn: number, endLine: number, endColumn: number) {
      handlers.selection?.({ source: "keyboard", selection: { startLineNumber: startLine, startColumn, endLineNumber: endLine, endColumn, isEmpty: () => startLine === endLine && startColumn === endColumn } });
    },
  };
  return editor;
}

export type FakeEditor = ReturnType<typeof createFakeEditor>;

export const fakeMonaco: { editor: FakeEditor | null } = { editor: null };

export function FakeMonacoEditor({ defaultValue, path, language, onMount }: { defaultValue: string; path?: string; language?: string; onMount?: (e: unknown, m: unknown) => void }) {
  useEffect(() => {
    const editor = createFakeEditor();
    fakeMonaco.editor = editor;
    onMount?.(editor, { Range: MonacoRange });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div data-testid="monaco" data-path={path} data-language={language}>
      {defaultValue}
    </div>
  );
}
