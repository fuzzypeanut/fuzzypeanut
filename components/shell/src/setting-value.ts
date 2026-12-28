import {canWriteOverride, limitConflict} from '../../sdk-typescript/src/settings.ts'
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
  return field.levels.includes('personal') && !field.readOnly && !field.private && !field.referenceType && !field.perResource
}

export function checkedEffective(field: Declaration, result: pluginSettings.Resolved | undefined): Effective {
  if (field.readOnly) {
    if (field.type === 'number' && !field.private && !field.referenceType && !field.perResource && !field.rule &&
      field.levels.length === 1 && field.levels[0] === 'personal' && result && typeof result === 'object' &&
      'source' in result && result.source === 'personal' && Number.isFinite(result.value) &&
      Object.keys(result).length === 2) return result
    throw new Error('Invalid read-only value')
  }
  if (result === null || result === undefined) {
    if (result === undefined && field.rule) throw new Error('Missing policy')
    return null
  }
  if (field.rule === 'merge') {
    if (Array.isArray(result) && result.length <= 30000 &&
      result.every(item=>item && typeof item.value === 'string' && source(field,item.source))) return result
  } else if (field.rule === 'limit') {
    if (typeof result === 'object' && 'min' in result && Number.isFinite(result.value) &&
      (!('valueSource' in result) || result.valueSource === null ||
        (result.valueSource !== undefined && source(field,result.valueSource))) &&
      (result.min === null ? result.minSource === null : Number.isFinite(result.min) && source(field,result.minSource) && result.value >= result.min) &&
      (result.max === null ? result.maxSource === null : Number.isFinite(result.max) && source(field,result.maxSource) && result.value <= result.max)) return result
  } else if (typeof result === 'object' && 'source' in result &&
    (result.source === null ? !result.locked : source(field,result.source)) &&
    (result.locked === undefined || typeof result.locked === 'boolean') && matches(field,result.value)) {
    if (result.locked && (field.rule !== 'override' || result.source===null ||
      !canWriteOverride(field.levels,{},result.source,result))) throw new Error('Invalid setting lock')
    return result
  }
  throw new Error('Invalid effective setting')
}

export function inputFor(field: Declaration, stored: pluginSettings.Layer | pluginSettings.ResourceValues | undefined, resolved: Effective) {
  if (stored !== undefined && field.rule === 'override') {
    if (!stored || typeof stored !== 'object' || !('value' in stored) || (stored.locked!==undefined && stored.locked!==false)) throw new Error('Invalid personal value')
    stored = stored.value
  }
  const current = resolved && 'value' in resolved ? resolved.value : undefined
  const locked = resolved && 'locked' in resolved && resolved.locked
  const builtIn = resolved && 'source' in resolved && resolved.source === null
  const value = locked ? current : stored ?? (field.rule === 'override' || builtIn ? current : undefined)
  return displayInput(field,value)
}

function displayInput(field: Declaration, value: unknown) {
  if (value === undefined) return ''
  if (!matches(field,value)) throw new Error('Unexpected personal value')
  if (Array.isArray(value)) {
    // A line editor cannot round-trip empty entries or an entry containing a line break.
    if (value.some(item=>!item || /[\r\n]/.test(item))) throw new Error('Use the application editor')
    return value.join('\n')
  }
  return String(value)
}

export function personalValue(field: Declaration, draft: string|null, resolved: Effective): pluginSettings.PersonalLayer|null {
  if (!editable(field) || resolved && 'locked' in resolved && resolved.locked) throw new Error('Read only')
  if (draft===null) return null
  const value = parseInput(field,draft)
  if (typeof value==='number' && resolved && 'min' in resolved && limitConflict(resolved,value)) throw new Error('Outside the permitted range')
  return field.rule === 'override' ? {value, locked:false} : value
}

function parseInput(field: Declaration, draft: string): Value {
  let value: Value = draft
  if (field.type === 'boolean') {
    if (draft !== 'true' && draft !== 'false') throw new Error('Choose on or off')
    value = draft === 'true'
  } else if (field.type === 'number') {
    value = draft.trim() ? Number(draft) : NaN
  } else if (field.type === 'list') {
    value = draft === '' ? [] : draft.replace(/\n$/, '').split('\n')
    if (value.some(item=>!item || item.includes('\r'))) throw new Error('Use one entry per line')
  }
  if (!matches(field,value)) throw new Error('Invalid value')
  return value
}

export type ManagedLevel = 'server' | 'organization'
export type Draft = {input:string; locked:boolean; min:string; max:string}

export function mayLock(field: Declaration, level: ManagedLevel) {
  return field.rule === 'override' && canWriteOverride(field.levels,{},level,{value:true,locked:true})
}

export function managedDraft(field:Declaration, level:ManagedLevel,
  stored:pluginSettings.Layer|pluginSettings.ResourceValues|undefined):Draft {
  if (field.readOnly || field.editor || !field.levels.includes(level) || field.referenceType) throw new Error('Not editable at this level')
  const draft = {input:'', locked:false, min:'', max:''}
  if (stored === undefined) return draft
  if (field.rule==='limit') {
    if (!stored || typeof stored!=='object' || !('min' in stored || 'max' in stored)) throw new Error('Invalid bounds')
    draft.min = stored.min === undefined ? '' : String(stored.min)
    draft.max = stored.max === undefined ? '' : String(stored.max)
  } else if (field.rule==='override') {
    if (!stored || typeof stored!=='object' || !('value' in stored) ||
      (stored.locked !== undefined && typeof stored.locked !== 'boolean') ||
      !canWriteOverride(field.levels,{},level,stored)) throw new Error('Invalid override')
    draft.locked = stored.locked ?? false
    draft.input = displayInput(field,stored.value)
  } else {
    if (typeof stored==='object' && !Array.isArray(stored)) throw new Error('Invalid value')
    draft.input = displayInput(field,stored)
  }
  return draft
}

export function managedValue(field:Declaration, level:ManagedLevel, draft:Draft):pluginSettings.Layer {
  if (field.readOnly || field.editor || !field.levels.includes(level) || field.referenceType || draft.locked && !mayLock(field,level)) {
    throw new Error('Not editable at this level')
  }
  if (field.rule==='limit') {
    const bounds:{min?:number; max?:number} = {}
    for (const key of ['min','max'] as const) {
      if (!draft[key].trim()) continue
      const value = Number(draft[key])
      if (!Number.isFinite(value)) throw new Error('Invalid bound')
      bounds[key] = value
    }
    if (bounds.min === undefined && bounds.max === undefined ||
      bounds.min !== undefined && bounds.max !== undefined && bounds.min>bounds.max) throw new Error('Invalid range')
    return bounds
  }
  const value = parseInput(field,draft.input)
  return field.rule==='override' ? {value,locked:draft.locked} : value
}

// An omitted aggregate on an older Contacts release is different from zero.
export function sharingNotice(level:ManagedLevel, id:string, count:number|undefined):string | undefined {
  if (level!=='organization' || id!=='org.fuzzypeanut.contacts.organization-sharing') return
  if (count===undefined || !Number.isSafeInteger(count) || count<0) {
    return 'The number of address books already shared with this organization is unavailable.'
  }
  const total = count===1 ? '1 address book is' : count+' address books are'
  return total+' shared with this organization. Turning sharing off leaves existing shares in place.'
}
