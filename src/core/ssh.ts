// Persistent SSH connections, one per profile, held by the Orca worker. Pure JavaScript
// (ssh2), so it behaves the same on macOS, Linux and Windows, where OpenSSH has no
// ControlMaster. Two ways in: keys (the SSH agent, then key files, as OpenSSH does), or a
// password that comes from a provider callback (Orca's encrypted secrets) and is never written
// anywhere by this module.
//
// Lockout guard: many clusters lock accounts after a few failed passwords. A rejected password
// puts the account in `locked` and no further attempt is made until the password is set again.
// Key logins never send a password, so they are never locked.
import ssh2, { Client, type ClientChannel, type ConnectConfig } from 'ssh2'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { connect as netConnect } from 'node:net'
import type { ConnState, ConnStatus, Profile } from './types.ts'
import type { ExecResult } from './collect.ts'
import { describeRoute, resolveRoute, type Hop, type Route } from './route.ts'
import { paths, readJson, writeJsonAtomic } from './paths.ts'

export type PasswordProvider = (profile: Profile) => Promise<string | null>

export type SshErrorCategory = 'no_password' | 'locked' | 'auth_failed' | 'auth_unsupported' | 'host_key_changed' | 'unreachable' | 'jump_failed' | 'timeout' | 'closed' | 'other'

export class SshError extends Error {
  readonly category: SshErrorCategory
  constructor(category: SshErrorCategory, message: string) {
    super(message)
    this.category = category
  }
}

interface KnownHosts {
  [hostPort: string]: { sha256: string; firstSeen: number }
}

function fingerprint(key: Buffer): string {
  return 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '')
}

/** Trust on first use, refuse a changed key (and say so) forever after. */
function hostVerifier(hostPort: string, onMismatch: (seen: string, pinned: string) => void) {
  return (key: Buffer): boolean => {
    const fp = fingerprint(key)
    const known = readJson<KnownHosts>(paths.knownHosts(), {})
    const pinned = known[hostPort]
    if (!pinned) {
      known[hostPort] = { sha256: fp, firstSeen: Date.now() }
      writeJsonAtomic(paths.knownHosts(), known)
      return true
    }
    if (pinned.sha256 === fp) return true
    onMismatch(fp, pinned.sha256)
    return false
  }
}

export function forgetHostKey(host: string, port = 22): void {
  const known = readJson<KnownHosts>(paths.knownHosts(), {})
  delete known[`${host}:${port}`]
  writeJsonAtomic(paths.knownHosts(), known)
}

const PASSWORD_PROMPT = /password|passcode/i

/** The account a password belongs to. Profiles naming the same account share one lock. */
export function loginIdentity(p: Pick<Profile, 'user' | 'host' | 'port'>): string {
  return `${p.user}@${p.host.toLowerCase()}:${p.port ?? 22}`
}

function classify(err: Error & { level?: string }): SshError {
  const msg = err.message || String(err)
  if (err.level === 'client-authentication' || /authentication methods failed|Permission denied/i.test(msg)) return new SshError('auth_failed', msg)
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|getaddrinfo/i.test(msg)) return new SshError('unreachable', msg)
  if (/timed out|ETIMEDOUT/i.test(msg)) return new SshError('timeout', msg)
  if (/ECONNRESET|closed|EPIPE/i.test(msg)) return new SshError('closed', msg)
  return new SshError('other', msg)
}

/** Is an SSH agent actually listening? A stale SSH_AUTH_SOCK must not abort key fallback. */
function probeAgent(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    if (process.platform !== 'win32' && !existsSync(path)) return resolve(false)
    const sock = netConnect(path)
    const done = (ok: boolean) => {
      sock.destroy()
      resolve(ok)
    }
    sock.setTimeout(1000, () => done(false))
    sock.once('connect', () => done(true))
    sock.once('error', () => done(false))
  })
}

interface KeyMethods {
  methods: (() => unknown)[]
  tried: string[]
  skipped: string[]
}

