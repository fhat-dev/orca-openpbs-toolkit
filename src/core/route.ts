// How to reach a profile's login node: the chain of jump hosts in front of it, resolved the
// way OpenSSH would. We ask `ssh -G <host>` (present on macOS, Linux and Windows 10+), so
// ~/.ssh/config aliases, User, Port, IdentityFile and nested ProxyJump all behave as they do
// for `ssh`. Without an ssh binary, specs are taken literally with OpenSSH's default keys.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import type { JumpHost, Profile } from './types.ts'

export interface Hop {
  host: string
  port: number
  user: string
  /** Key files to try, in order (after the SSH agent). Only those that exist. */
  identityFiles: string[]
  /** What the user wrote (alias or user@host:port), for messages. */
  label: string
}

export interface Route {
  hops: Hop[]
  /** `identityFiles`: key files for key login to the target, in order (after the agent). */
  target: { host: string; port: number; identityFiles: string[] }
  /** Where the route came from, for `opbs doctor` / the panel. */
  notes: string[]
}

export type SshConfigLookup = (host: string) => Promise<Record<string, string[]> | null>

const DEFAULT_KEYS = ['id_rsa', 'id_ecdsa', 'id_ecdsa_sk', 'id_ed25519', 'id_ed25519_sk', 'id_xmss', 'id_dsa']

export function expandHome(p: string): string {
  return p.replace(/^~(?=$|[\\/])/, homedir())
}

/** `ssh -G host` -> { key: [values] }, lowercased keys; null when ssh is not available. */
export const sshG: SshConfigLookup = (host) =>
  new Promise((resolve) => {
    execFile('ssh', ['-G', '--', host], { timeout: 5000, windowsHide: true }, (err, stdout) => {
      if (err || !stdout) return resolve(null)
      const out: Record<string, string[]> = {}
      for (const line of stdout.split(/\r?\n/)) {
        const i = line.indexOf(' ')
        if (i <= 0) continue
        const k = line.slice(0, i).toLowerCase()
        ;(out[k] ??= []).push(line.slice(i + 1).trim())
      }
      resolve(out)
    })
  })

/** 'user@host:port' or '[v6]:port' -> parts. A comma list is a chain (see parseJumpList). */
export function parseJumpSpec(spec: string): JumpHost {
  const s = spec.trim()
  const m = /^(?:([^@]+)@)?(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(s)
  if (!m) throw new Error(`bad jump host "${spec}" (user@host[:port])`)
  return { user: m[1], host: m[2]!.replace(/^\[|\]$/g, ''), port: m[3] ? Number(m[3]) : undefined }
}

export function parseJumpList(spec: string | undefined | null): JumpHost[] {
  if (!spec || !spec.trim() || spec.trim() === 'none') return []
  return spec.split(',').map(parseJumpSpec)
}

export function formatJumps(jumps: JumpHost[] | undefined): string {
  return (jumps ?? []).map((j) => `${j.user ? `${j.user}@` : ''}${j.host}${j.port ? `:${j.port}` : ''}`).join(',')
}

function existingKeys(files: string[]): string[] {
  return [...new Set(files.map(expandHome))].filter((f) => existsSync(f))
}

/** One jump spec -> the hops to reach it (its own ProxyJump chain first), itself last. */
async function resolveJump(j: JumpHost, defaultUser: string, lookup: SshConfigLookup | null, depth: number, notes: string[]): Promise<Hop[]> {
  if (depth > 8) throw new Error('ProxyJump chain is longer than 8 hops (a loop in ~/.ssh/config?)')
  const label = formatJumps([j])
  const cfg = lookup ? await lookup(j.host) : null
  const before: Hop[] = []
  if (cfg) {
    const pj = cfg.proxyjump?.[0]
    if (pj && pj !== 'none') {
      notes.push(`${j.host}: ProxyJump ${pj} (from ssh config)`)
      for (const inner of parseJumpList(pj)) before.push(...(await resolveJump(inner, defaultUser, lookup, depth + 1, notes)))
    } else if (cfg.proxycommand?.[0] && cfg.proxycommand[0] !== 'none') {
      throw new Error(`${j.host} uses ProxyCommand in ~/.ssh/config, which the toolkit cannot run; use ProxyJump or list the jump hosts in the profile`)
    }
  }
  const keys = j.keyPath ? [j.keyPath] : cfg?.identityfile?.length ? cfg.identityfile : DEFAULT_KEYS.map((k) => join(homedir(), '.ssh', k))
  return [
    ...before,
    {
      host: cfg?.hostname?.[0] ?? j.host,
      port: j.port ?? (cfg?.port?.[0] ? Number(cfg.port[0]) : 22),
      // An explicit user wins; else the config's; else the local user (as ssh does), not the cluster one.
      user: j.user ?? cfg?.user?.[0] ?? defaultUser,
      identityFiles: existingKeys(keys),
      label
    }
  ]
}

/**
 * The jump hosts for a profile. Explicit `jumps` win; otherwise, unless `sshConfig` is false,
 * a ProxyJump that ~/.ssh/config sets for the login host is honoured, just as `ssh` would.
 */
export async function resolveRoute(p: Profile, lookup: SshConfigLookup | null = sshG, localUser = safeLocalUser()): Promise<Route> {
  const notes: string[] = []
  const useConfig = p.sshConfig !== false
  const lk = useConfig ? lookup : null
  const hops: Hop[] = []
  let targetHost = p.host
  let targetPort = p.port ?? 22
  const cfg = lk ? await lk(p.host) : null
  if (p.jumps?.length) {
    for (const j of p.jumps) hops.push(...(await resolveJump(j, localUser, lk, 0, notes)))
  } else if (cfg) {
    const pj = cfg.proxyjump?.[0]
    if (pj && pj !== 'none') {
      notes.push(`${p.host}: ProxyJump ${pj} (from ssh config)`)
      for (const j of parseJumpList(pj)) hops.push(...(await resolveJump(j, localUser, lk, 0, notes)))
    } else if (cfg.proxycommand?.[0] && cfg.proxycommand[0] !== 'none') {
      notes.push(`${p.host}: ProxyCommand in ssh config ignored (not supported); connecting directly`)
    }
    // Follow a HostName alias (Host hpc → HostName login.hpc.example.org) but not a port the
    // user did not ask for on the profile.
    if (cfg.hostname?.[0] && cfg.hostname[0] !== p.host) {
      notes.push(`${p.host}: HostName ${cfg.hostname[0]} (from ssh config)`)
      targetHost = cfg.hostname[0]
    }
    if (!p.port && cfg.port?.[0]) targetPort = Number(cfg.port[0])
  }
  // Key login: the profile's key; else the config's IdentityFile; else OpenSSH's default keys.
  const keys = p.keyPath ? [p.keyPath] : cfg?.identityfile?.length ? cfg.identityfile : DEFAULT_KEYS.map((k) => join(homedir(), '.ssh', k))
  return { hops, target: { host: targetHost, port: targetPort, identityFiles: existingKeys(keys) }, notes }
}

function safeLocalUser(): string {
  try {
    return process.env.USER || process.env.USERNAME || userInfo().username
  } catch {
    return 'root'
  }
}

export function describeRoute(r: Route): string {
  return r.hops.length ? `${r.hops.map((h) => `${h.user}@${h.host}${h.port !== 22 ? `:${h.port}` : ''}`).join(' → ')} → ${r.target.host}` : `direct to ${r.target.host}`
}
