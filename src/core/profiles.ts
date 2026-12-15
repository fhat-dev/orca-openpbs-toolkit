// HPC profiles: one login on one cluster. Non-secret; the password lives in Orca's secrets.
import type { AuthMethod, Profile, ProfilesFile } from './types.ts'
import { paths, readJson, writeJsonAtomic } from './paths.ts'

export const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/

export function loadProfiles(): ProfilesFile {
  const f = readJson<ProfilesFile>(paths.profiles(), { version: 1, profiles: [] })
  if (!Array.isArray(f.profiles)) f.profiles = []
  return f
}

export function saveProfiles(f: ProfilesFile): void {
  writeJsonAtomic(paths.profiles(), f)
}

export function getProfile(name?: string | null): Profile | null {
  const f = loadProfiles()
  const want = name || process.env.OPBS_PROFILE || f.defaultProfile || (f.profiles.length === 1 ? f.profiles[0]!.name : undefined)
  return f.profiles.find((p) => p.name === want) ?? null
}

export interface ProfileInput {
  name: string
  /** Required for a new profile; an edit may leave it out. */
  user?: string
  host?: string
  port?: number
  auth?: AuthMethod
  /** '' clears it. */
  keyPath?: string
  /** [] or undefined: use the discovered servers. */
  pbsServers?: string[]
  projects?: { code: string; label?: string }[]
  defaultProject?: string
  /** [] means "no jump hosts" (still inherits ~/.ssh/config unless sshConfig is false). */
  jumps?: Profile['jumps']
  sshConfig?: boolean
  /** '' clears it. */
  scratch?: string
  pbsBin?: string
  timezone?: string
  enabled?: boolean
}

const SAFE_ABS_PATH = /^\/[A-Za-z0-9._\/+-]*$/
const SAFE_SCRATCH = /^(\/|\$HOME\/)[A-Za-z0-9._\/{}+-]*$/
const SAFE_NAME = /^[A-Za-z0-9._-]+$/
const SAFE_HOST = /^[A-Za-z0-9._:-]+$/
const SAFE_ZONE = /^[A-Za-z0-9_+\/-]+$/

/**
 * Build a profile from the input and the profile it edits: an edit changes only what it names,
 * so a custom server list or scratch survives an edit that touched only the projects. What was
 * discovered about the cluster carries over only while the login host stays the same. Throws on
 * anything invalid; values that reach a remote shell are restricted to characters that need no
 * quoting.
 */
export function buildProfile(input: ProfileInput, existing?: Profile): Profile {
  if (!PROFILE_NAME_RE.test(input.name)) throw new Error('profile name: lowercase letters, digits and dashes, e.g. hpc-main')
  const blank = (v: string | undefined) => (v === undefined ? undefined : v.trim() || undefined)
  /** given (blank clears) ?? kept */
  const edit = (given: string | undefined, kept: string | undefined) => (given === undefined ? kept : blank(given))

  const user = blank(input.user) ?? existing?.user
  if (!user) throw new Error('user is required')
  if (!/^[A-Za-z0-9._-]+$/.test(user)) throw new Error(`user "${user}": letters, digits, ".", "_" and "-" only`)
  const host = blank(input.host) ?? existing?.host
  if (!host) throw new Error('login host is required')
  if (!SAFE_HOST.test(host) || host.startsWith('-')) throw new Error(`host "${host}" is not a valid host name`)
  const auth: AuthMethod = input.auth ?? existing?.auth ?? 'password'
  if (auth !== 'key' && auth !== 'password') throw new Error(`auth "${String(auth)}": key or password`)
  const keyPath = auth === 'key' ? edit(input.keyPath, existing?.keyPath) : undefined
  const pbsServers = input.pbsServers !== undefined ? input.pbsServers.map((s) => s.trim()).filter(Boolean) : (existing?.pbsServers ?? [])
  for (const sv of pbsServers) if (!SAFE_NAME.test(sv)) throw new Error(`PBS server "${sv}" is not a valid name`)
  const pbsBin = edit(input.pbsBin, existing?.pbsBin)
  if (pbsBin && !SAFE_ABS_PATH.test(pbsBin)) throw new Error(`PBS bin "${pbsBin}" must be an absolute path of letters, digits and ._/+-`)
  const scratch = edit(input.scratch, existing?.scratch)
  if (scratch && !SAFE_SCRATCH.test(scratch)) throw new Error(`scratch "${scratch}" must be an absolute path (or $HOME/...) of letters, digits and ._/{}+-`)
  const timezone = edit(input.timezone, existing?.timezone)
  if (timezone && (!SAFE_ZONE.test(timezone) || !validZone(timezone))) throw new Error(`time zone "${timezone}" is not an IANA zone name (e.g. Europe/Berlin)`)
  const projects = input.projects ?? existing?.projects ?? []
  for (const pr of projects) if (!SAFE_NAME.test(pr.code)) throw new Error(`project code "${pr.code}" is not valid`)
  const wanted = input.defaultProject ?? existing?.defaultProject
  const defaultProject = wanted && projects.some((x) => x.code === wanted) ? wanted : projects[0]?.code
  const port = input.port ?? existing?.port
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error(`port ${port} is not valid`)
  const sameCluster = !!existing && existing.host.toLowerCase() === host.toLowerCase() && (existing.port ?? 22) === (port ?? 22)
  return JSON.parse(
    JSON.stringify({
      name: input.name,
      host,
      port,
      user,
      auth,
      keyPath,
      pbsServers,
      pbsBin,
      scratch,
      projects,
      defaultProject,
      jumps: input.jumps === undefined ? existing?.jumps : input.jumps,
      sshConfig: input.sshConfig ?? existing?.sshConfig ?? true,
      timezone,
      enabled: input.enabled ?? existing?.enabled ?? true,
      discovered: sameCluster ? existing?.discovered : undefined
    })
  ) as Profile
}

export function validZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

/**
 * The profile as the collector and submit use it: the user's settings, else what discovery
 * found, else generic defaults. Never stored.
 */
export function effectiveProfile(p: Profile): Profile {
  const d = p.discovered
  const pbsServers = p.pbsServers?.length ? p.pbsServers : (d?.pbsServers ?? [])
  const preferred = p.pbsServers?.length ? p.defaultPbsServer : (d?.defaultPbsServer ?? p.defaultPbsServer)
  return {
    ...p,
    pbsServers,
    defaultPbsServer: preferred && pbsServers.includes(preferred) ? preferred : pbsServers[0],
    pbsBin: p.pbsBin ?? d?.pbsBin ?? '/opt/pbs/bin',
    timezone: p.timezone ?? d?.timezone ?? 'UTC'
  }
}

export function upsertProfile(p: Profile): ProfilesFile {
  const f = loadProfiles()
  const i = f.profiles.findIndex((x) => x.name === p.name)
  if (i >= 0) f.profiles[i] = p
  else f.profiles.push(p)
  if (!f.defaultProfile) f.defaultProfile = p.name
  saveProfiles(f)
  return f
}

export function removeProfile(name: string): ProfilesFile {
  const f = loadProfiles()
  f.profiles = f.profiles.filter((p) => p.name !== name)
  if (f.defaultProfile === name) f.defaultProfile = f.profiles[0]?.name
  saveProfiles(f)
  return f
}

export function scratchFor(p: Profile): string | null {
  return p.scratch ? p.scratch.replace('{user}', p.user) : null
}