/**
 * Key logins the way OpenSSH tries them: the agent first (if one is actually listening), then
 * each key file. Keys with a passphrase are skipped (they need the agent).
 */
async function keyMethods(user: string, identityFiles: string[]): Promise<KeyMethods> {
  const out: KeyMethods = { methods: [], tried: [], skipped: [] }
  const agentPath = process.env.SSH_AUTH_SOCK || (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : '')
  if (agentPath && (await probeAgent(agentPath))) out.methods.push(() => (out.tried.push('ssh-agent'), { type: 'agent', username: user, agent: agentPath }))
  else if (agentPath) out.skipped.push(`ssh-agent (${agentPath} not answering)`)
  for (const file of identityFiles) {
    let key: Buffer
    try {
      key = readFileSync(file)
    } catch {
      continue
    }
    const parsed = ssh2.utils.parseKey(key)
    if (parsed instanceof Error) {
      out.skipped.push(`${file} (${/encrypt|passphrase/i.test(parsed.message) ? 'has a passphrase: add it to ssh-agent' : parsed.message})`)
      continue
    }
    out.methods.push(() => (out.tried.push(file), { type: 'publickey', username: user, key }))
  }
  return out
}

function keyReport(k: KeyMethods): string {
  return `tried: ${k.tried.join(', ') || 'nothing'}${k.skipped.length ? `; skipped: ${k.skipped.join(', ')}` : ''}`
}

/**
 * Connect a client and wait for `ready`, failing (never hanging) on error, on a close before
 * ready, and on an overall deadline. `abort` lets the auth handler end the attempt.
 */
function handshake(client: Client, cfg: ConnectConfig, deadlineMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false
    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) {
        client.end()
        reject(err)
      } else resolve()
    }
    const timer = setTimeout(() => finish(new SshError('timeout', `no SSH session after ${deadlineMs / 1000} s`)), deadlineMs)
    client.once('ready', () => finish())
    // A permanent listener: ssh2 can emit a second error after the first, and an unhandled
    // 'error' event would crash the whole worker.
    client.on('error', (err) => finish(err))
    client.once('close', () => finish(new SshError('closed', 'the server closed the connection during login')))
    client.connect(cfg)
  })
}

/** Serializes logins per account across every profile and connection object. */
class AuthGate {
  private tails = new Map<string, Promise<unknown>>()
  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const tail = next.catch(() => {})
    this.tails.set(key, tail)
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    })
    return next
  }
}

interface Waiter {
  resolve: () => void
}

export interface ConnectionDeps {
  password: PasswordProvider
  onStatus: (s: ConnStatus) => void
  /** Locked by this profile or by any profile for the same account. */
  isLocked: (p: Profile) => boolean
  gate: AuthGate
  /**
   * The server refused this password. Awaited inside the per-account gate, so the lock exists
   * before any other login for the account may start, even when this connection was replaced
   * mid-login.
   */
  onRejected: (p: Profile, password: string) => Promise<void>
  maxChannels?: number
}

/** A pinned command refused before anything was sent: its transport is gone (see TransportPin). */
export class TransportLost extends SshError {
  constructor(profile: string) {
    super('closed', `${profile}: the connection used earlier was lost`)
  }
}

/** Ties commands to one SSH transport: the first command records it, later ones refuse any other. */
export interface TransportPin { client?: object }
export interface ExecOpts { stdin?: string | Buffer; timeoutMs?: number; maxBytes?: number; transport?: TransportPin }

/** One profile's connection: connects lazily, reconnects on demand, bounded channels. */
export class Connection {
  private client: Client | null = null
  private jumpClients: Client[] = []
  /** How the last successful connection was made, for doctor/panel. */
  route: Route | null = null
  private connecting: Promise<Client> | null = null
  private active = 0
  private queue: Waiter[] = []
  private backoffUntil = 0
  /** The current backoff only spares the network or a key (no password was involved): Test may skip it. */
  private skippableBackoff = false
  private failures = 0
  /** Set when the pool replaces or drops this object: an in-flight login must not finish. */
  private disposed = false
  /** Set by retire(): close once the commands already running have finished. */
  private retired = false
  status: ConnStatus
  profile: Profile
  private readonly deps: ConnectionDeps

