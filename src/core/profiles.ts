// HPC profiles: one login on one cluster. Non-secret; the password lives in Orca's secrets.
import type { AuthMethod, Profile, ProfilesFile, WorkFolder } from './types.ts'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { paths, readJson, writeJsonAtomic } from './paths.ts'
import { PROFILE_NAME_RE } from './profileio.ts'

export { PROFILE_NAME_RE }

export function loadProfiles(): ProfilesFile {
  const f = readJson<ProfilesFile>(paths.profiles(), { version: 1, profiles: [] })
  if (!Array.isArray(f.profiles)) f.profiles = []
  return f
}

/**
 * The profile list for a change that must not lose what is there: only a missing file counts as
 * empty; one that cannot be read or parsed is an error, not a fresh start.
 */
export function loadProfilesStrict(): ProfilesFile {
  let text: string
  try {
    text = readFileSync(paths.profiles(), 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, profiles: [] }
    throw new Error(`cannot read ${paths.profiles()}: ${(err as Error).message}`)
  }
  let f: ProfilesFile
  try {
    f = JSON.parse(text) as ProfilesFile
  } catch (err) {
    throw new Error(`${paths.profiles()} is not valid JSON (${(err as Error).message}); fix or move it first`)
  }
  if (!f || typeof f !== 'object' || !Array.isArray(f.profiles)) throw new Error(`${paths.profiles()} has no profile list; fix or move it first`)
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
  /** [] means none (no restriction possible); undefined keeps what is there. */
  folders?: WorkFolder[]
  defaultFolder?: string
  restrictFolders?: boolean
  pbsBin?: string
  timezone?: string
  enabled?: boolean
}

const SAFE_ABS_PATH = /^\/[A-Za-z0-9._\/+-]*$/
const SAFE_SCRATCH = /^(\/|\$HOME\/)[A-Za-z0-9._\/{}+-]*$/
const SAFE_NAME = /^[A-Za-z0-9._-]+$/
const SAFE_HOST = /^[A-Za-z0-9._:-]+$/
const SAFE_ZONE = /^[A-Za-z0-9_+\/-]+$/
export const FOLDER_ALIAS_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
const SAFE_FOLDER = /^(\/|\$HOME(\/|$))[A-Za-z0-9._\/{}+-]*$/

/** Throws unless `path` is absolute (or $HOME/...), quoting-free, and has no `..` segment. */
export function checkFolderPath(path: string, what = 'folder'): void {
  if (!SAFE_FOLDER.test(path)) throw new Error(`${what} "${path}" must be an absolute path (or $HOME/...) of letters, digits and ._/{}+-`)
  if (path.split('/').some((seg) => seg === '..')) throw new Error(`${what} "${path}" must not contain ".."`)
}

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
  const folders = (input.folders ?? existing?.folders)?.map((f) => ({ alias: f.alias.trim(), path: f.path.trim().replace(/(.)\/+$/, '$1') }))
  const seen = new Set<string>()
  for (const f of folders ?? []) {
    if (!FOLDER_ALIAS_RE.test(f.alias)) throw new Error(`folder alias "${f.alias}": lowercase letters, digits, "-" and "_", e.g. scratch`)
    if (seen.has(f.alias)) throw new Error(`folder alias "${f.alias}" is used twice`)
    seen.add(f.alias)
    checkFolderPath(f.path, `folder ${f.alias}`)
  }
  const wantedFolder = input.defaultFolder ?? existing?.defaultFolder
  const defaultFolder = folders?.some((f) => f.alias === wantedFolder) ? wantedFolder : folders?.[0]?.alias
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
      uid: existing ? existing.uid : randomUUID(),
      host,
      port,
      user,
      auth,
      keyPath,
      pbsServers,
      pbsBin,
      scratch,
      folders,
      defaultFolder,
      restrictFolders: input.restrictFolders ?? existing?.restrictFolders,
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

/**
 * Where a login goes and how, plus which profile it is: a command that asked for a password
 * sends this back, and the worker refuses if anything in it changed meanwhile (a host edit keeps
 * the uid, so the uid alone is not enough).
 */
export function connectionPin(p: Profile): string {
  // An unset port is not port 22: ~/.ssh/config may give the host another one.
  return JSON.stringify([p.uid ?? null, p.user, p.host.toLowerCase(), p.port ?? null, p.auth ?? 'password', p.keyPath ?? null, p.jumps ?? null, p.sshConfig !== false])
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

/** `{user}` -> the username; `$HOME` stays for the remote shell to expand. */
export function expandFolder(p: Pick<Profile, 'user'>, path: string): string {
  return path.replace(/\{user\}/g, p.user)
}

export function defaultFolder(p: Profile): WorkFolder | null {
  return p.folders?.find((f) => f.alias === p.defaultFolder) ?? p.folders?.[0] ?? null
}

/** The default work folder (where .opbs lives and qsub runs by default), else the older `scratch`. */
export function scratchFor(p: Profile): string | null {
  const f = defaultFolder(p)
  const path = f?.path ?? p.scratch
  return path ? expandFolder(p, path) : null
}

/**
 * `alias` or `alias/sub/dir` -> an absolute (or $HOME/...) path; anything starting with / or
 * $HOME is taken as a path. Throws with the list of aliases when the alias is unknown.
 */
export function resolveIn(p: Profile, spec: string): string {
  const s = spec.trim()
  if (s.startsWith('/') || s.startsWith('$HOME')) {
    checkFolderPath(s, 'directory')
    return s.replace(/(.)\/+$/, '$1')
  }
  const [alias, ...rest] = s.split('/')
  const f = p.folders?.find((x) => x.alias === alias)
  if (!f) {
    const have = (p.folders ?? []).map((x) => x.alias).join(', ') || 'none'
    throw new Error(`no work folder "${alias}" on profile ${p.name} (have: ${have}; see opbs folders)`)
  }
  const sub = rest.filter(Boolean).join('/')
  const out = expandFolder(p, f.path) + (sub ? `/${sub}` : '')
  checkFolderPath(out, 'directory')
  return out
}

/** Paths compared with $HOME replaced by the real home when known. */
function canonical(path: string, home: string | undefined): string {
  const p = home ? path.replace(/^\$HOME(?=\/|$)/, home) : path
  return p.replace(/\/+/g, '/').replace(/(.)\/$/, '$1')
}

/**
 * The work folder containing `dir`, or null. With no folders configured nothing can be
 * restricted, so everything is allowed (and reported as such by `folderFor` returning null).
 */
export function folderFor(p: Profile, dir: string): WorkFolder | null {
  const home = p.discovered?.home
  const d = canonical(dir, home)
  for (const f of p.folders ?? []) {
    const root = canonical(expandFolder(p, f.path), home)
    if (d === root || d.startsWith(root === '/' ? '/' : `${root}/`)) return f
  }
  return null
}

/** Does the profile let jobs run in `dir`? */
export function folderAllowed(p: Profile, dir: string): boolean {
  if (p.restrictFolders === false || !p.folders?.length) return true
  return folderFor(p, dir) !== null
}

/**
 * Folders to start a profile with, from what discovery found: a scratch-like folder (the
 * default, since home directories usually have small quotas) and home.
 */
export function suggestedFolders(found: string[] | undefined, home: string | undefined): { folders: WorkFolder[]; defaultFolder?: string } {
  const out: WorkFolder[] = []
  const scratch = (found ?? []).find((d) => d !== home && /scratch|work|data/i.test(d))
  if (scratch) out.push({ alias: 'scratch', path: scratch })
  out.push({ alias: 'home', path: '$HOME' })
  return { folders: out, defaultFolder: out[0]!.alias }
}
