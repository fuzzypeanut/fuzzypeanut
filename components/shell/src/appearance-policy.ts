import {appearance} from '../../sdk-typescript/src/index'
import {parseTheme} from '../../design-system/src/theme'

export type EffectiveAppearance = appearance.EffectiveAppearance

// Keep the effective policy separate from both the member's saved preferences
// and the organization's editable draft. A lock must overwrite neither.
export function watchAppearance(organization: string, display: (policy: EffectiveAppearance | null) => void) {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout>
  async function refresh() {
    try {
      const value = await appearance.readOrganizationAppearance({organization, view:'sources'},
        {signal:AbortSignal.any([controller.signal, AbortSignal.timeout(1800)])})
      if (controller.signal.aborted) return
      display({branding:value.branding ? parseTheme(value.branding) : null,
        allowOverrides:value.allowOverrides === true, brandingSource:value.brandingSource, lockedBy:value.lockedBy})
    } catch {
      if (controller.signal.aborted) return
      display(null)
    }
    timer = setTimeout(refresh, 2000)
  }
  void refresh()
  return () => {controller.abort(); clearTimeout(timer)}
}
