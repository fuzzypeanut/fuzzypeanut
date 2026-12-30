/**
 * Calls between applications for the backend of a plugin, contracts/services/v1.md. A browser module uses
 * `context.services` instead.
 *
 * This file imports nothing and needs only `fetch` and Web Crypto, so a backend without the package can keep a copy of
 * it, and for that it passes the strict options of tsc too. The workload's key stays with the application: `sign` gets
 * the bytes and returns the Ed25519 signature. The SDK repeats nothing.
 */

export const TOKEN_HEADER = 'X-FP-Service-Call'
export const MAX_BODY = 4 * 1024 * 1024
const MAX_ANSWER = MAX_BODY
/** How long a verification or a state answer may be relied on, counted from the moment the question was sent. */
const VALID_MS = 4000
// A little more than the platform's own limits, so that its answer arrives and not a timeout here.
const GRANT_MS = 22_000, MEMBER_MS = 7000, QUESTION_MS = 4000
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']
const JSON_TYPE = 'application/json'
/** What Bun and Node call a connection that never opened. Any other failure can have come after the request was sent. */
const NOT_SENT = ['ConnectionRefused', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']

export type ErrorKind = 'retry' | 'unavailable' | 'refused' | 'unknown'

/**
 * An answer of the platform instead of the provider's. `kind` decides what the caller may do next:
 * - `retry`: the provider did not get the request. Try again later, and wait longer each time: see `retryPause`.
 * - `unavailable`: the provider cannot take calls now and did not get the request.
 * - `refused`: a decision. Repeating the same request does not help.
 * - `unknown`: the provider may have acted. Repeat only what the interface allows, with the same operation ID.
 */
export class ServiceError extends Error {
  readonly kind: ErrorKind
  readonly code: string
  /** Seconds. */
  readonly retryAfter?: number | undefined

  constructor(kind: ErrorKind, code: string, retryAfter?: number) {
    super(code)
    this.name = 'ServiceError'
    this.kind = kind
    this.code = code
    this.retryAfter = retryAfter
  }
}

export interface Provider { pluginId: string; name: string; version: string }

export interface Grant { grantId: string; revision: number; destinationId: string; direction: 'call' | 'return' }

/** Who calls, as Authorization answered. It has a member or a grant, never both. */
export interface ServiceCall {
  readonly callId: string
  readonly depth: number
  readonly organizationId: string
  readonly callerPluginId: string
  readonly interface: string
  readonly major: number
  readonly memberId?: string
  readonly grant?: Readonly<Grant>
  /** False once a lasting effect needs `grantStates` first. */
  readonly current: boolean
}

/** What a grant is for. Compare it with your own record. */
export interface GrantTarget {
  revision: number
  consumer: string
  provider: string
  interface: string
  major: number
  destinationId: string
  directions: ('call' | 'return')[]
}

export interface GrantState {
  grantId: string
  state: 'requested' | 'valid' | 'paused' | 'withdrawn' | 'unknown'
  reason?: string
  /** Absent for an unknown grant. */
  target?: GrantTarget
}

export interface GrantStates {
  readonly applicationActive: boolean
  readonly grants: readonly GrantState[]
  readonly current: boolean
  /** Whether this application may act for the grant at this moment. */
  allows(grantId: string): boolean
}

/** An answer of the provider, with whatever status it chose. */
export interface Answer {
  status: number
  body: Uint8Array
  contentType?: string | undefined
  contentRange?: string | undefined
  retryAfter?: string | undefined
}

export interface CallRequest {
  method: string
  /** The path below the offered route, with its query. */
  operation: string
  body?: Uint8Array
  contentType?: string
  /** `application/json` by default. */
  accept?: string
  idempotencyKey?: string
}

/** What the client needs of `fetch`. */
export type Transport = (url: string, init: RequestInit) => Promise<Response>

export interface ServicesOptions {
  workloadIdentity: string
  authorizationOrigin: string
  /** `services.origin` of application.json. Without it every call ends with `unavailable`. */
  servicesOrigin?: string | undefined
  sign: (message: Uint8Array) => Uint8Array | Promise<Uint8Array>
  /**
   * `fetch` that trusts the platform's certificate authority and nothing else, and uses no proxy. In Bun
   * `(url, init) => fetch(url, {...init, proxy: false, tls: {ca}} as RequestInit)`. Without `proxy: false`,
   * and also with an empty value or null, it takes a proxy from HTTPS_PROXY. Removing the proxy variables from
   * process.env at the start works too. Test both in the runtime that you ship.
   */
  fetch: Transport
}

/** Seconds to wait after the given number of failures in a row, from about 1 second to 5 minutes. */
export function retryPause(attempt: number, error?: ServiceError): number {
  const pause = Math.min(300, 2 ** Math.min(Math.max(attempt, 1) - 1, 9)) * (0.75 + Math.random() / 2)
  return Math.max(pause, error?.retryAfter ?? 0)
}

/** The text that a proof covers, as in contracts/fixtures/service-call-vectors.json. */
export async function commandDigest(method: string, target: string, bodyDigest: string, delegation?: string,
  parent?: string): Promise<string> {
  const member = delegation === undefined ? '' : await contentDigest(utf8(delegation))
  return contentDigest(utf8(['fp.service-call.v1', method, target, bodyDigest, member, parent ?? ''].join('\n')))
}

export async function contentDigest(data: Uint8Array): Promise<string> {
  return encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(data))))
}

