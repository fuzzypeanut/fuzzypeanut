import {administration, type ApplicationActions, type PermissionCatalog} from '../../sdk-typescript/src/index'

/** The routes of a release that one permission opens, with what a review knows of the permission. */
export interface ReviewedPermission {
  id: string
  name?: string | null
  description?: string | null
  replaces?: string[]
  routes?: string[]
}

/** What a permission is called in a list. A package without a short name shows its description. */
export const permissionLabel = (permission: {id: string; name?: string | null; description?: string | null}) =>
  permission.name || permission.description || permission.id

/** The permissions by ID with the plugin that defines each. */
export function permissionIndex(catalog?: PermissionCatalog) {
  return new Map((catalog?.plugins ?? []).flatMap(plugin =>
    plugin.permissions.map(permission => [permission.id, {plugin, permission}] as const)))
}

export const platformPermission = (id: string) => id.startsWith('platform.')

/** The earlier permissions that a new release replaces, each with the new ones that take its place. */
export function replacements(permissions: ReviewedPermission[]) {
  const replacing = permissions.filter(permission => permission.routes?.length)
  return [...new Set(replacing.flatMap(permission => permission.replaces ?? []))]
    .map(from => ({from, by: replacing.filter(permission => permission.replaces?.includes(from))}))
}

/** The earlier access was given again, but the new permissions that take its place were not. */
export class ReplacementRefused extends Error {}

/** How many connections to other applications wait for the answer about this plugin. */
export function setAsideConnections(actions: ApplicationActions | undefined, plugin: string): number {
  return actions?.setAsideConnections?.find(item => item.pluginId === plugin)?.count ?? 0
}

/** The plugins whose uninstallation set something aside that nobody answered for yet: access of people or connections. */
export function unanswered(actions: ApplicationActions | undefined): string[] {
  return [...new Set([...(actions?.setAside ?? []), ...(actions?.setAsideConnections ?? [])].map(item => item.pluginId))]
}

/**
 * The plugins that have permissions for people who lost an earlier one without getting the one that replaces it.
 * declined: an administrator decided not to give them.
 */
export function unreplaced<T extends {pluginId: string; permissions: ReviewedPermission[]}>(plugins: T[],
  actions: Pick<ApplicationActions, 'setAside' | 'replaceable'>): {plugin: T; declined: boolean}[] {
  return plugins.filter(plugin => !actions.setAside.some(item => item.pluginId === plugin.pluginId)).flatMap(plugin => {
    const earlier = new Set(replacements(plugin.permissions).map(item => item.from))
    const lost = actions.replaceable.filter(item => item.pluginId === plugin.pluginId && earlier.has(item.action))
    return lost.length ? [{plugin, declined: lost.every(item => item.declined)}] : []
  })
}

/**
 * Applies what the administrator answered in a review. With yes, the access that an earlier uninstallation set aside comes
 * first, because without it nobody has access, and then the new permissions for those who have the earlier ones. With no
 * it is the other way round: the question remains until everything else is saved. Without an answer (null) nothing is
 * decided. candidate is the release that the review showed: the answer is refused if another one is confirmed meanwhile.
 */
export async function applyAccessReview(organization: string, plugin: string, candidate: string,
  answer: {replace: boolean; restore: boolean | null}, signal: AbortSignal): Promise<void> {
  const current = await administration.applicationActions(organization, signal)
  let {revision} = current
  const {restore} = answer
  const decide = async () => {
    if (restore === null || !unanswered(current).includes(plugin)) return false
    ;({revision} = await administration.decideSetAside(organization, plugin, candidate, restore, revision, crypto.randomUUID(), signal))
    return true
  }
  const replace = async () => {
    if (answer.replace) ({revision} = await administration.replaceActions(organization, plugin, candidate, revision, crypto.randomUUID(), signal))
  }
  if (restore === false) {
    await replace()
    await decide()
    return
  }
  const restored = await decide()
  try { await replace() } catch (failure) {
    throw restored ? new ReplacementRefused('', {cause: failure}) : failure
  }
}
