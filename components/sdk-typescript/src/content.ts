/**
 * Reads content of other applications for a host application (contracts/services/fp.content.provider-1.0.0.openapi.json).
 * The content comes from code that the host does not know, so every answer is checked and copied before the host sees it.
 */
export const contentInterface = 'fp.content.provider' as const
export const contentMajor = 1 as const

export const contentLimits = Object.freeze({
  rows: 200, columns: 50, cellText: 32_767, tableBytes: 1_048_576,
  pictureBytes: 2_097_152, pictureSide: 8192, picturePixels: 16_000_000,
  name: 200, description: 1000, reference: 512,
  /** In one host document. */
  elements: 50,
  milliseconds: 5000, requests: 4,
})
/** A picture of the largest size as Base64, and room for the other fields. */
const ANSWER_BYTES = 2_900_000

export interface ContentCell {
  text: string
  header?: 'column' | 'row'
  align?: 'left' | 'center' | 'right'
  bold?: true
  italic?: true
  colspan?: number
  rowspan?: number
}
export interface ContentTable { columns: number; rows: ContentCell[][] }
/** `scale` is the number of pixels of the file for each CSS pixel of the natural size. */
export interface ContentPicture { png: string; width: number; height: number; scale: number }
export interface ContentInformation { name: string; alt: string; takenAt: string; outdated: boolean }
export type Content = ContentInformation & ({kind: 'table'; table: ContentTable} | {kind: 'picture'; picture: ContentPicture})

const whole = (value: unknown, least: number, most: number): value is number =>
  Number.isInteger(value) && (value as number) >= least && (value as number) <= most
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const bytes = (text: string) => new TextEncoder().encode(text).length

// Control characters except the line feed, and halves of a character.
const broken = /[\0-\x09\x0b-\x1f\x7f-\x9f]|\p{Cs}/gu
const oneLine = /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}\p{Cs}]/u

/** A text on one line for people, or undefined. */
export function contentLabel(value: unknown, most: number = contentLimits.name): string | undefined {
  return typeof value === 'string' && value.trim() && [...value].length <= most && !oneLine.test(value) ? value : undefined
}

export function contentReference(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._:~-]{1,512}$/.test(value)
}

/** The table with nothing but the fields of the contract, or undefined if it breaks a rule. */
export function contentTable(value: unknown): ContentTable | undefined {
  const source = object(value)
  if (!source || !whole(source.columns, 1, contentLimits.columns) || !Array.isArray(source.rows)) return
  const {columns, rows: given} = source as {columns: number; rows: unknown[]}
  if (!given.length || given.length > contentLimits.rows) return
  // For each column, how many rows are still covered by a cell from above.
  const covered = new Array<number>(columns).fill(0)
  const rows: ContentCell[][] = []
  let characters = 0
  for (const [index, row] of given.entries()) {
    if (!Array.isArray(row) || row.length > columns) return
    const cells: ContentCell[] = []
    let column = 0
    for (const item of row) {
      const cell = object(item)
      if (!cell || typeof cell.text !== 'string' || cell.text.length > contentLimits.cellText) return
      if ((characters += cell.text.length) > contentLimits.tableBytes) return
      while (column < columns && covered[column]) column++
      const {colspan = 1, rowspan = 1} = cell
      if (!whole(colspan, 1, columns - column) || !whole(rowspan, 1, given.length - index)) return
      for (let end = column + colspan; column < end; column++) {
        if (covered[column]) return
        covered[column] = rowspan
      }
      const {header, align} = cell
      if (header !== undefined && header !== 'column' && header !== 'row') return
      if (align !== undefined && align !== 'left' && align !== 'center' && align !== 'right') return
      if (![cell.bold, cell.italic].every(flag => flag === undefined || typeof flag === 'boolean')) return
      cells.push({text: cell.text.replace(broken, ' '), ...(header && {header}), ...(align && {align}),
        ...(cell.bold ? {bold: true as const} : {}), ...(cell.italic ? {italic: true as const} : {}),
        ...(colspan > 1 && {colspan}), ...(rowspan > 1 && {rowspan})})
    }
    if (covered.includes(0)) return
    for (let at = 0; at < columns; at++) covered[at]--
    rows.push(cells)
  }
  const table = {columns, rows}
  return bytes(JSON.stringify(table)) <= contentLimits.tableBytes ? table : undefined
}

// What a still picture needs. No text, no EXIF, no animation.
const chunks = new Set(['IHDR', 'PLTE', 'tRNS', 'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB', 'bKGD', 'pHYs', 'IDAT', 'IEND'])

