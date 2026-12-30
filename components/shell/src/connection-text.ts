// What the page "Connections between applications" says about the states and codes of contracts/services/v1.md.
import type {ServiceGrant} from '../../sdk-typescript/src/index.ts'

const paused: Record<string, string> = {
  CONSUMER_INACTIVE: 'the application that uses the connection is disabled or not running',
  PROVIDER_INACTIVE: 'the application that provides the service is disabled or not running',
  INTERFACE_UNAVAILABLE: 'a running release does not support this service in this version',
  PROVIDER_NOT_SELECTED: 'another provider is selected',
  SET_ASIDE: 'one of the two applications was uninstalled or installed again',
}

export function stateText(grant: Pick<ServiceGrant, 'state' | 'reason'>): string {
  if (grant.state === 'requested') return 'Waiting for confirmation. It allows nothing yet.'
  if (grant.state === 'valid') return 'Active'
  if (grant.state === 'withdrawn') return 'Withdrawn'
  const reason = paused[grant.reason ?? '']
  return reason ? `Paused: ${reason}.` : 'Paused'
}

/** Who may do what, in full sentences. */
export function directionTexts(grant: Pick<ServiceGrant, 'directions'>, consumer: string, provider: string): string[] {
  const texts = [`${consumer} may send data to ${provider} and read its answers.`]
  if (grant.directions.includes('return')) texts.push(`${provider} may also ask ${consumer} for data and send data to it.`)
  return texts
}

/** What ends with a withdrawal. A request has not allowed anything yet. */
export function withdrawalText(grant: Pick<ServiceGrant, 'state' | 'directions'>, consumer: string, provider: string): string {
  if (grant.state === 'requested') return `${consumer} gets no access to ${provider}. To ask again, somebody has to set up the connection again in ${consumer}.`
  const ends = grant.directions.includes('return') ? `${consumer} and ${provider} can then no longer reach each other` : `${consumer} can then no longer reach ${provider}`
  return `${ends} for this destination. A running transfer ends within 5 seconds, and whatever depends on the connection stops working. ` +
    `Data that has already arrived stays where it is. Other connections and the people who use the applications are not affected.`
}

const refusals: Record<string, string> = {
  REVISION_CONFLICT: 'This connection changed meanwhile. Review its current state and try again.',
  DESTINATION_UNAVAILABLE: 'The destination does not accept other applications now. Nothing was confirmed.',
  CONSUMER_INACTIVE: 'The application that asks for the connection is disabled or not running. Enable it, then confirm.',
  PROVIDER_INACTIVE: 'The application that provides the service is disabled or not running. Enable it, then confirm.',
  INTERFACE_UNAVAILABLE: 'The running releases of the two applications do not support this connection. Update them, then confirm.',
  PROVIDER_NOT_SELECTED: 'Another provider is selected for this service. Select this one first, then confirm.',
  GRANT_WITHDRAWN: 'This connection was withdrawn or its request ended. Set it up again in the application that asked for it.',
}

/** Why a change was refused. CONFIRMING tells the two operations apart, because only a confirmation reads the destination. */
export function refusalText(status: number, code: string | undefined, confirming: boolean): string {
  if (status === 403) return confirming
    ? 'You cannot confirm this connection. You need the permission to manage connections and your own access to the destination in the providing application.'
    : 'You do not have permission to manage connections between applications.'
  if (status === 404) return 'This connection no longer exists.'
  if (status === 409 && code && Object.hasOwn(refusals, code)) return refusals[code]
  return 'The change was refused. Review the current state.'
}
