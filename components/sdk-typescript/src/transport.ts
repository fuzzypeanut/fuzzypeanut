import type {Conflict} from './plugin-settings.js'

type DeletionReview = Omit<Extract<Conflict, {code:'DELETION_CONFIRMATION_REQUIRED'}>, 'code'>

/** Same-origin browser transport shared by the facades and the generated operations. */
export class ApiError extends Error {
  readonly status: number
  readonly code?: string
  readonly requestId?: string

  readonly limitConfirmation?: {confirmation: string; organizations: string[]}
  readonly limitRange?: {min:number|null; max:number|null}
  readonly deletionConfirmation?: DeletionReview
  /** Seconds to wait before the next request, from the `Retry-After` header. */
  readonly retryAfter?: number

  constructor(status: number, code?: string, requestId?: string, confirmation?: ApiError['limitConfirmation'],
              range?: ApiError['limitRange'], deletion?: DeletionReview, retryAfter?: number) {
    super(code ?? `HTTP ${status}`)
    this.status = status
    this.code = code
    this.requestId = requestId
    this.limitConfirmation = confirmation
    this.limitRange = range
    this.deletionConfirmation = deletion
    this.retryAfter = retryAfter
  }
}

export function isCanonicalApiPath(path: string): boolean {
  const rawPath = path.split('?')[0]
  return rawPath.startsWith('/api/v1/') && !path.includes('\\') && !path.includes('#') &&
    ![...path].some(character => character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127) &&
    !rawPath.includes('%') && rawPath.slice(1).split('/').every(part => part && part !== '.' && part !== '..')
}

export async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  if (!isCanonicalApiPath(path)) throw new TypeError('Expected a same-origin API path')
  const headers = new Headers(options.headers)
  headers.set('Accept', 'application/json')
  if (options.body) headers.set('Content-Type', 'application/json')
  const method = options.method?.toUpperCase() ?? 'GET'
  const mutation = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)
  let response: Response
  try {
    response = await fetch(path, {...options, headers, credentials: 'same-origin', redirect: 'error', cache: 'no-store'})
  } catch (error) {
    if (mutation && !options.signal?.aborted) throw new ApiError(0, 'OPERATION_OUTCOME_UNKNOWN')
    throw error
  }
  if (!response.ok) {
    let error: unknown
    try { error = await response.json() }
    catch { error = null }
    const fields = error && typeof error === 'object' ? error as Record<string, unknown> : {}
    const code = typeof fields.code === 'string' ? fields.code : undefined
    const {confirmation, organizations, min, max} = fields
    const bound = (value:unknown):value is number|null=>value === null || typeof value === 'number' && Number.isFinite(value)
    const range = response.status === 409 && code === 'LIMIT_CONFLICT' && bound(min) && bound(max) &&
      (min === null || max === null || min <= max) ? {min,max} : undefined
    const orgs = Array.isArray(organizations) && organizations.length &&
      organizations.every(org=>typeof org === 'string' && org) && new Set(organizations).size === organizations.length
      ? organizations as string[] : undefined
    const token = response.status === 409 && typeof confirmation === 'string' && confirmation.length ? confirmation : undefined
    const review = code === 'LIMIT_CONFIRMATION_REQUIRED' && token && orgs
      ? {confirmation:token, organizations:orgs} : undefined
    const {members,items,graceDays} = fields
    const wait = response.headers.get('Retry-After')
    const seconds = wait && /^\d{1,5}$/.test(wait) ? Number(wait) : undefined
    const count = (n:unknown):n is number=>typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
    const deletion = code === 'DELETION_CONFIRMATION_REQUIRED' && token && count(members) && count(items) &&
      count(graceDays) && graceDays > 0 && (organizations === undefined || orgs) && Object.keys(fields).length === (orgs ? 6 : 5)
      ? {confirmation:token, members, items, graceDays, ...(orgs ? {organizations:orgs} : {})} : undefined
    throw new ApiError(response.status, code ?? (mutation && response.status >= 500 ? 'OPERATION_OUTCOME_UNKNOWN' : undefined),
                       typeof fields.requestId === 'string' ? fields.requestId : undefined, review, range, deletion, seconds)
  }
  try {
    return await response.json() as T
  } catch (error) {
    if (mutation && !options.signal?.aborted) throw new ApiError(response.status, 'OPERATION_OUTCOME_UNKNOWN')
    throw error
  }
}

