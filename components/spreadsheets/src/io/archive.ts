// Validate the exact ZIP bytes before ExcelJS allocates worksheet objects.
// Office import accepts the standard, single-disk ZIP subset within explicit limits.
const MAX_ARCHIVE = 12 * 1024 * 1024;
const MAX_EXPANDED = 48 * 1024 * 1024;
const MAX_ENTRY = 32 * 1024 * 1024;
const MAX_ENTRIES = 256;

export async function verifyXlsxArchive(data: ArrayBuffer | Uint8Array): Promise<void> {
  const bytes = ArrayBuffer.isView(data) ? data : new Uint8Array(data);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const invalid = () => new Error('Invalid or unsupported XLSX archive.');
  if (bytes.length < 22 || bytes.length > MAX_ARCHIVE) throw invalid();
  let end = bytes.length - 22;
  const earliest = Math.max(0, end - 65535);
  while (end >= earliest && (view.getUint32(end, true) !== 0x06054b50 ||
    end + 22 + view.getUint16(end + 20, true) !== bytes.length)) end--;
  if (end < earliest || view.getUint16(end+4,true) || view.getUint16(end+6,true)) throw invalid();
  const count = view.getUint16(end+10,true);
  const start = view.getUint32(end+16,true);
  if (!count || count > MAX_ENTRIES || view.getUint16(end+8,true) !== count ||
      start + view.getUint32(end+12,true) !== end) throw invalid();
  const decoder = new TextDecoder('utf-8',{fatal:true});
  const names = new Set<string>();
  const spans:[number,number][]=[];
  let offset=start, expanded=0;
  for (let entry=0;entry<count;entry++) {
    if (offset+46>end || view.getUint32(offset,true)!==0x02014b50) throw invalid();
    const flags=view.getUint16(offset+8,true), method=view.getUint16(offset+10,true);
    const compressed=view.getUint32(offset+20,true), size=view.getUint32(offset+24,true);
    const nameLength=view.getUint16(offset+28,true), extra=view.getUint16(offset+30,true), comment=view.getUint16(offset+32,true);
    const local=view.getUint32(offset+42,true);
    if ((flags & ~0x080e) || ![0,8].includes(method) || size>MAX_ENTRY || compressed>MAX_ARCHIVE ||
        view.getUint16(offset+34,true) || offset+46+nameLength+extra+comment>end || local+30>start ||
        view.getUint32(local,true)!==0x04034b50 || view.getUint16(local+6,true)!==flags ||
        view.getUint16(local+8,true)!==method || view.getUint16(local+26,true)!==nameLength) throw invalid();
    const name=decoder.decode(bytes.subarray(offset+46,offset+46+nameLength));
    const localName=decoder.decode(bytes.subarray(local+30,local+30+nameLength));
    const first=local+30+nameLength+view.getUint16(local+28,true);
    if (name!==localName || first+compressed>start || names.has(name) ||
        !/^[\w./\[\]-]+$/.test(name) || name.startsWith('/') || name.split('/').includes('..')) throw invalid();
    if (/^xl\/(?:externalLinks\/|vbaProject\.bin$)/i.test(name)) throw new Error('External workbook links and macros are unsupported.');
    names.add(name);
    spans.push([local,first+compressed]);
    expanded+=size;
    if (expanded>MAX_EXPANDED) throw new Error('Expanded XLSX exceeds the workbook import limit.');
    if (method===0 && size!==compressed) throw invalid();
    if (method===8) {
      const reader=new Blob([Uint8Array.from(bytes.subarray(first,first+compressed))]).stream()
        .pipeThrough(new DecompressionStream('deflate-raw')).getReader();
      let actual=0;
      try {
        for (;;) {
          const next=await reader.read();
          if (next.done) break;
          actual+=next.value.byteLength;
          if (actual>size) throw invalid();
        }
      } finally { await reader.cancel(); }
      if (actual!==size) throw invalid();
    }
    offset+=46+nameLength+extra+comment;
  }
  spans.sort((a,b)=>a[0]-b[0]);
  if (offset!==end || spans.some(([from],index)=>index>0 && from<spans[index-1][1]) ||
      !names.has('[Content_Types].xml') || !names.has('xl/workbook.xml')) throw invalid();
}