  constructor(profile: Profile, deps: ConnectionDeps) {
    this.profile = profile
    this.deps = deps
    const locked = profile.auth !== 'key' && deps.isLocked(profile)
    this.status = { profile: profile.name, state: locked ? 'locked' : 'idle', since: Date.now(), message: locked ? 'password was rejected; set it again to retry' : undefined }
  }

  private setState(state: ConnState, message?: string) {
    if (this.disposed) return
    if (this.status.state === state && this.status.message === message) return
    this.status = { profile: this.profile.name, state, message, since: Date.now() }
    this.deps.onStatus(this.status)
  }

  get locked(): boolean {
    if (this.profile.auth === 'key') return false
    return this.status.state === 'locked' || this.deps.isLocked(this.profile)
  }

  /** Called after the user stores a new password. */
  unlock(): void {
    this.failures = 0
    this.backoffUntil = 0
    if (this.status.state === 'locked' || this.status.state === 'unconfigured' || this.status.state === 'error') this.setState('idle')
  }

  private lockedError(): SshError {
    return new SshError('locked', `${this.profile.name}: the stored password for ${loginIdentity(this.profile)} was rejected. Re-enter it (OpenPBS panel → Profiles, or \`opbs profile set-password ${this.profile.name}\`) before anything retries; many clusters lock the account after repeated failures.`)
  }

  async ensure(): Promise<Client> {
    if (this.disposed) throw new SshError('closed', `${this.profile.name}: profile changed; retry`)
    if (this.client) return this.client
    if (this.connecting) return this.connecting
    if (this.locked) throw this.lockedError()
    if (Date.now() < this.backoffUntil) throw new SshError('unreachable', `${this.profile.name}: last connect failed (${this.status.message ?? 'error'}); next attempt after ${new Date(this.backoffUntil).toLocaleTimeString()}`)
    // One login at a time per account, across profiles: a second attempt waits and then sees
    // the first one's lock instead of spending another password try.
    this.connecting = this.deps.gate
      .run(loginIdentity(this.profile), async () => {
        if (this.disposed) throw new SshError('closed', `${this.profile.name}: profile changed; retry`)
        if (this.locked) throw this.lockedError()
        return this.open()
      })
      .finally(() => (this.connecting = null))
    return this.connecting
  }

  private checkLive(): void {
    if (this.disposed) throw new SshError('closed', `${this.profile.name}: profile changed during login`)
  }

