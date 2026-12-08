import { verifyXlsxArchive } from './archive';
// XLSX import/export via ExcelJS (MIT). The supported subset is documented in
// docs/FILE-FORMATS.md; anything outside it is listed in the fidelity report.
import type ExcelJSType from 'exceljs';
import { Sheet } from '../model/sheet';
import { newId, type Workbook } from '../model/workbook';
import type { Border, BorderStyle, Cell, CellStyle, CondFormat, Validation, WorkbookJSON, NamedRange } from '../model/types';
import { DEFAULT_COLS, DEFAULT_ROWS, DEFAULT_COL_WIDTH, DEFAULT_ROW_HEIGHT } from '../model/types';
import { cellKey, colToName, keyCol, keyRow, isError, type Rect } from '../engine/types';
import { tokenize } from '../engine/parser';
import { FUNCTIONS } from '../engine/functions/registry';
import { parseA1, parseRangeRef } from '../model/a1';
import '../engine/evaluator';
import type { FidelityReport } from '../services/types';

type ExcelJS = typeof ExcelJSType;

async function loadExcelJS(): Promise<ExcelJS> {
  const mod = (await import('exceljs')) as unknown as { default?: ExcelJS } & ExcelJS;
  return mod.default ?? mod;
}

const EPOCH = Date.UTC(1899, 11, 30);
const dateToSerial = (d: Date) => (d.getTime() - EPOCH) / 86_400_000;

function argbToHex(c?: { argb?: string; theme?: number }, report?: Set<string>): string | undefined {
  if (!c) return undefined;
  if (c.argb && /^[0-9a-f]{8}$/i.test(c.argb)) return '#' + c.argb.slice(2).toLowerCase();
  if (c.theme !== undefined) report?.add('Theme colours are not resolved; affected text/fill colours use defaults.');
  return undefined;
}
const hexToArgb = (h: string) => 'FF' + h.replace('#', '').toUpperCase();

/** Functions Excel stores with the _xlfn. prefix. */
const XLFN = new Set([
  'XLOOKUP', 'XMATCH', 'IFS', 'SWITCH', 'MAXIFS', 'MINIFS', 'CONCAT', 'TEXTJOIN', 'FILTER', 'SORT', 'UNIQUE', 'SEQUENCE',
  'IFNA', 'STDEV.S', 'STDEV.P', 'VAR.S', 'VAR.P', 'MODE.SNGL', 'RANK.EQ', 'PERCENTILE.INC', 'QUARTILE.INC', 'DAYS', 'XOR',
  'ISFORMULA', 'FORMULATEXT', 'UNICHAR', 'UNICODE',
]);
const DYNAMIC = new Set(['FILTER', 'SORT', 'UNIQUE', 'SEQUENCE']);

function toExcelFormula(f: string): string {
  return tokenize(f).map((t) => (t.type === 'func' && XLFN.has(t.value as string) ? '_xlfn.' + t.text : t.text)).join('');
}
function fromExcelFormula(f: string): string {
  return f.replace(/_xlfn\.|_xlws\./gi, '').replace(/^=/, '');
}

function unknownFunctions(f: string): string[] {
  return tokenize(f).filter((t) => t.type === 'func' && !FUNCTIONS.has(t.value as string)).map((t) => t.value as string);
}

const BORDER_STYLES: BorderStyle[] = ['thin', 'medium', 'thick', 'dashed', 'dotted', 'double'];

// ---------------------------------------------------------------- import