interface Reply { status: number; headers: Headers; body: Uint8Array }

export class Services {
  #options: ServicesOptions
  #authorization: string
  #services: string | undefined
  #parent: string | undefined

  constructor(options: ServicesOptions, parent?: ServiceCall) {
    this.#options = options
    this.#authorization = origin(options.authorizationOrigin)
    this.#services = options.servicesOrigin === undefined ? undefined : origin(options.servicesOrigin)
    this.#parent = parent?.callId
  }

  /** From the parsed application.json, whose `services` entry is optional. */
  static fromApplication(application: {workloadIdentity: string; authorizationOrigin: string; services?: {origin: string}},
    sign: ServicesOptions['sign'], fetch: Transport): Services {
    return new Services({workloadIdentity: application.workloadIdentity, authorizationOrigin: application.authorizationOrigin,
      servicesOrigin: application.services?.origin, sign, fetch})
  }

  /** The client for everything that is done while `call` is handled. Its calls name that one as their parent. */
  handling(call: ServiceCall): Services { return new Services(this.#options, call) }

  // For the application that calls

  /** The providers of an interface that this application's manifest consumes. */
  async providers(interfaceId: string, major: number): Promise<Provider[]> {
    const value = await this.#question('providers', {interface: identifier(interfaceId), major: majorVersion(major)})
    return answered(() => list(value.providers).map(item =>
      ({pluginId: text(item.pluginId), name: text(item.name), version: text(item.version)})))
  }

  /** The state of up to 100 grants. A failure says nothing about any grant. */
  async grantStates(grantIds: readonly string[]): Promise<GrantStates> {
    const ids = grantIds.map(uuid)
    if (ids.length > 100 || new Set(ids).size !== ids.length) throw new TypeError('Expected at most 100 different grants')
    const until = performance.now() + VALID_MS
    const value = await this.#question('grants/state', {grantIds: ids})
    return answered((): GrantStates => {
      const grants = list(value.grants).map(grantState), applicationActive = value.applicationActive
      if (typeof applicationActive !== 'boolean' || grants.length !== ids.length ||
          grants.some((item, index) => item.grantId !== ids[index])) throw new TypeError()
      return {applicationActive, grants, get current() { return performance.now() < until },
        allows(grantId) { return this.current && applicationActive && grants.some(item => item.grantId === grantId && item.state === 'valid') }}
    })
  }

  /** A call without a member. The provider uses the same function for the interface's return operations. */
  async call(grantId: string, request: CallRequest): Promise<Answer> {
    return this.#call(`/internal/v1/services/grants/${uuid(grantId)}`, request, GRANT_MS)
  }

  /** A call for the member whose request is being handled. `delegation` is the proof that came with it. */
  async callForMember(delegation: string, providerId: string, interfaceId: string, major: number, request: CallRequest): Promise<Answer> {
    if (typeof delegation !== 'string' || !delegation) throw new TypeError("Expected the member's delegation")
    return this.#call(`/internal/v1/services/member/${identifier(providerId)}/${identifier(interfaceId)}/v${majorVersion(major)}`,
      request, MEMBER_MS, delegation)
  }

  // For the application that is called

  /**
   * Ask who calls, before anything is read or written. `token` is the X-FP-Service-Call header, `operation` the path
   * below the offered route with its query, `body` the bytes that arrived and `authorization` the Authorization header.
   * `refused` means no. `retry` means that nothing was decided: answer 503. For a member, check the delegation as in
   * every other request as well.
   */
  async verify(token: string | null | undefined, method: string, operation: string, body: Uint8Array,
    authorization?: string | null): Promise<ServiceCall> {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token) || !METHODS.includes(method)) throw denied()
    const data = utf8(JSON.stringify({token, method, operation, contentDigest: await contentDigest(body)}))
    const proof = await this.#proof('authorization:service-check', await contentDigest(data))
    const until = performance.now() + VALID_MS
    let reply: Reply
    try {
      reply = await this.#exchange(this.#authorization + '/api/v1/authorization/service-calls/verify', 'POST',
        {Authorization: 'Bearer ' + proof, 'Content-Type': JSON_TYPE, Accept: JSON_TYPE}, data, QUESTION_MS)
    } catch { throw unanswered() }
    if (reply.status === 400 || reply.status === 403) throw denied()
    const call = answered(() => {
      if (reply.status !== 200) throw new TypeError()
      return serviceCall(parsed(reply.body), until)
    })
    // A member's call has that member's delegation, and a call by grant has none.
    if ((authorization === null || authorization === undefined ? undefined : subject(authorization)) !== call.memberId) throw denied()
    return call
  }

  // Transport

  async #call(prefix: string, request: CallRequest, limit: number, delegation?: string): Promise<Answer> {
    const {method, operation, contentType, accept = JSON_TYPE, idempotencyKey} = request
    // A copy, so that the bytes that are sent are the bytes that were signed.
    const body = new Uint8Array(request.body ?? [])
    if (!METHODS.includes(method) || body.length > MAX_BODY || method === 'GET' && body.length) {
      throw new TypeError('Expected an allowed method and a body of at most 4 MiB, without one for GET')
    }
    const headers: Record<string, string> = {Accept: header(accept)}
    if (contentType !== undefined) headers['Content-Type'] = header(contentType)
    if (idempotencyKey !== undefined) headers['Idempotency-Key'] = header(idempotencyKey)
    const reply = await this.#send(method, prefix + operationPath(operation), headers, body, limit, delegation)
    if (reply.headers.get('X-FP-Service-Result') !== 'provider') throw failure(reply.body)
    const optional = (name: string) => reply.headers.get(name) ?? undefined
    return {status: reply.status, body: reply.body, contentType: optional('Content-Type'), contentRange: optional('Content-Range'),
      retryAfter: optional('Retry-After')}
  }

  async #question(path: string, value: object): Promise<Fields> {
    try {
      const reply = await this.#send('POST', '/internal/v1/services/' + path, {Accept: JSON_TYPE, 'Content-Type': JSON_TYPE},
        utf8(JSON.stringify(value)), QUESTION_MS)
      if (reply.status !== 200) throw failure(reply.body)
      return answered(() => parsed(reply.body))
    } catch (error) {
      // A question changes nothing.
      throw error instanceof ServiceError && error.kind === 'unknown' ? unanswered() : error
    }
  }

  async #send(method: string, target: string, headers: Record<string, string>, body: Uint8Array<ArrayBuffer>, limit: number,
    delegation?: string): Promise<Reply> {
    if (this.#services === undefined) throw new ServiceError('unavailable', 'PROVIDER_UNAVAILABLE')
    const digest = await contentDigest(body)
    headers['X-FP-Content-Digest'] = digest
    if (delegation !== undefined) headers['X-FP-Delegation'] = delegation
    if (this.#parent !== undefined) headers['X-FP-Parent-Call'] = this.#parent
    headers.Authorization = 'Bearer ' + await this.#proof('authorization:service-call',
      await commandDigest(method, target, digest, delegation, this.#parent))
    try {
      return await this.#exchange(this.#services + target, method, headers, body, limit)
    } catch (error) {
      const {code, cause} = (error ?? {}) as {code?: unknown; cause?: {code?: unknown}}
      throw NOT_SENT.includes(String(code ?? cause?.code)) ? unanswered() : new ServiceError('unknown', 'OUTCOME_UNKNOWN')
    }
  }

  async #proof(scope: string, digest: string): Promise<string> {
    const now = Math.floor(Date.now() / 1000), identity = this.#options.workloadIdentity
    const part = (value: object) => encode(utf8(JSON.stringify(value)))
    const message = part({alg: 'EdDSA', typ: 'JWT'}) + '.' + part({iss: identity, sub: identity, aud: 'fp.authorization', scope,
      iat: now, nbf: now, exp: now + 5, jti: crypto.randomUUID(), command_digest: digest})
    return message + '.' + encode(await this.#options.sign(utf8(message)))
  }

  /** One request, with one limit for all of it. */
  async #exchange(url: string, method: string, headers: Record<string, string>, body: Uint8Array<ArrayBuffer>, limit: number): Promise<Reply> {
    // `keepalive: false` makes Bun open a connection for this request, so none that has just ended can lose it.
    const response = await this.#options.fetch(url, {method, headers, body: body.length ? body : null, redirect: 'error',
      keepalive: false, signal: AbortSignal.timeout(limit)})
    const parts: Uint8Array[] = []
    let length = 0
    const reader = response.body?.getReader()
    while (reader) {
      const {done, value} = await reader.read()
      if (done) break
      length += value.length
      if (length > MAX_ANSWER) {
        await reader.cancel().catch(() => {})
        throw new TypeError('The answer is too large')
      }
      parts.push(value)
    }
    const data = new Uint8Array(length)
    let offset = 0
    for (const part of parts) {
      data.set(part, offset)
      offset += part.length
    }
    return {status: response.status, headers: response.headers, body: data}
  }
}