  private async open(): Promise<Client> {
    const p = this.profile
    const keyAuth = p.auth === 'key'
    const password = keyAuth ? null : await this.deps.password(p)
    this.checkLive()
    if (!keyAuth && !password) {
      this.setState('unconfigured', 'no password stored for this account')
      throw new SshError('no_password', `${p.name}: no password stored for ${loginIdentity(p)}. Set it in the OpenPBS panel (Profiles) or run \`opbs profile set-password ${p.name}\` in a terminal.`)
    }
    let keys: KeyMethods | null = null
    this.setState('connecting')
    let hostKeyProblem: string | null = null
    // What happened to the password in this attempt decides whether a failure may lock.
    const auth = { sent: false, partial: false, repeated: false, otherPrompt: false, offered: [] as string[] }
    const jumps: Client[] = []
    let client: Client | null = null
    try {
      const route = await resolveRoute(p).catch((err: Error) => {
        throw new SshError('jump_failed', `${p.name}: ${err.message}`)
      })
      // Walk the chain: each hop is reached through the previous one, as ProxyJump does.
      let sock: NodeJS.ReadableStream | undefined
      for (const [i, hop] of route.hops.entries()) {
        const jc = await this.connectHop(hop, sock)
        jumps.push(jc)
        this.checkLive()
        const next = route.hops[i + 1] ?? route.target
        sock = await new Promise<NodeJS.ReadableStream>((resolve, reject) => {
          jc.forwardOut('127.0.0.1', 0, next.host, next.port, (err, stream) => {
            if (err) reject(new SshError('jump_failed', `jump host ${hop.label} could not open a connection to ${next.host}:${next.port}: ${err.message} (the name is resolved on ${hop.label})`))
            else resolve(stream)
          })
        })
      }
      const host = route.target.host
      const port = route.target.port
      if (keyAuth) {
        if (p.keyPath && !route.target.identityFiles.length) throw new SshError('auth_unsupported', `${p.name}: key file ${p.keyPath} not found`)
        keys = await keyMethods(p.user, route.target.identityFiles)
        this.checkLive()
        if (!keys.methods.length) throw new SshError('auth_unsupported', `${p.name}: no usable SSH key (${keyReport(keys)}). Start ssh-agent and add your key, or set a key file on the profile.`)
      }
      const c = new Client()
      client = c
      // At most one password transmission per connect: ask which methods exist ('none'), then
      // password OR keyboard-interactive, never both, never twice.
      let attempted = false
      const authHandler = (methodsLeft: string[] | null, partial: boolean | null, next: (m: unknown) => void) => {
        if (methodsLeft === null) return next({ type: 'none', username: p.user })
        auth.offered = methodsLeft
        if (partial) auth.partial = true
        if (attempted) return next(false)
        attempted = true
        if (methodsLeft.includes('password')) {
          auth.sent = true
          return next({ type: 'password', username: p.user, password })
        }
        if (methodsLeft.includes('keyboard-interactive')) {
          let answered = false
          return next({
            type: 'keyboard-interactive',
            username: p.user,
            prompt: (_n: string, _i: string, _l: string, prompts: { prompt: string }[], finish: (answers: string[]) => void) => {
              if (!prompts.length) return finish([]) // an info-only round
              const isPassword = prompts.length === 1 && PASSWORD_PROMPT.test(prompts[0]!.prompt)
              if (isPassword && !answered) {
                answered = true
                auth.sent = true
                return finish([password ?? ''])
              }
              // A second password prompt means the first answer was refused (PAM re-prompts);
              // anything else is a factor we cannot answer. Never answer: end the attempt.
              if (isPassword) auth.repeated = true
              else if (answered) auth.partial = true // password taken, then a one-time code etc.
              else auth.otherPrompt = true
              c.end()
            }
          })
        }
        return next(false)
      }
      // Keys: each in turn until one is accepted. A key accepted with more required (a password
      // or a one-time code) is a second factor we do not do: stop there.
      const km = keys
      const keyHandler = (methodsLeft: string[] | null, partial: boolean | null, next: (m: unknown) => void) => {
        if (methodsLeft) auth.offered = methodsLeft
        if (partial) {
          auth.partial = true
          return next(false)
        }
        if (methodsLeft && !methodsLeft.includes('publickey')) return next(false)
        const m = km!.methods.shift()
        return next(m ? m() : false)
      }
      const cfg: ConnectConfig = {
        host,
        port,
        username: p.user,
        authHandler: (keyAuth ? keyHandler : authHandler) as unknown as ConnectConfig['authHandler'],
        readyTimeout: 30_000,
        keepaliveInterval: 30_000,
        keepaliveCountMax: 4,
        hostVerifier: hostVerifier(`${host}:${port}`, (seen, pinned) => {
          hostKeyProblem = `host key for ${host}:${port} changed (now ${seen}, pinned ${pinned}). Refusing to connect. If the cluster's admins announced a new host key, run \`opbs profile forget-host-key ${p.name}\`.`
        }),
        ...(sock ? { sock: sock as ConnectConfig['sock'] } : {})
      }
      await handshake(c, cfg, 45_000)
      if (this.disposed) {
        c.end()
        for (const jc of jumps.reverse()) jc.end()
        throw new SshError('closed', `${p.name}: profile changed during login`)
      }
      c.on('close', () => {
        if (this.client === c) {
          this.client = null
          if (this.status.state === 'connected') this.setState('idle', 'connection closed')
        }
        // Only this connection's own chain: never a newer one.
        for (const jc of jumps) jc.end()
        if (this.jumpClients === jumps) this.jumpClients = []
      })
      c.on('error', () => {
        /* surfaced by the close handler and the next ensure() */
      })
      this.client = c
      this.jumpClients = jumps
      this.failures = 0
      this.route = route
      this.setState('connected', route.hops.length ? `via ${describeRoute(route)}` : undefined)
      return c
    } catch (raw) {
      client?.end()
      for (const jc of jumps.reverse()) jc.end()
      const cat = raw instanceof SshError ? raw.category : classify(raw as Error).category
      if (password && ((cat === 'auth_failed' && auth.sent && !auth.partial) || auth.repeated)) await this.deps.onRejected(p, password)
      if (this.disposed) throw raw
      if (hostKeyProblem) {
        this.backoffUntil = Number.MAX_SAFE_INTEGER
        this.skippableBackoff = false
        this.setState('error', hostKeyProblem)
        throw new SshError('host_key_changed', hostKeyProblem)
      }
      const err = raw instanceof SshError ? raw : classify(raw as Error)
      if (keyAuth && (err.category === 'auth_failed' || err.category === 'auth_unsupported' || auth.partial)) {
        // Nothing secret was sent and nothing can lock: wait a little, not 30 minutes. Saving
        // the profile or pressing Test after fixing the agent starts a fresh connection.
        const why = auth.partial
          ? 'the cluster accepted the key but then asked for more (a password or one-time code), which the toolkit does not support'
          : auth.offered.length && !auth.offered.includes('publickey')
            ? `the cluster does not accept key logins (methods: ${auth.offered.join(', ')}); use password login`
            : err.category === 'auth_unsupported'
              ? err.message.replace(`${p.name}: `, '')
              : `no key was accepted for ${p.user}@${p.host} (${keys ? keyReport(keys) : 'no keys'})`
        this.failures++
        this.backoffUntil = Date.now() + 5 * 60_000
        this.skippableBackoff = true
        this.setState('error', why)
        throw new SshError('auth_failed', `${p.name}: ${why}`)
      }
      const rejected = (err.category === 'auth_failed' && auth.sent && !auth.partial) || auth.repeated
      if (rejected) {
        this.setState('locked', 'password rejected by the cluster; no retry until it is set again')
        throw new SshError('locked', `${p.name}: password rejected by ${p.host}. Not retrying (many clusters lock accounts after repeated failures). Set the password again to unlock.`)
      }
      if (err.category === 'auth_failed' || auth.partial || auth.otherPrompt) {
        // Not a password rejection: the server wants something we do not do. Do not lock, but
        // do not hammer it either.
        const why = auth.partial
          ? 'the cluster accepted the password but asked for a second factor, which the toolkit does not support yet'
          : auth.otherPrompt
            ? 'the cluster asked for something other than a password (a one-time code?); nothing was sent'
            : `the cluster offered no password login (methods: ${auth.offered.join(', ') || 'none'}); nothing was sent`
        this.backoffUntil = Date.now() + 30 * 60_000
        this.skippableBackoff = false
        this.setState('error', why)
        throw new SshError('auth_unsupported', `${p.name}: ${why}`)
      }
      if (auth.sent) {
        // The password went out and the connection died before an answer: it may have counted
        // as a failure. Wait long enough that this can never become a burst of attempts.
        this.failures++
        this.backoffUntil = Date.now() + 15 * 60_000
        this.skippableBackoff = false
        this.setState('error', `connection lost after the password was sent (${err.message}); next try in 15 min`)
        throw err
      }
      // Offline or asleep is the common case: retry soon (30 s, 1, 2, then every 5 min).
      this.failures++
      this.backoffUntil = Date.now() + Math.min(30_000 * 2 ** (this.failures - 1), 5 * 60_000)
      this.skippableBackoff = true
      this.setState('error', err.message)
      throw err
    }
  }

