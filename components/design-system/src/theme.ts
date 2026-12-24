export const appearanceModes = ['system', 'light', 'dark'] as const
export const densities = ['standard', 'compact', 'comfortable'] as const
export const fonts = ['system', 'sans', 'serif'] as const
export type Appearance = typeof appearanceModes[number]
export type Density = typeof densities[number]
export type Font = typeof fonts[number]
export type Palette = {accent: string; onAccent: string}
export type Theme = {schemaVersion: 1; name: string; light: Palette; dark: Palette; font?: Font}
export type ThemePolicy = {branding: Theme | null; allowOverrides: boolean}

const builtIn = {
  light: {accent: '#125b50', onAccent: '#ffffff', surface: '#ffffff', canvas: '#f5f7f9', selected: '#e1efeb'},
  dark: {accent: '#94ddd0', onAccent: '#102b26', surface: '#182329', canvas: '#111b20', selected: '#203c37'},
}
const stacks: Record<Font, string> = {
  system: 'system-ui, sans-serif',
  sans: 'Arial, sans-serif',
  serif: 'Georgia, serif',
}
const hex = /^#[0-9a-f]{6}$/i

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a theme object.')
  return value as Record<string, unknown>
}

function keys(object: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(object).some(key => !allowed.includes(key))) throw new Error('Unsupported theme property.')
}

function luminance(color: string) {
  const channels = [1, 3, 5].map(offset => {
    const channel = Number.parseInt(color.slice(offset, offset + 2), 16) / 255
    return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4
  })
  return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722
}

export function contrast(first: string, second: string) {
  const values = [luminance(first), luminance(second)]
  return (Math.max(...values) + .05) / (Math.min(...values) + .05)
}

function palette(value: unknown, mode: 'light' | 'dark'): Palette {
  const colors = record(value)
  keys(colors, ['accent', 'onAccent'])
  const {accent, onAccent} = colors
  if (typeof accent !== 'string' || typeof onAccent !== 'string' || !hex.test(accent) || !hex.test(onAccent)) {
    throw new Error('Use six-digit hexadecimal colors.')
  }
  // Primary buttons darken on hover. Keep foreground contrast even at that state.
  const dim = (color: string) => '#' + [1, 3, 5].map(offset =>
    Math.round(Number.parseInt(color.slice(offset, offset + 2), 16) * .94).toString(16).padStart(2, '0')).join('')
  const base = builtIn[mode]
  if ([base.surface, base.canvas, base.selected, onAccent].some(background => contrast(accent, background) < 4.5)
    || contrast(dim(accent), dim(onAccent)) < 4.5) {
    throw new Error('Accent contrast is too low in ' + mode + ' appearance.')
  }
  return {accent: accent.toLowerCase(), onAccent: onAccent.toLowerCase()}
}

export function parseTheme(value: unknown): Theme {
  const theme = record(value)
  keys(theme, ['schemaVersion', 'name', 'light', 'dark', 'font'])
  const name = theme.name
  const font = theme.font as Font | undefined
  if (theme.schemaVersion !== 1 || typeof name !== 'string' || !name.trim()
    || name.length > 80 || /[\u0000-\u001f\u007f]/u.test(name)
    || (font !== undefined && !fonts.includes(font))) {
    throw new Error('Invalid theme version, name or typography preset.')
  }
  return {schemaVersion: 1, name: name.trim(), light: palette(theme.light, 'light'), dark: palette(theme.dark, 'dark'), ...(font ? {font} : {})}
}

export function themeFromJson(text: string): Theme {
  if (new TextEncoder().encode(text).length > 4096) throw new Error('Theme files may be at most 4 KiB.')
  return parseTheme(JSON.parse(text))
}

export const ocean: Theme = {schemaVersion: 1, name: 'Ocean',
  light: {accent: '#234e70', onAccent: '#ffffff'}, dark: {accent: '#a8c9ef', onAccent: '#132c46'}}
export const defaultTheme: Theme = {schemaVersion: 1, name: 'FuzzyPeanut',
  light: {accent: builtIn.light.accent, onAccent: builtIn.light.onAccent},
  dark: {accent: builtIn.dark.accent, onAccent: builtIn.dark.onAccent}}

export function resolveTheme(mode: 'light' | 'dark', selected: Theme | null, policy: ThemePolicy,
  custom: Theme | null, typography: Font) {
  const allowed = policy.allowOverrides
  const selection = allowed ? selected : null
  const effective = (allowed ? custom : null) ?? policy.branding ?? selection ?? defaultTheme
  const {accent, onAccent} = effective[mode]
  const font = (allowed && typography !== 'system' ? typography : undefined)
    ?? (allowed ? custom?.font : undefined) ?? policy.branding?.font ?? selection?.font ?? 'system'
  return {accent, onAccent, font: stacks[font]}
}
