<script lang="ts">
  import core from '../../../contracts/settings/core-appearance-v1.json'
  const applicationIcons = {
    'org.fuzzypeanut.contacts': 'contacts',
    'org.fuzzypeanut.calendar': 'calendar',
    'org.fuzzypeanut.documents': 'documents',
    'org.fuzzypeanut.mail': 'mail',
    'org.fuzzypeanut.presentations': 'presentations',
    'org.fuzzypeanut.files': 'files',
    'org.fuzzypeanut.spreadsheets': 'spreadsheets',
  } as const
  function applicationIcon(pluginId: string) {
    return Object.hasOwn(applicationIcons, pluginId) ? applicationIcons[pluginId as keyof typeof applicationIcons] : 'applications'
  }
  import { mount as mountComponent, onMount, tick, unmount as unmountComponent, untrack } from 'svelte'
  import ContextualActions from './ContextualActions.svelte'
  import {actionsFor, prepareDispatch, providersFor, type ActionCatalog} from './contextual-actions'
  import ApplicationDialog from './ApplicationDialog.svelte'
  import {contentInterface, contentMajor, readChoice, serviceProviders, validReference, type ContentChoice} from './content-picker'
  import type {MountContext} from '../../sdk-typescript/src/index'
  import {assistantInterface, assistantMajor, readRequest, readResult, type AssistantRequest, type AssistantResult} from './text-assistant'
  import ApplicationNavigation from './ApplicationNavigation.svelte'
  import Navigation from '../../design-system/src/Navigation.svelte'
  import NavItem from '../../design-system/src/NavItem.svelte'
  import ServerSettings from './ServerSettings.svelte'
  import ManagedApplications from './ManagedApplications.svelte'
  import SettingsAccess from './SettingsAccess.svelte'
  import MemberSettings from './MemberSettings.svelte'
  import AppearanceSettings from './Appearance.svelte'
  import {watchAppearance, type EffectiveAppearance} from './appearance-policy'
  import { fonts, ocean, parseTheme, resolveTheme, type Font, type Theme as PaletteTheme } from '../../design-system/src/theme'
  import StylingReference from './StylingReference.svelte'
  import PageHeader from '../../design-system/src/PageHeader.svelte'
  import Groups from './Groups.svelte'
  import Accounts from './Accounts.svelte'
  import AuditTools from './AuditTools.svelte'
  import ApplicationAccess from './ApplicationAccess.svelte'
  import AuthenticationPolicy from './AuthenticationPolicy.svelte'
  import ProviderAdministration from './ProviderAdministration.svelte'
  import Plugins from './Plugins.svelte'
  import Publishers from './Publishers.svelte'
  import Sources from './Sources.svelte'
  import CapabilityProviders from './CapabilityProviders.svelte'
  import ApplicationConnections from './ApplicationConnections.svelte'
  import Available from './Available.svelte'
  import PersonalApplication from './PersonalApplication.svelte'
  import Enrollment from './Enrollment.svelte'
  import FederatedInvitation from './FederatedInvitation.svelte'
  import RecoveryCodes from './RecoveryCodes.svelte'
  import OrganizationProfile from './OrganizationProfile.svelte'
  import GroupPermissions from './GroupPermissions.svelte'
  import OrganizationMembers from './OrganizationMembers.svelte'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import Tabs from '../../design-system/src/Tabs.svelte'
  import SplitPane from '../../design-system/src/SplitPane.svelte'
  import Toolbar from '../../design-system/src/Toolbar.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import Table from '../../design-system/src/Table.svelte'
  import Menu from '../../design-system/src/Menu.svelte'
  import { ApiError, appearance, auditAccess, discovery, localSession, readAudit, request, type AuthenticationMethods, type AuditFilter, type AuditPage, type ApplicationModule, type ApplicationSummary, type ContextualAction, type MountHandle, type Session } from '../../sdk-typescript/src/index'
  import { enrollPasskey, signInWithPasskey, supportsPasskeys } from './passkeys'
  import {organizationLabel, readableLabel} from './labels'
  import Overview from './Overview.svelte'
  import {askForConfirmation, refreshCatalog} from './catalog-refresh'
  import {confirmedWrite, UnconfirmedWrite} from './confirmed-write'
  import {importApplication} from './application-module'
  import {applicationServices} from './application-services'
  import {reloadWhenClosed} from './reload'
  import {readDestination, validApplicationPath, workspaceAddress, type WorkspaceDestination} from './workspace-route'
  type Theme = 'system' | 'light' | 'dark'
  type View = 'workspace' | 'overview' | 'serverSettings' | 'members' | 'organization' | 'groups' | 'permissions' | 'access' | 'plugins' | 'available' | 'sources' | 'publishers' | 'providers' | 'connections' | 'accounts' | 'account' | 'components' | 'audit'
  let session = $state<Session>()
  let enrolling = $state(false)
  // An invitation link (#invitation=CODE) opens enrollment with its code; the fragment never reaches a server.
  let invitationToken = $state('')
  // PRD 0041: the identity provider did not report multi-factor authentication for an administrator change.
  let mfaWarning = $state(false)
  let phase = $state<'loading' | 'ready' | 'unavailable'>('loading')
  let view = $state<View>('workspace')
  let theme = $state<Theme>('system')
  let density = $state<appearance.PersonalPreferences['density']>('standard')
  let selectedTheme = $state<appearance.PersonalPreferences['selected']>('default')
  let customTheme = $state<PaletteTheme | null>(null)
  let typography = $state<Font>('system')
  let systemDark = $state(false)
  let policy = $state<EffectiveAppearance | null>()
  const organizationAppearance = $derived(policy ?? {branding:null,allowOverrides:false})
  let appearanceRevision = $state<number | null>(null)
  let appearanceStatus = $state('')
  // An earlier save may be stored, so a conflict need not come from another device.
  let appearanceOpen = false
  let appearanceWrites = Promise.resolve()
  let appearanceScope: AbortController | undefined
  let personalLoading = $state(false)
  let expanded = $state<string[]>([])
  let collapsed = $state(false)

  function persistAppearance() {
    const org = organization
    const signal = appearanceScope?.signal
    if (!org || !session || !signal || signal.aborted || personalLoading) return
    const preferences: appearance.PersonalPreferences = {
      appearance:theme, density, selected:selectedTheme, custom:customTheme, font:typography,
      navigation:{collapsed, expanded:[...expanded]},
    }
    try { localStorage.setItem('fp.personal.' + navigationPreferenceKey, JSON.stringify(preferences)) }
    catch { /* Account storage works without a device cache. */ }
    appearanceWrites = appearanceWrites.then(async () => {
      if (signal.aborted || appearanceRevision === null) return
      const command = {organization:org, idempotencyKey:crypto.randomUUID(), body:{revision:appearanceRevision, preferences}}
      try {
        const result = await confirmedWrite(() => appearance.writePersonalAppearance(command, {signal}), signal, {unanswered:true})
        if (signal.aborted) return
        appearanceRevision = result.revision
        appearanceStatus = ''
        appearanceOpen = false
      } catch (failure) {
        if (signal.aborted) return
        const status = failure instanceof ApiError || failure instanceof UnconfirmedWrite ? failure.status : undefined
        appearanceOpen ||= failure instanceof UnconfirmedWrite
        if (status === 409 || status === 403) appearanceRevision = null
        if (appearanceOpen) {
          appearanceStatus = 'Could not confirm that your appearance was saved. Reload to check.'
        } else if (status === 409) {
          appearanceStatus = 'Appearance changed on another device. Reload to use the saved preferences.'
        } else if (status === 403) {
          appearanceStatus = 'Your permissions or appearance policy changed. Reload to review your settings.'
        } else {
          appearanceStatus = 'Appearance could not be saved to your account.'
        }
      }
    })
  }

  function saveAppearance(selected: string, custom: PaletteTheme | null, font: Font) {
    selectedTheme = selected === 'custom' || selected === 'ocean' ? selected : 'default'
    customTheme = custom
    typography = font
    persistAppearance()
  }

  function restorePreferences(prefs: appearance.PersonalPreferences) {
    const custom = prefs.custom ? parseTheme(prefs.custom) : null
    selectTheme(themeFrom(prefs.appearance), false)
    selectDensity(prefs.density, false)
    selectedTheme = prefs.selected === 'ocean' || (prefs.selected === 'custom' && custom) ? prefs.selected : 'default'
    customTheme = custom
    typography = fonts.includes(prefs.font) ? prefs.font : 'system'
    if (prefs.navigation) {
      collapsed = prefs.navigation.collapsed === true
      expanded = savedGroups(prefs.navigation.expanded)
    }
  }

  function savedGroups(value: unknown): string[] {
    if (!Array.isArray(value)) return []
    return [...new Set(value.filter(id => typeof id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(id)))].slice(0,100)
  }

  $effect(() => {
    const actor = session?.actorId
    const org = organization
    const key = navigationPreferenceKey
    appearanceScope = undefined
    appearanceRevision = null
    appearanceOpen = false
    appearanceStatus = ''
    personalLoading = false
    selectedTheme = 'default'
    customTheme = null
    typography = 'system'
    collapsed = false
    expanded = []
    untrack(() => {
      selectTheme('system', false)
      selectDensity('standard', false)
      try {
        selectTheme(themeFrom(localStorage.getItem('fp.theme')), false)
        selectDensity(localStorage.getItem('fp.density') ?? 'standard', false)
      } catch { /* Device defaults are optional. */ }
    })
    if (!actor || !org || administration) return
    const controller = new AbortController()
    appearanceScope = controller
    personalLoading = true
    try {
      // Only the former expansion key was already scoped to both actor and organization.
      expanded = savedGroups(JSON.parse(localStorage.getItem('fp.navigation.expansion.' + key) ?? '[]'))
      collapsed = localStorage.getItem('fp.nav-collapsed') === 'true'
      const cached = JSON.parse(localStorage.getItem('fp.personal.' + key) ?? 'null')
      if (cached) untrack(() => restorePreferences(cached))
    } catch { /* Ignore malformed device preferences. */ }
    void appearance.readPersonalAppearance({organization:org}, {signal:controller.signal}).then(result => {
      if (controller.signal.aborted) return
      if (result.preferences) restorePreferences(result.preferences)
      appearanceRevision = result.revision
    }).catch(() => {
      if (!controller.signal.aborted) appearanceStatus = 'Personal settings are unavailable. Changes apply on this device.'
    }).finally(() => {
      if (!controller.signal.aborted) personalLoading = false
    })
    return () => controller.abort()
  })

  $effect(() => {
    const mode = theme === 'system' ? (systemDark ? 'dark' : 'light') : theme
    const options = resolveTheme(mode, selectedTheme === 'ocean' ? ocean : null,
      organizationAppearance, selectedTheme === 'custom' ? customTheme : null, typography)
    const style = document.documentElement.style
    if (!organizationAppearance.branding && selectedTheme === 'default' && typography === 'system') {
      style.removeProperty('--accent')
      style.removeProperty('--on-accent')
      style.removeProperty('--fp-font-ui')
    } else {
      style.setProperty('--accent', options.accent)
      style.setProperty('--on-accent', options.onAccent)
      style.setProperty('--fp-font-ui', options.font)
    }
  })

  let mobileOpen = $state(false)
  let mobileDisclosure = $state<HTMLButtonElement>()
  let busy = $state(false)
  let error = $state('')
  let confirmFederatedLink = $state(false)
  let bindingAction = $state<'link'|'unlink'|'migrate'>('link')
  let chosenProvider = $state('')
  let login = $state('')
  let password = $state('')
  let code = $state('')
  let recovery = $state(false)
  let methods = $state<AuthenticationMethods>()
  // The effects below read this and not `methods`. Opening Account fetches the sign-in choices again, and the new
  // object would restart them: preferences would be read again, and a save under way would be lost.
  const administration = $derived(methods?.administration === true)
  const signInProviders = $derived(methods?.providers ?? [])
  let providerRevision = $state(0)

  function refreshProviderChoices() {
    void localSession.methods().then(result => { methods = result }).catch(() => {})
  }
  let enrollment = $state(false)
  let notice = $state('')
  let organizations = $state<string[]>([])
  let singleOrganization = $state(false)
  let organizationLabels = $state<Record<string, string>>({})
  let organization = $state('')
  $effect(() => {
    const org = organization
    const actor = session?.actorId
    policy = undefined
    if (!org || !actor || administration) return
    return watchAppearance(org, value => {policy = value})
  })

  let catalog = $state<ApplicationSummary[]>([])
  let membershipStatus = $state<'loading' | 'ready' | 'unavailable'>('loading')
  let catalogStatus = $state<'loading' | 'ready' | 'unavailable'>('loading')
  let example = $state(false)
  let audit = $state<AuditPage>()
  let auditAllowed = $state(false)
  let auditCursor = $state(0)
  let auditFilter = $state<AuditFilter>({})
  // The organization whose Audit access was last verified; keeps the filter form mounted across page loads.
  let auditVerified = $state('')
  let auditError = $state(false)
  const loaded = new Map<string, string>()
  let destination = $state<WorkspaceDestination>()
  let catalogOrganization = $state('')
  const launchable = $derived(catalog.filter(app => app.entryDigest))
  const navigationPreferenceKey = $derived(JSON.stringify([session?.actorId, organization]))
  const selectedModule = $derived(destination?.organization === organization && catalogOrganization === organization
    ? launchable.find(app => app.pluginId === destination?.plugin) : undefined)
  const moduleId = $derived(selectedModule?.pluginId)
  let accountName = $state<string>()
  $effect(() => {
    const actor = session?.actorId
    if (view !== 'account' || !actor) return
    accountName = session?.displayName
    const controller = new AbortController()
    void localSession.current(refreshSignal(controller.signal)).then(current => {
      if (!controller.signal.aborted && current.actorId === actor) accountName = current.displayName
    }).catch(() => { /* The account identity remains available from the current session. */ })
    return () => { controller.abort(); accountName = undefined }
  })

  const moduleDigest = $derived(selectedModule?.entryDigest)
  let moduleAnchor = $state<HTMLElement>()
  let moduleError = $state(false)
  type BindingListener = (bindings: Readonly<Record<string, string>>) => void
  const bindingListeners = new Set<BindingListener>()

  $effect(() => {
    const bindings = Object.freeze({...selectedModule?.optionalCapabilities})
    for (const receive of bindingListeners) untrack(() => receive(bindings))
  })

  // Contextual actions (PRD 0042): the latest Gateway-served snapshot, the menus mounted in hosts, and the one-shot
  // action for the provider the member chose. The values stay in memory only.
  const noActions: ActionCatalog = Object.freeze({actions: [], points: {}})
  let actionCatalog = $state.raw<ActionCatalog>(noActions)
  const actionMenus = new Set<(catalog: ActionCatalog) => void>()
  let pendingAction: {organization: string; plugin: string; handler: string; values: Readonly<Record<string, string>>} | undefined
  $effect(() => {
    const current = actionCatalog
    for (const update of actionMenus) untrack(() => update(current))
  })
  // The source of content that the member opens (PRD 0101). It is for the next mount only and stands in no address.
  let pendingSource: {organization: string; plugin: string; actor: string; reference: string} | undefined
  let dialogOpen = false
  // The provider whose module runs in the dialog. It ends when the catalog no longer has it, also while it only hangs.
  let dialogProvider: {plugin: string; entry: string; end: AbortController} | undefined

  function catalogActions(result: {actions?: ContextualAction[]; points?: ActionCatalog['points']}): ActionCatalog {
    return Object.freeze({actions: Object.freeze([...result.actions ?? []]), points: Object.freeze({...result.points})})
  }


  // Random, so that pages which were opened or reloaded together do not keep asking in the same moment. Never more than
  // two seconds: a withdrawal has to show in time.
  const refreshInterval = () => 1500 + Math.random() * 500
  function refreshSignal(parent: AbortSignal) {
    return AbortSignal.any([parent, AbortSignal.timeout(1800)])
  }

  function themeFrom(value: string | null): Theme {
    return value === 'light' || value === 'dark' ? value : 'system'
  }
  function selectTheme(value: Theme, persist = true) {
    theme = value
    document.documentElement.dataset.theme = value
    if (!session && persist) try { localStorage.setItem('fp.theme', value) } catch { /* preference is optional */ }
    if (persist) persistAppearance()
  }
  function selectDensity(value: string, persist = true) {
    density = value === 'compact' || value === 'comfortable' ? value : 'standard'
    document.documentElement.dataset.density = density
    if (!session && persist) try { localStorage.setItem('fp.density', density) } catch { /* optional preference */ }
    if (persist) persistAppearance()
  }
  function toggleNavigation() {
    collapsed = !collapsed
    persistAppearance()
  }
  function closeMobileNavigation() {
    if (!mobileOpen) return
    mobileOpen = false
    if (mobileDisclosure?.getClientRects().length) mobileDisclosure.focus()
  }
  function handleMobileNavigationKey(event: KeyboardEvent) {
    if (event.key !== 'Escape' || event.defaultPrevented || !mobileOpen ||
        !mobileDisclosure?.getClientRects().length ||
        !(event.target instanceof Element) || !event.target.closest('.fp-sidebar')) return
    event.preventDefault()
    closeMobileNavigation()
  }
  function syncDestination() {
    pendingSource = undefined
    destination = readDestination(window.location)
    if (methods?.administration) return
    view = 'workspace'
    if (destination && organizations.includes(destination.organization)) changeOrganization(destination.organization)
  }
  function navigate(next?: WorkspaceDestination) {
    const address = next ? workspaceAddress(next) : '/'
    if (address !== window.location.pathname + window.location.search) window.history.pushState(null, '', address)
    syncDestination()
    closeMobileNavigation()
  }
  function followApplication(event: MouseEvent, next: WorkspaceDestination) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    navigate(next)
  }
  function showAccount() {
    // Provider policy can change in another session while this one stays open.
    refreshProviderChoices()
    if (destination) navigate()
    view = 'account'
    closeMobileNavigation()
  }
  function selectOrganization(next: string) {
    if (destination) navigate()
    changeOrganization(next)
    closeMobileNavigation()
  }
  // The teardown of applications that were open.
  let closing: Promise<unknown> = Promise.resolve()
  /** The caller has already withdrawn the application; its teardown may still store unsaved edits. */
  function reloadPage() {
    void reloadWhenClosed(tick().then(() => closing), () => window.location.reload())
  }
  function changeOrganization(next: string) {
    if (next === organization) return
    organization = next
    audit = undefined
    auditCursor = 0
    auditFilter = {}
    try { sessionStorage.setItem('fp.organization', next) } catch { /* preference is optional */ }
    if (loaded.size) reloadPage()
  }
  async function load(signal?: AbortSignal) {
    phase = 'loading'
    try {
      methods = await localSession.methods(signal)
      session = await localSession.current(signal)
      if (methods.administration) view = 'overview'
      phase = 'ready'
    } catch (reason) {
      if (signal?.aborted) return
      phase = reason instanceof ApiError && reason.status === 401 ? 'ready' : 'unavailable'
    }
  }
  $effect(() => {
    const system = window.matchMedia('(prefers-color-scheme: dark)')
    const sync = () => {systemDark = system.matches}
    sync()
    system.addEventListener('change', sync)
    return () => system.removeEventListener('change', sync)
  })

  onMount(() => {
    const controller = new AbortController()
    try { selectTheme(themeFrom(localStorage.getItem('fp.theme'))) } catch { selectTheme('system') }
    try {
      const saved = sessionStorage.getItem('fp.federation-return')
      sessionStorage.removeItem('fp.federation-return')
      if (saved && window.location.pathname === '/') {
        const target = new URL(saved, window.location.origin)
        if (target.origin === window.location.origin && readDestination(target) &&
            !new URLSearchParams(window.location.search).has('auth')) window.history.replaceState(null, '', saved)
      }
      const preference = localStorage.getItem('fp.density')
      if (preference) selectDensity(preference)
    } catch { /* optional preferences */ }
    syncDestination()
    window.addEventListener('popstate', syncDestination)
    const invited = /^#invitation=([A-Za-z0-9_-]{43})$/.exec(window.location.hash)
    if (invited) {
      invitationToken = invited[1]
      enrolling = true
      window.history.replaceState(null, '', window.location.pathname + window.location.search)
    }
    const authResult = new URLSearchParams(window.location.search).get('auth')
    if (authResult === 'failed' || authResult === 'linked' || authResult === 'link-failed'
      || authResult === 'unlinked' || authResult === 'unlink-failed' || authResult === 'provider-tested'
      || authResult === 'migrated' || authResult === 'migrate-failed' || authResult === 'invitation-failed'
      || authResult === 'administrator-saved' || authResult === 'administrator-saved-mfa-unreported'
      || authResult === 'administrator-conflict' || authResult === 'step-up-required'
      || authResult === 'provider-slow' || authResult === 'busy' || authResult === 'unconfirmed') {
      if (authResult === 'provider-tested') notice = 'Provider sign-in test passed. Provider activation is unchanged.'
      else if (authResult === 'invitation-failed') error = 'The invitation could not be accepted. It may have been used or expired, or your identity already belongs to another account.'
      else if (authResult.startsWith('administrator-saved')) {
        notice = 'Account administrator change saved after a fresh sign-in.'
        mfaWarning = authResult === 'administrator-saved-mfa-unreported'
      }
      else if (authResult === 'administrator-conflict') error = 'The administrator change conflicted with current account state. Look up the account again.'
      else if (authResult === 'step-up-required') error = 'The administrator change needs a fresh sign-in at your identity provider. Nothing was changed.'
      else if (authResult === 'provider-slow') error = 'Your identity provider took too long to answer. Nothing was changed. Try again.'
      else if (authResult === 'busy') error = 'Too many sign-ins are waiting right now. Nothing was changed. Wait a moment, then try again.'
      else if (authResult === 'unconfirmed') error = 'No answer came in time, so the result is not known. If you were changing your account, check it first. Then try again.'
      else if (authResult === 'linked') notice = 'Identity provider linked.'
      else if (authResult === 'unlinked') notice = 'Identity provider unlinked.'
      else if (authResult === 'migrated') notice = 'Sign-in moved to the new identity provider. Sign in with it to continue.'
      else if (authResult === 'migrate-failed') error = 'That identity already belongs to an account. Your sign-in was not changed.'
      else if (authResult === 'unlink-failed') error = 'The identity provider could not be unlinked. Sign in with another method and try again.'
      else error = authResult === 'link-failed' ? 'The identity provider could not be linked.' : 'Federated sign-in could not be completed.'
      window.history.replaceState(null, '', '/')
    }
    void load(controller.signal)
    return () => { controller.abort(); window.removeEventListener('popstate', syncDestination) }
  })
  $effect(() => {
    if (!session) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function refreshMembership() {
      try {
        const {organizations: allowed, organizationLabels: labels, multipleOrganizations} =
          await askForConfirmation(signal => discovery.organizations(signal), controller.signal)
        if (controller.signal.aborted) return
        organizations = allowed
        organizationLabels = labels ?? {}
        // A single visible membership does not establish a single-organization installation.
        singleOrganization = multipleOrganizations === false && allowed.length === 1
        if (singleOrganization && view === 'organization') view = 'serverSettings'
        if (!methods?.administration && destination && allowed.includes(destination.organization)) {
          changeOrganization(destination.organization)
        } else if (!allowed.includes(organization)) {
          let preferred = ''
          try { preferred = sessionStorage.getItem('fp.organization') ?? '' } catch { /* optional */ }
          changeOrganization(allowed.includes(preferred) ? preferred : allowed[0] ?? '')
        }
        membershipStatus = 'ready'
      } catch (failure) {
        if (controller.signal.aborted) return
        organizations = []
        organizationLabels = {}
        singleOrganization = false
        changeOrganization('')
        if (failure instanceof ApiError && failure.status === 401) session = undefined
        membershipStatus = 'unavailable'
      }
      if (!controller.signal.aborted) timer = setTimeout(refreshMembership, refreshInterval())
    }
    membershipStatus = 'loading'
    void refreshMembership()
    return () => { controller.abort(); clearTimeout(timer) }
  })

  $effect(() => {
    const selected = organization
    catalog = []
    actionCatalog = noActions
    catalogOrganization = ''
    catalogStatus = 'loading'
    if (!session || !selected || administration) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function refreshApplications() {
      const refresh = await refreshCatalog(signal => discovery.applications(selected, signal), controller.signal, loaded)
      if (controller.signal.aborted) return
      if (refresh.status === 'ready') {
        catalog = refresh.catalog.applications
        actionCatalog = catalogActions(refresh.catalog)
        catalogOrganization = selected
        catalogStatus = 'ready'
        const asked = dialogProvider
        if (asked && !catalog.some(app => app.pluginId === asked.plugin && app.entryDigest === asked.entry)) asked.end.abort()
      } else {
        catalog = []
        actionCatalog = noActions
        if (refresh.status === 'reload') { reloadPage(); return }
        if (refresh.failure instanceof ApiError && refresh.failure.status === 401) session = undefined
        catalogStatus = 'unavailable'
      }
      if (!controller.signal.aborted) timer = setTimeout(refreshApplications, refreshInterval())
    }
    void refreshApplications()
    return () => { controller.abort(); clearTimeout(timer) }
  })

  $effect(() => {
    const org = organization
    const after = auditCursor
    const filter = auditFilter
    const active = view === 'audit'
    auditAllowed = false
    audit = undefined
    auditError = false
    if (!org || !session || !administration) { auditVerified = ''; return }
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function refreshAudit() {
      try {
        const signal = refreshSignal(controller.signal)
        const page = active ? await readAudit(org, after, signal, filter) : undefined
        if (!active) await auditAccess(org, signal)
        if (controller.signal.aborted) return
        auditAllowed = true
        auditVerified = org
        audit = page
        auditError = false
      } catch {
        if (controller.signal.aborted) return
        auditAllowed = false
        auditVerified = ''
        audit = undefined
        auditError = active
      }
      timer = setTimeout(refreshAudit, refreshInterval())
    }
    void refreshAudit()
    return () => { controller.abort(); clearTimeout(timer) }
  })

  $effect(() => {
    const plugin = moduleId
    const digest = moduleDigest
    const location = destination?.path
    const anchor = moduleAnchor
    const org = organization
    const actor = session?.actorId
    if (!plugin || !anchor || !actor || !location || view !== 'workspace' || !org ||
        !digest || !/^sha256:[a-f0-9]{64}$/.test(digest) ||
        !/^[a-z0-9][a-z0-9.-]+$/.test(plugin)) return
    moduleError = false
    const controller = new AbortController()
    const host = document.createElement('div')
    host.className = 'fp-app-host'
    anchor.append(host)
    let mounted: MountHandle | undefined
    const route = `/api/v1/plugins/${plugin}`
    const uri = `/api/v1/ui/${encodeURIComponent(org)}/${plugin}/${digest.slice(7)}`
    // A one-shot action reaches only the provider the member chose, in this organization, on its next mount.
    const chosen = pendingAction
    pendingAction = undefined
    const action = chosen?.plugin === plugin && chosen.organization === org
      ? Object.freeze({handler: chosen.handler, values: chosen.values}) : undefined
    const opened = pendingSource
    pendingSource = undefined
    const source = opened && opened.plugin === plugin && opened.organization === org && opened.actor === actor && location === '/content-source'
      ? Object.freeze({reference: opened.reference}) : undefined
    const menus = new Set<() => void>()
    const currentMount = () => !controller.signal.aborted && moduleId === plugin &&
      moduleDigest === digest && organization === org && session?.actorId === actor &&
      destination?.path === location && view === 'workspace'
    function subscribeProviders(point: string, listener: (providers: readonly string[]) => void) {
      if (controller.signal.aborted || typeof point !== 'string' || typeof listener !== 'function') return () => {}
      let previous: readonly string[] | undefined
      const update = (current: ActionCatalog) => {
        if (!currentMount()) return
        const ids = providersFor(current, plugin!, point)
        if (previous?.length === ids.length && previous.every((id, index) => id === ids[index])) return
        previous = ids
        try { listener(ids) } catch { /* one host cannot break refresh for the other observers */ }
      }
      const remove = () => {
        actionMenus.delete(update)
        menus.delete(remove)
      }
      actionMenus.add(update)
      menus.add(remove)
      untrack(() => update(actionCatalog))
      return remove
    }
    function mountActions(element: HTMLElement, options: {point: string; values: () => Readonly<Record<string, string>>}) {
      const point = typeof options?.point === 'string' ? options.point : ''
      const supply = options?.values
      if (controller.signal.aborted || !(element instanceof HTMLElement) || !host.contains(element) ||
          typeof supply !== 'function' || !/^[a-z0-9]+(?:[.-][a-z0-9]+)+$/.test(point)) return () => {}
      const menu = $state({actions: [] as ContextualAction[], message: '', busy: false})
      const update = (current: ActionCatalog) => { menu.actions = actionsFor(current, plugin!, point) }
      async function select(id: string) {
        if (menu.busy || controller.signal.aborted) return
        menu.busy = true
        menu.message = ''
        let supplied: unknown
        try { supplied = supply() } catch { supplied = null }
        try {
          // The action is looked up in a catalog fetched now, so a withdrawn action never navigates.
          const latest = catalogActions(await discovery.applications(org, refreshSignal(controller.signal)))
          if (controller.signal.aborted) return
          actionCatalog = latest
          const dispatch = prepareDispatch(latest, plugin!, point, id, supplied)
          if (dispatch === 'unavailable' || (typeof dispatch === 'object' && !launchable.some(app => app.pluginId === dispatch.provider))) {
            menu.message = 'This action is no longer available.'
          } else if (dispatch === 'invalid') {
            menu.message = 'This action cannot be used with this item.'
          } else {
            pendingAction = {organization: org, plugin: dispatch.provider, handler: dispatch.handler, values: dispatch.values}
            navigate({organization: org, plugin: dispatch.provider, path: '/'})
          }
        } catch {
          if (!controller.signal.aborted) menu.message = 'This action is no longer available.'
        } finally {
          menu.busy = false
        }
      }
      update(actionCatalog)
      const instance = mountComponent(ContextualActions, {target: element, props: {menu, select: id => void select(id)}})
      let removed = false
      const remove = () => {
        if (removed) return
        removed = true
        actionMenus.delete(update)
        menus.delete(remove)
        void Promise.resolve(unmountComponent(instance)).catch(() => {})
      }
      actionMenus.add(update)
      menus.add(remove)
      return remove
    }
    controller.signal.addEventListener('abort', () => { for (const remove of [...menus]) remove() }, {once: true})
    const requestFor = (id: string, signal: AbortSignal) => <T,>(path: string, options: RequestInit = {}) => {
      if (signal.aborted) return Promise.reject(new DOMException('Application closed', 'AbortError'))
      if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') ||
          path.split('?')[0].split('/').some(part => part === '..' || part === '.')) {
        return Promise.reject(new TypeError('Invalid application path'))
      }
      const headers = new Headers(options.headers)
      headers.set('X-FP-Organization', org)
      return request<T>(`/api/v1/plugins/${id}` + path, {...options, headers,
        signal: options.signal ? AbortSignal.any([options.signal, signal]) : signal})
    }
    // Both read the provider again, because its ID can come from a document that another member has written.
    async function currentProvider(id: unknown, interfaceId: string, major: number, signal: AbortSignal) {
      if (typeof id !== 'string') return
      const bounded = AbortSignal.any([signal, AbortSignal.timeout(5000)])
      const [providers, current] = await Promise.all([
        serviceProviders(org, plugin!, interfaceId, major, bounded), discovery.applications(org, bounded)])
      const provider = providers.find(one => one.pluginId === id)
      const entry = current.applications.find(app => app.pluginId === id)?.entryDigest
      return provider && entry && /^sha256:[a-f0-9]{64}$/.test(entry) ? {provider, entry} : undefined
    }
    const refused = () => Promise.reject(new DOMException('The member has to start this', 'NotAllowedError'))
    interface Question<Result> {
      heading: (provider?: string) => string; note?: string; failure: string; location: string; acting?: boolean
      offer: (answer: (value: unknown) => void, cancel: () => void) => Partial<MountContext>
      read: (value: unknown) => Result | undefined
    }
    // The page of a provider in a dialog above this application. One at a time, and only the member can start it.
    function ask<Result>(id: string, interfaceId: string, major: number, options: {signal?: AbortSignal} | undefined,
        question: Question<Result>): Promise<Result | null> {
      if (dialogOpen || !currentMount() || !navigator.userActivation.isActive) return refused()
      dialogOpen = true
      const end = new AbortController()
      const signal = AbortSignal.any([controller.signal, end.signal, ...options?.signal instanceof AbortSignal ? [options.signal] : []])
      return new Promise(resolve => {
        const dialog = mountComponent(ApplicationDialog<Result>, {target: document.body, props: {
          ...question, signal,
          find: async scope => {
            const found = await currentProvider(id, interfaceId, major, scope)
            if (!found) return
            const {provider, entry} = found
            return {
              name: provider.name,
              load: () => {
                loaded.set(provider.pluginId, entry)
                dialogProvider = {plugin: provider.pluginId, entry, end}
                return importApplication(`/api/v1/ui/${encodeURIComponent(org)}/${provider.pluginId}/${entry.slice(7)}`, scope) as Promise<ApplicationModule>
              },
              context: {route: `/api/v1/plugins/${provider.pluginId}`, organization: org,
                user: Object.freeze({actorId: actor!}), request: requestFor(provider.pluginId, scope)},
            }
          },
          closing: ended => { closing = Promise.allSettled([closing, ended]) },
          done: result => {
            dialogOpen = false
            dialogProvider = undefined
            // The focus is back in the host before it goes on.
            void tick().then(() => unmountComponent(dialog)).catch(() => {}).then(() => resolve(result))
          },
        }})
      })
    }
    const pickContent = (id: string, options?: {signal?: AbortSignal}): Promise<ContentChoice | null> =>
      ask(id, contentInterface, contentMajor, options, {
        heading: name => name ? 'Choose content from ' + name : 'Choose content',
        failure: 'The application could not offer its content.', location: '/content-picker', read: readChoice,
        offer: (choose, cancel) => ({contentPicker: Object.freeze({interface: contentInterface, major: contentMajor, choose, cancel})}),
      })
    async function askAssistant(id: string, given: AssistantRequest, options?: {signal?: AbortSignal}): Promise<AssistantResult | null> {
      const {text, use} = readRequest(given)
      const application = Object.freeze({pluginId: plugin!, name: catalog.find(app => app.pluginId === plugin)?.label ?? plugin!})
      return ask(id, assistantInterface, assistantMajor, options, {
        heading: name => name ? 'Assistant: ' + name : 'Assistant', note: 'Opened by ' + application.name + '.', acting: true,
        failure: 'The application gave no usable text.', location: '/text-assistant', read: readResult,
        offer: (finish, cancel) => ({textRequest: Object.freeze({interface: assistantInterface, major: assistantMajor, application, text, use, finish, cancel})}),
      })
    }
    async function openContent(id: string, reference: string): Promise<boolean> {
      if (!currentMount() || !navigator.userActivation.isActive) return refused()
      if (!validReference(reference)) return false
      try {
        const found = await currentProvider(id, contentInterface, contentMajor, controller.signal)
        if (!found || !currentMount()) return false
        navigate({organization: org, plugin: found.provider.pluginId, path: '/content-source'})
        pendingSource = {organization: org, plugin: found.provider.pluginId, actor: actor!, reference}
        return true
      } catch { return false }
    }
    async function loadModule() {
      try {
        loaded.set(plugin!, digest!)
        const module = await importApplication(uri, controller.signal) as ApplicationModule
        if (controller.signal.aborted) return
        if (typeof module.mount !== 'function') throw new TypeError('Missing mount export')
        const handle = await module.mount(host, {
          route, location,
          subscribeOptionalCapabilities: listener => {
            if (controller.signal.aborted) return () => {}
            let previous: string | undefined
            const receive: BindingListener = bindings => {
              const value = JSON.stringify(bindings)
              if (value === previous || !currentMount()) return
              previous = value
              try { listener(bindings) } catch { /* one module observer cannot break the Shell */ }
            }
            const unsubscribe = () => {
              bindingListeners.delete(receive)
              controller.signal.removeEventListener('abort', unsubscribe)
            }
            bindingListeners.add(receive)
            controller.signal.addEventListener('abort', unsubscribe, {once:true})
            receive(Object.freeze({...untrack(() => selectedModule?.optionalCapabilities)}))
            return unsubscribe
          },
          navigate: path => {
            if (controller.signal.aborted || !validApplicationPath(path)) return false
            navigate({organization: org, plugin: plugin!, path})
            return true
          },
          actions: Object.freeze({mount: mountActions, subscribeProviders}),
          content: Object.freeze({pick: pickContent, open: openContent}),
          textAssistant: Object.freeze({open: askAssistant}),
          ...(source ? {contentSource: source} : {}),
          services: applicationServices({organization: org, consumer: plugin!, signal: controller.signal}),
          ...(action ? {action} : {}),
          organization: org, signal: controller.signal, user: Object.freeze({actorId: actor!}),
          request: requestFor(plugin!, controller.signal),
        })
        if (typeof handle?.unmount !== 'function') throw new TypeError('Missing unmount callback')
        if (controller.signal.aborted) await handle.unmount()
        else mounted = handle
      } catch {
        if (!controller.signal.aborted) moduleError = true
        controller.abort()
        host.remove()
      }
    }
    void loadModule()
    return () => {
      controller.abort()
      host.remove()
      if (mounted) closing = Promise.allSettled([closing, Promise.resolve().then(() => mounted?.unmount())])
    }
  })

  async function signIn(event: SubmitEvent) {
    event.preventDefault()
    if (busy) return
    busy = true
    error = ''
    try {
      const authenticate = recovery ? localSession.recover : localSession.login
      session = await authenticate({login, password, code})
      recovery = false
      view = methods?.administration ? 'overview' : 'workspace'
    } catch (reason) {
      error = reason instanceof ApiError && reason.status === 429
        ? 'Too many attempts. Wait before trying again.'
        : reason instanceof ApiError && reason.status < 500
          ? recovery ? 'Check your sign-in name, password and recovery code.' : 'Check your sign-in name, password and verification code.'
          : recovery ? 'Sign-in is temporarily unavailable. This recovery code may be used up. Try another one.'
            : 'Sign-in is temporarily unavailable. Wait for a new verification code, then try again.'
    } finally {
      code = ''
      password = ''
      busy = false
    }
  }
  async function useFederation(providerId: string) {
    busy = true
    error = ''
    try {
      const {authorizationUrl} = await localSession.beginFederation(providerId)
      if (destination) {
        try { sessionStorage.setItem('fp.federation-return', workspaceAddress(destination)) } catch { /* optional */ }
      }
      window.location.assign(authorizationUrl)
    } catch {
      error = 'Federated sign-in is temporarily unavailable.'
      busy = false
    }
  }
  function reviewBinding(action: 'link'|'unlink'|'migrate') {
    bindingAction = action
    chosenProvider = signInProviders[0] ?? ''
    confirmFederatedLink = true
  }
  async function linkFederatedAccount() {
    if (busy || !chosenProvider) return
    busy = true
    error = ''
    try {
      const begin = {link: localSession.beginFederatedAccountLink, unlink: localSession.beginFederatedAccountUnlink,
        migrate: localSession.beginBindingMigration}[bindingAction]
      const {authorizationUrl} = await begin(chosenProvider)
      window.location.assign(authorizationUrl)
    } catch {
      confirmFederatedLink = false
      error = {link: 'Account linking is temporarily unavailable.', unlink: 'Account unlinking is temporarily unavailable.',
        migrate: 'Moving sign-in is temporarily unavailable.'}[bindingAction]
      busy = false
    }
  }
  async function usePasskey(event?: SubmitEvent) {
    event?.preventDefault()
    if (busy) return
    busy = true
    error = ''
    notice = ''
    try {
      if (event) {
        await enrollPasskey({login, password, code})
        enrollment = false
        notice = 'Passkey enrolled.'
      } else {
        session = await signInWithPasskey()
        view = methods?.administration ? 'overview' : 'workspace'
      }
    } catch {
      error = event ? 'Passkey enrollment could not be completed.' : 'Passkey sign-in could not be completed.'
    } finally {
      password = ''
      code = ''
      busy = false
    }
  }
  async function signOut() {
    if (busy) return
    busy = true
    error = ''
    notice = ''
    enrollment = false
    let reloading = false
    try {
      await localSession.logout()
      // The session has ended. Closing the application, which may store a last draft, only delays the reload.
      reloading = loaded.size > 0
      session = undefined
      pendingSource = undefined
      organizations = []
      organizationLabels = {}
      singleOrganization = false
      organization = ''
      view = methods?.administration ? 'overview' : 'workspace'
      if (reloading) reloadPage()
    } catch { error = 'Sign-out could not be confirmed. Try again.' }
    finally { busy = reloading }
  }
