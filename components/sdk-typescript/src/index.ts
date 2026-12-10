import type {CapabilityStatus, EventEnvelope, ResourceReference} from './authorization.js'
export type {CapabilityAvailability, CapabilityStatus, EventEnvelope, ResourceReference} from './authorization.js'
export function encodeEventEnvelope(envelope: EventEnvelope): string {
  return JSON.stringify(envelope)
}
export interface Session { actorId: string; expiresAt: string; displayName?: string }
export interface LocalCredentials { login: string; password: string; code: string }

export class ApiError extends Error {
  readonly status: number
  readonly code?: string
  readonly requestId?: string

  constructor(status: number, code?: string, requestId?: string) {
    super(code ?? `HTTP ${status}`)
    this.status = status
    this.code = code
    this.requestId = requestId
  }
}

export function isCanonicalApiPath(path: string): boolean {
  const rawPath = path.split('?')[0]
  return rawPath.startsWith('/api/v1/') && !path.includes('\\') && !path.includes('#') &&
    ![...path].some(character => character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127) &&
    !rawPath.includes('%') && rawPath.slice(1).split('/').every(part => part && part !== '.' && part !== '..')
}

export async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  if (!isCanonicalApiPath(path)) throw new TypeError('Expected a same-origin API path')
  const headers = new Headers(options.headers)
  headers.set('Accept', 'application/json')
  if (options.body) headers.set('Content-Type', 'application/json')
  const method = options.method?.toUpperCase() ?? 'GET'
  const mutation = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)
  let response: Response
  try {
    response = await fetch(path, {...options, headers, credentials: 'same-origin', redirect: 'error', cache: 'no-store'})
  } catch (error) {
    if (mutation && !options.signal?.aborted) throw new ApiError(0, 'OPERATION_OUTCOME_UNKNOWN')
    throw error
  }
  if (!response.ok) {
    let error: unknown
    try { error = await response.json() }
    catch { error = null }
    const fields = error && typeof error === 'object' ? error as Record<string, unknown> : {}
    const code = typeof fields.code === 'string' ? fields.code : undefined
    throw new ApiError(response.status, code ?? (mutation && response.status >= 500 ? 'OPERATION_OUTCOME_UNKNOWN' : undefined),
                       typeof fields.requestId === 'string' ? fields.requestId : undefined)
  }
  try {
    return await response.json() as T
  } catch (error) {
    if (mutation && !options.signal?.aborted) throw new ApiError(response.status, 'OPERATION_OUTCOME_UNKNOWN')
    throw error
  }
}

export interface AuthenticationMethods {
  local: boolean
  federated: boolean
  federatedAccountLinking?: boolean
  federatedAccountUnlinking?: boolean
  administration: boolean
  accountAdministration?: boolean
  localEnrollment?: boolean
  accountRoleAdministration?: boolean
  authenticationPolicyAdministration?: boolean
  providerAdministration?: boolean
  pluginAdministration?: boolean
  pluginAdmission?: boolean
  pluginUninstall?: boolean
}

