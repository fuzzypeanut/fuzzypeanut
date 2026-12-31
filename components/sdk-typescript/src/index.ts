import type {CapabilityStatus, EventEnvelope, ResourceReference} from './authorization.js'
export type {CapabilityAvailability, CapabilityStatus, EventEnvelope, ResourceReference} from './authorization.js'
export function encodeEventEnvelope(envelope: EventEnvelope): string {
  return JSON.stringify(envelope)
}
export interface Session { actorId: string; expiresAt: string; displayName?: string }
export interface LocalCredentials { login: string; password: string; code: string }

export {ApiError, capabilityPath, isCanonicalApiPath, OUTCOME_UNKNOWN, PAGE_LIMIT, pageLimit, pages, request, type OperationOptions, type Page} from './transport.js'
import {ApiError, request} from './transport.js'
import * as shell from './shell.js'
import * as appearance from './appearance.js'
export {shell, appearance}
export * as settings from './settings.js'
export * as pluginSettings from './plugin-settings.js'
export * as content from './content.js'
export * as contentSources from './content-sources.js'
export * as textAssistant from './text-assistant.js'

export interface AuthenticationMethods {
  local: boolean
  federated: boolean
  /** Configured OIDC adapters whose provider is enabled: the providers the sign-in page offers. */
  providers?: string[]
  federatedAccountLinking?: boolean
  federatedAccountUnlinking?: boolean
  federatedAccountMigration?: boolean
  administration: boolean
  accountAdministration?: boolean
  localEnrollment?: boolean
  accountRoleAdministration?: boolean
  authenticationPolicyAdministration?: boolean
  providerAdministration?: boolean
  pluginAdministration?: boolean
  pluginAdmission?: boolean
  pluginUninstall?: boolean
  /** Invitations can be issued here (PRD 0041). */
  invitations?: boolean
  /** Invitations are accepted by signing in at the installation's OIDC provider; there is no fp_auth (PRD 0041). */
  federatedInvitations?: boolean
  /** How an administrator change is confirmed: local password and TOTP, or a fresh provider sign-in (PRD 0041). */
  administratorStepUp?: 'local' | 'provider'
  /** Connected-device passwords can be issued (false without fp_auth). */
  deviceCredentials?: boolean
  /** Administrative Shell only: when the first TLS certificate of the installation expires (RFC 3339). */
  certificatesExpireAt?: string
}

const etag = (revision: number) => `"${revision}"`

export const localSession = {
  methods: (signal?: AbortSignal): Promise<AuthenticationMethods> => shell.authenticationMethods({signal}),
  beginFederation: (providerId: string) => shell.beginFederation({body: {providerId}}),
  beginFederatedAccountLink: (providerId: string) => shell.beginFederatedAccountLink({body: {providerId}}),
  beginFederatedAccountUnlink: (providerId: string) => shell.beginFederatedAccountUnlink({body: {providerId}}),
  /** Moves this account's sign-in to an unclaimed identity at another provider, proven at the provider. */
  beginBindingMigration: (providerId: string) => shell.beginFederatedAccountMigration({body: {providerId}}),
  /** PRD 0041: accepts an invitation by signing in at the installation's OIDC provider. */
  acceptInvitation: (token: string) => shell.beginFederatedInvitation({body: {token}}),
  current: (signal?: AbortSignal): Promise<Session> => shell.currentSession({signal}),
  login: (credentials: LocalCredentials): Promise<Session> => shell.localLogin({body: credentials}),
  recover: (credentials: LocalCredentials): Promise<Session> => shell.localRecover({body: credentials}),
  rotateRecoveryCodes: (credentials: LocalCredentials, signal?: AbortSignal) =>
    shell.rotateLocalRecoveryCodes({body: credentials}, {signal}),
  /** Starts a replacement ceremony. `code` is a current authenticator code or an unused recovery code. */
  replaceAuthenticator: (credentials: LocalCredentials, signal?: AbortSignal) =>
    shell.beginLocalAuthenticatorReplacement({body: credentials}, {signal}),
  confirmAuthenticatorReplacement: (command: {ceremonyId: string; code: string}, signal?: AbortSignal) =>
    shell.confirmLocalAuthenticatorReplacement({body: command}, {signal}),
  cancelAuthenticatorReplacement: (ceremonyId: string, signal?: AbortSignal) =>
    shell.cancelLocalAuthenticatorReplacement({body: {ceremonyId}}, {signal}),
  changePassword: (credentials: LocalCredentials & {newPassword:string}, signal?: AbortSignal) =>
    shell.changeLocalPassword({body: credentials}, {signal}),
  listPasskeys: (login:string, signal?:AbortSignal) => shell.listLocalPasskeys({body: {login}}, {signal}),
  removePasskey: (credentials: LocalCredentials & {keyId:string}, signal?:AbortSignal) =>
    shell.removeLocalPasskey({body: credentials}, {signal}),
  removePasskeys: (credentials: LocalCredentials, signal?: AbortSignal) =>
    shell.removeLocalPasskeys({body: credentials}, {signal}),
  prepareEnrollment: (token: string, signal?: AbortSignal) => shell.beginLocalEnrollment({body: {token}}, {signal}),
  finishEnrollment: (command: LocalCredentials & {token: string; setupToken: string}, signal?: AbortSignal) =>
    shell.finishLocalEnrollment({body: command}, {signal}),
  logout: () => shell.localLogout()
}

