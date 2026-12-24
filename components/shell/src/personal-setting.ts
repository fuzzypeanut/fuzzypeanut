import type {pluginSettings, shell} from '../../sdk-typescript/src/index'

export type Declaration = shell.ReadApplicationSettingsResponse['settings'][number]
type Level = Declaration['levels'][number]
type Effective = pluginSettings.ResolvedItem
type Value = pluginSettings.Value

export const levelName = {server:'Server', organization:'Organization', personal:'Personal'}

function source(field: Declaration, level: Level | null): boolean {
  return level !== null && field.levels.includes(level)
}

function matches(field: Declaration, value: unknown): value is Value {
  switch (field.type) {
    case 'boolean': return typeof value === 'boolean'
    case 'number': return typeof value === 'number' && Number.isFinite(value)
    case 'choice': return typeof value === 'string' && !!field.choices?.includes(value)
    case 'text': return typeof value === 'string'
    case 'list': return Array.isArray(value) && value.length <= 10000 && value.every(item=>typeof item === 'string')
  }
}

export function editable(field: Declaration) {
  return field.levels.includes('personal') && !field.private && !field.referenceType && !field.perResource
}

export function checkedEffective(field: Declaration, result: pluginSettings.Resolved | undefined): Effective {
  if (result === null || result === undefined) {
    if (result === undefined && field.rule) throw new Error('Missing policy')
    return null
  }
  if (field.rule === 'merge') {
    if (Array.isArray(result) && result.length <= 30000 &&
      result.every(item=>item && typeof item.value === 'string' && source(field,item.source))) return result
  } else if (field.rule === 'limit') {
    if (typeof result === 'object' && 'min' in result && Number.isFinite(result.value) &&
      (result.min === null ? result.minSource === null : Number.isFinite(result.min) && source(field,result.minSource) && result.value >= result.min) &&
      (result.max === null ? result.maxSource === null : Number.isFinite(result.max) && source(field,result.maxSource) && result.value <= result.max)) return result
  } else if (typeof result === 'object' && 'source' in result && source(field,result.source)
    && (result.locked === undefined || typeof result.locked === 'boolean') && matches(field,result.value)) return result
  throw new Error('Invalid effective setting')
}

export function inputFor(field: Declaration, stored: pluginSettings.Layer | pluginSettings.ResourceValues | undefined, resolved: Effective) {
  if (stored !== undefined && field.rule === 'override') {
    if (!stored || typeof stored !== 'object' || !('value' in stored) || stored.locked) throw new Error('Invalid personal value')
    stored = stored.value
  }
  const current = resolved && 'value' in resolved ? resolved.value : undefined
  const locked = resolved && 'locked' in resolved && resolved.locked
  const value = locked ? current : stored ?? (field.rule === 'override' ? current : undefined)
  if (value === undefined) return ''
  if (!matches(field,value)) throw new Error('Unexpected personal value')
  if (Array.isArray(value)) {
    // A line editor cannot round-trip empty entries or an entry containing a line break.
    if (value.some(item=>!item || /[\r\n]/.test(item))) throw new Error('Use the application editor')
    return value.join('\n')
  }
  return String(value)
}

export function personalValue(field: Declaration, draft: string, resolved: Effective): pluginSettings.Layer {
  if (!editable(field) || resolved && 'locked' in resolved && resolved.locked) throw new Error('Read only')
  let value: Value = draft
  if (field.type === 'boolean') {
    if (draft !== 'true' && draft !== 'false') throw new Error('Choose on or off')
    value = draft === 'true'
  } else if (field.type === 'number') {
    value = draft.trim() ? Number(draft) : NaN
    if (resolved && 'min' in resolved && (resolved.min !== null && value < resolved.min ||
      resolved.max !== null && value > resolved.max)) throw new Error('Outside the permitted range')
  } else if (field.type === 'list') {
    value = draft === '' ? [] : draft.replace(/\n$/, '').split('\n')
    if (value.some(item=>!item || item.includes('\r'))) throw new Error('Use one entry per line')
  }
  if (!matches(field,value)) throw new Error('Invalid value')
  return field.rule === 'override' ? {value, locked:false} : value
}