  private closeJumps(): void {
    const jumps = this.jumpClients
    this.jumpClients = []
    for (const jc of [...jumps].reverse()) jc.end()
  }

  /**
   * Log in to one jump host with keys, the way OpenSSH would: the agent first (if one is
   * actually listening), then each key file. The cluster password is never offered to a jump host.
   */
  private async connectHop(hop: Hop, sock: NodeJS.ReadableStream | undefined): Promise<Client> {
    const keys = await keyMethods(hop.user, hop.identityFiles)
    const methods = keys.methods
    let hostKeyProblem: string | null = null
    const jc = new Client()
    const authHandler = (_left: string[] | null, _partial: boolean | null, next: (m: unknown) => void) => {
      const m = methods.shift()
      return next(m ? m() : false)
    }
    const cfg: ConnectConfig = {
      host: hop.host,
      port: hop.port,
      username: hop.user,
      authHandler: authHandler as unknown as ConnectConfig['authHandler'],
      readyTimeout: 20_000,
      keepaliveInterval: 30_000,
      keepaliveCountMax: 4,
      hostVerifier: hostVerifier(`${hop.host}:${hop.port}`, (seen, pinned) => {
        hostKeyProblem = `host key for jump host ${hop.host} changed (now ${seen}, pinned ${pinned}); refusing. If that is expected, remove "${hop.host}:${hop.port}" from ~/.openpbs-toolkit/known_hosts.json`
      }),
      ...(sock ? { sock: sock as ConnectConfig['sock'] } : {})
    }
    try {
      await handshake(jc, cfg, 30_000)
    } catch (err) {
      if (hostKeyProblem) throw new SshError('host_key_changed', hostKeyProblem)
      const e = err as Error & { level?: string }
      const authFail = e.level === 'client-authentication' || /authentication methods failed/i.test(e.message)
      const detail = authFail
        ? `no key was accepted for ${hop.user}@${hop.host} (${keyReport(keys)}). Jump hosts need key or agent auth; the cluster password is never sent to them.`
        : e.message
      throw new SshError('jump_failed', `jump host ${hop.label}: ${detail}`)
    }
    jc.on('error', () => {})
    return jc
  }