export interface ApplicationSummary { pluginId: string; label: string; entryDigest: string | null; navigationParent?: string; hasSettings?: boolean; optionalCapabilities?: Record<string, string> }
/** A contextual action this member may use (contracts/contextual-actions-v1.md). */
export interface ContextualAction { id: string; host: string; point: string; pointVersion: string; provider: string; label: string; order: number; handler: string; context: string[] }
/** Field constraints of a served point, from its signed version 1 contract. */
export interface PointFields { fields: Record<string, {maxLength: number; format?: 'uuid' | 'email'}> }
export interface ApplicationCatalog { applications: ApplicationSummary[]; actions?: ContextualAction[]; points?: Record<string, PointFields>
  /** Left out of `applications` only because they do not answer now. For the Shell, which keeps the page open for them. */
  waiting?: {pluginId: string; entryDigest: string}[] }

export const discovery = {
  organizations: (signal?: AbortSignal) => shell.listOrganizations({signal}),
  applications: (organization: string, signal?: AbortSignal): Promise<ApplicationCatalog> =>
    shell.listApplications({organization}, {signal})
}

export interface MountContext {
  organization: string
  user: Readonly<Pick<Session, 'actorId'>>
  route: string
  /** Application-relative workspace location, distinct from the API route. */
  location?: string
  /** Subscribe to authority-filtered optional binding versions. Absence means unavailable. */
  subscribeOptionalCapabilities?: (listener: (bindings: Readonly<Record<string, string>>) => void) => () => void
  /** Navigates within this application. A successful navigation can remount the module. */
  navigate?: (relativePath: string) => boolean
  /**
   * Contextual actions 1.0.0: the Shell renders the actions other applications contribute to one of this application's
   * own extension points into `element`, and keeps them current. `values` is called at the moment of a click. Returns
   * the function that removes the menu. Absent when the Shell offers no contextual actions.
   */
  actions?: {
    mount(element: HTMLElement, options: {point: string; values: () => Readonly<Record<string, string>>}): () => void
    /** Current member-authorized contributors to this host's point, once per provider. Returns an unsubscribe function. */
    subscribeProviders?: (point: string, listener: (providers: readonly string[]) => void) => () => void
  }
  /** Requests of the member to other applications. Absent where the module may not make any, as in a dialog of another application. */
  services?: ApplicationServices
  /** A one-shot contextual action this application contributed and the member chose. The values are untrusted input. */
  action?: Readonly<{handler: string; values: Readonly<Record<string, string>>}>
  /**
   * Content of other applications (contracts/content-picker-v1.md). Only an action of the member may start these. Absent
   * when the Shell does not offer them.
   */
  content?: Readonly<{
    pick(pluginId: string, options?: {signal?: AbortSignal}): Promise<{reference: string; name: string; live: boolean} | null>
    /** Leaves this application. False when the source cannot be opened. */
    open(pluginId: string, reference: string): Promise<boolean>
  }>
  /** This application offers its content in a dialog of the Shell, at the location /content-picker. */
  contentPicker?: Readonly<{interface: 'fp.content.provider'; major: 1
    choose(choice: {reference: string; name: string; live: boolean}): void; cancel(): void}>
  /** The member opens the source of content, at the location /content-source. The reference is untrusted input. */
  contentSource?: Readonly<{reference: string}>
  /**
   * The assistant (contracts/text-assistant-v1.md). Only an action of the member may start it. Null without a proposal.
   * The result is untrusted text. Absent when the Shell does not offer it.
   */
  textAssistant?: Readonly<{
    open(pluginId: string, request: {text: string; use: 'replace' | 'insert'}, options?: {signal?: AbortSignal}): Promise<{text: string} | null>
  }>
  /** This application is the assistant in a dialog of the Shell, at the location /text-assistant. */
  textRequest?: Readonly<{interface: 'fp.ai.text-generation'; major: 1; application: Readonly<{pluginId: string; name: string}>
    text: string; use: 'replace' | 'insert'; finish(result: {text: string}): void; cancel(): void}>
  signal: AbortSignal
  request: <T>(relativePath: string, options?: RequestInit) => Promise<T>
}

/** Calls to other applications from a module, contracts/services/v1.md. They need the member's access and no grant. */
export interface ApplicationServices {
  /** The providers of an interface that this application consumes, for this member, read now. */
  providers(interfaceId: string, major: number): Promise<{pluginId: string; name: string; version: string}[]>
  /**
   * A request for one of the interface's operations for browsers, with the status and body that the provider answers.
   * Without that provider or operation it fails with the ApiError code PROVIDER_UNAVAILABLE or OPERATION_UNKNOWN before
   * anything is sent. A change whose answer is lost fails with OPERATION_OUTCOME_UNKNOWN. Reading the body fails when it is longer than `maxBytes`, at most and by default 4 MiB.
   */
  request(pluginId: string, interfaceId: string, major: number, path: string,
    options?: RequestInit & {maxBytes?: number}): Promise<Response>
}

/** A grant for calls without a member, from one application to one destination of another. */
export interface ServiceGrant {
  grantId: string
  revision: number
  consumer: string
  provider: string
  interface: string
  major: number
  destinationId: string
  directions: ('call' | 'return')[]
  state: 'requested' | 'valid' | 'paused' | 'withdrawn'
  reason?: string
  createdAt: string
  createdBy: string
  confirmedAt?: string
  confirmedBy?: string
  /** Only for a request. */
  expiresAt?: string
  lastSuccessAt?: string
  lastFailureAt?: string
  lastFailureCode?: string
}
export type ServiceGrantRequest = Pick<ServiceGrant, 'consumer' | 'provider' | 'interface' | 'major' | 'destinationId' | 'directions'>
/** A grant with the names that the Administrative Shell shows. The label needs this administrator's own access. */
export interface Connection { grant: ServiceGrant; consumerName: string; providerName: string; destinationLabel?: string; requesterName?: string }

