import {retryTransportOnce} from './catalog-refresh.ts'

export interface SettingsApplication { id: string; label: string }
export interface SettingsList { applications: SettingsApplication[]; unavailable: boolean }
/**
 * complete: every application answered. retrying: some did not, and the page asks again by itself.
 * unavailable: the attempts are used up. recovered: complete again after a failure, until the next read.
 */
export type SettingsListState = 'complete' | 'retrying' | 'unavailable' | 'recovered'

/** Pauses before each automatic attempt while something is missing. After the last one the administrator decides. */
export const retryPauses = [1000, 2000, 4000, 8000, 16_000]
/** How soon an open page looks for applications that started or stopped serving. */
export const refreshEvery = 15_000

/**
 * Keep an open settings page's list of applications current. An application can start or stop serving while the
 * page is open, and its check has two seconds in the Gateway, so a list read only once can stay wrong until the
 * administrator leaves the page. While something is missing, what is already shown stays. A refused read shows
 * no application. The service checks every later read and change again.
 */
export function followSettingsList(load: (signal: AbortSignal) => Promise<SettingsList>,
  show: (applications: SettingsApplication[], state: SettingsListState) => void, hidden: () => boolean = () => document.hidden) {
  const lifetime = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let reading: Promise<void> | undefined
  let shown: SettingsApplication[] = []
  let failed = false
  let attempts = 0
  async function read() {
    let unavailable = true
    try {
      const list = await retryTransportOnce(load, AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]))
      unavailable = list.unavailable
      shown = unavailable ? [...list.applications, ...shown.filter(old => !list.applications.some(app => app.id === old.id))]
        .sort((a, b) => a.id < b.id ? -1 : 1) : list.applications
    } catch (failure) {
      const status = (failure as {status?: number} | undefined)?.status
      if (status === 401 || status === 403) shown = []
    }
    if (lifetime.signal.aborted) return
    if (unavailable) {
      failed = true
      const pause = retryPauses[attempts++]
      show(shown, pause === undefined ? 'unavailable' : 'retrying')
      if (pause !== undefined) wait(pause)
      return
    }
    show(shown, failed ? 'recovered' : 'complete')
    failed = false
    attempts = 0
    wait(refreshEvery)
  }
  function wait(pause: number) {
    timer = setTimeout(() => { if (hidden()) wait(1000); else void start() }, pause)
  }
  function start(): Promise<void> {
    clearTimeout(timer)
    return reading ??= read().finally(() => { reading = undefined })
  }
  return {
    /** Read the list now, with a new set of attempts. A read under way answers for this one too. */
    reload() { attempts = 0; return start() },
    stop() { lifetime.abort(); clearTimeout(timer) }
  }
}