  /**
   * The person asked to try now (Test): forget a backoff that only spares the network or a
   * key. Never one that guards a password (sent without an answer, or taken and then a second
   * factor asked), a lock, or a changed host key.
   */
  retryNow(): void {
    if (!this.skippableBackoff) return
    this.failures = 0
    this.backoffUntil = 0
  }

  /** After sleep or a network change: drop possibly dead sockets and retry right away. */
  wake(): void {
    // Keep the long wait after an indeterminate password send: sleep does not make it safe.
    if (!/after the password was sent/.test(this.status.message ?? '')) {
      this.failures = 0
      this.backoffUntil = 0
    }
    if (this.client || this.jumpClients.length) {
      this.client?.end()
      this.client = null
      this.closeJumps()
      if (this.status.state === 'connected' || this.status.state === 'error') this.setState('idle', 'reconnecting after sleep or network change')
    } else if (this.status.state === 'error' && this.backoffUntil === 0) this.setState('idle')
  }

  private async acquire(): Promise<void> {
    if (this.active < (this.deps.maxChannels ?? 4)) {
      this.active++
      return
    }
    await new Promise<void>((resolve) => this.queue.push({ resolve }))
    this.active++
  }

  private release(): void {
    this.active--
    this.queue.shift()?.resolve()
    if (this.retired && this.active === 0 && !this.queue.length) this.close()
  }

  /** Run `command` (optionally feeding `stdin`) and collect its output. Never prompts. */
  async exec(command: string, opts: ExecOpts = {}): Promise<ExecResult> {
    const out = await this.execRaw(command, opts)
    return { code: out.code, stdout: out.stdout.toString('utf8'), stderr: out.stderr.toString('utf8') }
  }

