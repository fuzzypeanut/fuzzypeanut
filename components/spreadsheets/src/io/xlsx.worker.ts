// Runs XLSX parsing/writing off the main thread (large files take seconds).
import { importXLSX, exportXLSX } from './xlsx';
import { Workbook } from '../model/workbook';
import type { WorkbookJSON } from '../model/types';

type Req = { id: number; kind: 'import'; data: ArrayBuffer; title: string } | { id: number; kind: 'export'; doc: WorkbookJSON };

self.onmessage = async (e: MessageEvent<Req>) => {
  const m = e.data;
  try {
    if (m.kind === 'import') {
      const res = await importXLSX(m.data, m.title);
      (self as unknown as Worker).postMessage({ id: m.id, ok: true, result: res });
    } else {
      const wb = Workbook.fromJSON(m.doc);
      const res = await exportXLSX(wb);
      // The writer may return a typed-array view; transfer a standalone ArrayBuffer.
      const raw = res.data as ArrayBuffer | Uint8Array;
      const data = raw instanceof ArrayBuffer ? raw : raw.slice().buffer;
      (self as unknown as Worker).postMessage({ id: m.id, ok: true, result: { ...res, data } }, [data]);
    }
  } catch (err) {
    (self as unknown as Worker).postMessage({ id: m.id, ok: false, error: (err as Error).message || String(err) });
  }
};
