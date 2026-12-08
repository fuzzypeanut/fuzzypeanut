import { applyPatches, enablePatches, produceWithPatches, type Patch } from 'immer';
import type { Presentation } from './types';
import { refreshConnectors, type Recipe } from './commands';

enablePatches();

export interface HistoryEntry {
  label: string;
  patches: Patch[];
  inverse: Patch[];
  /** Consecutive commands with the same key (e.g. typing, nudging) merge into one undo step. */
  coalesceKey?: string;
  time: number;
}

export interface ExecResult {
  doc: Presentation;
  patches: Patch[];
  inverse: Patch[];
}

/** Run a command against a document, returning the new immutable document and its patches. */
export function execute(doc: Presentation, recipe: Recipe): ExecResult {
  const [next, patches, inverse] = produceWithPatches(doc, (d: Presentation) => {
    recipe(d);
    refreshConnectors(d);
  });
  return { doc: next as Presentation, patches, inverse };
}

/** Patch-based undo/redo stack. Independent of any UI framework. */
export class History {
  undoStack: HistoryEntry[] = [];
  redoStack: HistoryEntry[] = [];
  constructor(public limit = 300, public coalesceMs = 1500) {}

  record(label: string, r: ExecResult, coalesceKey?: string) {
    if (!r.patches.length) return;
    const now = Date.now();
    const last = this.undoStack[this.undoStack.length - 1];
    if (coalesceKey && last && last.coalesceKey === coalesceKey && now - last.time < this.coalesceMs) {
      last.patches = [...last.patches, ...r.patches];
      last.inverse = [...r.inverse, ...last.inverse];
      last.time = now;
    } else {
      this.undoStack.push({ label, patches: r.patches, inverse: r.inverse, coalesceKey, time: now });
      if (this.undoStack.length > this.limit) this.undoStack.shift();
    }
    this.redoStack = [];
  }

  /** Stop the current coalescing run so the next command starts a new undo step. */
  seal() {
    const last = this.undoStack[this.undoStack.length - 1];
    if (last) last.coalesceKey = undefined;
  }

  canUndo() {
    return this.undoStack.length > 0;
  }
  canRedo() {
    return this.redoStack.length > 0;
  }
  undoLabel() {
    return this.undoStack[this.undoStack.length - 1]?.label;
  }
  redoLabel() {
    return this.redoStack[this.redoStack.length - 1]?.label;
  }

  undo(doc: Presentation): { doc: Presentation; entry: HistoryEntry } | null {
    const e = this.undoStack.pop();
    if (!e) return null;
    this.redoStack.push(e);
    return { doc: applyPatches(doc, e.inverse), entry: e };
  }

  redo(doc: Presentation): { doc: Presentation; entry: HistoryEntry } | null {
    const e = this.redoStack.pop();
    if (!e) return null;
    this.undoStack.push({ ...e, coalesceKey: undefined });
    return { doc: applyPatches(doc, e.patches), entry: e };
  }

  preserveUnchanged(before: Presentation, after: Presentation) {
    const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    const untouched = (patch: Patch) => {
      const [section, slideIndex, area, objectIndex] = patch.path;
      if (section === 'slides' && typeof slideIndex === 'number') {
        const previous = before.slides[slideIndex];
        const next = after.slides[slideIndex];
        if (!previous || !next || previous.id !== next.id) return false;
        if (area === 'elements' && typeof objectIndex === 'number' && patch.op === 'replace') {
          const old = previous.elements[objectIndex];
          const changed = next.elements[objectIndex];
          return !!old && !!changed && old.id === changed.id && equal(old, changed);
        }
        return equal(previous, next) && patch.op === 'replace';
      }
      return typeof section === 'string' && section !== 'slides' && section in before
        && equal(before[section as keyof Presentation], after[section as keyof Presentation]);
    };
    const valid = (entry: HistoryEntry) => [...entry.patches, ...entry.inverse].every(untouched);
    // Undo entries may depend on earlier ones. Retain only the independent suffix.
    const keep = (stack: HistoryEntry[]) => stack.slice(stack.map(valid).lastIndexOf(false) + 1);
    this.undoStack = keep(this.undoStack);
    this.redoStack = keep(this.redoStack);
    this.seal();
  }

  clear() {
    this.undoStack = [];
    this.redoStack = [];
  }
}
