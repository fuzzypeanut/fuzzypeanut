// Local import/export adapter for CSV, TSV, XLSX and the native JSON format.
import type { Workbook } from '../model/workbook';
import type { WorkbookJSON } from '../model/types';
import type { ExportResult, FileFormat, ImportExportService, ImportResult } from '../services/types';
import { csvToWorkbook, sheetToCSV } from './csv';

const FORMATS: FileFormat[] = [
  { id: 'xlsx', label: 'Microsoft Excel (.xlsx)', extensions: ['.xlsx'], canImport: true, canExport: true },
  { id: 'csv', label: 'Comma-separated values (.csv, current sheet)', extensions: ['.csv'], canImport: true, canExport: true },
  { id: 'tsv', label: 'Tab-separated values (.tsv, current sheet)', extensions: ['.tsv', '.txt'], canImport: true, canExport: true },
  { id: 'json', label: 'FuzzyPeanut workbook (.fpsheet.json)', extensions: ['.json'], canImport: true, canExport: true },
];

// ---------------------------------------------------------------- XLSX worker

declare const __FP_NATIVE__: boolean;
const native = typeof __FP_NATIVE__ !== "undefined" && __FP_NATIVE__;

let worker: Worker | null = null;
let workerBroken = false;
let seq = 0;
const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

class WorkerUnavailable extends Error {}

/** Run an XLSX job in a Web Worker; returns null when workers are unavailable. */
function xlsxJob<T>(msg: Record<string, unknown>, transfer: Transferable[] = []): Promise<T> | null {
  if (typeof Worker === 'undefined' || workerBroken) return null;
  try {
    if (!worker) {
      worker = native
        ? new Worker(import.meta.url, {type:'module'})
        : new Worker(new URL('./xlsx.worker.ts', import.meta.url), {type:'module'});
      worker.onmessage = (e: MessageEvent<{ id: number; ok: boolean; result?: unknown; error?: string }>) => {
        const w = waiting.get(e.data.id);
        if (!w) return;
        waiting.delete(e.data.id);
        if (e.data.ok) w.resolve(e.data.result);
        else w.reject(new Error(e.data.error));
      };
      worker.onerror = (e) => {
        console.warn('XLSX worker failed.', e.message);
        workerBroken = true;
        worker?.terminate();
        worker = null;
        for (const w of waiting.values()) w.reject(new WorkerUnavailable(e.message));
        waiting.clear();
      };
    }
  } catch {
    workerBroken = true;
    return null;
  }
  const id = ++seq;
  return new Promise<T>((resolve, reject) => {
    waiting.set(id, { resolve: resolve as (v: unknown) => void, reject });
    worker!.postMessage({ ...msg, id }, transfer);
  });
}

function baseName(name: string) {
  return name.replace(/\.(xlsx|csv|tsv|txt|json)$/i, '').replace(/\.fpsheet$/i, '');
}
function safe(name: string) {
  return name.replace(/[\\/:*?"<>|]+/g, '_').trim() || 'spreadsheet';
}

export const files: ImportExportService = {
  formats: FORMATS,

  async importFile(file: File): Promise<ImportResult> {
    if (file.size>12*1024*1024) throw new Error('The import exceeds the 12 MiB file limit.');
    const name = file.name.toLowerCase();
    const title = baseName(file.name);
    if (name.endsWith('.xlsx')) {
      const job = xlsxJob<ImportResult>({ kind: 'import', data: await file.arrayBuffer(), title });
      if (job) {
        try {
          return await job;
        } catch (e) {
          if (!(e instanceof WorkerUnavailable)) throw e;
        }
      }
      if (native) throw new Error('The isolated XLSX importer is unavailable.');
      const { importXLSX } = await import('./xlsx');
      return importXLSX(await file.arrayBuffer(), title);
    }
    if (name.endsWith('.json')) {
      const doc = JSON.parse(await file.text()) as WorkbookJSON;
      if (doc.format !== 'fuzzypeanut-sheets') throw new Error('Not a FuzzyPeanut workbook file.');
      return { doc, report: { lost: [], notes: [] } };
    }
    if (name.endsWith('.xls') || name.endsWith('.ods') || name.endsWith('.numbers')) {
      throw new Error('This file type is not supported. Save it as .xlsx or .csv and try again.');
    }
    const text = await file.text();
    const delim = name.endsWith('.tsv') || name.endsWith('.txt') ? '\t' : undefined;
    const doc = csvToWorkbook(text, title, title.slice(0, 90) || 'Sheet1', delim);
    return { doc, report: { lost: [], notes: ['Values were typed automatically (numbers, dates, percentages).', 'Delimited text files contain one sheet and no formatting.'] } };
  },

  async exportWorkbook(wb: Workbook, format, sheetId): Promise<ExportResult> {
    const title = safe(wb.title);
    if (format === 'xlsx') {
      type Out = { data: ArrayBuffer; report: ExportResult['report'] };
      let out: Out | null = null;
      const job = xlsxJob<Out>({ kind: 'export', doc: wb.toJSON() });
      if (job) {
        try {
          out = await job;
        } catch (e) {
          if (!(e instanceof WorkerUnavailable)) throw e;
        }
      }
      if (!out && native) throw new Error('The isolated XLSX exporter is unavailable.');
      const { data, report } = out ?? (await (await import('./xlsx')).exportXLSX(wb));
      return { blob: new Blob([data], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), filename: `${title}.xlsx`, report };
    }
    if (format === 'json') {
      return { blob: new Blob([JSON.stringify(wb.toJSON())], { type: 'application/json' }), filename: `${title}.fpsheet.json`, report: { lost: [], notes: [] } };
    }
    const sid = sheetId ?? wb.sheets[0].id;
    const sheet = wb.sheet(sid);
    const text = sheetToCSV(wb, sid, format === 'tsv' ? '\t' : ',');
    const lost: string[] = [];
    if (wb.sheets.length > 1) lost.push(`Only the current sheet ("${sheet.name}") is exported.`);
    lost.push('Formulas are exported as their displayed values; formatting, charts and comments are not included.');
    return {
      blob: new Blob([text], { type: format === 'tsv' ? 'text/tab-separated-values' : 'text/csv' }),
      filename: `${title} - ${safe(sheet.name)}.${format}`,
      report: { lost, notes: [] },
    };
  },
};