  /** As exec, with stdout as bytes (exact offsets for log following). */
  async execRaw(command: string, opts: ExecOpts = {}): Promise<{ code: number | null; stdout: Buffer; stderr: Buffer }> {
    const pin = opts.transport
    // A pinned command runs only over the transport its pin first saw: never over a new login,
    // which may reach another machine (an SSH alias or route changed meanwhile).
    if (pin?.client && this.client !== pin.client) throw new TransportLost(this.profile.name)
    const client = await this.ensure()
    if (pin) {
      if (pin.client && client !== pin.client) throw new TransportLost(this.profile.name)
      pin.client = client
    }
    await this.acquire()
    try {
      return await new Promise((resolve, reject) => {
        client.exec(command, (err, ch: ClientChannel) => {
          if (err) return reject(classify(err))
          const out: Buffer[] = []
          const errb: Buffer[] = []
          let size = 0
          const max = opts.maxBytes ?? 64 * 1024 * 1024
          const timer = setTimeout(() => {
            ch.close()
            reject(new SshError('timeout', `remote command timed out after ${Math.round((opts.timeoutMs ?? 120_000) / 1000)} s`))
          }, opts.timeoutMs ?? 120_000)
          ch.on('data', (d: Buffer) => {
            size += d.length
            if (size <= max) out.push(d)
          })
          ch.stderr.on('data', (d: Buffer) => errb.push(d))
          // The exit status arrives on 'exit'; 'close' only sometimes repeats it.
          let exitCode: number | null = null
          ch.on('exit', (code: number | null) => {
            if (typeof code === 'number') exitCode = code
          })
          ch.on('close', (code?: number | null) => {
            clearTimeout(timer)
            resolve({ code: exitCode ?? (typeof code === 'number' ? code : null), stdout: Buffer.concat(out), stderr: Buffer.concat(errb) })
          })
          if (opts.stdin !== undefined) ch.end(opts.stdin)
          else ch.end()
        })
      })
    } finally {
      this.release()
    }
  }

  /** A login is open now, so a command would not start one. */
  get connected(): boolean {
    return this.client !== null && !this.disposed
  }

  /**
   * Run `command` and feed it `source` as fast as the cluster takes it, for transfers of any
   * length: no overall limit, but it fails after `idleMs` in which nothing moved. A command that
   * ends early (a full disk) stops the reading, and its exit status and stderr say why.
   */
  async execStream(command: string, source: AsyncIterable<Buffer>, opts: { signal?: AbortSignal; idleMs?: number; onBytes?: (n: number) => void } = {}): Promise<ExecResult> {
    const client = await this.ensure()
    await this.acquire()
    try {
      opts.signal?.throwIfAborted()
      const ch = await new Promise<ClientChannel>((resolve, reject) => client.exec(command, (err, c) => (err ? reject(classify(err)) : resolve(c))))
      let failure: Error | null = null
      let closed = false
      let exitCode: number | null = null
      const out: Buffer[] = []
      const errb: Buffer[] = []
      let wake = () => {}
      const idleMs = opts.idleMs ?? 5 * 60_000
      let idle: ReturnType<typeof setTimeout> | undefined
      let giveUp = () => {}
      const failed = new Promise<void>((resolve) => (giveUp = resolve))
      const fail = (e: Error) => {
        failure ??= e
        ch.close()
        wake()
        // A dead connection may never confirm the close: do not wait for it.
        setTimeout(giveUp, 5_000)
      }
      const alive = () => {
        clearTimeout(idle)
        idle = setTimeout(() => fail(new SshError('timeout', `the transfer stalled: nothing moved for ${Math.round(idleMs / 1000)} s`)), idleMs)
      }
      const onAbort = () => fail(new SshError('closed', 'cancelled'))
      const ended = new Promise<void>((resolve) =>
        ch.on('close', () => {
          closed = true
          wake()
          resolve()
        })
      )
      ch.on('data', (d: Buffer) => out.push(d))
      ch.stderr.on('data', (d: Buffer) => errb.push(d))
      ch.on('exit', (code: number | null) => {
        if (typeof code === 'number') exitCode = code
        // Nothing reads any more: stop waiting for room.
        closed = true
        wake()
      })
      ch.on('error', (e: Error) => fail(classify(e)))
      ch.on('drain', () => wake())
      opts.signal?.addEventListener('abort', onAbort, { once: true })
      alive()
      try {
        try {
          for await (const chunk of source) {
            if (closed || failure) break
            // A chunk at a time of what the window takes, so progress and the idle timer are honest.
            for (let at = 0; at < chunk.length && !closed && !failure; at += 1 << 18) {
              const part = chunk.subarray(at, at + (1 << 18))
              const room = new Promise<void>((resolve) => (wake = resolve))
              if (!ch.write(part) && !closed && !failure) await room
              opts.onBytes?.(part.length)
              alive()
            }
          }
        } catch (err) {
          // The source failed (a file changed): never let the cluster see a clean end of input.
          fail(err as Error)
        }
        if (!failure) ch.end()
        await Promise.race([ended, failed])
      } finally {
        clearTimeout(idle)
        opts.signal?.removeEventListener('abort', onAbort)
      }
      if (failure) throw failure
      if (exitCode === null) throw new SshError('closed', 'the connection dropped during the transfer; run the same command again to continue')
      return { code: exitCode, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(errb).toString('utf8') }
    } finally {
      this.release()
    }
  }

