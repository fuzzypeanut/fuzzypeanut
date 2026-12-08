// Calculation engine: compiles formulas, tracks dependencies and recalculates
// incrementally (topological order, cycle detection, dynamic-array spilling).
//
// Cells use per-sheet local keys (row * 16384 + col). Each compiled formula gets a
// compact integer id so the dependency graph works on small integers.
import { parseFormula, ParseError, type Node, type RefInfo } from './parser';
import { evaluate, collectDeps, inferHint, resolveRef } from './evaluator';
import { err, FormulaError, isError, RefValue, MAX_COLS, type Scalar, type Value, type Rect, type Matrix } from './types';
import { toMatrix, type EvalHost, type FormatHint } from './functions/registry';
import { isDateFormat } from './format';

export interface RawCell {
  v?: number | string | boolean | null;
  f?: string;
  s?: { fmt?: string };
}

/** What the engine needs to know about the workbook. Implemented by the model. */
export interface EngineSource {
  sheetIds(): string[];
  sheetIdByName(name: string): string | undefined;
  sheetNameById(id: string): string | undefined;
  /** Sparse cell map of a sheet, keyed by row * 16384 + col. */
  sheetCells(sheetId: string): Map<number, RawCell> | undefined;
  usedBounds(sheetId: string): { rows: number; cols: number };
  forEachFormula(cb: (sheetId: string, row: number, col: number, formula: string) => void): void;
  getName(name: string): { sheetId: string; rect: Rect } | undefined;
}

const CLEAN = 0;
const PENDING = 1;
const COMPUTING = 2;

interface SheetState {
  id: string;
  formulas: Map<number, Compiled>;
  values: Map<number, Scalar>;
  deps: Map<number, number[]>; // local key → ids of formulas referencing that single cell
  spillOwner: Map<number, number>; // local key → anchor local key
  hints: Map<number, string>;
  ranges: RangeIndex;
  /** Per column: formula count, pending formula count and a version bumped when values change. */
  fcols: Map<number, number>;
  pcols: Map<number, number>;
  cver: Map<number, number>;
}

interface Compiled {
  id: number;
  k: number;
  st: SheetState;
  row: number;
  col: number;
  ast?: Node;
  parseError?: FormulaError;
  singles: { st: SheetState; k: number }[];
  ranges: RangeEntry[];
  volatile: boolean;
  state: number;
  spill?: Rect;
  blocked?: Rect;
}

interface RangeEntry extends Rect {
  dep: number;
  st: SheetState;
}

const WIDE = 64;

/** Spatial index of formulas that depend on rectangular ranges of one sheet. */
class RangeIndex {
  byCol = new Map<number, Set<RangeEntry>>();
  wide = new Set<RangeEntry>();
  size = 0;
  add(e: RangeEntry) {
    this.size++;
    if (e.c2 - e.c1 + 1 > WIDE) {
      this.wide.add(e);
      return;
    }
    for (let c = e.c1; c <= e.c2; c++) {
      let s = this.byCol.get(c);
      if (!s) this.byCol.set(c, (s = new Set()));
      s.add(e);
    }
  }
  remove(e: RangeEntry) {
    this.size--;
    if (e.c2 - e.c1 + 1 > WIDE) {
      this.wide.delete(e);
      return;
    }
    for (let c = e.c1; c <= e.c2; c++) this.byCol.get(c)?.delete(e);
  }
  query(row: number, col: number, out: (dep: number) => void) {
    const s = this.byCol.get(col);
    if (s) for (const e of s) if (row >= e.r1 && row <= e.r2) out(e.dep);
    for (const e of this.wide) if (row >= e.r1 && row <= e.r2 && col >= e.c1 && col <= e.c2) out(e.dep);
  }
  clear() {
    this.byCol.clear();
    this.wide.clear();
    this.size = 0;
  }
}

const CIRCULAR = () => err('#REF!', 'Circular dependency detected.');

