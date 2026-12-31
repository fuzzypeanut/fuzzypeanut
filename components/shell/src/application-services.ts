// Requests of a mounted module to other applications (contracts/services/v1.md, "In the member's browser"). The module
// names a plugin and an interface. The address, the organization and the limits come from here.
import type {ApplicationServices} from '../../sdk-typescript/src/index.ts'
import {ApiError, isCanonicalApiPath, OUTCOME_UNKNOWN, request as platformRequest} from '../../sdk-typescript/src/transport.ts'

export const answerLimit = 4 * 1024 * 1024
/** How old the member's list of providers may be, counted from the moment it was asked for. */
const listAge = 5000

interface Offer {
  pluginId: string
  name: string
  version: string
  path: string
  operations: {method: string; path: string}[]
}

/** Whether METHOD and PATH are one of the offered operations. A parameter stands for exactly one segment. */
export function offered(offer: Offer, method: string, path: string): boolean {
  const segments = path.split('/')
  return offer.operations.some(operation => {
    const template = operation.path.split('/')
    return operation.method === method && template.length === segments.length &&
      template.every((part, index) => /^\{[^{}]+\}$/.test(part) ? segments[index] !== '' : part === segments[index])
  })
}

/** The answer with a body that fails once it is longer than LIMIT, also while it arrives. FAILED makes the error. */
export function limited(response: Response, limit: number, failed: (failure: unknown) => unknown = failure => failure): Response {
  const tooLarge = () => new TypeError('The answer is too large')
  if (Number(response.headers.get('Content-Length')) > limit) {
    void response.body?.cancel().catch(() => {})
    throw tooLarge()
  }
  if (!response.body) return response
  const reader = response.body.getReader()
  let length = 0
  const counted = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const {done, value} = await reader.read()
        if (done) return controller.close()
        length += value.byteLength
        if (length > limit) throw tooLarge()
        controller.enqueue(value)
      } catch (failure) {
        void reader.cancel().catch(() => {})
        controller.error(failed(failure))
      }
    },
    cancel: reason => reader.cancel(reason)
  }, {highWaterMark: 0})
  return new Response(counted, {status: response.status, statusText: response.statusText, headers: response.headers})
}

export function applicationServices({organization, consumer, signal}:
    {organization: string; consumer: string; signal: AbortSignal}): Readonly<ApplicationServices> {
  const lists = new Map<string, {asked: number; offers: Offer[]}>()

  async function read(interfaceId: string, major: number, wanted: AbortSignal): Promise<Offer[]> {
    if (typeof interfaceId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(interfaceId) || !Number.isInteger(major) || major < 1 || major > 9999) {
      throw new TypeError('Expected an interface and a major version')
    }
    wanted.throwIfAborted()
    const asked = performance.now()
    const query = new URLSearchParams({consumer, interface: interfaceId, major: String(major)})
    const {providers} = await platformRequest<{providers: Offer[]}>(`/api/v1/services/providers?${query}`,
      {headers: {'X-FP-Organization': organization}, signal: wanted})
    lists.set(`${interfaceId}/${major}`, {asked, offers: providers})
    return providers
  }

  return Object.freeze({
    async providers(interfaceId: string, major: number) {
      return (await read(interfaceId, major, signal)).map(({pluginId, name, version}) => ({pluginId, name, version}))
    },
    async request(pluginId: string, interfaceId: string, major: number, path: string, options: RequestInit & {maxBytes?: number} = {}) {
      const {method: named = 'GET', body, headers: given, signal: own, maxBytes} = options
      const ending = own ? AbortSignal.any([own, signal]) : signal
      ending.throwIfAborted()
      const headers = new Headers(given)
      const method = String(named).toUpperCase()
      // As a URL it must stay as it is written, so that the address that is checked is the address that is asked.
      const url = typeof path === 'string' && path.startsWith('/') ? new URL('https://platform.invalid/api' + path) : undefined
      if (!url || url.pathname + url.search !== '/api' + path) throw new TypeError('Expected a canonical operation path')
      const known = lists.get(`${interfaceId}/${major}`)
      const offers = known && performance.now() - known.asked < listAge ? known.offers : await read(interfaceId, major, ending)
      const offer = offers.find(item => item.pluginId === pluginId)
      if (!offer) throw new ApiError(0, 'PROVIDER_UNAVAILABLE')
      const address = offer.path + path
      // The offered route can be the plugin's own root.
      if (!(offer.path + '/').startsWith(`/api/v1/plugins/${offer.pluginId}/`) || !isCanonicalApiPath(address)) {
        throw new TypeError('Expected a canonical operation path')
      }
      if (!offered(offer, method, path.split('?')[0])) throw new ApiError(0, 'OPERATION_UNKNOWN')
      headers.set('X-FP-Organization', organization)
      const limit = typeof maxBytes === 'number' && maxBytes > 0 && maxBytes < answerLimit ? maxBytes : answerLimit
      // The provider may have made the change, also when only a part of its answer arrived.
      const failed = (failure: unknown) => method === 'GET' || ending.aborted ? failure : new ApiError(0, OUTCOME_UNKNOWN)
      try {
        return limited(await fetch(address, {method, body, headers, signal: ending, credentials: 'same-origin', redirect: 'error', cache: 'no-store'}), limit, failed)
      } catch (failure) { throw failed(failure) }
    }
  })
}
