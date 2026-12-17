// Profile export and import: the file format and the checks both ends share. Pure (no fs), so the
// panel can use it too. Only what describes the account and the cluster travels: passwords, key
// files, jump hosts and the ~/.ssh/config switch belong to one computer and stay there.
import type { Profile } from './types.ts'

export const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/
export const EXPORT_KIND = 'openpbs-toolkit-profiles'

/** What an exported profile carries: the account and cluster settings; nothing discovered, nothing machine-specific. */
export interface ExportedProfile {
  name: string
  host: string
  port?: number
  user: string
  auth?: 'key' | 'password'
  pbsServers?: string[]
  pbsBin?: string
  scratch?: string
  folders?: { alias: string; path: string }[]
  defaultFolder?: string
  restrictFolders?: boolean
  projects?: { code: string; label?: string }[]
  defaultProject?: string
  timezone?: string
  enabled?: boolean
}

export interface ProfileExport {
  kind: typeof EXPORT_KIND
  version: 1
  exportedAt: string
  profiles: ExportedProfile[]
}

function pick(p: Profile): ExportedProfile {
  const out: ExportedProfile = {
    name: p.name,
    host: p.host,
    port: p.port,
    user: p.user,
    auth: p.auth ?? 'password',
    pbsServers: p.pbsServers?.length ? [...p.pbsServers] : undefined,
    pbsBin: p.pbsBin,
    scratch: p.scratch,
    folders: p.folders?.map((f) => ({ alias: f.alias, path: f.path })),
    defaultFolder: p.defaultFolder,
    restrictFolders: p.restrictFolders,
    projects: p.projects?.map((x) => ({ code: x.code, label: x.label })),
    defaultProject: p.defaultProject,
    timezone: p.timezone,
    enabled: p.enabled
  }
  return JSON.parse(JSON.stringify(out)) as ExportedProfile
}

/** All profiles, or the named ones (in the order given). Throws on a name that is not there. */
export function exportProfiles(profiles: Profile[], names?: string[], now = new Date()): ProfileExport {
  let chosen = profiles
  if (names?.length) {
    const missing = names.filter((n) => !profiles.some((p) => p.name === n))
    if (missing.length) throw new Error(`no profile named ${missing.map((n) => `"${n}"`).join(', ')} (have: ${profiles.map((p) => p.name).join(', ') || 'none'})`)
    chosen = [...new Set(names)].map((n) => profiles.find((p) => p.name === n)!)
  }
  return { kind: EXPORT_KIND, version: 1, exportedAt: now.toISOString(), profiles: chosen.map((p) => pick(p)) }
}

export function exportFileName(now = new Date()): string {
  return `openpbs-profiles-${now.toISOString().slice(0, 10)}.json`
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const optStr = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

/**
 * The profiles in an exported file (or a copied profiles.json). Only the shape is checked here;
 * the worker checks every value again when it saves. Throws when the text is not such a file.
 */
export function parseProfileExport(text: string): ExportedProfile[] {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new Error('not a profile export: the text is not JSON')
  }
  if (!isObj(data) || !Array.isArray(data.profiles)) throw new Error('not a profile export: no "profiles" list')
  if (data.kind !== undefined && data.kind !== EXPORT_KIND) throw new Error(`not a profile export (kind "${String(data.kind)}")`)
  if (data.version !== undefined && data.version !== 1) throw new Error(`profile export version ${String(data.version)} is newer than this toolkit understands; update the plugin`)
  const out: ExportedProfile[] = []
  const seen = new Set<string>()
  for (const [i, raw] of data.profiles.entries()) {
    if (!isObj(raw)) throw new Error(`profile ${i + 1} is not an object`)
    const name = optStr(raw.name)
    if (!name || !PROFILE_NAME_RE.test(name)) throw new Error(`profile ${i + 1}: name ${JSON.stringify(raw.name ?? null)} is not valid (lowercase letters, digits and dashes)`)
    if (seen.has(name)) throw new Error(`profile "${name}" is in the file twice`)
    seen.add(name)
    if (!optStr(raw.host) || !optStr(raw.user)) throw new Error(`profile "${name}" has no host or user`)
    if (raw.auth !== undefined && raw.auth !== 'key' && raw.auth !== 'password') throw new Error(`profile "${name}": auth must be key or password`)
    if (raw.port !== undefined && typeof raw.port !== 'number') throw new Error(`profile "${name}": port must be a number`)
    for (const k of ['pbsServers', 'folders', 'projects'] as const) if (raw[k] !== undefined && !Array.isArray(raw[k])) throw new Error(`profile "${name}": ${k} must be a list`)
    for (const k of ['restrictFolders', 'enabled'] as const) if (raw[k] !== undefined && typeof raw[k] !== 'boolean') throw new Error(`profile "${name}": ${k} must be true or false`)
    for (const k of ['pbsBin', 'scratch', 'defaultFolder', 'defaultProject', 'timezone'] as const) if (raw[k] !== undefined && typeof raw[k] !== 'string') throw new Error(`profile "${name}": ${k} must be text`)
    if ((raw.folders as unknown[] | undefined)?.some((f) => !isObj(f) || typeof f.alias !== 'string' || typeof f.path !== 'string')) throw new Error(`profile "${name}": each folder needs an alias and a path`)
    if ((raw.projects as unknown[] | undefined)?.some((x) => !isObj(x) || typeof x.code !== 'string' || (x.label !== undefined && typeof x.label !== 'string'))) throw new Error(`profile "${name}": each project needs a code`)
    if ((raw.pbsServers as unknown[] | undefined)?.some((x) => typeof x !== 'string')) throw new Error(`profile "${name}": PBS servers must be names`)
    // Anything else (key files, jump hosts, discovered details, a stray secret) is left behind.
    out.push(pick(raw as unknown as Profile))
  }
  if (!out.length) throw new Error('the file holds no profiles')
  return out
}

/** One imported profile: a password profile has none yet; a key profile logs in with the agent or default keys. */
export interface ImportResult {
  name: string
  needsPassword?: boolean
  warning?: string
}

/** Names in the file that are already used here. */
export function takenNames(incoming: { name: string }[], existing: { name: string }[]): string[] {
  return incoming.filter((p) => existing.some((e) => e.name === p.name)).map((p) => p.name)
}

export function takenMessage(names: string[]): string {
  return `nothing imported: ${names.length === 1 ? `a profile named "${names[0]}" already exists` : `profiles named ${names.map((n) => `"${n}"`).join(', ')} already exist`} here. Rename or remove ${names.length === 1 ? 'it' : 'them'} first, then import again.`
}

/** One line per profile, for the CLI and the panel. */
export function describeImport(results: ImportResult[]): string[] {
  return results.map((r) => {
    const extra = [r.needsPassword ? 'needs its password' : '', r.warning ?? ''].filter(Boolean).join('; ')
    return `${r.name}: added${extra ? ` — ${extra}` : ''}`
  })
}