/** The width and height that the file itself names, or undefined for a file that the contract does not allow. */
export function pngSize(png: unknown): {width: number; height: number} | undefined {
  if (typeof png !== 'string' || png.length > Math.ceil(contentLimits.pictureBytes / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(png)) return
  let file: string
  try { file = atob(png) } catch { return }
  if (file.length > contentLimits.pictureBytes || !file.startsWith('\x89PNG\r\n\x1a\n\0\0\0\rIHDR')) return
  const number = (at: number) => file.charCodeAt(at) * 2 ** 24 + file.charCodeAt(at + 1) * 65_536 + file.charCodeAt(at + 2) * 256 + file.charCodeAt(at + 3)
  let at = 8
  let data = false
  for (;;) {
    if (at + 12 > file.length) return
    const name = file.slice(at + 4, at + 8)
    if (!chunks.has(name)) return
    data ||= name === 'IDAT'
    at += number(at) + 12
    if (name === 'IEND') break
  }
  if (at !== file.length || !data) return
  const [width, height] = [number(16), number(20)]
  if (!whole(width, 1, contentLimits.pictureSide) || !whole(height, 1, contentLimits.pictureSide) ||
      width * height > contentLimits.picturePixels) return
  return {width, height}
}

export function contentPicture(value: unknown): ContentPicture | undefined {
  const source = object(value)
  const size = source && pngSize(source.png)
  if (!size || size.width !== source.width || size.height !== source.height) return
  const {scale = 1} = source
  if (typeof scale !== 'number' || !(scale >= 1 && scale <= 4)) return
  return {png: source.png as string, ...size, scale}
}

const time = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?(Z|[+-]\d\d:\d\d)$/

/** The answer of a provider with nothing but the fields of the contract, or undefined if it breaks a rule. */
export function checkContent(value: unknown): Content | undefined {
  const source = object(value)
  if (!source) return
  const {alt, takenAt, outdated} = source
  const name = contentLabel(source.name)
  if (!name || typeof alt !== 'string' || !alt.trim() || [...alt].length > contentLimits.description) return
  if (typeof takenAt !== 'string' || !time.test(takenAt) || typeof outdated !== 'boolean') return
  const taken = new Date(takenAt)
  if (!(taken.getTime() >= 0)) return
  const information = {name, alt: alt.replace(broken, ' '), takenAt: taken.toISOString(), outdated}
  if (source.kind === 'table') {
    const table = contentTable(source.table)
    return table && {kind: 'table', ...information, table}
  }
  if (source.kind === 'picture') {
    const picture = contentPicture(source.picture)
    return picture && {kind: 'picture', ...information, picture}
  }
}

/**
 * UNAVAILABLE: it does not exist or this member may not read it; nobody says which. NOT_CURRENT: only older values, which
 * this member does not get. TOO_LARGE: beyond the limits. MISSING: the application is not offered now. FAILED: anything
 * else, also an answer that breaks the contract.
 */
export type ContentProblem = 'UNAVAILABLE' | 'NOT_CURRENT' | 'TOO_LARGE' | 'MISSING' | 'FAILED'
export class ContentError extends Error {
  readonly problem: ContentProblem
  constructor(problem: ContentProblem) { super(problem); this.name = 'ContentError'; this.problem = problem }
}
const problems: Record<string, ContentProblem> = {
  CONTENT_UNAVAILABLE: 'UNAVAILABLE', NOT_CURRENT: 'NOT_CURRENT', CONTENT_TOO_LARGE: 'TOO_LARGE', PROVIDER_UNAVAILABLE: 'MISSING',
}

export interface ContentProvider { pluginId: string; name: string }
/** The part of the mount context's `services` that reading needs. */
export interface ContentServices {
  providers(interfaceId: string, major: number): Promise<readonly {pluginId: string; name: string}[]>
  request(pluginId: string, interfaceId: string, major: number, path: string, options: RequestInit & {maxBytes: number}): Promise<Response>
}

/** Reads content for one mounted host. At most 4 requests run at a time, and each ends after 5 seconds. */
export function contentReader(services: ContentServices, ended: AbortSignal) {
  let free: number = contentLimits.requests
  const waiting: (() => void)[] = []
  return {
    async providers(): Promise<ContentProvider[]> {
      const found = await services.providers(contentInterface, contentMajor)
      return found.map(({pluginId, name}) => ({pluginId, name: contentLabel(name) ?? pluginId}))
    },
    async read(pluginId: string, reference: string): Promise<Content> {
      if (!contentReference(reference)) throw new ContentError('UNAVAILABLE')
      if (free) free--
      else await new Promise<void>(resolve => waiting.push(resolve))
      try {
        ended.throwIfAborted()
        const response = await services.request(pluginId, contentInterface, contentMajor, '/read', {
          method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({reference}),
          maxBytes: ANSWER_BYTES, signal: AbortSignal.any([ended, AbortSignal.timeout(contentLimits.milliseconds)]),
        })
        const answer: unknown = await response.json()
        if (!response.ok) throw answer
        const content = checkContent(answer)
        if (!content) throw new ContentError('FAILED')
        return content
      } catch (error) {
        if (ended.aborted || error instanceof ContentError) throw error
        const code = String(object(error)?.code)
        throw new ContentError(Object.hasOwn(problems, code) ? problems[code] : 'FAILED')
      } finally {
        const next = waiting.shift()
        if (next) next()
        else free++
      }
    },
  }
}
