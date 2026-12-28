// Compile against the generated public package, including negative type checks.
import type {pluginSettings} from '../dist/index.js'

const envelope = {revision: 0, requestId: 'aa407862-651b-463d-8c20-99b6908e124a'}
const locked = {value: 'Grid', locked: true} as const
const bounds = {max: 7}
const managed = {...envelope, values: {view: locked, days: bounds}}
managed satisfies pluginSettings.WriteServerSettingsRequest
managed satisfies pluginSettings.WriteOrganizationSettingsRequest

const personal = {...envelope, values: {view: {value: 'Grid', locked: false as const},
  days: 7, notes: null, history: {byResource: {a: 0, b: null}}}}
personal satisfies pluginSettings.WritePersonalSettingsRequest

// @ts-expect-error Only a higher level can lock a value.
;({...envelope, values: {view: locked}} satisfies pluginSettings.WritePersonalSettingsRequest)
// @ts-expect-error A personal limit is a numeric choice.
;({...envelope, values: {days: bounds}} satisfies pluginSettings.WritePersonalSettingsRequest)
// @ts-expect-error Neither GET nor a successful PUT can return a locked personal layer.
;({revision: 1, values: {view: locked}} satisfies pluginSettings.ReadPersonalSettingsResponse)
// @ts-expect-error A snapshot omits cleared entries.
;({revision: 1, values: {view: null}} satisfies pluginSettings.WritePersonalSettingsResponse)
