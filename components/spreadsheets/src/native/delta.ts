import type {Cell, SheetJSON, WorkbookJSON} from '../model/types';

export interface WorkbookDelta {
  title?: string;
  names?: WorkbookJSON['names'];
  activeSheet?: string;
  sheets?: Omit<SheetJSON,'cells'>[];
  cells: {sheet:string; entries:[number,number,Cell|null][]}[];
}

function key(row:number,col:number) {return row*16384+col;}

export function sameContent(left:unknown,right:unknown):boolean {
  if (left===right) return true;
  if (left===null || right===null || typeof left!=='object' || typeof right!=='object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length===right.length &&
      left.every((item,index)=>sameContent(item,right[index]));
  }
  const a=left as Record<string,unknown>,b=right as Record<string,unknown>;
  const keys=Object.keys(a);
  return keys.length===Object.keys(b).length && keys.every(key=>Object.hasOwn(b,key) && sameContent(a[key],b[key]));
}

function headers(workbook:WorkbookJSON) {
  return workbook.sheets.map(({id,name,meta})=>({id,name,meta}));
}

/** Compare saved checkpoints by stable sheet ID and sparse cell coordinates. */
export function workbookDelta(before:WorkbookJSON,after:WorkbookJSON):WorkbookDelta {
  const delta:WorkbookDelta={cells:[]};
  if (before.title!==after.title) delta.title=after.title;
  if (!sameContent(before.names,after.names)) delta.names=after.names;
  if (before.activeSheet!==after.activeSheet && after.activeSheet) delta.activeSheet=after.activeSheet;
  const sheets=headers(after);
  if (!sameContent(headers(before),sheets)) delta.sheets=sheets;
  const beforeSheets=new Map(before.sheets.map(sheet=>[sheet.id,sheet]));
  for (const sheet of after.sheets) {
    const changed:WorkbookDelta['cells'][number]['entries']=[];
    const previous=new Map(beforeSheets.get(sheet.id)?.cells.map(cell=>[key(cell[0],cell[1]),cell]));
    for (const [row,col,cell] of sheet.cells) {
      const position=key(row,col);
      if (!sameContent(previous.get(position)?.[2],cell)) changed.push([row,col,cell]);
      previous.delete(position);
    }
    for (const [row,col] of previous.values()) changed.push([row,col,null]);
    if (changed.length) delta.cells.push({sheet:sheet.id,entries:changed});
  }
  return delta;
}

export function emptyDelta(delta:WorkbookDelta) {
  return !delta.cells.length && Object.keys(delta).length===1;
}

export function cellOnly(delta:WorkbookDelta) {
  return Object.keys(delta).length===1;
}

export function cellOps(delta:WorkbookDelta) {
  return delta.cells.flatMap(({sheet,entries})=>entries.map(([r,c,cell])=>({t:'cell' as const,s:sheet,r,c,cell})));
}

export function disjoint(left:WorkbookDelta,right:WorkbookDelta) {
  if (!cellOnly(left) || !cellOnly(right)) return false;
  const touched=new Map(left.cells.map(({sheet,entries})=>[sheet,new Set(entries.map(([row,col])=>key(row,col)))]));
  return right.cells.every(({sheet,entries})=>entries.every(([row,col])=>!touched.get(sheet)?.has(key(row,col))));
}

export function withCells(base:WorkbookJSON,delta:WorkbookDelta):WorkbookJSON {
  const changes=new Map(delta.cells.map(sheet=>[sheet.sheet,sheet.entries]));
  return {...base,sheets:base.sheets.map(sheet=>{
    const edits=changes.get(sheet.id);
    if (!edits) return sheet;
    const cells=new Map(sheet.cells.map(cell=>[key(cell[0],cell[1]),cell]));
    for (const [row,col,cell] of edits) {
      if (cell) cells.set(key(row,col),[row,col,cell]);
      else cells.delete(key(row,col));
    }
    return {...sheet,cells:[...cells.values()]};
  })};
}