  /** Run a shell script with `bash -s` (no quoting layer). */
  runScript(script: string, opts: { timeoutMs?: number } = {}): Promise<ExecResult> {
    return this.exec('bash -s', { stdin: script, timeoutMs: opts.timeoutMs })
  }

  close(): void {
    this.client?.end()
    this.client = null
    this.closeJumps()
    if (!this.locked && this.status.state !== 'unconfigured') this.setState('idle')
  }

  /**
   * Renamed (same login, new name): take no new commands, but let the ones already running
   * finish (a qsub cut off would leave a job on the cluster that its submit reports as failed),
   * then close.
   */
  retire(): void {
    this.disposed = true
    this.retired = true
    if (this.active === 0 && !this.queue.length) this.close()
  }

  /** Replaced or deleted: end everything, and make an in-flight login give up. */
  dispose(): void {
    this.close()
    this.disposed = true
  }
}

/** What a login depends on: changing anything else (projects, discovered facts) keeps the connection. A later profile of the same name never shares one (uid). */
function connectionKey(p: Profile): string {
  return JSON.stringify([p.uid ?? null, p.host, p.port ?? 22, p.user, p.auth ?? 'password', p.keyPath ?? null, p.jumps ?? null, p.sshConfig !== false])
}

/** All profiles' connections. */
export class SshPool {
  private conns = new Map<string, Connection>()
  private readonly deps: ConnectionDeps

  constructor(password: PasswordProvider, onStatus: (s: ConnStatus) => void, isLocked: (p: Profile) => boolean, onRejected: (p: Profile, password: string) => Promise<void>) {
    this.deps = { password, onStatus, isLocked, onRejected, gate: new AuthGate() }
  }

  get(p: Profile): Connection {
    let c = this.conns.get(p.name)
    if (c && connectionKey(c.profile) !== connectionKey(p)) {
      c.dispose()
      c = undefined
    }
    if (!c) {
      c = new Connection(p, this.deps)
      this.conns.set(p.name, c)
    }
    return c
  }

  peek(name: string): Connection | undefined {
    return this.conns.get(name)
  }

  drop(name: string): void {
    this.conns.get(name)?.dispose()
    this.conns.delete(name)
  }

  /** As drop, for a rename: commands already running on the connection finish first. */
  retire(name: string): void {
    this.conns.get(name)?.retire()
    this.conns.delete(name)
  }

  /** Every connection: forget backoff and stale sockets (wake from sleep, network back). */
  wakeAll(): void {
    for (const c of this.conns.values()) c.wake()
  }

  statuses(): ConnStatus[] {
    return [...this.conns.values()].map((c) => c.status)
  }

  closeAll(): void {
    for (const c of this.conns.values()) c.dispose()
    this.conns.clear()
  }
}