type Fields = Record<string, unknown>

const unanswered = () => new ServiceError('retry', 'PLATFORM_UNAVAILABLE')
const denied = () => new ServiceError('refused', 'CALL_DENIED')

/** An answer of the platform in another form than the contract's decides nothing. */
function answered<T>(read: () => T): T {
  try { return read() } catch { throw unanswered() }
}

/** An answer that is not clearly the platform's own says nothing about what happened. */
function failure(body: Uint8Array): ServiceError {
  try {
    const {class: kind, code, retryAfterSeconds: after} = parsed(body)
    if (['retry', 'unavailable', 'refused', 'unknown'].includes(kind as string) && typeof code === 'string' && /^[A-Z][A-Z_]{0,63}$/.test(code) &&
        (after === undefined || typeof after === 'number' && Number.isInteger(after) && after >= 1 && after <= 3600)) {
      return new ServiceError(kind as ErrorKind, code, after)
    }
  } catch { /* below */ }
  return new ServiceError('unknown', 'OUTCOME_UNKNOWN')
}

function serviceCall(value: Fields, until: number): ServiceCall {
  const {memberId, depth} = value
  const given = value.grant === undefined || value.grant === null ? undefined : fields(value.grant)
  const member = memberId === undefined || memberId === null ? undefined : uuid(memberId)
  if ((member === undefined) === (given === undefined) || typeof depth !== 'number' || ![1, 2, 3].includes(depth)) throw new TypeError()
  const grant = given && Object.freeze({grantId: uuid(given.grantId), revision: revision(given.revision),
    destinationId: identifier(given.destinationId), direction: direction(given.direction)})
  return {callId: uuid(value.callId), depth, organizationId: identifier(value.organizationId),
    callerPluginId: identifier(value.callerPluginId), interface: identifier(value.interface), major: majorVersion(value.major),
    ...(member && {memberId: member}), ...(grant && {grant}), get current() { return performance.now() < until }}
}

