/** Pure settings v1 combining rules; authorize, validate and persist in the application. */
export type Level = 'server' | 'organization' | 'personal'
export type Layers<T> = Partial<Record<Level, T | null>>
export type Sourced<T> = {value: T; source: Level}
const order: readonly Level[] = ['server', 'organization', 'personal']

/** Ordered union of validated entries. Retain each entry's highest source. */
export function mergeLists(layers: Layers<readonly string[]>): Sourced<string>[] {
  const seen = new Set<string>()
  const result: Sourced<string>[] = []
  for (const source of order) {
    for (const value of layers[source] ?? []) {
      if (!seen.has(value)) {
        seen.add(value)
        result.push({value, source})
      }
    }
  }
  return result
}

export type OverrideLayer<T> = {value: T; locked?: boolean}
export type OverrideResult<T> = Sourced<T> & {locked: boolean}

/** Select the lowest set value unless an earlier level has locked one. */
export function resolveOverride<T>(layers: Layers<OverrideLayer<T>>): OverrideResult<T> | null {
  let result: OverrideResult<T> | null = null
  for (const source of order) {
    const layer = layers[source]
    if (layer == null) continue
    result = {value: layer.value, source, locked: layer.locked ?? false}
    if (result.locked) break
  }
  return result
}

export type Bounds = {min?: number | null; max?: number | null}
export type LimitResult = {min: number | null; max: number | null; minSource: Level | null; maxSource: Level | null; value: number}
type Endpoint = Sourced<number> | null

function clampEndpoint(value: number, source: Level, min: Endpoint, max: Endpoint): Sourced<number> {
  if (min !== null && value < min.value) return min
  if (max !== null && value > max.value) return max
  return {value, source}
}

/** Resolve inclusive bounds without rewriting saved values or accepting invalid ranges. */
export function resolveLimit(layers: Layers<Bounds>, chosen: number): LimitResult {
  if (!Number.isFinite(chosen)) throw new RangeError('Non-finite setting limit/value')
  let min: Endpoint = null
  let max: Endpoint = null
  for (const source of order) {
    const layer = layers[source]
    if (layer == null) continue
    const lo = layer.min
    const hi = layer.max
    if ((lo != null && !Number.isFinite(lo)) || (hi != null && !Number.isFinite(hi))) {
      throw new RangeError('Non-finite setting limit/value')
    }
    if (lo != null && hi != null && lo > hi) throw new RangeError('Inverted setting limit')
    const priorMin: Endpoint = min
    const priorMax: Endpoint = max
    if (lo != null) {
      const bound = clampEndpoint(lo, source, priorMin, priorMax)
      if (min === null || bound.value > min.value) min = bound
    }
    if (hi != null) {
      const bound = clampEndpoint(hi, source, priorMin, priorMax)
      if (max === null || bound.value < max.value) max = bound
    }
  }
  return {min: min?.value ?? null, max: max?.value ?? null,
    minSource: min?.source ?? null, maxSource: max?.source ?? null,
    value: clampEndpoint(chosen, 'personal', min, max).value}
}