export const localSession = {
  methods: (signal?: AbortSignal) => request<AuthenticationMethods>('/api/v1/auth/methods', {signal}),
  beginFederation: () => request<{authorizationUrl: string}>('/api/v1/auth/oidc/begin', {method:'POST'}),
  beginFederatedAccountLink: () => request<{authorizationUrl: string}>('/api/v1/auth/oidc/link', {method:'POST'}),
  beginFederatedAccountUnlink: () => request<{authorizationUrl: string}>('/api/v1/auth/oidc/unlink', {method:'POST'}),
  current: (signal?: AbortSignal) => request<Session>('/api/v1/session', {signal}),
  login: (credentials: LocalCredentials) => request<Session>('/api/v1/auth/local/login',
     {method: 'POST', body: JSON.stringify(credentials)}),
  recover: (credentials: LocalCredentials) => request<Session>('/api/v1/auth/local/recover',
     {method: 'POST', body: JSON.stringify(credentials)}),
  rotateRecoveryCodes: (credentials: LocalCredentials, signal?: AbortSignal) =>
    request<{codes: string[]}>('/api/v1/auth/local/recovery-codes/rotate',
      {method: 'POST', body: JSON.stringify(credentials), signal}),
  /** Starts a replacement ceremony. `code` is a current authenticator code or an unused recovery code. */
  replaceAuthenticator: (credentials: LocalCredentials, signal?: AbortSignal) =>
    request<{ceremonyId: string; seed: string; expiresAt: string}>('/api/v1/auth/local/authenticator/replace',
      {method:'POST',body:JSON.stringify(credentials),signal}),
  confirmAuthenticatorReplacement: (command: {ceremonyId: string; code: string}, signal?: AbortSignal) =>
    request<{codes: string[]}>('/api/v1/auth/local/authenticator/replace/confirm',
      {method:'POST',body:JSON.stringify(command),signal}),
  cancelAuthenticatorReplacement: (ceremonyId: string, signal?: AbortSignal) =>
    request<{status: 'cancelled'}>('/api/v1/auth/local/authenticator/replace/cancel',
      {method:'POST',body:JSON.stringify({ceremonyId}),signal}),
  changePassword: (credentials: LocalCredentials & {newPassword:string}, signal?: AbortSignal) =>
    request<{status:'changed'}>('/api/v1/auth/local/password/change',
      {method:'POST',body:JSON.stringify(credentials),signal}),
  listPasskeys: (login:string, signal?:AbortSignal) =>
    request<{keys:{id:string; enrolledAt:string|null}[]}>('/api/v1/auth/local/passkeys/list',{
      method:'POST',body:JSON.stringify({login}),signal
    }),
  removePasskey: (credentials: LocalCredentials & {keyId:string}, signal?:AbortSignal) =>
    request<{status:'removed'}>('/api/v1/auth/local/passkeys/remove',{
      method:'POST',body:JSON.stringify(credentials),signal
    }),
  removePasskeys: (credentials: LocalCredentials, signal?: AbortSignal) =>
    request<{status:'removed'}>('/api/v1/auth/local/passkeys/remove-all',
      {method:'POST',body:JSON.stringify(credentials),signal}),
  prepareEnrollment: (token: string, signal?: AbortSignal) =>
    request<{seed: string; setupToken: string; recoveryCodes: string[]}>('/api/v1/auth/local/enrollment/setup', {
      method:'POST',body:JSON.stringify({token}),signal
    }),
  finishEnrollment: (command: LocalCredentials & {token: string; setupToken: string}, signal?: AbortSignal) =>
    request<{status: 'enrolled'}>('/api/v1/auth/local/enrollment/finish', {
      method:'POST',body:JSON.stringify(command),signal
    }),
  logout: () => request<{status: 'signed_out'}>('/api/v1/auth/local/logout', {method: 'POST'})
}

export interface ApplicationSummary { pluginId: string; label: string; entryDigest: string | null; navigationParent?: string; configurationPath?: string | null; optionalCapabilities?: Record<string, string> }

export const discovery = {
  organizations: (signal?: AbortSignal) =>
    request<{organizations: string[]; organizationLabels?: Record<string, string>}>('/api/v1/session/organizations', {signal}),
  applications: (organization: string, signal?: AbortSignal) =>
    request<{applications: ApplicationSummary[]}>('/api/v1/registry/contributions', {
      signal, headers: {'X-FP-Organization': organization}
    })
}