function grantState(value: Fields): GrantState {
  const state = value.state as GrantState['state']
  if (!['requested', 'valid', 'paused', 'withdrawn', 'unknown'].includes(state)) throw new TypeError()
  const shown: GrantState = {grantId: uuid(value.grantId), state}
  if (value.reason !== undefined && value.reason !== null) shown.reason = text(value.reason)
  if (state === 'unknown') return shown
  const directions = Array.isArray(value.directions) ? value.directions.map(direction) : []
  if (!['call', 'call,return'].includes(directions.join())) throw new TypeError()
  shown.target = {revision: revision(value.revision), consumer: identifier(value.consumer), provider: identifier(value.provider),
    interface: identifier(value.interface), major: majorVersion(value.major), destinationId: identifier(value.destinationId), directions}
  return shown
}

/** The unverified subject of a delegation, only to compare it with the verified member. */
function subject(authorization: string): string {
  try {
    const claims = authorization.replace(/^Bearer /, '').split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/')
    return uuid((JSON.parse(atob(claims)) as Fields).sub)
  } catch { throw denied() }
}

function parsed(body: Uint8Array): Fields {
  return fields(JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(body)))
}

function fields(value: unknown): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError()
  return value as Fields
}

function list(value: unknown): Fields[] {
  if (!Array.isArray(value)) throw new TypeError()
  return value.map(fields)
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError()
  return value
}

function uuid(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) throw new TypeError('Expected a UUID')
  return value.toLowerCase()
}

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(value) || value === '.' || value === '..') {
    throw new TypeError('Expected an identifier')
  }
  return value
}

function majorVersion(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 9999) throw new TypeError('Expected a major version')
  return value
}

function revision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new TypeError()
  return value
}

function direction(value: unknown): 'call' | 'return' {
  if (value !== 'call' && value !== 'return') throw new TypeError()
  return value
}

function header(value: string): string {
  if (typeof value !== 'string' || !/^[!-~](?:[ -~]*[!-~])?$/.test(value)) throw new TypeError('A header has printable ASCII characters only')
  return value
}

function origin(value: string): string {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new TypeError('Expected an HTTPS origin')
  }
  return url.origin
}

/** The path that is signed must be the one that arrives, so nothing that `fetch` would write in another form. */
function operationPath(value: string): string {
  const url = typeof value === 'string' && value.startsWith('/') ? new URL('https://platform.invalid/api' + value) : undefined
  if (!url || url.pathname + url.search !== '/api' + value || /%|\/\/|\/$/.test(url.pathname)) throw new TypeError('Expected a canonical operation path')
  return value
}

function utf8(value: string): Uint8Array<ArrayBuffer> { return new Uint8Array(new TextEncoder().encode(value)) }

function encode(value: Uint8Array): string {
  let binary = ''
  for (const byte of value) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