function inOrganization(organization: string, options: RequestInit = {}): RequestInit {
  return {...options, headers: {'X-FP-Organization': organization}}
}
function grantPath(base: string, grant: Pick<ServiceGrant, 'grantId' | 'revision'>): string {
  return `${base}/${encodeURIComponent(grant.grantId)}?revision=${encodeURIComponent(grant.revision)}`
}

/** Grants in the page of an application, for a member with platform.connections.manage. Nothing here confirms one. */
export const serviceGrants = {
  list: async (organization: string, consumer?: string, signal?: AbortSignal): Promise<ServiceGrant[]> =>
    (await request<{grants: ServiceGrant[]}>('/api/v1/services/grants' + (consumer === undefined ? '' : `?consumer=${encodeURIComponent(consumer)}`),
      inOrganization(organization, {signal}))).grants,
  /** Reuse the request ID to repeat a request whose answer was lost. */
  request: (organization: string, requestId: string, wanted: ServiceGrantRequest, signal?: AbortSignal): Promise<ServiceGrant> =>
    request('/api/v1/services/grants', inOrganization(organization, {method: 'POST', body: JSON.stringify({requestId, ...wanted}), signal})),
  withdraw: (organization: string, grant: Pick<ServiceGrant, 'grantId' | 'revision'>, signal?: AbortSignal): Promise<ServiceGrant> =>
    request(grantPath('/api/v1/services/grants', grant), inOrganization(organization, {method: 'DELETE', signal}))
}

/** The same grants in the Administrative Shell, the only place where one is confirmed. */
export const connections = {
  list: async (organization: string, signal?: AbortSignal): Promise<Connection[]> =>
    (await request<{connections: Connection[]}>('/api/v1/admin/connections', inOrganization(organization, {signal}))).connections,
  confirm: (organization: string, grant: Pick<ServiceGrant, 'grantId' | 'revision'>, signal?: AbortSignal): Promise<ServiceGrant> =>
    request(`/api/v1/admin/connections/${encodeURIComponent(grant.grantId)}/confirm`,
      inOrganization(organization, {method: 'POST', body: JSON.stringify({revision: grant.revision}), signal})),
  withdraw: (organization: string, grant: Pick<ServiceGrant, 'grantId' | 'revision'>, signal?: AbortSignal): Promise<ServiceGrant> =>
    request(grantPath('/api/v1/admin/connections', grant), inOrganization(organization, {method: 'DELETE', signal}))
}

export interface MountHandle { unmount(): void | Promise<void> }
/** Reserved optional bindings in contracts/ai/v1.md. No inference API is implied. */
export const aiCapabilities = Object.freeze([
  'fp.ai.text-generation', 'fp.ai.conversation', 'fp.ai.structured-output', 'fp.ai.embeddings',
  'fp.ai.reranking', 'fp.ai.classification', 'fp.ai.translation', 'fp.ai.vision',
  'fp.ai.document-understanding', 'fp.ai.ocr', 'fp.ai.speech-recognition',
  'fp.ai.speech-synthesis', 'fp.ai.image-generation', 'fp.ai.tool-calling'
] as const)
export type AiCapability = typeof aiCapabilities[number]

/** Register a contribution for the exact capability versions verified by the host.
 * Release the contribution when its signal aborts. This never authorizes an operation. */
export function registerWorkWithAI(
  context: Pick<MountContext, 'signal' | 'subscribeOptionalCapabilities'>,
  required: Readonly<Partial<Record<AiCapability, string>>>,
  show: (label: 'Work with AI', signal: AbortSignal) => void
): () => void {
  const entries = Object.entries(required)
  if (!context.subscribeOptionalCapabilities || context.signal.aborted || !entries.length ||
      entries.some(([key, version]) => !aiCapabilities.includes(key as AiCapability) ||
        typeof version !== 'string' || !version.trim())) return () => {}

  let active: AbortController | undefined
  let closed = false
  function withdraw() {
    const previous = active
    active = undefined
    previous?.abort()
  }
  const unsubscribe = context.subscribeOptionalCapabilities(bindings => {
    if (closed || context.signal.aborted) return
    if (!entries.every(([name, version]) => Object.hasOwn(bindings, name) && bindings[name] === version)) {
      withdraw()
    } else if (!active) {
      active = new AbortController()
      try { show('Work with AI', active.signal) }
      catch (error) { withdraw(); throw error }
    }
  })
  function dispose() {
    if (closed) return
    closed = true
    context.signal.removeEventListener('abort', dispose)
    withdraw()
    unsubscribe()
  }
  if (context.signal.aborted) dispose()
  else context.signal.addEventListener('abort', dispose, {once: true})
  return dispose
}

export interface ApplicationModule {
  mount(container: HTMLElement, context: MountContext): Promise<MountHandle>
}

export interface AuditRecord {
  id: string
  organizationId: string
  actorId: string
  occurredAt: string
  action: string
  target: string
  outcome: 'success' | 'denied' | 'failure'
  requestId: string
  /** The two applications of a grant, and why a call between applications was refused */
  consumer?: string
  provider?: string
  code?: string
}
export interface AuditPage { items: AuditRecord[]; nextSequence: number | null }
/** Application roles under the caller's application-access grant. Editing an assigned role affects its holders. */
export interface HeldAccess { action: string; owner: string; resourceId: string }
export interface ApplicationAccessCatalog {
  revision: number
  roles: string[]
  editableRoles?: string[]
  assignedRoles?: string[]
  memberCount?: number
  /** At most the first 500 members. The name is absent while Identity does not answer. */
  members?: {memberId: string; displayName?: string; access: HeldAccess[]}[]
  /** `own`: the caller is in this group. */
  groups?: {groupId: string; own: boolean; access: HeldAccess[]}[]
}
export type PermissionCatalog = shell.PermissionCatalog