const HINT_FORMATS: Record<FormatHint, string> = {
  date: 'm/d/yyyy',
  datetime: 'm/d/yyyy h:mm:ss',
  time: 'h:mm:ss AM/PM',
  currency: '$#,##0.00',
  percent: '0.00%',
};

export interface RecalcStats {
  evaluated: number;
  ms: number;
}

function colName(c: number): string {
  let s = '';
  for (let n = c + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

type Seed = { st: SheetState; k: number };

export class Engine implements EvalHost {
  private sheets = new Map<string, SheetState>();
  private byId: (Compiled | undefined)[] = [];
  private freeIds: number[] = [];
  private volatile = new Set<number>();
  private spilled = new Set<number>();
  private blocked = new Set<number>();
  private spillChanged: Seed[] = [];
  private cellsRead = 0;
  private evalCount = 0;
  private rangeCache = new Map<string, Matrix>();
  private rangeCacheCells = 0;
  /** Override the clock (tests). */
  clock: () => Date = () => new Date();

  constructor(private src: EngineSource) {}

  private st(sheetId: string): SheetState {
    let s = this.sheets.get(sheetId);
    if (!s) {
      s = { id: sheetId, formulas: new Map(), values: new Map(), deps: new Map(), spillOwner: new Map(), hints: new Map(), ranges: new RangeIndex(), fcols: new Map(), pcols: new Map(), cver: new Map() };
      this.sheets.set(sheetId, s);
    }
    return s;
  }

  // ------------------------------------------------------------ reading values

  private fval(c: Compiled): Scalar {
    if (c.state === PENDING) this.compute(c);
    else if (c.state === COMPUTING) return CIRCULAR();
    return c.st.values.get(c.k) ?? null;
  }

  private read(s: SheetState, cells: Map<number, RawCell> | undefined, k: number): Scalar {
    const c = s.formulas.get(k);
    if (c) return this.fval(c);
    const cell = cells?.get(k);
    if (cell && cell.v !== undefined && cell.v !== null) return cell.v;
    if (s.spillOwner.size) {
      const a = s.spillOwner.get(k);
      if (a !== undefined) {
        const anchor = s.formulas.get(a);
        if (anchor && anchor.state === PENDING) this.compute(anchor);
        return s.values.get(k) ?? null;
      }
    }
    return null;
  }

  getCellValue(sheetId: string, row: number, col: number): Scalar {
    return this.read(this.st(sheetId), this.src.sheetCells(sheetId), row * MAX_COLS + col);
  }

  /**
   * Bulk read of a rectangle (hot path for range functions). Large reads are cached
   * while none of their columns has pending formulas; column versions invalidate the cache.
   */
  readRect(sheetId: string, r1: number, c1: number, r2: number, c2: number): Matrix {
    const requested=(r2-r1+1)*(c2-c1+1);
    this.cellsRead+=requested;
    if (requested>1_000_000 || this.cellsRead>20_000_000) {
      throw err('#NUM!', 'Range exceeds the calculation limit.');
    }
    const s = this.st(sheetId);
    let key = '';
    if ((r2 - r1 + 1) * (c2 - c1 + 1) >= 2048 && c2 - c1 < 16) {
      key = `${sheetId}|${r1}|${r2}`;
      for (let c = c1; c <= c2; c++) {
        if (s.pcols.has(c)) {
          key = '';
          break;
        }
        key += `|${c}:${s.cver.get(c) ?? 0}`;
      }
      if (key) {
        const hit = this.rangeCache.get(key);
        if (hit) return hit;
      }
    }
    const cells = this.src.sheetCells(sheetId);
    const out: Matrix = new Array(r2 - r1 + 1);
    const plain = !s.spillOwner.size;
    for (let c = c1; c <= c2; c++) {
      const j = c - c1;
      const fast = plain && !s.fcols.has(c);
      for (let r = r1; r <= r2; r++) {
        const row = (out[r - r1] ??= new Array(c2 - c1 + 1));
        const k = r * MAX_COLS + c;
        if (fast) {
          const v = cells?.get(k)?.v;
          row[j] = v === undefined ? null : v;
        } else row[j] = this.read(s, cells, k);
      }
    }
    if (key) {
      const n = (r2 - r1 + 1) * (c2 - c1 + 1);
      if (this.rangeCacheCells + n > 3_000_000) {
        this.rangeCache.clear();
        this.rangeCacheCells = 0;
      }
      this.rangeCacheCells += n;
      this.rangeCache.set(key, out);
    }
    return out;
  }

  private bump(s: SheetState, col: number) {
    s.cver.set(col, (s.cver.get(col) ?? 0) + 1);
  }
  private incPending(s: SheetState, col: number) {
    s.pcols.set(col, (s.pcols.get(col) ?? 0) + 1);
  }
  private decPending(s: SheetState, col: number) {
    const n = (s.pcols.get(col) ?? 1) - 1;
    if (n <= 0) s.pcols.delete(col);
    else s.pcols.set(col, n);
  }

  getCellFormula(sheetId: string, row: number, col: number): string | undefined {
    return this.src.sheetCells(sheetId)?.get(row * MAX_COLS + col)?.f;
  }
  sheetIdByName(name: string) {
    return this.src.sheetIdByName(name);
  }
  sheetNameById(id: string) {
    return this.src.sheetNameById(id);
  }
  sheetIds() {
    return this.src.sheetIds();
  }
  usedBounds(sheetId: string) {
    const b = this.src.usedBounds(sheetId);
    let rows = b.rows;
    let cols = b.cols;
    for (const id of this.spilled) {
      const c = this.byId[id];
      if (!c?.spill || c.st.id !== sheetId) continue;
      rows = Math.max(rows, c.spill.r2 + 1);
      cols = Math.max(cols, c.spill.c2 + 1);
    }
    return { rows, cols };
  }
  resolveName(name: string): Value | undefined {
    const n = this.src.getName(name);
    if (!n) return undefined;
    return new RefValue(n.sheetId, n.rect.r1, n.rect.c1, n.rect.r2, n.rect.c2);
  }
  now() {
    return this.clock();
  }

  // ------------------------------------------------------------ public API

  value(sheetId: string, row: number, col: number): Scalar {
    return this.getCellValue(sheetId, row, col);
  }

  /** Display format inferred for a formula cell (e.g. a date from DATE()). */
  inferredFormat(sheetId: string, row: number, col: number): string | undefined {
    const s = this.sheets.get(sheetId);
    return s && s.hints.size ? s.hints.get(row * MAX_COLS + col) : undefined;
  }

  /** The anchor cell of a spilled value, if any. */
  spillAnchor(sheetId: string, row: number, col: number): [number, number] | undefined {
    const a = this.sheets.get(sheetId)?.spillOwner.get(row * MAX_COLS + col);
    return a === undefined ? undefined : [Math.floor(a / MAX_COLS), a % MAX_COLS];
  }

  isFormula(sheetId: string, row: number, col: number): boolean {
    return !!this.sheets.get(sheetId)?.formulas.has(row * MAX_COLS + col);
  }

  formulaCount(): number {
    return this.byId.length - this.freeIds.length;
  }

  /** Rebuild everything from the source (after structural changes). */
  rebuild(): RecalcStats {
    for (const s of this.sheets.values()) {
      s.formulas.clear();
      s.values.clear();
      s.deps.clear();
      s.spillOwner.clear();
      s.hints.clear();
      s.ranges.clear();
      s.fcols.clear();
      s.pcols.clear();
      s.cver.clear();
    }
    this.byId = [];
    this.freeIds = [];
    this.volatile.clear();
    this.spilled.clear();
    this.blocked.clear();
    this.rangeCache.clear();
    this.rangeCacheCells = 0;
    const seeds: Seed[] = [];
    this.src.forEachFormula((sheetId, row, col, f) => {
      const c = this.compile(sheetId, row, col, f);
      seeds.push({ st: c.st, k: c.k });
    });
    return this.recalc(seeds);
  }

  /** Incrementally update after the given cells changed in the source. */
  update(cells: { sheetId: string; row: number; col: number }[]): RecalcStats {
    const seeds: Seed[] = [];
    for (const { sheetId, row, col } of cells) {
      const s = this.st(sheetId);
      this.bump(s, col);
      const k = row * MAX_COLS + col;
      const raw = this.src.sheetCells(sheetId)?.get(k);
      const old = s.formulas.get(k);
      if (old) this.uncompile(old);
      if (raw?.f !== undefined) this.compile(sheetId, row, col, raw.f);
      else {
        s.values.delete(k);
        s.hints.delete(k);
      }
      seeds.push({ st: s, k });
      const owner = s.spillOwner.get(k);
      if (owner !== undefined && owner !== k) seeds.push({ st: s, k: owner });
      for (const id of this.blocked) {
        const b = this.byId[id];
        if (b?.blocked && b.st === s && row >= b.blocked.r1 && row <= b.blocked.r2 && col >= b.blocked.c1 && col <= b.blocked.c2) seeds.push({ st: s, k: b.k });
      }
    }
    return this.recalc(seeds);
  }

  /** Recompute volatile functions (NOW, RAND, ...). */
  recalcVolatile(): RecalcStats {
    return this.recalc([]);
  }

  // ------------------------------------------------------------ compile

  private compile(sheetId: string, row: number, col: number, f: string): Compiled {
    const st = this.st(sheetId);
    const k = row * MAX_COLS + col;
    const id = this.freeIds.length ? this.freeIds.pop()! : this.byId.length;
    const c: Compiled = { id, k, st, row, col, singles: [], ranges: [], volatile: false, state: CLEAN };
    this.byId[id] = c;
    try {
      c.ast = parseFormula(f);
    } catch (e) {
      c.parseError = err('#ERROR!', `Formula parse error. ${e instanceof ParseError ? e.message : ''}`.trim());
    }
    if (c.ast) {
      const deps = collectDeps(c.ast);
      c.volatile = deps.volatile;
      const ctx = { host: this, sheetId, row, col };
      const addRect = (sid: string, r: Rect) => {
        const ts = this.st(sid);
        if (r.r1 === r.r2 && r.c1 === r.c2) {
          const tk = r.r1 * MAX_COLS + r.c1;
          c.singles.push({ st: ts, k: tk });
          const list = ts.deps.get(tk);
          if (list) list.push(id);
          else ts.deps.set(tk, [id]);
        } else {
          const e: RangeEntry = { r1: r.r1, c1: r.c1, r2: r.r2, c2: r.c2, dep: id, st: ts };
          c.ranges.push(e);
          ts.ranges.add(e);
        }
      };
      for (const ref of deps.refs) {
        const rv = resolveRef(ref, ctx);
        if (rv instanceof RefValue) addRect(rv.sheetId, rv);
      }
      for (const name of deps.names) {
        const n = this.src.getName(name);
        if (n) addRect(n.sheetId, n.rect);
      }
      if (c.volatile) this.volatile.add(id);
      const hint = inferHint(c.ast, (ref: RefInfo) => this.refHint(ref, sheetId));
      if (hint) st.hints.set(k, HINT_FORMATS[hint]);
      else st.hints.delete(k);
    }
    st.formulas.set(k, c);
    st.fcols.set(col, (st.fcols.get(col) ?? 0) + 1);
    return c;
  }

  private refHint(ref: RefInfo, sheetId: string): FormatHint | undefined {
    const sid = ref.sheet !== undefined ? this.src.sheetIdByName(ref.sheet) : sheetId;
    if (!sid) return undefined;
    const k = ref.r1 * MAX_COLS + ref.c1;
    const fmt = this.src.sheetCells(sid)?.get(k)?.s?.fmt ?? this.sheets.get(sid)?.hints.get(k);
    if (!fmt || fmt === 'General') return undefined;
    if (isDateFormat(fmt)) return /[hs]/i.test(fmt.replace(/"[^"]*"/g, '')) ? (/[dy]/i.test(fmt) ? 'datetime' : 'time') : 'date';
    if (/[$€£¥]/.test(fmt)) return 'currency';
    if (fmt.includes('%')) return 'percent';
    return undefined;
  }

  private uncompile(c: Compiled) {
    for (const s of c.singles) {
      const list = s.st.deps.get(s.k);
      if (!list) continue;
      const i = list.indexOf(c.id);
      if (i >= 0) list.splice(i, 1);
      if (!list.length) s.st.deps.delete(s.k);
    }
    for (const e of c.ranges) e.st.ranges.remove(e);
    this.volatile.delete(c.id);
    this.clearSpill(c);
    this.blocked.delete(c.id);
    if (c.state === PENDING) this.decPending(c.st, c.col);
    c.st.formulas.delete(c.k);
    const fc = (c.st.fcols.get(c.col) ?? 1) - 1;
    if (fc <= 0) c.st.fcols.delete(c.col);
    else c.st.fcols.set(c.col, fc);
    c.st.values.delete(c.k);
    c.st.hints.delete(c.k);
    this.byId[c.id] = undefined;
    this.freeIds.push(c.id);
  }

  /** Formulas depending on the cell (st, k). */
  private cellDependents(st: SheetState, k: number, out: (id: number) => void) {
    const list = st.deps.get(k);
    if (list) for (const d of list) out(d);
    if (st.ranges.size) st.ranges.query(Math.floor(k / MAX_COLS), k % MAX_COLS, out);
  }

  // ------------------------------------------------------------ recalc

  private recalc(seeds: Seed[], depth = 0): RecalcStats {
    const t0 = performance.now();
    if (depth === 0) { this.evalCount = 0; this.cellsRead = 0; }
    const n = this.byId.length;
    const seen = new Uint8Array(n);
    const queue: number[] = [];
    const dirty: Compiled[] = [];
    const add = (id: number) => {
      if (seen[id]) return;
      seen[id] = 1;
      const c = this.byId[id];
      if (!c) return;
      if (c.state !== PENDING) {
        c.state = PENDING;
        this.incPending(c.st, c.col);
      }
      dirty.push(c);
      queue.push(id);
    };
    for (const s of seeds) {
      const f = s.st.formulas.get(s.k);
      if (f) add(f.id);
      else this.cellDependents(s.st, s.k, add);
    }
    if (depth === 0) for (const id of this.volatile) add(id);

    // Breadth-first walk collecting edges between dirty formulas.
    const succ: number[][] = [];
    for (let qi = 0; qi < queue.length; qi++) {
      const id = queue[qi];
      const c = this.byId[id]!;
      const edges: number[] = [];
      const link = (d: number) => {
        edges.push(d);
        add(d);
      };
      this.cellDependents(c.st, c.k, link);
      if (c.spill) {
        for (let r = c.spill.r1; r <= c.spill.r2; r++)
          for (let cc = c.spill.c1; cc <= c.spill.c2; cc++) {
            const k = r * MAX_COLS + cc;
            if (k !== c.k) this.cellDependents(c.st, k, link);
          }
      }
      succ[qi] = edges;
    }
    // Map ids to queue positions for Kahn's algorithm.
    const pos = new Map<number, number>();
    for (let i = 0; i < queue.length; i++) pos.set(queue[i], i);
    const indeg = new Int32Array(queue.length);
    for (let i = 0; i < queue.length; i++) for (const d of succ[i]) indeg[pos.get(d)!]++;
    const ready: number[] = [];
    for (let i = 0; i < queue.length; i++) if (indeg[i] === 0) ready.push(i);
    const processed = new Uint8Array(queue.length);
    let done = 0;
    const finish = (i: number) => {
      done++;
      for (const d of succ[i]) {
        const j = pos.get(d)!;
        if (--indeg[j] === 0) ready.push(j);
      }
    };
    for (;;) {
      while (ready.length) {
        const i = ready.pop()!;
        if (processed[i]) continue;
        processed[i] = 1;
        const c = this.byId[queue[i]];
        if (c && c.state === PENDING) this.compute(c);
        finish(i);
      }
      if (done >= queue.length) break;
      // Remaining formulas are in or behind cycles.
      const remaining: number[] = [];
      for (let i = 0; i < queue.length; i++) if (!processed[i]) remaining.push(i);
      const cyclic = this.findCycles(remaining, succ, pos, processed);
      if (!cyclic.length) {
        for (const i of remaining) {
          processed[i] = 1;
          const c = this.byId[queue[i]];
          if (c && c.state === PENDING) this.compute(c);
          done++;
        }
        break;
      }
      for (const i of cyclic) {
        const c = this.byId[queue[i]]!;
        c.st.values.set(c.k, CIRCULAR());
        if (c.state === PENDING) this.decPending(c.st, c.col);
        c.state = CLEAN;
        this.bump(c.st, c.col);
        processed[i] = 1;
      }
      for (const i of cyclic) finish(i);
    }
    for (const c of dirty)
      if (c.state === PENDING) {
        c.state = CLEAN;
        this.decPending(c.st, c.col);
      }

    if (this.spillChanged.length && depth < 8) {
      const next = this.spillChanged;
      this.spillChanged = [];
      this.recalc(next, depth + 1);
    } else this.spillChanged = [];
    return { evaluated: this.evalCount, ms: performance.now() - t0 };
  }

  /** Tarjan's SCC (iterative) over queue positions; returns positions on cycles. */
  private findCycles(nodes: number[], succ: number[][], pos: Map<number, number>, processed: Uint8Array): number[] {
    const inSet = new Set(nodes);
    const index = new Map<number, number>();
    const low = new Map<number, number>();
    const onStack = new Set<number>();
    const stack: number[] = [];
    const out: number[] = [];
    let idx = 0;
    const next = (v: number) => succ[v].map((d) => pos.get(d)!);
    for (const start of nodes) {
      if (index.has(start)) continue;
      const work: { v: number; it: Iterator<number> }[] = [];
      const push = (v: number) => {
        index.set(v, idx);
        low.set(v, idx);
        idx++;
        stack.push(v);
        onStack.add(v);
        work.push({ v, it: next(v)[Symbol.iterator]() });
      };
      push(start);
      while (work.length) {
        const top = work[work.length - 1];
        const r = top.it.next();
        if (!r.done) {
          const w = r.value;
          if (!inSet.has(w) || processed[w]) continue;
          if (!index.has(w)) push(w);
          else if (onStack.has(w)) low.set(top.v, Math.min(low.get(top.v)!, index.get(w)!));
          continue;
        }
        work.pop();
        if (work.length) {
          const parent = work[work.length - 1].v;
          low.set(parent, Math.min(low.get(parent)!, low.get(top.v)!));
        }
        if (low.get(top.v) === index.get(top.v)) {
          const comp: number[] = [];
          let w: number;
          do {
            w = stack.pop()!;
            onStack.delete(w);
            comp.push(w);
          } while (w !== top.v);
          const self = next(top.v).includes(top.v);
          if (comp.length > 1 || self) for (const x of comp) out.push(x);
        }
      }
    }
    return out;
  }

  private compute(c: Compiled) {
    if (c.state === PENDING) this.decPending(c.st, c.col);
    c.state = COMPUTING;
    this.evalCount++;
    const ctx = { host: this, sheetId: c.st.id, row: c.row, col: c.col };
    let result: Value;
    try {
      result = c.parseError ?? evaluate(c.ast!, ctx);
      if (result instanceof RefValue) {
        result = result.isSingle ? this.getCellValue(result.sheetId, result.r1, result.c1) : toMatrix(result, ctx);
        if (result === null) result = 0;
      }
    } catch (e) {
      result = isError(e) ? e : err('#ERROR!', `Calculation failed: ${(e as Error).message}`);
    }
    c.state = CLEAN;
    this.bump(c.st, c.col);
    const values = c.st.values;
    if (Array.isArray(result)) {
      const h = result.length;
      const w = result[0]?.length ?? 0;
      if (h === 0 || w === 0) {
        this.clearSpill(c);
        values.set(c.k, err('#CALC!', 'The result is an empty array.'));
      } else if (h === 1 && w === 1) {
        this.clearSpill(c);
        values.set(c.k, result[0][0] ?? 0);
      } else this.spill(c, result);
      return;
    }
    if (c.spill) this.clearSpill(c);
    if (c.blocked) {
      c.blocked = undefined;
      this.blocked.delete(c.id);
    }
    values.set(c.k, result === null ? 0 : result);
  }

  private clearSpill(c: Compiled) {
    const old = c.spill;
    if (!old) return;
    const s = c.st;
    for (let r = old.r1; r <= old.r2; r++)
      for (let cc = old.c1; cc <= old.c2; cc++) {
        const k = r * MAX_COLS + cc;
        if (k !== c.k && s.spillOwner.get(k) === c.k) {
          s.spillOwner.delete(k);
          s.values.delete(k);
          this.spillChanged.push({ st: s, k });
        }
      }
    for (let cc = old.c1; cc <= old.c2; cc++) this.bump(s, cc);
    c.spill = undefined;
    this.spilled.delete(c.id);
  }

  private spill(c: Compiled, m: Scalar[][]) {
    const h = m.length;
    const w = m[0].length;
    const s = c.st;
    const rect = { r1: c.row, c1: c.col, r2: c.row + h - 1, c2: c.col + w - 1 };
    const cells = this.src.sheetCells(s.id);
    let blocker: string | null = h * w > 2_000_000 ? 'the result is too large' : null;
    for (let r = rect.r1; r <= rect.r2 && !blocker; r++)
      for (let cc = rect.c1; cc <= rect.c2; cc++) {
        const k = r * MAX_COLS + cc;
        if (k === c.k) continue;
        const raw = cells?.get(k);
        const owner = s.spillOwner.get(k);
        if ((raw && ((raw.v !== undefined && raw.v !== null) || raw.f !== undefined)) || (owner !== undefined && owner !== c.k)) {
          blocker = `it would overwrite data in ${colName(cc)}${r + 1}`;
          break;
        }
      }
    this.clearSpill(c);
    if (blocker) {
      c.blocked = rect;
      this.blocked.add(c.id);
      s.values.set(c.k, err('#SPILL!', `Array result was not expanded because ${blocker}.`));
      return;
    }
    c.blocked = undefined;
    this.blocked.delete(c.id);
    c.spill = rect;
    this.spilled.add(c.id);
    for (let i = 0; i < h; i++)
      for (let j = 0; j < w; j++) {
        if (i === 0 && j === 0) continue;
        const k = (c.row + i) * MAX_COLS + c.col + j;
        s.spillOwner.set(k, c.k);
        s.values.set(k, m[i][j] ?? null);
        this.spillChanged.push({ st: s, k });
      }
    s.values.set(c.k, m[0][0] ?? 0);
    for (let j = 0; j < w; j++) this.bump(s, c.col + j);
  }
}

/** Evaluate a stand-alone formula (conditional formatting, validation) at a position. */
export function evaluateAt(engine: Engine, ast: Node, sheetId: string, row: number, col: number, dr = 0, dc = 0): Scalar {
  try {
    let v = evaluate(ast, { host: engine, sheetId, row, col, dr, dc });
    if (v instanceof RefValue) v = v.isSingle ? engine.getCellValue(v.sheetId, v.r1, v.c1) : err('#VALUE!');
    if (Array.isArray(v)) v = v[0]?.[0] ?? null;
    return v as Scalar;
  } catch {
    return err('#ERROR!');
  }
}

export { isError };