export type ConfigurationScalar = string | number | boolean
export interface ConfigurationField {
  type: 'string' | 'integer' | 'number' | 'boolean'
  title: string
  description?: string
  minimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
  'x-secret-reference'?: boolean
}
export interface PluginConfiguration {
  revision: number
  schema: {type:'object'; additionalProperties:false; required?:string[]; properties:Record<string, ConfigurationField>}
  values: Record<string, ConfigurationScalar>
}
export const pluginConfiguration = {
  read: (organization:string, path:string, signal?:AbortSignal) =>
    request<PluginConfiguration>(path,{headers:{'X-FP-Organization':organization},signal}),
  write: (organization:string, path:string, change:{revision:number; requestId:string; values:PluginConfiguration['values']},
    signal?:AbortSignal) => request<{revision:number}>(path,{
      method:'PUT',headers:{'X-FP-Organization':organization},body:JSON.stringify(change),signal
    })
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
  signal: AbortSignal
  request: <T>(relativePath: string, options?: RequestInit) => Promise<T>
}
export interface MountHandle { unmount(): void | Promise<void> }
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
}
export interface AuditPage { items: AuditRecord[]; nextSequence: number | null }
/** Application roles under the caller's application-access grant. Editing an assigned role affects its holders. */
export interface ApplicationAccessCatalog { revision: number; roles: string[]; editableRoles?: string[]; assignedRoles?: string[] }

export function auditAccess(organization: string, signal?: AbortSignal) {
  return request<{allowed: true}>('/api/v1/admin/audit/access', {
    headers: {'X-FP-Organization': organization}, signal
  })
}

/** Exact-match and inclusive RFC 3339 time filters applied by the Audit authority. */
export interface AuditFilter { actorId?: string; action?: string; since?: string; until?: string }
export interface AuditExport { blob: Blob; nextSequence: number | null }

function auditQuery(after: number, filter: AuditFilter) {
  if (!Number.isSafeInteger(after) || after < 0) throw new TypeError('Invalid audit cursor')
  const query = new URLSearchParams({after: String(after)})
  for (const name of ['actorId', 'action', 'since', 'until'] as const) {
    const value = filter[name]
    if (value !== undefined && value !== '') query.set(name, value)
  }
  return query.toString()
}

export function readAudit(organization: string, after = 0, signal?: AbortSignal, filter: AuditFilter = {}) {
  return request<AuditPage>(`/api/v1/admin/audit?${auditQuery(after, filter)}`, {
    headers: {'X-FP-Organization': organization}, signal
  })
}

/**
 * Download one bounded JSON Lines export. `nextSequence` is set when more records match; pass it as `after`
 * to continue without a gap.
 */
