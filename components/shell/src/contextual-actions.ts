// Contextual actions 1.0.0 (contracts/contextual-actions-v1.md): which Gateway-served actions a mounted host shows,
// and the checked values a chosen action may carry to its provider.
import type {ContextualAction, PointFields} from '../../sdk-typescript/src/index'

export interface ActionCatalog {
  actions: readonly ContextualAction[]
  points: Readonly<Record<string, PointFields>>
}

export interface Dispatch {
  provider: string
  handler: string
  values: Readonly<Record<string, string>>
}

/** Why an action was not dispatched: it is gone from the member's catalog, or a value breaks the point contract. */
export type Refusal = 'unavailable' | 'invalid'

const pluginId = /^[a-z0-9][a-z0-9.-]{1,127}$/
const handlerKey = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const email = /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\]]+$/
const control = /[\x00-\x1f\x7f]/

/** The actions for `point` in the mounted `host`, ordered by `order` and then by action ID. A host sees only actions
 * for points it declares itself, and never one it contributes. */
export function actionsFor(catalog: ActionCatalog, host: string, point: string): ContextualAction[] {
  return catalog.actions
    .filter(action => action.host === host && action.point === point && action.provider !== host
      && Object.hasOwn(catalog.points, point))
    .sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/** Identity only. A subscription never dispatches an action, supplies context or grants route access. */
export function providersFor(catalog: ActionCatalog, host: string, point: string): readonly string[] {
  return Object.freeze([...new Set(actionsFor(catalog, host, point).map(action => action.provider))])
}

function valid(value: string, constraint: PointFields['fields'][string]): boolean {
  if (value.length > constraint.maxLength || control.test(value)) return false
  if (constraint.format === 'uuid') return uuid.test(value)
  if (constraint.format === 'email') return value.length <= 254 && email.test(value)
  return true
}

/**
 * Looks the chosen action up in `catalog` (the latest Gateway-served snapshot) for this host and point, and keeps only
 * the contribution's declared context fields from the host's `supplied` values. A missing field is left out; any field
 * that is not a string or breaks the point's constraints refuses the whole action.
 */
export function prepareDispatch(catalog: ActionCatalog, host: string, point: string, id: string,
  supplied: unknown): Dispatch | Refusal {
  const action = actionsFor(catalog, host, point).find(candidate => candidate.id === id)
  if (!action || !pluginId.test(action.provider) || !handlerKey.test(action.handler)) return 'unavailable'
  if (supplied === null || typeof supplied !== 'object' || Array.isArray(supplied)) return 'invalid'
  const fields = catalog.points[point].fields
  const values: Record<string, string> = {}
  for (const name of action.context) {
    if (!Object.hasOwn(fields, name)) return 'invalid'
    if (!Object.hasOwn(supplied, name)) continue
    const value: unknown = (supplied as Record<string, unknown>)[name]
    if (typeof value !== 'string' || !valid(value, fields[name])) return 'invalid'
    values[name] = value
  }
  return {provider: action.provider, handler: action.handler, values: Object.freeze(values)}
}
