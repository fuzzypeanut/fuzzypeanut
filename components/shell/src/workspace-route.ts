const organizationId = /^[A-Za-z0-9._:-]{1,128}$/
const pluginId = /^[a-z0-9][a-z0-9.-]{1,127}$/

export interface WorkspaceDestination {
  organization: string
  plugin: string
  path: string
}

export function validApplicationPath(path: string): boolean {
  if (path.length > 1800 || !path.startsWith('/') || /[\\#\x00-\x20\x7f]/.test(path)) return false
  const pathname = path.split('?', 1)[0]
  return pathname === '/' || pathname.slice(1).split('/').every(
    segment => /^[A-Za-z0-9._~-]+$/.test(segment) && segment !== '.' && segment !== '..'
  )
}

export function readDestination(location: Pick<Location, 'pathname' | 'search'>): WorkspaceDestination | undefined {
  const match = /^\/apps\/([^/]+)\/([^/]+)(\/.*)?$/.exec(location.pathname)
  if (!match) return
  let organization: string
  try { organization = decodeURIComponent(match[1]) } catch { return }
  const [, , plugin, tail] = match
  const path = (tail ?? '/') + location.search
  if (organizationId.test(organization) && pluginId.test(plugin) && validApplicationPath(path)) {
    return {organization, plugin, path}
  }
}

// The administration Shell can open the application on its separate origin.
// Never forward an administrative path, query string or credential.
export function workspaceLaunchUrl(origin:string|undefined, adminHost:string, organization:string, plugin:string): string|undefined {
  if (!origin || !organizationId.test(organization) || !pluginId.test(plugin) ||
    organization==='.' || organization==='..') return
  try {
    const workspace = new URL(origin)
    if (workspace.protocol!=='https:' || workspace.origin!==origin || workspace.hostname===adminHost) return
    return workspace.origin + workspaceAddress({organization,plugin,path:'/'})
  } catch { return }
}

export function workspaceAddress(destination: WorkspaceDestination): string {
  return `/apps/${encodeURIComponent(destination.organization)}/${destination.plugin}` +
    (destination.path === '/' || destination.path.startsWith('/?') ? destination.path.slice(1) : destination.path)
}