export async function exportAudit(organization: string, filter: AuditFilter = {}, after = 0,
  signal?: AbortSignal): Promise<AuditExport> {
  const path = `/api/v1/admin/audit/export?${auditQuery(after, filter)}`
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

/** Apply effective availability supplied by the platform authority to optional contributions. */
export function allowsOptionalContribution(required: readonly string[], effective: readonly CapabilityStatus[]) {
  return required.every(name => {
    const reports = effective.filter(item => item.capability === name)
    return reports.length > 0 && reports.every(item => item.availability === 'available')
  })
}

export interface OrganizationMembers {removableMembers: string[]; revision: number}
export interface OrganizationProfile {displayName: string | null; revision: number}

export type AdministrativeGroups = {revision: number; groups: string[]; canRemove?: boolean; removable?: string[]; membershipGroups?: string[]}
function changeGroup(method: 'POST' | 'PUT' | 'DELETE', organization: string, command: object, revision: number, requestId: string) {
  return request<{groupId:string; revision:number}>('/api/v1/admin/groups', {
    method, body:JSON.stringify(command),
    headers:{'X-FP-Organization':organization, 'If-Match':`"${revision}"`, 'Idempotency-Key':requestId}
  })
}

export interface AccountStatus {accountId: string; enabled: boolean; revision: number}
export interface ManagedAccount extends AccountStatus {
  protected: boolean
  enrollmentEligible?: boolean
  administratorRevision?: number
  operatorManaged?: boolean
  canManageAdministrators?: boolean
  administratorEligible?: boolean
}
export interface AuthenticationPolicy {
  revision: number
  restricted: boolean
  currentProvider: string
  providers: {id:string; enabled:boolean; allowed:boolean}[]
}
export interface PluginAdministrationCatalog {
  generation: number
  plugins: {pluginId:string; name?:string; publisher?:string; candidate:string; architecture:string}[]
}

export interface RetainedUninstallCatalog {
  generation: number
  plugins: {
    pluginId: string
    state: 'disabled' | 'cleanupPending' | 'uninstalled'
    request: {requestId: string; generation: number} | null
  }[]
}

export interface InstallablePackage {
  candidate: string
  pluginId: string
  name: string
  publisher: string
  version: string
  activeVersion: string | null
  architecture: 'amd64' | 'arm64'
  permissions: {id:string; optional:boolean; description:string | null}[]
  frontend: boolean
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

export interface ConfiguredProviderProfile {
  id:string
  issuer:string
  endpointReference?:string | null
  credentialReference?:string | null
  generation:number
  state:'available'|'staged'|'active'|'conflict'
}

export const administration = {
  configuredProvider: (organization:string, signal?:AbortSignal) =>
    request<ConfiguredProviderProfile>('/api/v1/admin/authentication-provider',{
      headers:{'X-FP-Organization':organization},signal
    }),
  changeConfiguredProvider: (organization:string, operation:'stage'|'activate', generation:number, requestId:string, signal?:AbortSignal) =>
    request<{status:'saved'}>(`/api/v1/admin/authentication-provider${operation==='activate' ? '/activate' : ''}`,{
      method:'PUT',headers:{'X-FP-Organization':organization,'If-Match':`"${generation}"`,'Idempotency-Key':requestId},signal
    }),
  retainedPurgeCatalog: (organization:string, signal?:AbortSignal) =>
    request<RetainedPurgeCatalog>('/api/v1/admin/plugins/purge',{headers:{'X-FP-Organization':organization},signal}),
  prepareRetainedPurge: (organization:string, input:RetainedPurgeScope, generation:number, requestId:string, signal?:AbortSignal) =>
    request<RetainedPurgePlan>('/api/v1/admin/plugins/purge',{
      method:'PUT',body:JSON.stringify({operation:'prepare',...input}),signal,
      headers:{'X-FP-Organization':organization,'If-Match':`"${generation}"`,'Idempotency-Key':requestId}
    }),
  confirmRetainedPurge: (organization:string, input:RetainedPurgePlan, signal?:AbortSignal) =>
    request<{state:'confirmed'}>('/api/v1/admin/plugins/purge',{
      method:'PUT',body:JSON.stringify({operation:'confirm',...input}),signal,
      headers:{'X-FP-Organization':organization,'If-Match':`"${input.plan.generation}"`,'Idempotency-Key':input.plan.request}
    }),
  pluginInstallations: (organization: string, signal?: AbortSignal, operation:PluginReleaseOperation='install') =>
    request<PluginInstallationCatalog>(`/api/v1/admin/plugins/${operation}`,{headers:{'X-FP-Organization':organization},signal}),
  installPlugin: (organization: string, input: {candidate:string; architecture:string; grants:string[]; frontend:boolean},
    generation: number, requestId: string, signal?: AbortSignal, operation:PluginReleaseOperation='install') =>
    request<{requestId:string; accepted:true}>(`/api/v1/admin/plugins/${operation}`,{
      method:'PUT',body:JSON.stringify(input),signal,
      headers:{'X-FP-Organization':organization,'If-Match':`"${generation}"`,'Idempotency-Key':requestId}
    }),
  admitPluginPackage: (organization: string, manifest: string, signal?: AbortSignal) =>
    request<{candidate:string; pluginId:string; name:string; version:string; publisher:string; architecture:'amd64'|'arm64'}>(
      '/api/v1/admin/plugins/admission',{
        method:'POST',body:manifest,headers:{'X-FP-Organization':organization},signal
      }),
  retainedUninstallCatalog: (organization: string, signal?: AbortSignal) =>
    request<RetainedUninstallCatalog>('/api/v1/admin/plugins/uninstall',{headers:{'X-FP-Organization':organization},signal}),
  uninstallPluginRetainingData: (organization: string, pluginId: string, generation: number, requestId: string, signal?: AbortSignal) =>
    request<{state:'cleanupPending'|'uninstalled'; data:'retained'}>('/api/v1/admin/plugins/uninstall',{
      method:'PUT',body:JSON.stringify({pluginId}),signal,
      headers:{'X-FP-Organization':organization,'If-Match':`"${generation}"`,'Idempotency-Key':requestId}
    }),
  pluginCatalog: (organization: string, signal?: AbortSignal) =>
    request<PluginAdministrationCatalog>('/api/v1/admin/plugins',{headers:{'X-FP-Organization':organization},signal}),
  disablePlugin: (organization: string, pluginId: string, generation: number, requestId: string, signal?: AbortSignal) =>
    request<{generation:number}>('/api/v1/admin/plugins',{
      method:'PUT',body:JSON.stringify({pluginId}),signal,
      headers:{'X-FP-Organization':organization,'If-Match':`"${generation}"`,'Idempotency-Key':requestId}
    }),
  authenticationPolicy: (organization: string, signal?: AbortSignal) =>
    request<AuthenticationPolicy>('/api/v1/admin/authentication-policy',{
      headers:{'X-FP-Organization':organization},signal
    }),
  beginProviderSignInTest: (organization: string, signal?: AbortSignal) =>
    request<{authorizationUrl:string}>('/api/v1/admin/authentication-policy/test-sign-in',{
      method:'POST',headers:{'X-FP-Organization':organization},signal
    }),
  testProviderDiscovery: (organization: string, signal?: AbortSignal) =>
    request<{discovery:'passed'}>('/api/v1/admin/authentication-policy/test-discovery',{
      method:'POST',headers:{'X-FP-Organization':organization},signal
    }),
  setAuthenticationPolicy: (organization: string, policy: {restricted:boolean; allowedProviders:string[]},
    revision: number, requestId: string, signal?: AbortSignal) =>
    request<{revision:number}>('/api/v1/admin/authentication-policy',{
      method:'PUT',body:JSON.stringify(policy),signal,
      headers:{'X-FP-Organization':organization,'If-Match':`"${revision}"`,'Idempotency-Key':requestId}
    }),
  changeAccountAdministrator: (target: LocalCredentials & {accountId:string; assigned:boolean}, revision: number,
    requestId: string, signal?: AbortSignal) =>
    request<{administratorRevision:number; protected:boolean}>('/api/v1/admin/accounts/administrators', {
      method:'POST',body:JSON.stringify(target),signal,
      headers:{'If-Match':`"${revision}"`,'Idempotency-Key':requestId}
    }),
  applicationAccess: (organization: string, signal?: AbortSignal) =>
    request<ApplicationAccessCatalog>('/api/v1/admin/application-access', {
      headers:{'X-FP-Organization':organization},signal
    }),
  changeApplicationAccess: (organization: string, change: ApplicationAccessChange, revision: number,
    requestId: string, signal?: AbortSignal) =>
    request<{revision:number}>('/api/v1/admin/application-access', {
      method:'PUT',body:JSON.stringify(change),signal,
      headers:{'X-FP-Organization':organization,'If-Match':`"${revision}"`,'Idempotency-Key':requestId}
    }),
  inviteAccount: (accountId: string, token: string, requestId: string, signal?: AbortSignal) =>
    request<{expiresAt: string}>('/api/v1/admin/accounts/invitations', {
      method:'POST',body:JSON.stringify({accountId,token}),headers:{'Idempotency-Key':requestId},signal
    }),
  createAccount: (displayName: string, requestId: string, signal?: AbortSignal) =>
    request<{accountId: string}>('/api/v1/admin/accounts', {
      method: 'POST', body: JSON.stringify({displayName}), signal, headers: {'Idempotency-Key': requestId}
    }),
  account: (accountId: string, signal?: AbortSignal) =>
    request<ManagedAccount>('/api/v1/admin/accounts/lookup', {
      method: 'POST', body: JSON.stringify({accountId}), signal
    }),
  setAccountStatus: (accountId: string, enabled: boolean, revision: number, requestId: string, signal?: AbortSignal) =>
    request<AccountStatus>('/api/v1/admin/accounts/status', {
      method: 'PUT', body: JSON.stringify({accountId, enabled}), signal,
      headers: {'If-Match': `"${revision}"`, 'Idempotency-Key': requestId}
    }),
  permissionGroups: (organization: string, signal?: AbortSignal) =>
    request<{groups: string[]; revision: number}>('/api/v1/admin/group-permissions', {
      signal, headers: {'X-FP-Organization': organization}
    }),
  groupPermissions: (organization: string, groupId: string, signal?: AbortSignal) =>
    request<{groupId: string; allow: string[]; deny: string[]; revision: number}>(
      '/api/v1/admin/group-permissions?' + new URLSearchParams({groupId}), {
        signal, headers: {'X-FP-Organization': organization}
      }),
  memberAddition: (organization: string, signal?: AbortSignal) =>
    request<{revision:number}>('/api/v1/admin/organization-members/addition', {
      signal, headers:{'X-FP-Organization':organization}
    }),
  addOrganizationMember: (organization: string, memberId: string, revision: number,
    requestId: string, signal?: AbortSignal) =>
    request<{memberId:string; revision:number}>('/api/v1/admin/organization-members/addition', {
      method:'POST', signal, body:JSON.stringify({memberId}),
      headers:{'X-FP-Organization':organization,'If-Match':`"${revision}"`,'Idempotency-Key':requestId}
    }),
  organizationMembers: (organization: string, signal?: AbortSignal) =>
    request<OrganizationMembers>('/api/v1/admin/organization-members', {
      signal, headers:{'X-FP-Organization':organization}
    }),
  removeOrganizationMember: (organization: string, memberId: string, revision: number,
    requestId: string, signal?: AbortSignal) =>
    request<{memberId:string; revision:number}>('/api/v1/admin/organization-members', {
      method:'DELETE', signal, body:JSON.stringify({memberId}),
      headers:{'X-FP-Organization':organization,'If-Match':`"${revision}"`,'Idempotency-Key':requestId}
    }),
  organizationProfile: (organization: string, signal?: AbortSignal) =>
    request<OrganizationProfile>('/api/v1/admin/organization-profile', {
      signal, headers: {'X-FP-Organization':organization}
    }),
  updateOrganizationProfile: (organization: string, displayName: string, revision: number,
    requestId: string, signal?: AbortSignal) =>
    request<OrganizationProfile>('/api/v1/admin/organization-profile', {
      method:'PUT', signal, body:JSON.stringify({displayName}),
      headers:{'X-FP-Organization':organization, 'If-Match':`"${revision}"`, 'Idempotency-Key':requestId}
    }),
  groups: (organization: string, signal?: AbortSignal) =>
    request<AdministrativeGroups>('/api/v1/admin/groups', {
      signal, headers: {'X-FP-Organization':organization}
    }),
  createGroup: (organization: string, groupId: string, revision: number, requestId: string) =>
    changeGroup('POST', organization, {groupId}, revision, requestId),
  removeGroup: (organization: string, groupId: string, revision: number, requestId: string) =>
    changeGroup('DELETE', organization, {groupId}, revision, requestId),
  setGroupMembership: (organization: string, groupId: string, memberId: string, assigned: boolean,
    revision: number, requestId: string) =>
    changeGroup('PUT', organization, {groupId, memberId, assigned}, revision, requestId)
}