export async function importXLSX(data: ArrayBuffer, title: string): Promise<{ doc: WorkbookJSON; report: FidelityReport }> {
  await verifyXlsxArchive(data);
  const ExcelJS = await loadExcelJS();
  const x = new ExcelJS.Workbook();
  await x.xlsx.load(data);
  if (x.properties.date1904) {
    throw new Error('This workbook uses the unsupported 1904 date system. Convert it to the 1900 date system before importing.');
  }
  const lost = new Set<string>();
  const notes = new Set<string>();
  const sheets: Sheet[] = [];
  const idByName = new Map<string, string>();

  x.worksheets.forEach((ws) => {
    const s = new Sheet(newId('s'), ws.name);
    idByName.set(ws.name.toLowerCase(), s.id);
    if (ws.state && ws.state !== 'visible') notes.add(`Hidden sheet "${ws.name}" was imported as a visible sheet.`);
    let maxR = 0, maxC = 0;
    if (ws.rowCount>250_000 || ws.columnCount>16_384) throw new Error('Worksheet dimensions exceed supported bounds.');
    ws.eachRow({ includeEmpty: true }, (row, rn) => {
      const r = rn - 1;
      if (row.height && Math.abs(row.height * (4 / 3) - DEFAULT_ROW_HEIGHT) > 1) s.meta.rowSizes.push([r, Math.round(row.height * (4 / 3))]);
      if (row.hidden) s.meta.hiddenRows.push(r);
      row.eachCell({ includeEmpty: false }, (cell, cn) => {
        const c = cn - 1;
        const out: Cell = {};
        const v = cell.value as unknown;
        const formula = (cell as unknown as { formula?: string }).formula;
        if (formula) {
          out.f = fromExcelFormula(formula);
          const unk = unknownFunctions(out.f);
          if (unk.length) lost.add(`Unsupported functions (cells show #NAME?): ${[...new Set(unk)].join(', ')}`);
        } else if (v === null || v === undefined) {
          /* style only */
        } else if (v instanceof Date) out.v = dateToSerial(v);
        else if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') out.v = v;
        else if (typeof v === 'object') {
          const o = v as { richText?: { text: string }[]; text?: string; hyperlink?: string; error?: string };
          if (o.richText) {
            out.v = o.richText.map((t) => t.text).join('');
            notes.add('Rich text inside cells was flattened to plain text.');
          } else if (o.hyperlink !== undefined) {
            out.v = typeof o.text === 'string' ? o.text : String(o.hyperlink);
            lost.add('Hyperlinks were imported as plain text.');
          } else if (o.error) out.f = o.error;
        }
        const st = importStyle(cell, lost);
        if (st) out.s = st;
        const note = cell.note as unknown;
        if (note) out.note = typeof note === 'string' ? note : ((note as { texts?: { text: string }[] }).texts ?? []).map((t) => t.text).join('');
        const dv = cell.dataValidation as unknown as ExcelJSType.DataValidation | undefined;
        if (dv && dv.type) importValidation(s, r, c, dv, lost);
        if (out.v !== undefined || out.f !== undefined || out.s || out.note) {
          s.cells.set(cellKey(r, c), out);
          maxR = Math.max(maxR, r + 1);
          maxC = Math.max(maxC, c + 1);
        }
      });
    });
    // columns
    const colCount = Math.max(ws.columnCount, maxC);
    const defW = ws.properties.defaultColWidth;
    for (let c = 1; c <= colCount; c++) {
      const col = ws.getColumn(c);
      const w = col.width ?? defW ?? 8.43;
      const px = Math.round(w * 7 + 5);
      if (Math.abs(px - DEFAULT_COL_WIDTH) > 1) s.meta.colSizes.push([c - 1, px]);
      if (col.hidden) s.meta.hiddenCols.push(c - 1);
    }
    // merges
    const merges = ((ws.model as unknown as { merges?: string[] }).merges ?? []) as string[];
    for (const m of merges) {
      const r = parseA1(m);
      if (r) s.meta.merges.push(r);
    }
    // frozen panes
    const view = ws.views?.[0] as { state?: string; xSplit?: number; ySplit?: number } | undefined;
    if (view?.state === 'frozen') s.meta.frozen = { rows: view.ySplit ?? 0, cols: view.xSplit ?? 0 };
    else if (view?.state === 'split') notes.add('Split panes were not imported.');
    const tab = (ws.properties as { tabColor?: { argb?: string } }).tabColor;
    if (tab?.argb) s.meta.tabColor = argbToHex(tab) ?? null;
    // conditional formatting
    const cfs = (ws as unknown as { conditionalFormattings?: { ref: string; rules: Record<string, unknown>[] }[] }).conditionalFormattings ?? [];
    for (const cf of cfs) importCondFormat(s, cf, lost);
    s.meta.dims = { rows: Math.min(1_048_576, Math.max(DEFAULT_ROWS, maxR + 100)), cols: Math.min(16_384, Math.max(DEFAULT_COLS, maxC + 2, colCount)) };
    sheets.push(s);
  });

  // defined names
  const names: NamedRange[] = [];
  const dn = (x.definedNames as unknown as { model: { name: string; ranges: string[] }[] }).model ?? [];
  for (const n of dn) {
    if (n.name.startsWith('_xlnm.')) {
      notes.add('Print areas and other built-in names were not imported.');
      continue;
    }
    const ref = parseRangeRef(n.ranges[0] ?? '');
    const sid = ref?.sheet ? idByName.get(ref.sheet.toLowerCase()) : undefined;
    if (ref && sid && n.ranges.length === 1) names.push({ name: n.name, sheetId: sid, rect: ref.rect });
    else lost.add(`Named range "${n.name}" (non-rectangular or multi-area) was not imported.`);
  }
  notes.add('Charts, images, pivot tables, macros and threaded comments in XLSX files are not imported.');
  return {
    doc: { format: 'fuzzypeanut-sheets', version: 1, title, sheets: sheets.map((s) => s.toJSON()), names },
    report: { lost: [...lost], notes: [...notes] },
  };
}

