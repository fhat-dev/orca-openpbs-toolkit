// Where the toolkit keeps state shared by the Orca worker, the CLI and the MCP server.
import { mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync, existsSync, appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'

/** `OPENPBS_TOOLKIT_HOME`, else `~/.openpbs-toolkit`. */
export function toolkitHome(): string {
  return process.env.OPENPBS_TOOLKIT_HOME || join(homedir(), '.openpbs-toolkit')
}

export const paths = {
  home: () => toolkitHome(),
  profiles: () => join(toolkitHome(), 'profiles.json'),
  broker: () => join(toolkitHome(), 'broker.json'),
  knownHosts: () => join(toolkitHome(), 'known_hosts.json'),
  watches: () => join(toolkitHome(), 'watches.json'),
  events: () => join(toolkitHome(), 'events.jsonl'),
  pending: () => join(toolkitHome(), 'pending-pushes.json'),
  /** Passwords, only where Orca has no usable key store (see worker/passwords.ts). */
  passwords: () => join(toolkitHome(), 'passwords.json'),
  submissions: () => join(toolkitHome(), 'submissions.json'),
  origins: () => join(toolkitHome(), 'job-origins.json'),
  monitorDir: (profile: string) => join(toolkitHome(), 'monitor', safeName(profile)),
  latest: (profile: string) => join(toolkitHome(), 'monitor', safeName(profile), 'latest.json'),
  historyDir: (profile: string) => join(toolkitHome(), 'monitor', safeName(profile), 'history'),
  factsDir: (profile: string) => join(toolkitHome(), 'facts', safeName(profile))
}

export function safeName(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]/g, '_')
}

export function ensureDir(dir: string, mode = 0o700): void {
  mkdirSync(dir, { recursive: true, mode })
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch {
    return fallback
  }
}

/** Like readJson, but only a missing file gives the fallback; one that cannot be read or parsed throws. */
export function readJsonStrict<T>(file: string, fallback: T): T {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw err
  }
  return JSON.parse(text) as T
}

/** Write-then-rename so readers in other processes never see a half-written file. */
export function writeJsonAtomic(file: string, value: unknown, mode = 0o600): void {
  ensureDir(dirname(file))
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  // 'wx': never write through a file (or link) someone placed at the temporary name.
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode, flag: 'wx' })
  renameSync(tmp, file)
  try {
    chmodSync(file, mode)
  } catch {
    /* Windows: modes are advisory */
  }
}

/** Write-then-rename for text. */
export function writeTextAtomic(file: string, text: string, mode = 0o600): void {
  ensureDir(dirname(file))
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  writeFileSync(tmp, text, { mode, flag: 'wx' })
  renameSync(tmp, file)
}

export function appendJsonl(file: string, value: unknown): void {
  ensureDir(dirname(file))
  appendFileSync(file, JSON.stringify(value) + '\n', { mode: 0o600 })
}

export function readJsonl<T>(file: string): T[] {
  if (!existsSync(file)) return []
  const out: T[] = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line) as T)
    } catch {
      /* a torn last line from a crash: skip */
    }
  }
  return out
}

/** The icacls arguments that make `dir` readable by the current user and SYSTEM only. */
export function windowsPrivateAclArgs(dir: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const user = env.USERDOMAIN ? `${env.USERDOMAIN}\\${env.USERNAME}` : String(env.USERNAME)
  return [dir, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`, '/grant:r', '*S-1-5-18:(OI)(CI)F', '/T', '/C', '/Q']
}

/**
 * Make the toolkit's state folder private before a secret-bearing file (the broker token) is
 * written to it. On POSIX the 0700/0600 modes already do it. On Windows file modes do not set
 * an ACL, so restrict it with icacls; if that fails, the folder must at least be inside the
 * user's profile (private by default), or this throws and the caller must not write the secret.
 */
export function ensurePrivateDir(dir: string): void {
  ensureDir(dir)
  if (process.platform !== 'win32') {
    try {
      chmodSync(dir, 0o700)
    } catch {
      /* not ours to change: the files themselves are 0600 */
    }
    return
  }
  try {
    execFileSync('icacls', windowsPrivateAclArgs(dir), { stdio: 'ignore', windowsHide: true, timeout: 15_000 })
  } catch (err) {
    const profile = (process.env.USERPROFILE ?? '').toLowerCase()
    if (!profile || !dir.toLowerCase().startsWith(profile + '\\')) {
      throw new Error(`could not restrict access to ${dir} (${(err as Error).message}); refusing to write the broker token there. Use a folder inside your user profile.`)
    }
  }
}