export function auditAccess(organization: string, signal?: AbortSignal) {
  return shell.inspectAuditAccess({organization}, {signal})
}

/** Exact-match and inclusive RFC 3339 time filters applied by the Audit authority. */
export interface AuditFilter { actorId?: string; action?: string; since?: string; until?: string }
export interface AuditExport { blob: Blob; nextSequence: number | null }

function auditQuery(organization: string, after: number, filter: AuditFilter) {
  if (!Number.isSafeInteger(after) || after < 0) throw new TypeError('Invalid audit cursor')
  const present = (value?: string) => value === undefined || value === '' ? undefined : value
  return {organization, after, actorId: present(filter.actorId), action: present(filter.action),
    since: present(filter.since), until: present(filter.until)}
}

export function readAudit(organization: string, after = 0, signal?: AbortSignal, filter: AuditFilter = {}): Promise<AuditPage> {
  return shell.readOrganizationAudit(auditQuery(organization, after, filter), {signal})
}

/**
 * Download one bounded JSON Lines export. `nextSequence` is set when more records match; pass it as `after`
 * to continue without a gap.
 */
export async function exportAudit(organization: string, filter: AuditFilter = {}, after = 0,
  signal?: AbortSignal): Promise<AuditExport> {
  const path = shell.exportOrganizationAuditUrl(auditQuery(organization, after, filter))
  const response = await fetch(path, {headers: {'X-FP-Organization': organization, Accept: 'application/x-ndjson'},
    signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store'})
  if (!response.ok) {
    let fields: Record<string, unknown> = {}
    try { const error: unknown = await response.json(); if (error && typeof error === 'object') fields = error as Record<string, unknown> }
    catch { /* The Gateway may reply without a JSON body. */ }
    throw new ApiError(response.status, typeof fields.code === 'string' ? fields.code : undefined,
                       typeof fields.requestId === 'string' ? fields.requestId : undefined)
  }
  const next = response.headers.get('FP-Audit-Next-Sequence')
  const nextSequence = next === null ? null : Number(next)
  if (nextSequence !== null && (!Number.isSafeInteger(nextSequence) || nextSequence < 1)) {
    throw new ApiError(response.status, 'INVALID_RESPONSE')
  }
  return {blob: await response.blob(), nextSequence}
}

/** Missing or conflicting reports cannot establish effective availability. */
export function capabilityAvailability(name: string, effective: readonly CapabilityStatus[]) {
  const reports = effective.filter(item => item.capability === name)
  const first = reports[0]?.availability
  return reports.every(item => item.availability === first) ? first : undefined
}

/** Apply effective availability supplied by the platform authority to optional contributions. */
export function allowsOptionalContribution(required: readonly string[], effective: readonly CapabilityStatus[]) {
  return required.every(name => capabilityAvailability(name, effective) === 'available')
}

export interface OrganizationMembers {removableMembers: string[]; revision: number}
export interface OrganizationProfile {displayName: string | null; revision: number}

export type AdministrativeGroups = {revision: number; groups: string[]; canRemove?: boolean; removable?: string[]; membershipGroups?: string[]}

export interface AccountStatus {accountId: string; enabled: boolean; revision: number}
export interface ManagedAccount extends AccountStatus {
  protected: boolean
  /** No enabled native sign-in binding: an enrollment or organization invitation can be issued. */
  enrollmentEligible?: boolean
  /** Another enabled, natively bound account that is not the anchor administrator: its authenticator can be reset. */
  resetEligible?: boolean
  administratorRevision?: number
  operatorManaged?: boolean
  canManageAdministrators?: boolean
  administratorEligible?: boolean
}
export type AuthenticationPolicy = shell.ReadOrganizationAuthenticationPolicyResponse
export type PluginAdministrationCatalog = shell.ReadPluginAdministrationCatalogResponse

export interface RetainedUninstallCatalog {
  generation: number
  plugins: {
    pluginId: string
    state: 'disabled' | 'cleanupPending' | 'uninstalled'
    request: {requestId: string; generation: number} | null
    /** Plugins that require this one and must be uninstalled first. */
    dependents?: {pluginId: string; name?: string}[]
  }[]
}

export interface InstallablePackage {
  candidate: string
  pluginId: string
  name: string
  publisher: string
  version: string
  activeVersion: string | null
  /** Capabilities this plugin was selected for in another release, unavailable until this one is tested and selected. */
  reselection?: string[]
  providers?: shell.ProviderReview[]
  architecture: 'amd64' | 'arm64'
  permissions: {id:string; optional:boolean; description:string | null; name?:string | null; replaces?:string[]; routes?:string[]}[]
  frontend: boolean
  /** A signed service writes to the organization audit log. */
  audit: boolean
  /** Enabling a plugin that an update replaced: what its new release declares beyond the earlier approval. */
  newInputs?: {kind:'egress'|'secret'; name:string; binding:string}[]
}

export type PluginReleaseOperation = 'install' | 'upgrade' | 'rollback' | 'enable'

export interface PluginInstallationCatalog {
  generation: number
  packages: InstallablePackage[]
  installations: {pluginId:string; name:string; requestId:string; operation:PluginReleaseOperation;
    state:'pending'|'submitted'|'running'|'active'|'withdrawn'}[]
}
export type ApplicationAccessChange =
  | {kind:'role'; memberId:string; groupId:string; assigned:boolean}
  | {kind:'grant'; memberId:string; action:string; resource:ResourceReference; assigned:boolean}
  | {kind:'rule'; groupId:string; action:string; effect:'allow'|'deny'; assigned:boolean}
  | {kind:'access'; memberId?:string; groupId?:string; action:string; owner:string; routeIds?:string[]; assigned:boolean}

export type RetainedPurgeScope = {plugin:string; uninstall:string; scope:string}
export type RetainedPurgeCatalog = {
  generation:number
  scopes:RetainedPurgeScope[]
  requests:{plugin:string; scope:string; state:'confirmed'|'purged'}[]
}
export type RetainedPurgePlan = {
  plan:RetainedPurgeScope & {organization:string; request:string; generation:number; confirmationExpires:number}
  planHash:string
  confirmation:string
}

/** An installation-wide plugin source: a location plus the fingerprint of the key that signs its index. */
export interface ConfiguredSource {
  name: string
  url: string
  fingerprint: string
  enabled: boolean
  privateNetwork: boolean
  serial?: number | null
  indexDigest?: string | null
  expired?: boolean | null
  fetchedAt?: string | null
  busy: boolean
  /** The last index refresh request, which the fetcher performs, and its refusal code. */
  refresh?: {state: 'queued' | 'refreshing' | 'done' | 'refused'; code?: string | null} | null
}
export interface SourceAdministration { revision: number; sources: ConfiguredSource[] }
/** A publisher key the installation trusts for one namespace. */
export interface TrustedPublisher {
  keyId: string
  publisher: string
  namespace: string
  status: 'active' | 'revoked'
  publicKey: string
  fingerprint: string
}
export interface PublisherTrust { revision: number; publishers: TrustedPublisher[] }
export type NewSource = {name: string; url: string; fingerprint: string; privateNetwork: boolean}
export type NewPublisherKey = {keyId: string; publisher: string; namespace: string; publicKey: string; fingerprint: string}

/** One plugin the cached verified index of an enabled source offers (PRD 0031 S-6). */
export interface AvailablePlugin {
  source: string
  pluginId: string
  name?: string | null
  publisher: string
  /** An active trusted publisher key covers this plugin's namespace. */
  trusted: boolean
  /** The latest version that is not revoked; null when every version is. */
  version?: string | null
  architectures: ('amd64' | 'arm64')[]
  installedVersion?: string | null
  /** The source's index revoked the installed version. */
  installedRevoked: boolean
  /** The organization disabled this plugin: it keeps its data and can only be re-enabled, so no operation is offered. */
  disabled?: boolean
  operation?: 'install' | 'upgrade' | null
  /** Capabilities that an upgrade makes unavailable until the new release is tested and selected. */
  reselection?: string[]
}
/** A confirmed source installation and how far it got. */
export interface SourceInstallation {
  requestId: string
  operation: 'install' | 'upgrade'
  pluginId: string
  version: string
  source: string
  architecture: 'amd64' | 'arm64'
  createdAt?: string
  state: 'queued' | 'fetching' | 'installing' | 'pending' | 'submitted' | 'running' | 'active' | 'withdrawn' | 'refused'
  code?: string | null
  bytesDone?: number | null
  bytesTotal?: number | null
}
export interface AvailableSource {
  name: string
  serial?: number | null
  expired?: boolean | null
  fetchedAt?: string | null
  refresh?: {state: 'queued' | 'refreshing' | 'done' | 'refused'; code?: string | null} | null
  code?: string | null
}
export interface AvailablePlugins { revision: number; sources: AvailableSource[]; plugins: AvailablePlugin[]; requests: SourceInstallation[] }
/** What one plugin version asks for, from its verified signed manifest. */
export interface InstallReview {
  state: 'ready'
  pluginId: string
  version: string
  candidate: string
  manifestDigest: string
  name?: string | null
  publisher?: string | null
  description?: string | null
  permissions: {id: string; optional: boolean; description?: string | null; name?: string | null; replaces?: string[]}[]
  providers?: shell.ChangeAvailablePluginsResponse['providers']
  frontend: boolean
  routes: {routeId: string; action: string}[]
  services: {id: string; audit: boolean; database: boolean}[]
  egress: {profile: string; binding: string}[]
  secrets: {reference: string; generated: boolean}[]
  provisioning: {required: boolean; available: boolean}
}
export type AvailableSelection = {source: string; pluginId: string; version: string; architecture: 'amd64' | 'arm64'}
export type AvailableConfirmation = AvailableSelection & {
  manifestDigest: string
  grants: string[]
  frontend: boolean
  egress?: Record<string, string>
  secrets?: Record<string, 'generated' | 'administrator' | 'operator'>
  /** Administrator-entered secret values; the Gateway seals them to the deployment controller. */
  values?: Record<string, string>
}
export interface ApplicationActions {
  revision: number
  administratorApproved: boolean
  groups: string[]
  /** Access that an uninstallation set aside and nobody answered for yet. */
  setAside: {pluginId: string; action: string; groups: string[]; groupCount: number; memberCount: number}[]
  /** Connections to other applications that it set aside with it. Absent from a server of an earlier release. */
  setAsideConnections?: {pluginId: string; count: number}[]
  replaceable: {pluginId: string; action: string; declined: boolean}[]
}

/** One deployment-approved OIDC profile. `changed`: the disabled registration must be staged again. */
export interface ConfiguredProviderProfile {
  id:string
  issuer:string
  profileId:string
  endpointReference?:string | null
  credentialReference?:string | null
  generation:number
  state:'available'|'staged'|'changed'|'active'|'conflict'
}

const release = {
  install: [shell.readPluginInstallationCatalog, shell.installAdmittedPlugin],
  upgrade: [shell.readPluginUpgradeCatalog, shell.requestPluginUpgrade],
  rollback: [shell.readPluginRollbackCatalog, shell.requestPluginRollback],
  enable: [shell.readPluginReenableCatalog, shell.requestPluginReenable],
} as const

export type CapabilityProviderCommand = {operation: 'test' | 'select'; capability: string; pluginId: string; candidate: string} |
  {operation: 'reset'; capability: string}

export const administration = {
  capabilityProviders: (organization: string, signal?: AbortSignal): Promise<shell.CapabilityProviderAdministration> =>
    shell.readCapabilityProviders({organization}, {signal}),
  /** Test, select or reset the provider of a capability. Reuse the request ID to retry an unconfirmed change. */
  changeCapabilityProvider: (organization: string, change: CapabilityProviderCommand, revision: number,
    requestId: string, signal?: AbortSignal) =>
    shell.changeCapabilityProvider({organization, ifMatch: etag(revision), idempotencyKey: requestId, body: change}, {signal}),
  sources: (organization: string, signal?: AbortSignal): Promise<SourceAdministration> =>
    shell.readSourceAdministration({organization}, {signal}) as Promise<SourceAdministration>,
  addSource: (organization: string, source: NewSource, revision: number, requestId: string, signal?: AbortSignal) =>
    shell.changeSource({organization, ifMatch: etag(revision), idempotencyKey: requestId,
      body: {operation: 'add', ...source}}, {signal}),
  setSourceEnabled: (organization: string, name: string, fingerprint: string, enabled: boolean, revision: number,
    requestId: string, signal?: AbortSignal) =>
    shell.changeSource({organization, ifMatch: etag(revision), idempotencyKey: requestId,
      body: {operation: enabled ? 'enable' : 'disable', name, fingerprint}}, {signal}),
  /** Asks the fetcher to refresh one source's index; at most hourly, or a minute while it has no verified index. */
  refreshSource: (organization: string, name: string, fingerprint: string, revision: number, requestId: string,
    signal?: AbortSignal) =>
    shell.changeSource({organization, ifMatch: etag(revision), idempotencyKey: requestId,
      body: {operation: 'refresh', name, fingerprint}}, {signal}),
  removeSource: (organization: string, name: string, fingerprint: string, revision: number, requestId: string,
    signal?: AbortSignal) =>
    shell.removeSource({organization, ifMatch: etag(revision), idempotencyKey: requestId, body: {name, fingerprint}}, {signal}),
  publishers: (organization: string, signal?: AbortSignal): Promise<PublisherTrust> =>
    shell.readPublisherTrust({organization}, {signal}) as Promise<PublisherTrust>,
  trustPublisher: (organization: string, key: NewPublisherKey, revision: number, requestId: string, signal?: AbortSignal) =>
    shell.changePublisherTrust({organization, ifMatch: etag(revision), idempotencyKey: requestId,
      body: {operation: 'trust', ...key}}, {signal}),
  revokePublisher: (organization: string, keyId: string, fingerprint: string, revision: number, requestId: string,
    signal?: AbortSignal) =>
    shell.changePublisherTrust({organization, ifMatch: etag(revision), idempotencyKey: requestId,
      body: {operation: 'revoke', keyId, fingerprint}}, {signal}),
  availablePlugins: (organization: string, signal?: AbortSignal): Promise<AvailablePlugins> =>
    shell.readAvailablePlugins({organization}, {signal}) as Promise<AvailablePlugins>,
  refreshAvailablePlugins: (organization: string, revision: number, requestId: string, signal?: AbortSignal) =>
    shell.changeAvailablePlugins({organization, ifMatch: etag(revision), idempotencyKey: requestId,
      body: {operation: 'refresh'}}, {signal}) as Promise<{queued: string[]}>,
  reviewAvailablePlugin: (organization: string, selection: AvailableSelection, revision: number, requestId: string,
    signal?: AbortSignal) =>
    shell.changeAvailablePlugins({organization, ifMatch: etag(revision), idempotencyKey: requestId,
      body: {operation: 'review', ...selection}}, {signal}) as Promise<InstallReview | {state: 'pending'}>,
  confirmAvailablePlugin: (organization: string, operation: 'install' | 'upgrade', confirmation: AvailableConfirmation,
    revision: number, requestId: string, signal?: AbortSignal) =>
    (operation === 'upgrade' ? shell.upgradeAvailablePlugin : shell.changeAvailablePlugins)({organization,
      ifMatch: etag(revision), idempotencyKey: requestId, body: {operation, ...confirmation}}, {signal}) as
      Promise<{requestId: string; accepted: boolean}>,
  applicationActions: (organization: string, signal?: AbortSignal): Promise<ApplicationActions> =>
    shell.readApplicationActions({organization}, {signal}) as Promise<ApplicationActions>,
  admitApplicationActions: (organization: string, plugin: string, routes: {action: string; routeId: string}[],
    groupId: string | null, revision: number, requestId: string, signal?: AbortSignal) =>
    shell.admitApplicationActions({organization, ifMatch: etag(revision), idempotencyKey: requestId,
      body: {kind: 'admitActions', plugin, routes, groupId}}, {signal}),
  /** Answers once for the access that the uninstallation of a plugin set aside. candidate is the reviewed release. */
  decideSetAside: (organization: string, plugin: string, candidate: string, restore: boolean, revision: number,
    requestId: string, signal?: AbortSignal) =>
    shell.admitApplicationActions({organization, ifMatch: etag(revision), idempotencyKey: requestId,
      body: {kind: 'decideSetAside', plugin, candidate, restore}}, {signal}),
  /** Gives permissions of a new release to exactly the groups and members that have the earlier one, or declines that. */
  replaceActions: (organization: string, plugin: string, candidate: string, revision: number, requestId: string,
    signal?: AbortSignal, decline = false) =>
    shell.admitApplicationActions({organization, ifMatch: etag(revision), idempotencyKey: requestId,
      body: {kind: 'replaceActions', plugin, candidate, ...(decline ? {decline} : {})}}, {signal}),
  configuredProviders: async (organization:string, signal?:AbortSignal): Promise<ConfiguredProviderProfile[]> =>
    (await shell.listConfiguredProviderProfiles({organization}, {signal})).providers as ConfiguredProviderProfile[],
  changeConfiguredProvider: (organization:string, providerId:string, operation:'stage'|'activate', generation:number,
    requestId:string, signal?:AbortSignal) =>
    (operation === 'activate' ? shell.activateConfiguredProviderProfile : shell.stageConfiguredProviderProfile)(
      {providerId, organization, ifMatch: etag(generation), idempotencyKey: requestId}, {signal}),
  retainedPurgeCatalog: (organization:string, signal?:AbortSignal): Promise<RetainedPurgeCatalog> =>
    shell.readRetainedPurgeCatalog({organization}, {signal}),
  prepareRetainedPurge: (organization:string, input:RetainedPurgeScope, generation:number, requestId:string, signal?:AbortSignal) =>
    shell.changeRetainedPurge({organization, ifMatch: etag(generation), idempotencyKey: requestId,
      body: {operation: 'prepare', ...input}}, {signal}) as Promise<RetainedPurgePlan>,
  confirmRetainedPurge: (organization:string, input:RetainedPurgePlan, signal?:AbortSignal) =>
    shell.changeRetainedPurge({organization, ifMatch: etag(input.plan.generation), idempotencyKey: input.plan.request,
      body: {operation: 'confirm', ...input}}, {signal}),
  pluginInstallations: (organization: string, signal?: AbortSignal, operation:PluginReleaseOperation='install'): Promise<PluginInstallationCatalog> =>
    release[operation][0]({organization}, {signal}),
  installPlugin: (organization: string, input: {candidate:string; architecture:'amd64'|'arm64'; grants:string[]; frontend:boolean; approvedInputs?:string[]},
    generation: number, requestId: string, signal?: AbortSignal, operation:PluginReleaseOperation='install') =>
    release[operation][1]({organization, ifMatch: etag(generation), idempotencyKey: requestId, body: input}, {signal}),
  admitPluginPackage: (organization: string, manifest: string, signal?: AbortSignal) =>
    shell.admitSignedPluginPackage({organization, body: manifest}, {signal}),
  retainedUninstallCatalog: (organization: string, signal?: AbortSignal): Promise<RetainedUninstallCatalog> =>
    shell.readRetainedUninstallCatalog({organization}, {signal}),
  uninstallPluginRetainingData: (organization: string, pluginId: string, generation: number, requestId: string, signal?: AbortSignal) =>
    shell.uninstallPluginRetainingData({organization, ifMatch: etag(generation), idempotencyKey: requestId, body: {pluginId}}, {signal}),
  pluginCatalog: (organization: string, signal?: AbortSignal): Promise<PluginAdministrationCatalog> =>
    shell.readPluginAdministrationCatalog({organization}, {signal}),
  disablePlugin: (organization: string, pluginId: string, generation: number, requestId: string, signal?: AbortSignal) =>
    shell.disablePlugin({organization, ifMatch: etag(generation), idempotencyKey: requestId, body: {pluginId}}, {signal}),
  serverAuthenticationPolicy: (organization: string, signal?: AbortSignal) =>
    shell.readServerAuthenticationPolicy({organization}, {signal}),
  setServerAuthenticationPolicy: (organization: string, body: shell.UpdateServerAuthenticationPolicyRequest,
    revision: number, requestId: string, signal?: AbortSignal) =>
    shell.updateServerAuthenticationPolicy({organization, ifMatch: etag(revision), idempotencyKey: requestId, body}, {signal}),
  authenticationPolicy: (organization: string, signal?: AbortSignal): Promise<AuthenticationPolicy> =>
    shell.readOrganizationAuthenticationPolicy({organization}, {signal}),
  beginProviderSignInTest: (organization: string, providerId: string, signal?: AbortSignal) =>
    shell.beginConfiguredProviderSignInTest({providerId, organization}, {signal}),
  testProviderDiscovery: (organization: string, providerId: string, signal?: AbortSignal) =>
    shell.testConfiguredProviderDiscovery({providerId, organization}, {signal}),
  setAuthenticationPolicy: (organization: string, policy: {restricted:boolean; allowedProviders:string[]},
    revision: number, requestId: string, signal?: AbortSignal) =>
    shell.updateOrganizationAuthenticationPolicy({organization, ifMatch: etag(revision), idempotencyKey: requestId, body: policy}, {signal}),
  changeAccountAdministrator: (target: LocalCredentials & {accountId:string; assigned:boolean}, revision: number,
    requestId: string, signal?: AbortSignal) =>
    shell.manageAccountAdministrator({ifMatch: etag(revision), idempotencyKey: requestId, body: target}, {signal}),
  /** PRD 0041: without fp_auth, an administrator change is confirmed by a fresh sign-in at the OIDC provider. */
  beginAdministratorStepUp: (target: {accountId:string; assigned:boolean}, revision: number, requestId: string,
    signal?: AbortSignal) =>
    shell.beginAdministratorStepUp({ifMatch: etag(revision), idempotencyKey: requestId, body: target}, {signal}),
  applicationAccess: (organization: string, signal?: AbortSignal): Promise<ApplicationAccessCatalog> =>
    shell.readApplicationAccess({organization}, {signal}),
  changeApplicationAccess: (organization: string, change: ApplicationAccessChange, revision: number,
    requestId: string, signal?: AbortSignal) =>
    shell.changeApplicationAccess({organization, ifMatch: etag(revision), idempotencyKey: requestId, body: change}, {signal}),
  /** Issues an enrollment invitation. With an organization, completing it also makes the account a plain member. */
  inviteAccount: (accountId: string, token: string, requestId: string, signal?: AbortSignal, organizationId?: string) =>
    shell.issueLocalEnrollmentInvitation({idempotencyKey: requestId,
      body: organizationId ? {accountId, token, organizationId} : {accountId, token}}, {signal}),
  /** Resets another account's authenticator after fresh verification of the acting administrator. Every native
   * factor, session and device of the account is revoked and the one-time reset invitation `token` is issued. */
  resetAccountAuthenticator: (target: LocalCredentials & {accountId:string; token:string}, requestId: string,
    signal?: AbortSignal) =>
    shell.resetAccountAuthenticator({idempotencyKey: requestId, body: target}, {signal}),
  createAccount: (displayName: string, requestId: string, signal?: AbortSignal) =>
    shell.createManagedAccount({idempotencyKey: requestId, body: {displayName}}, {signal}),
  account: (accountId: string, signal?: AbortSignal): Promise<ManagedAccount> =>
    shell.lookupManagedAccount({body: {accountId}}, {signal}),
  setAccountStatus: (accountId: string, enabled: boolean, revision: number, requestId: string, signal?: AbortSignal): Promise<AccountStatus> =>
    shell.setManagedAccountStatus({ifMatch: etag(revision), idempotencyKey: requestId, body: {accountId, enabled}}, {signal}),
  /** The permissions of the installed plugins, for the page that manages access. */
  accessPermissions: (organization: string, signal?: AbortSignal) =>
    shell.readAccessPermissionCatalog({organization}, {signal}),
  /** The same list, for the page that reviews groups. */
  groupPermissionCatalog: (organization: string, signal?: AbortSignal) =>
    shell.readGroupPermissionCatalog({organization}, {signal}),
  permissionGroups: (organization: string, signal?: AbortSignal) =>
    shell.reviewGroupPermissions({organization}, {signal}) as Promise<{groups: string[]; revision: number}>,
  groupPermissions: (organization: string, groupId: string, signal?: AbortSignal) =>
    shell.reviewGroupPermissions({organization, groupId}, {signal}) as Promise<{groupId: string; allow: string[]; deny: string[];
      access: HeldAccess[]; revision: number}>,
  memberAddition: (organization: string, signal?: AbortSignal) =>
    shell.readOrganizationMemberAdditionRevision({organization}, {signal}),
  addOrganizationMember: (organization: string, memberId: string, revision: number,
    requestId: string, signal?: AbortSignal) =>
    shell.addOrganizationMember({organization, ifMatch: etag(revision), idempotencyKey: requestId, body: {memberId}}, {signal}),
  organizationMembers: (organization: string, signal?: AbortSignal): Promise<OrganizationMembers> =>
    shell.listRemovableOrganizationMembers({organization}, {signal}),
  removeOrganizationMember: (organization: string, memberId: string, revision: number,
    requestId: string, signal?: AbortSignal) =>
    shell.removeOrganizationMember({organization, ifMatch: etag(revision), idempotencyKey: requestId, body: {memberId}}, {signal}),
  organizationProfile: (organization: string, signal?: AbortSignal): Promise<OrganizationProfile> =>
    shell.readAdministrativeOrganizationProfile({organization}, {signal}),
  updateOrganizationProfile: (organization: string, displayName: string, revision: number,
    requestId: string, signal?: AbortSignal): Promise<OrganizationProfile> =>
    shell.updateAdministrativeOrganizationProfile({organization, ifMatch: etag(revision), idempotencyKey: requestId, body: {displayName}}, {signal}),
  groups: (organization: string, signal?: AbortSignal): Promise<AdministrativeGroups> =>
    shell.administrativeGroups({organization}, {signal}),
  createGroup: (organization: string, groupId: string, revision: number, requestId: string) =>
    shell.createAdministrativeGroup({organization, ifMatch: etag(revision), idempotencyKey: requestId, body: {groupId}}),
  removeGroup: (organization: string, groupId: string, revision: number, requestId: string) =>
    shell.removeAdministrativeGroup({organization, ifMatch: etag(revision), idempotencyKey: requestId, body: {groupId}}),
  setGroupMembership: (organization: string, groupId: string, memberId: string, assigned: boolean,
    revision: number, requestId: string) =>
    shell.setAdministrativeGroupMembership({organization, ifMatch: etag(revision), idempotencyKey: requestId,
      body: {groupId, memberId, assigned}})
}