function importStyle(cell: ExcelJSType.Cell, lost: Set<string>): CellStyle | undefined {
  const st: CellStyle = {};
  const f = cell.font;
  if (f) {
    // Calibri 11 (Excel default) and Arial 10 (our default) both map to the app default font.
    if (f.name && f.name !== 'Calibri' && f.name !== 'Arial') st.font = f.name;
    if (f.size && f.size !== 11 && f.size !== 10) st.size = f.size;
    if (f.bold) st.bold = true;
    if (f.italic) st.italic = true;
    if (f.underline) st.underline = true;
    if (f.strike) st.strike = true;
    const col = argbToHex(f.color as { argb?: string; theme?: number }, lost);
    if (col && col !== '#000000') st.color = col;
  }
  const fill = cell.fill as { type?: string; pattern?: string; fgColor?: { argb?: string; theme?: number } } | undefined;
  if (fill?.type === 'pattern' && fill.pattern === 'solid') {
    const c = argbToHex(fill.fgColor, lost);
    if (c) st.fill = c;
  } else if (fill?.type === 'gradient') lost.add('Gradient fills were dropped.');
  const a = cell.alignment;
  if (a) {
    if (a.horizontal === 'left' || a.horizontal === 'center' || a.horizontal === 'right') st.halign = a.horizontal;
    if (a.vertical === 'top' || a.vertical === 'bottom') st.valign = a.vertical;
    if (a.vertical === 'middle') st.valign = 'middle';
    if (a.wrapText) st.wrap = true;
    if (a.textRotation) lost.add('Rotated text is shown horizontally.');
  }
  if (cell.numFmt && cell.numFmt !== 'General') st.fmt = cell.numFmt;
  const b = cell.border;
  if (b) {
    const conv = (x?: Partial<ExcelJSType.Border>): Border | undefined => {
      if (!x?.style) return undefined;
      const style = (BORDER_STYLES.includes(x.style as BorderStyle) ? x.style : x.style.includes('ashDot') || x.style.includes('ashed') ? 'dashed' : x.style === 'hair' ? 'dotted' : 'thin') as BorderStyle;
      return { style, color: argbToHex(x.color as { argb?: string }) ?? '#000000' };
    };
    const borders = { top: conv(b.top), bottom: conv(b.bottom), left: conv(b.left), right: conv(b.right) };
    if (Object.values(borders).some(Boolean)) {
      for (const k of Object.keys(borders) as (keyof typeof borders)[]) if (!borders[k]) delete borders[k];
      st.borders = borders;
    }
  }
  return Object.keys(st).length ? st : undefined;
}

