import {administration, type PermissionCatalog} from '../../sdk-typescript/src/index'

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

/**
 * Applies what the administrator answered in a review: first the access that an earlier uninstallation set aside, because
 * without a yes nobody has access, then the new permissions for those who have the earlier ones. Without an answer (null)
 * nothing is decided and the question remains. candidate is the release that the review showed: the answer is refused if
 * another one is confirmed meanwhile.
 */
export async function applyAccessReview(organization: string, plugin: string, candidate: string,
  answer: {replace: boolean; restore: boolean | null}, signal: AbortSignal): Promise<void> {
  let {revision, setAside} = await administration.applicationActions(organization, signal)
  // Saving again after only the first part succeeded goes on with the second.
  if (answer.restore !== null && setAside.some(item => item.pluginId === plugin)) {
    ({revision} = await administration.decideSetAside(organization, plugin, candidate, answer.restore, revision,
      crypto.randomUUID(), signal))
  }
  if (answer.replace) await administration.replaceActions(organization, plugin, candidate, revision, crypto.randomUUID(), signal)
}
