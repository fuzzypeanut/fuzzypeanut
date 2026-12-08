// Keyboard handling for the grid when no cell is being edited.
import type { App } from './state.svelte';
import { nowSerial } from '../engine/format';

export function gridKey(app: App, e: KeyboardEvent, pageRows: number): boolean {
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key;
  const shift = e.shiftKey;
  switch (k) {
    case 'ArrowUp':
    case 'ArrowDown':
    case 'ArrowLeft':
    case 'ArrowRight': {
      if (e.altKey) return false;
      const dr = k === 'ArrowUp' ? -1 : k === 'ArrowDown' ? 1 : 0;
      const dc = k === 'ArrowLeft' ? -1 : k === 'ArrowRight' ? 1 : 0;
      if (mod) app.jump(dr, dc, shift);
      else app.move(dr, dc, shift);
      return true;
    }
    case 'Tab':
      app.advance(0, shift ? -1 : 1);
      return true;
    case 'Enter':
      if (mod) return false;
      if (shift) app.advance(-1, 0);
      else app.startEdit();
      return true;
    case 'F2':
      if (shift) app.editNote();
      else app.startEdit();
      return true;
    case 'Delete':
    case 'Backspace':
      app.clear('values');
      return true;
    case 'Escape':
      app.copyRect = null;
      app.clip = null;
      return true;
    case 'Home':
      if (mod) app.selectCell(0, 0, shift);
      else app.selectCell(app.sel.active.row, 0, shift);
      return true;
    case 'End': {
      const used = app.wb.engine.usedBounds(app.sheetId);
      if (mod) app.selectCell(Math.max(0, used.rows - 1), Math.max(0, used.cols - 1), shift);
      else app.selectCell(app.sel.active.row, Math.max(0, used.cols - 1), shift);
      return true;
    }
    case 'PageDown':
    case 'PageUp': {
      const dir = k === 'PageDown' ? 1 : -1;
      if (mod) {
        const i = app.wb.sheets.findIndex((s) => s.id === app.sheetId);
        const next = app.wb.sheets[i + dir];
        if (next) app.switchSheet(next.id);
      } else if (e.altKey) app.move(0, dir * 10, shift);
      else app.move(dir * pageRows, 0, shift);
      return true;
    }
    case 'F11':
      if (shift) {
        app.addSheet();
        return true;
      }
      return false;
    case ' ':
      if (mod && shift) {
        app.selectAll();
        return true;
      }
      if (mod) {
        app.selectColumns(app.primary.c1, app.primary.c2);
        return true;
      }
      if (shift) {
        app.selectRows(app.primary.r1, app.primary.r2);
        return true;
      }
      return false;
  }
  if (!mod) return false;
  const lk = k.toLowerCase();
  if (e.altKey && lk === 'm') {
    app.addComment();
    return true;
  }
  if (shift && (k === '%' || k === '5')) {
    app.setFormat('0.00%');
    return true;
  }
  if (shift && (k === '$' || k === '4')) {
    app.setFormat('$#,##0.00');
    return true;
  }
  if (shift && (k === '!' || k === '1')) {
    app.setFormat('#,##0.00');
    return true;
  }
  switch (lk) {
    case 'z':
      if (shift) app.redo();
      else app.undo();
      return true;
    case 'y':
      app.redo();
      return true;
    case 'a':
      app.selectAll();
      return true;
    case 'b':
      app.toggleStyle('bold');
      return true;
    case 'i':
      app.toggleStyle('italic');
      return true;
    case 'u':
      app.toggleStyle('underline');
      return true;
    case '5':
      app.toggleStyle('strike');
      return true;
    case '\\':
      app.clear('formats');
      return true;
    case 'f':
      app.dialog = { kind: 'find', replace: false };
      return true;
    case 'h':
      app.dialog = { kind: 'find', replace: true };
      return true;
    case 'd':
      app.fillDirection('down');
      return true;
    case 'r':
      app.fillDirection('right');
      return true;
    case 'o':
      app.dialog = { kind: 'open' };
      return true;
    case 's':
      app.flushSave();
      app.notify('All changes saved');
      return true;
    case '/':
      app.dialog = { kind: 'shortcuts' };
      return true;
    case '`':
      app.showFormulas = !app.showFormulas;
      return true;
    case ';':
    case ':': {
      if (!app.guard()) return true;
      const now = nowSerial();
      const time = shift || k === ':';
      app.startEdit(time ? formatTime(now) : formatDate(now));
      app.commitEdit('none');
      return true;
    }
  }
  return false;
}

function formatDate(serial: number): string {
  const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86400000);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()}`;
}
function formatTime(serial: number): string {
  const secs = Math.round((serial - Math.floor(serial)) * 86400);
  const h = Math.floor(secs / 3600), m = Math.floor((secs % 3600) / 60), s = secs % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