function importValidation(s: Sheet, r: number, c: number, dv: ExcelJSType.DataValidation, lost: Set<string>) {
  const f0 = String(dv.formulae?.[0] ?? '');
  const f1 = String(dv.formulae?.[1] ?? '');
  let rule: Omit<Validation, 'id' | 'ranges'> | null = null;
  const ops: Record<string, Validation['op']> = {
    between: 'between', notBetween: 'notBetween', greaterThan: 'gt', greaterThanOrEqual: 'gte', lessThan: 'lt', lessThanOrEqual: 'lte', equal: 'eq', notEqual: 'neq',
  };
  const strict = dv.showErrorMessage !== false && (dv.errorStyle ?? 'stop') === 'stop';
  if (dv.type === 'list') {
    if (f0.startsWith('"')) rule = { type: 'list', values: f0.slice(1, -1).split(','), strict, showDropdown: true };
    else rule = { type: 'listRange', values: [f0.replace(/^=/, '')], strict, showDropdown: true };
  } else if (dv.type === 'whole' || dv.type === 'decimal') rule = { type: 'number', op: ops[dv.operator ?? 'between'], values: [f0, f1], strict };
  else if (dv.type === 'date') rule = { type: 'date', op: ops[dv.operator ?? 'between'], values: [f0, f1], strict };
  else if (dv.type === 'custom') rule = { type: 'formula', values: [f0.replace(/^=/, '')], strict };
  else lost.add(`Data validation of type "${dv.type}" was not imported.`);
  if (!rule) return;
  // Merge with an identical rule on the previous cell to keep the rule list compact.
  const key = JSON.stringify(rule);
  const prev = s.meta.validations.find((v) => {
    const { id: _id, ranges: _ranges, ...rest } = v;
    return JSON.stringify(rest) === key;
  });
  if (prev) {
    const last = prev.ranges[prev.ranges.length - 1];
    if (last.c1 === c && last.c2 === c && last.r2 === r - 1) last.r2 = r;
    else prev.ranges.push({ r1: r, c1: c, r2: r, c2: c });
  } else s.meta.validations.push({ id: newId('v'), ranges: [{ r1: r, c1: c, r2: r, c2: c }], ...rule });
}

function importCondFormat(s: Sheet, cf: { ref: string; rules: Record<string, unknown>[] }, lost: Set<string>) {
  const ranges = cf.ref.split(/\s+/).map(parseA1).filter((x): x is Rect => !!x);
  if (!ranges.length) return;
  for (const rule of cf.rules) {
    const style = rule.style as { font?: { bold?: boolean; italic?: boolean; color?: { argb?: string } }; fill?: { bgColor?: { argb?: string }; fgColor?: { argb?: string } } } | undefined;
    const st: CondFormat['style'] = {};
    if (style?.font?.bold) st.bold = true;
    if (style?.font?.italic) st.italic = true;
    const fc = argbToHex(style?.font?.color);
    if (fc) st.color = fc;
    const fill = argbToHex(style?.fill?.bgColor) ?? argbToHex(style?.fill?.fgColor);
    if (fill) st.fill = fill;
    const formulae = (rule.formulae as unknown[] | undefined)?.map(String) ?? [];
    const base = { id: newId('cf'), ranges: ranges.map((r) => ({ ...r })), style: st };
    const opMap: Record<string, CondFormat['type']> = {
      greaterThan: 'gt', greaterThanOrEqual: 'gte', lessThan: 'lt', lessThanOrEqual: 'lte', equal: 'eq', notEqual: 'neq', between: 'between', notBetween: 'notBetween',
    };
    if (rule.type === 'cellIs' && opMap[rule.operator as string]) s.meta.condFormats.push({ ...base, type: opMap[rule.operator as string], values: formulae.map((f) => f.replace(/^"|"$/g, '')) });
    else if (rule.type === 'containsText') s.meta.condFormats.push({ ...base, type: rule.operator === 'notContains' ? 'textNotContains' : rule.operator === 'beginsWith' ? 'textStarts' : rule.operator === 'endsWith' ? 'textEnds' : 'textContains', values: [String(rule.text ?? '')] });
    else if (rule.type === 'expression') s.meta.condFormats.push({ ...base, type: 'formula', values: [fromExcelFormula(formulae[0] ?? '')] });
    else if (rule.type === 'colorScale') {
      const colors = ((rule.color as { argb?: string }[]) ?? []).map((c) => argbToHex(c) ?? '#ffffff');
      s.meta.condFormats.push({ ...base, type: 'colorScale', values: [], scale: colors.length === 3 ? { min: colors[0], mid: colors[1], max: colors[2] } : { min: colors[0] ?? '#ffffff', max: colors[1] ?? '#57bb8a' } });
      if (((rule.cfvo as { type: string }[]) ?? []).some((v) => v.type !== 'min' && v.type !== 'max' && v.type !== 'percentile'))
        lost.add('Colour scale thresholds other than min/max were approximated.');
    } else lost.add(`Conditional format rule type "${String(rule.type)}" was not imported.`);
  }
}