export const OUTCOME_UNKNOWN = 'OPERATION_OUTCOME_UNKNOWN'
/** Inclusive bounds of a list page limit. */
export const PAGE_LIMIT = [1, 100] as const

export interface OperationOptions {
  signal?: AbortSignal
  /** Additional headers, such as the organization of a plugin route. */
  headers?: Record<string, string>
}

/** Send one generated operation. Absent optional headers are omitted. */
export function operation<T>(path: string, init: {method: string; headers?: Record<string, string | undefined>; body?: string},
  options: OperationOptions = {}): Promise<T> {
  const headers: Record<string, string> = {...options.headers}
  for (const [name, value] of Object.entries(init.headers ?? {})) if (value !== undefined) headers[name] = value
  return request<T>(path, {method: init.method, headers, body: init.body, signal: options.signal})
}

/** Operations whose contract requires an Idempotency-Key cannot be sent without one. */
export function idempotencyKey(key: unknown): string {
  if (typeof key !== 'string' || !key) throw new TypeError('This operation requires a non-empty Idempotency-Key')
  return key
}

export function integerParameter(value: unknown, minimum?: number, maximum?: number): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || (minimum !== undefined && value < minimum) ||
      (maximum !== undefined && value > maximum)) throw new TypeError('Expected an integer within the contract bounds')
  return value
}

/** Validate an optional list page limit; absence lets the provider apply its default. */
export function pageLimit(limit: unknown): number | undefined {
  return integerParameter(limit, PAGE_LIMIT[0], PAGE_LIMIT[1])
}

export function pathSegment(value: string): string {
  if (typeof value !== 'string' || !value) throw new TypeError('Expected a path segment')
  return encodeURIComponent(value)
}

export function queryString(parameters: Record<string, string | number | undefined>): string {
  const present = Object.entries(parameters).filter(([, value]) => value !== undefined)
  return present.length ? '?' + new URLSearchParams(present.map(([key, value]) => [key, String(value)])) : ''
}

/** A discovered application or capability route: a canonical API path without query or trailing slash. */
export function routePath(path: string): string {
  if (typeof path !== 'string' || path.includes('?') || path.endsWith('/') || !isCanonicalApiPath(path)) {
    throw new TypeError('Expected a canonical route path')
  }
  return path
}

/** The address of a capability's current provider, which the platform resolves on every request. */
export function capabilityPath(capability: string, major: number, suffix = ''): string {
  if (typeof capability !== 'string' || !/^[a-z0-9]+(?:[.-][a-z0-9]+)+$/.test(capability) || capability.length > 128 ||
      !Number.isInteger(major) || major < 1 || major > 4294967295 || (suffix && !suffix.startsWith('/'))) {
    throw new TypeError('Expected a capability ID, a major version and an absolute suffix')
  }
  const path = `/api/v1/capabilities/${capability}/v${major}${suffix}`
  if (!isCanonicalApiPath(path)) throw new TypeError('Expected a canonical capability path')
  return path
}

/** Only a discovered plugin settings collection can be the base of settings v1 requests. */
export function applicationSettingsPath(path: string): string {
  if (!/^\/api\/v1\/plugins\/[a-z0-9.-]+(?:\/[A-Za-z0-9._~-]+)*\/settings$/.test(routePath(path))) {
    throw new TypeError('Expected an application settings path')
  }
  return path
}

export interface Page<T> { items: T[]; nextCursor?: string | null }

/** Iterate every item, passing each opaque nextCursor back unchanged until it is absent or null. */
export async function* pages<T>(fetch: (cursor?: string) => Promise<Page<T>>): AsyncGenerator<T> {
  let cursor: string | undefined
  while (true) {
    const page = await fetch(cursor)
    if (!page || !Array.isArray(page.items)) throw new TypeError('Invalid page')
    yield* page.items
    const next: unknown = page.nextCursor
    if (next === undefined || next === null) return
    if (typeof next !== 'string' || !next) throw new TypeError('A page cursor must be a non-empty string')
    cursor = next
  }
}