</script>

{#snippet colorMode(label: string)}
  <label class="fp-inline-field" data-setting={core.mode.id}>{label}
    <select disabled={personalLoading} value={theme} onchange={event => selectTheme(themeFrom(event.currentTarget.value))}>
      {#each core.mode.choices as mode}
        <option value={mode}>{mode[0].toUpperCase() + mode.slice(1)}</option>
      {/each}
    </select>
  </label>
{/snippet}

{#snippet densitySelector()}
  <label class="fp-inline-field" data-setting={core.density.id}>{core.density.title}
    <select disabled={personalLoading} value={density} onchange={event => selectDensity(event.currentTarget.value)}>
      {#each core.density.choices as value}
        <option {value}>{value[0].toUpperCase() + value.slice(1)}</option>
      {/each}
    </select>
  </label>
{/snippet}

<svelte:window onkeydown={handleMobileNavigationKey} />

<a class="fp-skip" href="#content" onclick={event => {
  event.preventDefault()
  document.getElementById('content')?.focus()
}}>Skip to content</a>
<header class="fp-topbar">
  <div class="fp-brand"><span class="fp-brand-mark" aria-hidden="true"></span> FuzzyPeanut
    {#if methods?.administration}<span class="fp-topbar-context">Administration</span>{/if}
  </div>
  <div class="fp-actions" role="group" aria-label="Workspace appearance">
  {#if session && !methods?.administration && organizationAppearance.allowOverrides}
    <label class="fp-inline-field">Palette
      <select disabled={personalLoading} value={selectedTheme} onchange={event => {
        const selected = event.currentTarget.value
        saveAppearance(selected, selected === 'custom' ? customTheme : null, typography)
      }}>
        <option value="default">FuzzyPeanut</option>
        <option value="ocean">Ocean</option>
        {#if customTheme}<option value="custom">{customTheme.name}</option>{/if}
      </select>
    </label>
  {/if}
  {@render colorMode('Theme')}
  </div>
</header>
<div class:fp-workspace={session} class:fp-nav-collapsed={collapsed && !methods?.administration}>
  {#if session}
    {#snippet mobileSummary()}
      <button type="button" class="fp-nav-toggle fp-nav-disclosure" bind:this={mobileDisclosure}
        aria-controls="workspace-navigation" aria-expanded={mobileOpen}
        aria-label={mobileOpen ? 'Hide workspace navigation' : 'Show workspace navigation'}
        onclick={() => mobileOpen = !mobileOpen}><span aria-hidden="true">☰</span></button>
      <div class="fp-nav-mobile-context">
        <strong>{view === 'account' || view === 'components' ? 'Account' : view === 'audit' ? 'Audit' : selectedModule?.label ?? 'Applications'}</strong>
        {#if organization}
          <span>{Object.hasOwn(organizationLabels, organization) ? organizationLabels[organization] : organizationLabel(organization)}</span>
        {/if}
      </div>
      <NavItem label="Account" icon="account" active={view === 'account' || view === 'components'} onclick={showAccount} />
    {/snippet}
    <Navigation collapsed={collapsed && !methods?.administration}
      mobileSummary={methods?.administration ? undefined : mobileSummary} {mobileOpen}>
      {#snippet children()}
        {#if !methods?.administration}
          <button type="button" class="fp-nav-toggle" aria-controls="workspace-navigation"
            aria-expanded={!collapsed} aria-label={collapsed ? 'Expand navigation' : 'Collapse navigation'}
            disabled={personalLoading} onclick={toggleNavigation}>{collapsed ? '›' : '‹'}</button>
        {/if}
        {#if organizations.length}
          <label class="fp-nav-context">Organization
            <select value={organization} onchange={(event) => selectOrganization(event.currentTarget.value)}>
              {#each organizations as member (member)}
                <option value={member} title={member}>{Object.hasOwn(organizationLabels, member) ? organizationLabels[member] : organizationLabel(member)}</option>
              {/each}
            </select>
          </label>
        {/if}
        {#if methods?.administration}
          <NavItem label="Overview" icon="applications" active={view === 'overview'} onclick={() => view = 'overview'} />
          {#if methods.accountAdministration}
            <NavItem label="Manage accounts" icon="account" active={view === 'accounts'} onclick={() => view = 'accounts'} />
          {/if}
          <NavItem label="Server settings" icon="applications" active={view === 'serverSettings'} onclick={() => view = 'serverSettings'} />
          {#if membershipStatus === 'ready' && !singleOrganization}
            <NavItem label="Organization settings" icon="groups" active={view === 'organization'} onclick={() => view = 'organization'} />
          {/if}
          <NavItem label="Membership" icon="groups" active={view === 'members'} onclick={() => view = 'members'} />
          <NavItem label="Groups" icon="groups" active={view === 'groups'} onclick={() => view = 'groups'} />
          <NavItem label="Group permissions" icon="groups" active={view === 'permissions'} onclick={() => view = 'permissions'} />
          <NavItem label="Application access" icon="groups" active={view === 'access'} onclick={() => view = 'access'} />
          {#if methods.pluginAdministration}
            <NavItem label="Manage plugins" icon="applications" active={view === 'plugins'} onclick={() => view = 'plugins'} />
            {#if methods.pluginAdmission}
              <NavItem label="Available plugins" icon="applications" active={view === 'available'} onclick={() => view = 'available'} />
            {/if}
            <NavItem label="Sources" icon="applications" active={view === 'sources'} onclick={() => view = 'sources'} />
            <NavItem label="Publishers" icon="applications" active={view === 'publishers'} onclick={() => view = 'publishers'} />
            <NavItem label="Capability providers" icon="applications" active={view === 'providers'} onclick={() => view = 'providers'} />
            <NavItem label="Connections between applications" icon="applications" active={view === 'connections'} onclick={() => view = 'connections'} />
          {/if}
        {:else}
          {#snippet applicationLink(application: ApplicationSummary)}
            {@const next = {organization, plugin: application.pluginId, path:'/'}}
            <NavItem label={application.label} icon={applicationIcon(application.pluginId)} href={workspaceAddress(next)}
              active={view === 'workspace' && selectedModule?.pluginId === application.pluginId}
              onfollow={event => followApplication(event, next)} />
          {/snippet}
          {#key navigationPreferenceKey}
            <ApplicationNavigation applications={launchable}
              {expanded} loading={personalLoading} onchange={next => {expanded = next; persistAppearance()}}
              active={view === 'workspace' ? selectedModule?.pluginId : undefined} {applicationLink} />
          {/key}
          <NavItem label="Applications" icon="applications" active={view === 'workspace' && !destination}
            onclick={() => navigate()} />
        {/if}
        {#if auditAllowed}
          <NavItem label="Audit" icon="audit" active={view === 'audit'} onclick={() => { auditCursor = 0; auditFilter = {}; view = 'audit'; closeMobileNavigation() }} />
        {/if}
        <NavItem label="Account" icon="account" active={view === 'account' || view === 'components'} onclick={showAccount} />
      {/snippet}
      {#snippet footer()}<NavItem label="Sign out" icon="exit" disabled={busy} onclick={signOut} />{/snippet}
    </Navigation>
  {/if}
  <main id="content" tabindex="-1" class="fp-main" class:fp-application-main={!!selectedModule && view === 'workspace'}>
    {#if error}<Status kind="error">{error}</Status>{/if}
    {#if notice}<Status kind="success">{notice}</Status>{/if}
    {#if mfaWarning}
      <Status kind="info">Warning: your identity provider did not report multi-factor authentication for this sign-in.
        Require multi-factor authentication for administrators in your identity provider's configuration.</Status>
    {/if}
    {#if phase === 'loading'}
      <Status kind="loading">Checking your session…</Status>
    {:else if phase === 'unavailable'}
      <PageHeader title="Session unavailable" />
      <Status kind="error">The identity service could not confirm your session.</Status>
      <Button onclick={() => load()}>Retry</Button>
    {:else if !session && enrolling && methods?.localEnrollment}
      <div class="fp-auth-brand"><span class="fp-brand-mark" aria-hidden="true"></span></div>
      <Enrollment initialToken={invitationToken} onexit={() => { enrolling = false; invitationToken = '' }} />
    {:else if !session && enrolling && methods?.federatedInvitations}
      <div class="fp-auth-brand"><span class="fp-brand-mark" aria-hidden="true"></span></div>
      <FederatedInvitation initialToken={invitationToken} onexit={() => { enrolling = false; invitationToken = '' }} />
    {:else if !session}
      <section class="fp-signin">
        <div class="fp-auth-brand"><span class="fp-brand-mark" aria-hidden="true"></span></div>
      <PageHeader title="Sign in" />
      <div class="fp-panel">
      {#if methods?.local}
      <form class="fp-form" onsubmit={signIn}>
        <label>Sign-in name<input bind:value={login} name="username" autocomplete="username" required maxlength="128"></label>
        <label>Password<input bind:value={password} name="password" type="password" autocomplete="current-password" maxlength="512" required></label>
        {#if recovery}
          <label>Recovery code<input bind:value={code} name="code" type="password" autocomplete="off" maxlength="43" pattern={'[A-Za-z0-9_\u005C-]{43}'} required></label>
        {:else}
          <label>Verification code<input bind:value={code} name="code" inputmode="numeric" autocomplete="one-time-code" minlength="6" maxlength="6" pattern={'[0-9]{6}'} required></label>
        {/if}
        <Button primary type="submit" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</Button>
        <Button disabled={busy} onclick={() => { recovery = !recovery; code = ''; error = '' }}>
          {recovery ? 'Use a verification code' : 'Use a recovery code'}
        </Button>
        {#if supportsPasskeys()}<Button disabled={busy} onclick={() => usePasskey()}>Sign in with a passkey</Button>{/if}
      </form>
      {#if methods.localEnrollment}<Button onclick={() => { enrolling = true; error = '' }}>Use an enrollment invitation</Button>{/if}
      {/if}
      {#if signInProviders.length === 1}
        <Button disabled={busy} onclick={() => useFederation(signInProviders[0])}>Sign in with your identity provider</Button>
      {:else}
        {#each signInProviders as provider (provider)}
          <Button disabled={busy} onclick={() => useFederation(provider)}>Sign in with {provider}</Button>
        {/each}
      {/if}
      {#if methods?.federatedInvitations}<Button onclick={() => { enrolling = true; error = '' }}>Use an enrollment invitation</Button>{/if}
      {#if methods && !methods.local && !signInProviders.length}
        <Status kind="empty">This installation has no configured sign-in method.</Status>
      {/if}
      </div>
      </section>
    {:else if view === 'account'}
      <PageHeader title="Account" description="Manage your current session and sign-in options." />
      <section class="fp-panel">
      <h2>Session</h2>
      {#if accountName}<dl class="fp-facts"><dt>Display name</dt><dd>{accountName}</dd></dl>{/if}
      <dl class="fp-facts"><dt>Session expires</dt><dd><time datetime={session.expiresAt}>{new Date(session.expiresAt).toLocaleString()}</time></dd></dl>
      <details class="fp-details">
        <summary>Account details</summary>
        <dl class="fp-facts"><dt>Platform account ID</dt><dd>{session.actorId}</dd></dl>
      </details>
      </section>
      {#if !methods?.administration}
        <h2>Personal settings</h2>
        <section class="fp-panel" aria-label="Appearance">
          <h3>Appearance</h3>
          {#if appearanceStatus}<Status>{appearanceStatus}</Status>{/if}
          {#key navigationPreferenceKey}
            <AppearanceSettings selected={selectedTheme} custom={customTheme} {typography}
              policy={personalLoading ? undefined : policy} save={saveAppearance} />
          {/key}
          {@render colorMode(core.mode.title)}
          <label class="fp-inline-field" data-setting={core.navigation.id}>
            <input type="checkbox" checked={!collapsed} disabled={personalLoading} onchange={toggleNavigation}>
            {core.navigation.title}
          </label>
          {@render densitySelector()}
        </section>
      {/if}
      {#if !methods?.administration && organization && catalogOrganization === organization && catalog.some(app=>app.hasSettings)}
        <section class="fp-panel" aria-label="Application settings">
          <h2>Application settings</h2>
          <p>Administrators with diagnostic access can view effective settings. Private settings show only whether a value is set.</p>
          <div class="fp-actions">
            {#each catalog.filter(app=>app.hasSettings) as application (application.pluginId)}
              {#key JSON.stringify([session.actorId,organization,application.entryDigest])}
                <PersonalApplication {organization} {application} />
              {/key}
            {/each}
          </div>
        </section>
      {/if}
      {#if organization}
        {#key JSON.stringify([session.actorId,organization])}<SettingsAccess {organization} />{/key}
      {/if}
      <!-- Native credentials exist only with fp_auth (PRD 0041: none with an external identity provider). -->
      {#if methods?.local}
      <section class="fp-panel" aria-label="Sign-in options">
      <h2>Sign-in options</h2>
      {#if supportsPasskeys()}
        {#if enrollment}
          <h2>Enroll a passkey</h2>
          <form class="fp-form" onsubmit={usePasskey}>
            <label>Sign-in name<input bind:value={login} autocomplete="username" maxlength="128" required></label>
            <label>Password<input bind:value={password} type="password" autocomplete="current-password" maxlength="512" required></label>
            <label>Verification code<input bind:value={code} inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern={'[0-9]{6}'} required></label>
            <Button type="submit" primary disabled={busy}>Verify and enroll</Button>
            <Button disabled={busy} onclick={() => { enrollment = false; password = ''; code = '' }}>Cancel</Button>
          </form>
        {:else}
          <Button disabled={busy} onclick={() => { enrollment = true; error = ''; notice = '' }}>Enroll a passkey</Button>
        {/if}
      {/if}
      </section>
      {/if}
      {#if methods?.local}<RecoveryCodes />{/if}
      {#if signInProviders.length && (methods?.federatedAccountLinking || methods?.federatedAccountUnlinking
        || methods?.federatedAccountMigration)}
        <section class="fp-panel">
          {#if methods?.federatedAccountLinking}<Button onclick={() => reviewBinding('link')}>Link an identity provider</Button>{/if}
          {#if methods?.federatedAccountUnlinking}<Button onclick={() => reviewBinding('unlink')}>Unlink an identity provider</Button>{/if}
          {#if methods?.federatedAccountMigration}<Button onclick={() => reviewBinding('migrate')}>Move sign-in to another provider</Button>{/if}
        </section>
        <Dialog bind:open={confirmFederatedLink} title={{link: 'Link an identity provider', unlink: 'Unlink an identity provider',
          migrate: 'Move sign-in to another provider'}[bindingAction]}>
          {#if bindingAction === 'unlink'}
            <p>Verify the identity you want to remove. Sessions using that identity will end. Start this action from a different sign-in method.</p>
          {:else if bindingAction === 'migrate'}
            <p>Sign in at the selected provider with the identity that replaces your current sign-in method. Your current
              sign-in method is then removed and its sessions, including this one, end. Your account, organizations,
              permissions and history stay the same. An identity that already belongs to an account is refused.</p>
          {:else}
            <p>Sign in with your identity provider to add it as a sign-in method for this account.</p>
          {/if}
          {#if signInProviders.length > 1}
            <label class="fp-inline-field">Identity provider
              <select bind:value={chosenProvider}>
                {#each signInProviders as provider (provider)}<option value={provider}>{provider}</option>{/each}
              </select>
            </label>
          {/if}
          <Button primary onclick={linkFederatedAccount} disabled={busy || !chosenProvider}>Continue to identity provider</Button>
        </Dialog>
      {/if}
      <details class="fp-panel fp-details">
        <summary>Developer tools</summary>
        <Button onclick={() => view = 'components'}>Component catalog</Button>
      </details>
    {:else if view === 'overview'}
      <Overview accounts={!!methods?.accountAdministration} plugins={!!methods?.pluginAdministration}
        certificatesExpireAt={methods?.certificatesExpireAt}
        open={next => view = next === 'organization' && singleOrganization ? 'serverSettings' : next as View} />
    {:else if (view === 'serverSettings' || view === 'organization') && methods?.administration}
      {#key organization}
        {#if view === 'serverSettings'}
          {#key session.actorId}<ServerSettings {organization} single={singleOrganization} signIn={!!methods.authenticationPolicyAdministration} />{/key}
          {#if methods.authenticationPolicyAdministration && organization}
            {#key providerRevision}
              <AuthenticationPolicy {organization} server single={singleOrganization} onchanged={refreshProviderChoices} />
            {/key}
            {#if methods.providerAdministration}
              <ProviderAdministration {organization} onchanged={() => {
                providerRevision++
                refreshProviderChoices()
              }} />
            {/if}
          {/if}
        {:else}
          <PageHeader title="Organization settings" description="Manage settings for the selected organization." />
        {/if}
        {#if view === 'organization' || singleOrganization}
          <OrganizationProfile {organization} single={singleOrganization} />
          {#if methods.authenticationPolicyAdministration}
            {#key methods}
              <AuthenticationPolicy {organization} single={singleOrganization} testProviders={signInProviders}
                providerAdministration={methods.providerAdministration} />
            {/key}
          {/if}
        {/if}
        {#if organization}
          {#if view === 'serverSettings'}
            <ManagedApplications {organization} level="server" />
          {/if}
          {#if view === 'organization' || singleOrganization}
            {#key singleOrganization}
              <ManagedApplications {organization} level="organization" single={singleOrganization} chooseProvider={() => view = 'providers'} />
              {#key session.actorId}<MemberSettings {organization} actor={session.actorId} />{/key}
            {/key}
          {/if}
        {/if}
      {/key}
    {:else if view === 'members'}
      {#key organization}<OrganizationMembers {organization}
        inviteAvailable={!!(methods?.accountAdministration && methods?.invitations)} />{/key}
    {:else if view === 'groups'}
      {#key organization}<Groups {organization} />{/key}
    {:else if view === 'permissions'}
      {#key organization}<GroupPermissions {organization} />{/key}
    {:else if view === 'access'}
      {#key organization}<ApplicationAccess {organization} />{/key}
    {:else if view === 'plugins' && methods?.pluginAdministration}
      {#key organization}<Plugins {organization} admissionAvailable={methods.pluginAdmission}
        uninstallAvailable={methods.pluginUninstall} chooseProvider={() => view = 'providers'} />{/key}
    {:else if view === 'available' && methods?.pluginAdministration && methods.pluginAdmission}
      {#key organization}<Available {organization} chooseProvider={() => view = 'providers'} />{/key}
    {:else if view === 'sources' && methods?.pluginAdministration}
      {#key organization}<Sources {organization} />{/key}
    {:else if view === 'publishers' && methods?.pluginAdministration}
      {#key organization}<Publishers {organization} />{/key}
    {:else if view === 'providers' && methods?.pluginAdministration}
      {#key organization}<CapabilityProviders {organization} />{/key}
    {:else if view === 'connections' && methods?.pluginAdministration}
      {#key organization}<ApplicationConnections {organization} actor={session?.actorId}
        organizationName={Object.hasOwn(organizationLabels, organization) ? organizationLabels[organization] : organizationLabel(organization)} />{/key}
    {:else if view === 'accounts' && methods?.accountAdministration}
      <Accounts enrollmentAvailable={!!methods.invitations} resetAvailable={!!methods.localEnrollment}
        roleAdministrationAvailable={methods.accountRoleAdministration} providerStepUp={methods.administratorStepUp === 'provider'} />
    {:else if view === 'audit'}
      <PageHeader title="Security audit" description="Review security activity for the selected organization." />
      {#if auditVerified && auditVerified === organization && !auditError}
        {#key organization}<AuditTools {organization} filter={auditFilter}
          onapply={filter => { auditFilter = filter; auditCursor = 0 }} />{/key}
      {/if}
      {#if auditError}
        <Status kind="error">Access to the audit ledger could not be verified.</Status>
      {:else if !audit}
        <Status kind="loading">Loading audit records…</Status>
      {:else if !audit.items.length}
        <Status kind="empty">{Object.values(auditFilter).some(Boolean) ? 'No audit records match these filters.' : 'No audit records on this page.'}</Status>
      {:else}
        <Table caption="Organization security events" columns={['Time','Actor','Action','Target','Outcome']} rows={audit.items}>
          {#snippet row(item)}
            <td class="fp-numeric"><time datetime={item.occurredAt}>{new Date(item.occurredAt).toLocaleString()}</time></td>
            <td><details class="fp-details"><summary>{item.actorId === session?.actorId ? 'You' : 'Actor details'}</summary>{item.actorId}</details></td>
            <td title={item.action}>{readableLabel(item.action.replaceAll('.', ' '))}</td><td>{item.target === organization ? organizationLabel(item.target) : item.target}
              {#if item.consumer && item.provider}<br><span class="fp-hint">{item.consumer} to {item.provider}</span>{/if}</td>
            <td>{readableLabel(item.outcome)}{#if item.code}<br><code>{item.code}</code>{/if}</td>
          {/snippet}
        </Table>
        <Toolbar label="Audit pagination">
          <Button disabled={!auditCursor} onclick={() => auditCursor = 0}>First page</Button>
          <Button disabled={audit.nextSequence === null} onclick={() => auditCursor = audit?.nextSequence ?? auditCursor}>Next page</Button>
        </Toolbar>
      {/if}
    {:else if view === 'components'}
      <PageHeader title="Component catalog" description="Preview the shared controls in the current theme and density.">
        {#snippet actions()}<Button onclick={() => view = 'account'}>Back to Account</Button>{/snippet}
      </PageHeader>
      <StylingReference />
      <Toolbar label="Catalog settings">
        {@render densitySelector()}
        <Button primary onclick={() => example = true}>Open example dialog</Button>
        <Button disabled>Disabled example</Button>
      </Toolbar>
      <Table caption="Theme token previews" columns={['Token', 'Example']} rows={[
        {label:'Muted text', example:'Secondary information', error:false},
        {label:'Error', example:'An action failed', error:true}
      ]}>
        {#snippet row(item)}
          <th scope="row">{item.label}</th><td class:fp-danger={item.error} class:fp-subtle={!item.error}>{item.example}</td>
        {/snippet}
      </Table>
      <Tabs label="Component examples" labels={['Split pane','Menu and status']}>
        {#snippet panel(tab)}
          {#if tab === 0}
            <SplitPane>
              {#snippet left()}<strong>Navigation pane</strong>{/snippet}
              {#snippet right()}<p>No item is selected.</p>{/snippet}
            </SplitPane>
          {:else}
            <Menu label="Example actions"><Button onclick={() => example = true}>Show example dialog</Button></Menu>
            <Status>Example status message</Status>
          {/if}
        {/snippet}
      </Tabs>
      <Dialog bind:open={example} title="Example dialog"><p>Press Escape or use Close to return to the catalog.</p></Dialog>
    {:else}
      {#if selectedModule}
        <section class="fp-app-workspace" aria-label={selectedModule.label}>
          {#if moduleError}
            <PageHeader title={selectedModule.label} />
            <Status kind="error">The application could not be loaded.</Status>
          {/if}
          <div class="fp-app-root" bind:this={moduleAnchor}></div>
        </section>
      {:else}
      <PageHeader title="Applications" description={organization ? organizationLabel(organization) : undefined} />
      {#if membershipStatus === 'loading'}
        <Status kind="loading">Loading organizations…</Status>
      {:else if membershipStatus === 'unavailable'}
        <Status kind="error">Organization membership could not be verified.</Status>
      {:else if destination && !organizations.includes(destination.organization)}
        <Status kind="error">This application is unavailable.</Status>
      {:else if !organization}
        <Status kind="empty">Your account does not have an eligible organization.</Status>
      {:else if catalogStatus === 'loading'}
        <Status kind="loading">Loading applications…</Status>
      {:else if catalogStatus === 'unavailable'}
        <Status kind="error">The authorized application catalog is unavailable.</Status>
      {:else if destination}
        <Status kind="error">This application is unavailable.</Status>
      {:else if !catalog.length}
        <Status kind="empty">No applications are available in this organization.</Status>
      {:else}
        <Table caption="Available applications" columns={['Application','Access']} rows={catalog}>
          {#snippet row(app)}
            <th scope="row">{app.label}</th><td>
              {app.entryDigest ? 'Available in navigation' : 'No approved frontend is available'}
            </td>
          {/snippet}
        </Table>
      {/if}
      {/if}
    {/if}
  </main>
</div>