// ---------------------------------------------------------------- export

export async function exportXLSX(wb: Workbook): Promise<{ data: ArrayBuffer; report: FidelityReport }> {
  const ExcelJS = await loadExcelJS();
  const x = new ExcelJS.Workbook();
  x.creator = 'FuzzyPeanut Spreadsheets';
  x.created = new Date();
  const lost = new Set<string>();
  const notes = new Set<string>();

  for (const s of wb.sheets) {
    const ws = x.addWorksheet(s.name, {
      views: [s.meta.frozen.rows || s.meta.frozen.cols ? { state: 'frozen', xSplit: s.meta.frozen.cols, ySplit: s.meta.frozen.rows } : {}],
      properties: { ...(s.meta.tabColor ? { tabColor: { argb: hexToArgb(s.meta.tabColor) } } : {}), defaultRowHeight: DEFAULT_ROW_HEIGHT * 0.75 } as ExcelJSType.WorksheetProperties,
    });
    ws.properties.defaultColWidth = (DEFAULT_COL_WIDTH - 5) / 7;
    if (!s.meta.gridlines) (ws.views[0] as { showGridLines?: boolean }).showGridLines = false;
    for (const [c, px] of s.meta.colSizes) ws.getColumn(c + 1).width = Math.max(0, (px - 5) / 7);
    for (const c of s.meta.hiddenCols) ws.getColumn(c + 1).hidden = true;
    // ExcelJS only writes rows that contain a cell, so anchor empty resized/hidden rows with a styled cell.
    const anchorRow = (r: number) => {
      const row = ws.getRow(r + 1);
      if (!row.hasValues && !s.cells.has(cellKey(r, 0))) ws.getCell(r + 1, 1).font = { name: 'Arial', size: 10 };
      return row;
    };
    for (const [r, px] of s.meta.rowSizes) anchorRow(r).height = px * 0.75;
    for (const r of s.meta.hiddenRows) anchorRow(r).hidden = true;

    for (const [k, cell] of s.cells) {
      const r = keyRow(k), c = keyCol(k);
      const xc = ws.getCell(r + 1, c + 1);
      if (cell.f !== undefined) {
        const val = wb.value(s.id, r, c);
        const result = isError(val) ? { error: val.code } : val ?? undefined;
        xc.value = { formula: toExcelFormula(cell.f), result } as ExcelJSType.CellFormulaValue;
        if (tokenize(cell.f).some((t) => t.type === 'func' && DYNAMIC.has(t.value as string)))
          notes.add('Dynamic array formulas (FILTER, SORT, UNIQUE, SEQUENCE) are written as ordinary formulas; older Excel versions show only the first value.');
        if (wb.engine.spillAnchor(s.id, r, c) === undefined && Array.isArray(val)) notes.add('Spilled results are recomputed by Excel.');
      } else if (cell.v !== undefined && cell.v !== null) xc.value = cell.v;
      const st = cell.s ?? {};
      const fmt = st.fmt ?? (cell.f !== undefined ? wb.engine.inferredFormat(s.id, r, c) : undefined);
      if (fmt) xc.numFmt = fmt;
      xc.font = {
        name: st.font ?? 'Arial', size: st.size ?? 10, bold: !!st.bold, italic: !!st.italic, underline: !!st.underline, strike: !!st.strike,
        ...(st.color ? { color: { argb: hexToArgb(st.color) } } : {}),
      };
      if (st.fill) xc.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: hexToArgb(st.fill) } };
      if (st.halign || st.valign || st.wrap)
        xc.alignment = { horizontal: st.halign, vertical: st.valign, wrapText: !!st.wrap };
      if (st.borders) {
        const conv = (b?: Border) => (b ? { style: b.style, color: { argb: hexToArgb(b.color) } } : undefined);
        xc.border = { top: conv(st.borders.top), bottom: conv(st.borders.bottom), left: conv(st.borders.left), right: conv(st.borders.right) } as ExcelJSType.Borders;
      }
      if (cell.note) xc.note = cell.note;
    }
    for (const m of s.meta.merges) ws.mergeCells(m.r1 + 1, m.c1 + 1, m.r2 + 1, m.c2 + 1);

    // data validation (per cell; capped to keep files reasonable)
    let dvCells = 0;
    for (const v of s.meta.validations) {
      const dv = exportValidation(v);
      if (!dv) {
        lost.add(`Validation rule "${v.type}" is not representable in XLSX.`);
        continue;
      }
      for (const r of v.ranges)
        for (let i = r.r1; i <= Math.min(r.r2, s.meta.dims.rows - 1); i++)
          for (let j = r.c1; j <= Math.min(r.c2, s.meta.dims.cols - 1); j++) {
            if (++dvCells > 200_000) {
              lost.add('Validation on more than 200,000 cells was truncated.');
              break;
            }
            ws.getCell(i + 1, j + 1).dataValidation = dv;
          }
    }
    // conditional formatting
    for (const cf of s.meta.condFormats) {
      const rule = exportCondFormat(cf);
      if (!rule) {
        lost.add(`Conditional format "${cf.type}" was not exported.`);
        continue;
      }
      ws.addConditionalFormatting({ ref: cf.ranges.map(rectRef).join(' '), rules: [rule] } as unknown as ExcelJSType.ConditionalFormattingOptions);
    }
    if (s.meta.charts.length) lost.add('Charts are not exported to XLSX (they remain in the native format).');
    if (s.meta.comments.length) lost.add('Comment threads are not exported to XLSX; cell notes are.');
    if (s.meta.filter) notes.add('Filter views are exported without the filter criteria; all rows are visible in Excel.');
  }
  for (const n of wb.names.values()) {
    const sn = wb.sheetNameById(n.sheetId);
    if (!sn) continue;
    x.definedNames.add(`'${sn.replace(/'/g, "''")}'!${absRef(n.rect)}`, n.name);
  }
  const data = (await x.xlsx.writeBuffer()) as ArrayBuffer;
  return { data, report: { lost: [...lost], notes: [...notes] } };
}

