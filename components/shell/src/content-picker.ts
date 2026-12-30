import {request} from '../../sdk-typescript/src/index'
import {contentLabel, contentReference} from '../../sdk-typescript/src/content'
export {contentInterface, contentMajor, contentReference as validReference} from '../../sdk-typescript/src/content'

/** Choosing content of another application (contracts/content-picker-v1.md). */

export interface ContentChoice { reference: string; name: string; live: boolean }
export interface ServiceProvider { pluginId: string; name: string; version: string }

/** The current providers of an interface for this member. The Gateway checks the consumer and the member's rights. */
export async function serviceProviders(organization: string, consumer: string, interfaceId: string, major: number,
    signal: AbortSignal): Promise<ServiceProvider[]> {
  const query = new URLSearchParams({consumer, interface: interfaceId, major: String(major)})
  const {providers} = await request<{providers: ServiceProvider[]}>('/api/v1/services/providers?' + query,
    {signal, headers: {'X-FP-Organization': organization}})
  return providers
}

/** The provider's module is not trusted to keep the contract. Undefined for anything that is no choice. */
export function readChoice(value: unknown): ContentChoice | undefined {
  try {
    if (!value || typeof value !== 'object' || Object.keys(value).sort().join() !== 'live,name,reference') return
    const {reference: chosen, name, live} = value as Record<string, unknown>
    if (!contentReference(chosen) || !contentLabel(name) || typeof live !== 'boolean') return
    return Object.freeze({reference: chosen, name: name as string, live})
  } catch { /* a getter that throws */ }
}
