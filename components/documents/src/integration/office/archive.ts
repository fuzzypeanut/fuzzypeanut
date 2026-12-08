import JSZip from 'jszip';

const maxArchive = 16 * 1024 * 1024;
const maxExpanded = 48 * 1024 * 1024;
const maxPart = 12 * 1024 * 1024;
const maxEntries = 2048;
const invalidArchive = () => new Error('The Office package is invalid or exceeds the import limits.');

function inspectDirectory(data: ArrayBuffer) {
  if (data.byteLength > maxArchive || data.byteLength < 22) throw invalidArchive();
  const view = new DataView(data);
  const minimum = Math.max(0, view.byteLength - 22 - 65535);
  let footer = view.byteLength - 22;
  for (; footer >= minimum; footer--) {
    if (view.getUint32(footer, true) === 0x06054b50
      && footer + 22 + view.getUint16(footer + 20, true) === view.byteLength) break;
  }
  if (footer < minimum || view.getUint16(footer + 4, true) || view.getUint16(footer + 6, true)) throw invalidArchive();
  const count = view.getUint16(footer + 10, true);
  const directory = view.getUint32(footer + 16, true);
  if (count > maxEntries || view.getUint16(footer + 8, true) !== count
    || directory + view.getUint32(footer + 12, true) !== footer) throw invalidArchive();
  let position = directory;
  let expanded = 0;
  for (let entry = 0; entry < count; entry++) {
    if (position + 46 > footer || view.getUint32(position, true) !== 0x02014b50) throw invalidArchive();
    const size = view.getUint32(position + 24, true);
    expanded += size;
    if (size > maxPart || expanded > maxExpanded || view.getUint16(position + 34, true)) throw invalidArchive();
    position += 46 + view.getUint16(position + 28, true) + view.getUint16(position + 30, true) + view.getUint16(position + 32, true);
  }
  if (position !== footer) throw invalidArchive();
}

interface ByteStream {
  on(event: 'data', listener: (chunk: Uint8Array) => void): ByteStream;
  on(event: 'end', listener: () => void): ByteStream;
  on(event: 'error', listener: (error: Error) => void): ByteStream;
  resume(): void;
  pause(): void;
}

export async function openOfficeArchive(data: ArrayBuffer | Uint8Array): Promise<JSZip> {
  inspectDirectory(data instanceof ArrayBuffer ? data : Uint8Array.from(data).buffer);
  const archive = await JSZip.loadAsync(data);
  let total = 0;
  for (const file of Object.values(archive.files)) {
    if (/^[\/\\]|^[a-z]:|[\\\u0000-\u001f]/i.test(file.name) || file.name.split('/').includes('..') ||
      (file.unsafeOriginalName && file.unsafeOriginalName !== file.name)) throw invalidArchive();
    if (file.dir) continue;
    await new Promise<void>((resolve, reject) => {
      let bytes = 0;
      const stream = (file as typeof file & { internalStream(type: 'uint8array'): ByteStream }).internalStream('uint8array');
      stream.on('data', chunk => {
        bytes += chunk.length;
        total += chunk.length;
        if (bytes > maxPart || total > maxExpanded) {
          stream.pause();
          reject(invalidArchive());
        }
      }).on('error', reject).on('end', resolve).resume();
    });
  }
  return archive;
}