function rectRef(r: Rect): string {
  return r.r1 === r.r2 && r.c1 === r.c2 ? `${colToName(r.c1)}${r.r1 + 1}` : `${colToName(r.c1)}${r.r1 + 1}:${colToName(r.c2)}${r.r2 + 1}`;
}
function absRef(r: Rect): string {
  return `$${colToName(r.c1)}$${r.r1 + 1}:$${colToName(r.c2)}$${r.r2 + 1}`;
}

function exportValidation(v: Validation): ExcelJSType.DataValidation | null {
  const base = { allowBlank: true, showErrorMessage: true, errorStyle: v.strict ? 'stop' : 'warning' } as const;
  const op: Record<string, string> = { between: 'between', notBetween: 'notBetween', gt: 'greaterThan', gte: 'greaterThanOrEqual', lt: 'lessThan', lte: 'lessThanOrEqual', eq: 'equal', neq: 'notEqual' };
  switch (v.type) {
    case 'list': return { ...base, type: 'list', formulae: [`"${v.values.join(',')}"`] } as ExcelJSType.DataValidation;
    case 'listRange': return { ...base, type: 'list', formulae: [v.values[0]] } as ExcelJSType.DataValidation;
    case 'number': return { ...base, type: 'decimal', operator: op[v.op ?? 'between'], formulae: v.values.filter((x) => x !== '').map(Number) } as unknown as ExcelJSType.DataValidation;
    case 'date': return { ...base, type: 'date', operator: op[v.op ?? 'between'], formulae: v.values.filter((x) => x !== '').map(Number) } as unknown as ExcelJSType.DataValidation;
    case 'formula': return { ...base, type: 'custom', formulae: [toExcelFormula(v.values[0] ?? 'TRUE')] } as ExcelJSType.DataValidation;
    case 'checkbox': return { ...base, type: 'list', formulae: ['"TRUE,FALSE"'] } as ExcelJSType.DataValidation;
    case 'textContains': return { ...base, type: 'custom', formulae: [`ISNUMBER(SEARCH("${(v.values[0] ?? '').replace(/"/g, '""')}",${rectRef({ ...v.ranges[0], r2: v.ranges[0].r1, c2: v.ranges[0].c1 })}))`] } as ExcelJSType.DataValidation;
  }
}

function exportCondFormat(cf: CondFormat): Record<string, unknown> | null {
  const style: Record<string, unknown> = {};
  if (cf.style.fill) style.fill = { type: 'pattern', pattern: 'solid', bgColor: { argb: hexToArgb(cf.style.fill) } };
  if (cf.style.color || cf.style.bold || cf.style.italic)
    style.font = { ...(cf.style.color ? { color: { argb: hexToArgb(cf.style.color) } } : {}), bold: cf.style.bold, italic: cf.style.italic };
  const tl = rectRef({ r1: cf.ranges[0].r1, c1: cf.ranges[0].c1, r2: cf.ranges[0].r1, c2: cf.ranges[0].c1 });
  const num = (s: string) => (s !== '' && !Number.isNaN(Number(s)) ? s : `"${s.replace(/"/g, '""')}"`);
  const ops: Record<string, string> = { gt: 'greaterThan', gte: 'greaterThanOrEqual', lt: 'lessThan', lte: 'lessThanOrEqual', eq: 'equal', neq: 'notEqual', between: 'between', notBetween: 'notBetween' };
  if (ops[cf.type]) return { type: 'cellIs', operator: ops[cf.type], formulae: cf.values.slice(0, cf.type.includes('etween') ? 2 : 1).map(num), style, priority: 1 };
  switch (cf.type) {
    case 'textContains': return { type: 'containsText', operator: 'containsText', text: cf.values[0], formulae: [`NOT(ISERROR(SEARCH("${cf.values[0]}",${tl})))`], style, priority: 1 };
    case 'textNotContains': return { type: 'expression', formulae: [`ISERROR(SEARCH("${cf.values[0]}",${tl}))`], style, priority: 1 };
    case 'textStarts': return { type: 'expression', formulae: [`LEFT(${tl},${cf.values[0].length})="${cf.values[0]}"`], style, priority: 1 };
    case 'textEnds': return { type: 'expression', formulae: [`RIGHT(${tl},${cf.values[0].length})="${cf.values[0]}"`], style, priority: 1 };
    case 'empty': return { type: 'expression', formulae: [`LEN(TRIM(${tl}))=0`], style, priority: 1 };
    case 'notEmpty': return { type: 'expression', formulae: [`LEN(TRIM(${tl}))>0`], style, priority: 1 };
    case 'formula': return { type: 'expression', formulae: [toExcelFormula(cf.values[0] ?? 'FALSE')], style, priority: 1 };
    case 'colorScale': {
      if (!cf.scale) return null;
      const cols = [cf.scale.min, ...(cf.scale.mid ? [cf.scale.mid] : []), cf.scale.max];
      return {
        type: 'colorScale', priority: 1,
        cfvo: cols.length === 3 ? [{ type: 'min' }, { type: 'percentile', value: 50 }, { type: 'max' }] : [{ type: 'min' }, { type: 'max' }],
        color: cols.map((c) => ({ argb: hexToArgb(c) })),
      };
    }
  }
  return null;
}
