// The toolkit's long-running half: SSH pool, poll loop, events, delivery to agents, and the
// broker the CLI/MCP call. Talks to Orca only through `HostAdapter`, so tests can fake it.
import type { ConnStatus, JobEvent, Profile, Snapshot, Watch } from '../core/types.ts'
import { SshPool, SshError, forgetHostKey, loginIdentity } from '../core/ssh.ts'
import { collect, type CollectPlan } from '../core/collect.ts'
import { PROFILE_NAME_RE, buildProfile, effectiveProfile, loadProfiles, removeProfile, saveProfiles, upsertProfile, type ProfileInput } from '../core/profiles.ts'
import { describeDiscovered, discover } from '../core/discover.ts'
import { injectTee, liveLogDir, liveLogPath, logReadScript, parseLogRead, type LogRead } from '../core/livelog.ts'
import { shq } from '../core/collect.ts'
import { randomBytes } from 'node:crypto'

/** Quote a remote path; a leading `$HOME` stays expandable, the rest is literal. */
function remoteQ(path: string): string {
  return path.startsWith('$HOME/') || path === '$HOME' ? `"$HOME"${path.length > 5 ? shq(path.slice(5)) : ''}` : shq(path)
}
import { folderAllowed, folderFor, resolveIn, scratchFor, suggestedFolders } from '../core/profiles.ts'
import { ensureDir, paths, readJson, writeJsonAtomic } from '../core/paths.ts'
import { existsSync, renameSync } from 'node:fs'
import { dirname } from 'node:path'
import { describeExit } from '../core/pbs/units.ts'
import { addWatch, detectEvents, detectUnwatchedFinishes, exitFromLiveLog, findJob, normalizeJobId, loadWatches, readEvents, recordEvents, removeWatch, saveWatches } from '../core/events.ts'
import { pruneHistory, readLatest, readSummary, recordHistory, writeLatest, type HistoryMode } from '../core/store.ts'
import { RpcError, startBroker, type Handler } from '../core/broker.ts'
import { isFinished } from '../core/pbs/parse.ts'
import { ackFacts, advise, factsFiles, loadFacts, readChanges, renderAdvice, requestFromScript, unackedChanges, updateFacts, type Advice, type AdviseRequest } from '../core/facts.ts'
import type { ClusterFacts, FactChange, FactChangeSet } from '../core/types.ts'
import { SkillError, chooseTargets, installSkill, skillStatus, skillTargets, type SkillStatus } from '../core/skill.ts'

export interface ToolkitSettings {
  pollMinutes: number
  watchPollSeconds: number
  clusterEveryMinutes: number
  accountEveryMinutes: number
  historyMode: HistoryMode
  historyRetentionDays: number
  pushToAgents: boolean
  notifyDesktop: 'all' | 'watched' | 'off'
  walltimeWarnPercent: number
  /** Desktop notification when a cluster's rules change (limits, routing, maintenance). */
  notifyFactChanges: boolean
}

export const DEFAULT_SETTINGS: ToolkitSettings = {
  pollMinutes: 3,
  watchPollSeconds: 60,
  clusterEveryMinutes: 15,
  accountEveryMinutes: 60,
  historyMode: 'jobs',
  historyRetentionDays: 90,
  pushToAgents: true,
  notifyDesktop: 'all',
  walltimeWarnPercent: 90,
  notifyFactChanges: true
}

export type AgentState = 'working' | 'blocked' | 'waiting' | 'done'

export interface SubmitRequest {
  profile?: string
  /** Script text from the local machine, or `remotePath` of a script already on the cluster. */
  script?: string
  remotePath?: string
  name?: string
  /** Directory qsub runs in (PBS_O_WORKDIR). Default: the remote script's directory, else the default work folder. */
  workdir?: string
  /** A work folder alias, optionally with a sub-path (`proj-md/run42`); created if missing. Wins over workdir. */
  in?: string
  qsubArgs?: string[]
  project?: string
  /** Insert the live-log tee preamble (default true). */
  tee?: boolean
  /** Watch the job for the caller; false to skip. */
  watch?: false | Partial<Pick<Watch, 'terminalId' | 'sessionId' | 'push' | 'cwd' | 'note'>>
}

export interface SubmitResult {
  ok: boolean
  jobId: string | null
  command: string
  stdout: string
  stderr: string
  remoteScript: string
  workdir: string | null
  /** The work folder alias `workdir` is in, if any. */
  folder: string | null
  project: string | null
  tee: { injected: boolean; reason?: string; warning?: string }
  liveLog: string | null
  watch: Watch | null
}

export interface HostAdapter {
  getPassword(profile: string): Promise<string | null>
  setPassword(profile: string, password: string): Promise<void>
  deletePassword(profile: string): Promise<void>
  /** Locked accounts (`user@host:port`), persisted. */
  getLocks(): Promise<string[]>
  setLocks(identities: string[]): Promise<void>
  settings(): Promise<Partial<ToolkitSettings>>
  notify(title: string, body: string): void
  statusBar(text: string, tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger', tooltip: string): void
  changed(profile: string | null): void
  /** Type one line into a terminal and press Enter. */
  sendToTerminal(terminalId: string, text: string): Promise<boolean>
  /** The agent in that terminal right now (asked fresh), or null when there is none. */
  agentInfo(terminalId: string): Promise<{ state: AgentState; sessionId?: string | null } | null>
  log(message: string): void
}

interface Pending {
  terminalId: string
  /** The agent session that asked; delivery requires the terminal to still run it. */
  sessionId?: string
  text: string
  queuedAt: number
  attempts?: number
}

/**
 * What may be typed into a terminal. The text carries cluster-derived parts (job names, PBS
 * comments), and the terminal might be a shell by the time it arrives: keep only characters
 * that cannot expand, chain, redirect, quote or start a new line, and start with plain words
 * (not `[opbs]`, which a shell could glob into a command name).
 */
export function typedLine(text: string): string {
  const body = text
    .replace(/^\[opbs\]\s*/, '')
    .replace(/[^A-Za-z0-9 .,:_\-+\/\[\]%@=()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return `PBS job event: ${body}`.slice(0, 1500)
}

export interface PanelState {
  profiles: (Profile & { status: ConnStatus; hasPassword: boolean })[]
  defaultProfile: string | null
  snapshots: Record<string, Snapshot | null>
  watches: Watch[]
  events: JobEvent[]
  pendingPushes: number
  settings: ToolkitSettings
  brokerPort: number | null
  /** Per profile: the current facts, changes not yet acknowledged, the last week's changes, file paths. */
  facts: Record<string, FactsView>
  /** The agent skill in each agent's folder (empty when the plugin's copy is not found). */
  skill: SkillStatus[]
}

export interface FactsView {
  facts: ClusterFacts | null
  unacked: FactChange[]
  recent: FactChangeSet[]
  mdPath: string
  notesPath: string
}

export function factsView(profile: string, now = Date.now()): FactsView {
  const files = factsFiles(profile)
  return { facts: loadFacts(profile), unacked: unackedChanges(profile), recent: readChanges(profile, now - 7 * 86400_000).reverse(), mdPath: files.md, notesPath: files.notes }
}

export class Toolkit {
  readonly pool: SshPool
  private locks = new Set<string>()
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  private inflight = new Map<string, Promise<Snapshot>>()
  private lastCluster = new Map<string, number>()
  private lastAccount = new Map<string, number>()
  private pending: Pending[] = []
  private sessionTerminals = new Map<string, string>()
  /** When we last typed into a terminal, and whether Orca has since reported a turn end. */
  private lastSent = new Map<string, { at: number; turnEnded: boolean }>()
  private settingsCache: ToolkitSettings = DEFAULT_SETTINGS
  /** The plugin's skills/openpbs folder, set by the Orca entry point. */
  skillBundle: string | null = null
  private brokerStop: (() => void) | null = null
  brokerPort: number | null = null
  private stopped = false
  private heartbeat: ReturnType<typeof setInterval> | null = null
  private lastBeat = Date.now()

  private readonly host: HostAdapter

  constructor(host: HostAdapter) {
    this.host = host
    this.pool = new SshPool(
      (p) => this.passwordFor(p),
      (s) => this.onConnStatus(s),
      (p) => this.locks.has(loginIdentity(p)),
      (p, pw) => this.onRejected(p, pw)
    )
  }

  // ------------------------------------------------------------ lifecycle

  async start(): Promise<void> {
    this.locks = new Set(await this.host.getLocks())
    await this.reloadSettings()
    const b = await startBroker(this.brokerHandlers(), (m) => this.host.log(m))
    this.brokerStop = b.stop
    this.brokerPort = b.info.port
    // Events still waiting for a busy agent when the worker last stopped.
    this.pending = readJson<Pending[]>(paths.pending(), []).filter((i) => Date.now() - i.queuedAt < 24 * 3600_000)
    for (const p of loadProfiles().profiles) this.schedule(p.name, 2_000)
    this.updateStatusBar()
    // Sleep detector: timers do not advance while a laptop sleeps, so a 15 s heartbeat that
    // arrives minutes late means we just woke up (or the process was suspended).
    this.lastBeat = Date.now()
    this.heartbeat = setInterval(() => {
      const now = Date.now()
      const gap = now - this.lastBeat
      this.lastBeat = now
      if (gap > 75_000) this.onWake(gap)
    }, 15_000)
    if (this.pending.length) void this.flushPushes()
  }

  /**
   * Back from sleep (or a long stall): sockets are probably dead and backoffs stale. Drop them
   * and poll every profile now, so finished jobs are noticed within seconds of opening the lid.
   */
  onWake(gapMs: number): void {
    this.host.log(`woke after ${Math.round(gapMs / 1000)} s: reconnecting and polling all profiles`)
    this.pool.wakeAll()
    loadProfiles().profiles.forEach((p, i) => this.schedule(p.name, 3_000 + i * 1_000))
  }

  stop(): void {
    this.stopped = true
    if (this.heartbeat) clearInterval(this.heartbeat)
    for (const t of this.timers.values()) clearTimeout(t)
    this.timers.clear()
    this.pool.closeAll()
    this.brokerStop?.()
  }

  async reloadSettings(): Promise<ToolkitSettings> {
    this.settingsCache = { ...DEFAULT_SETTINGS, ...(await this.host.settings()) }
    return this.settingsCache
  }

  get settings(): ToolkitSettings {
    return this.settingsCache
  }

  // ------------------------------------------------------------ profiles & secrets

  /** The stored profile. */
  private stored(name?: string | null): Profile {
    const f = loadProfiles()
    const want = name || f.defaultProfile || (f.profiles.length === 1 ? f.profiles[0]!.name : undefined)
    const p = f.profiles.find((x) => x.name === want)
    if (!p) throw new RpcError('no_profile', want ? `no profile named "${want}" (opbs profile list)` : 'no profile given and no default profile; add one in the OpenPBS panel or with `opbs profile add`', 404)
    return p
  }

  /** The profile with discovered facts and defaults filled in: what talks to the cluster. */
  private profile(name?: string | null): Profile {
    return effectiveProfile(this.stored(name))
  }

  /** Can this profile log in without asking anyone? */
  private async canLogin(p: Profile): Promise<boolean> {
    return p.auth === 'key' || !!(await this.passwordFor(p))
  }

  /**
   * The stored password, but only for the account it was entered for. A secret is bound to
   * `user@host:port`; after an edit that changes any of them it no longer matches, so the old
   * password can never be sent to a new server (whose key would be trusted on first use).
   */
  async passwordFor(p: Profile): Promise<string | null> {
    const raw = await this.host.getPassword(p.name)
    if (!raw) return null
    try {
      const v = JSON.parse(raw) as { v?: number; identity?: string; password?: string }
      return v.v === 1 && v.identity === loginIdentity(p) && v.password ? v.password : null
    } catch {
      return null // an unbound secret from an older build: ask again rather than guess
    }
  }

  private async storePassword(p: Profile, password: string): Promise<void> {
    await this.host.setPassword(p.name, JSON.stringify({ v: 1, identity: loginIdentity(p), password }))
  }

  async saveProfile(input: ProfileInput, password?: string): Promise<Profile> {
    const existing = loadProfiles().profiles.find((p) => p.name === input.name)
    const p = buildProfile(input, existing)
    const identityChanged = !!existing && loginIdentity(existing) !== loginIdentity(p)
    // Stop the old connection first, so an in-flight login with the old settings cannot finish.
    clearTimeout(this.timers.get(p.name))
    this.pool.drop(p.name)
    if (password) {
      await this.storePassword(p, password) // bound to the new account, before it is visible
      await this.setLocked(p, false)
    } else if (identityChanged) {
      await this.host.deletePassword(p.name) // would not match anyway; do not keep it around
    }
    upsertProfile(p)
    this.schedule(p.name, 500)
    this.host.changed(p.name)
    return p
  }

  /**
   * Give a profile a new name and carry everything keyed by the name with it: the stored
   * password, the snapshot and history, open watches and the default-profile choice.
   */
  async renameProfile(from: string, to: string): Promise<Profile> {
    if (from === to) return this.stored(from)
    if (!PROFILE_NAME_RE.test(to)) throw new RpcError('invalid', 'profile name: lowercase letters, digits and dashes, e.g. hpc-main')
    const f = loadProfiles()
    const p = f.profiles.find((x) => x.name === from)
    if (!p) throw new RpcError('no_profile', `no profile named "${from}"`, 404)
    if (f.profiles.some((x) => x.name === to)) throw new RpcError('exists', `a profile named "${to}" already exists`)
    // Stop polling and the connection under the old name first.
    clearTimeout(this.timers.get(from))
    this.timers.delete(from)
    await this.inflight.get(from)?.catch(() => {})
    this.pool.drop(from)
    // The secret is bound to the account (user@host:port), not the name: move it as it is.
    const secret = await this.host.getPassword(from)
    if (secret) await this.host.setPassword(to, secret)
    p.name = to
    if (f.defaultProfile === from) f.defaultProfile = to
    saveProfiles(f)
    if (secret) await this.host.deletePassword(from)
    try {
      if (existsSync(paths.monitorDir(from)) && !existsSync(paths.monitorDir(to))) {
        ensureDir(dirname(paths.monitorDir(to)))
        renameSync(paths.monitorDir(from), paths.monitorDir(to))
        const latest = readLatest(to)
        if (latest) writeLatest({ ...latest, profile: to })
      }
    } catch (err) {
      this.host.log(`rename ${from} -> ${to}: could not move its snapshot (${(err as Error).message}); the next poll makes a new one`)
    }
    const w = loadWatches()
    let moved = 0
    for (const x of w.watches) if (x.profile === from) (x.profile = to), moved++
    if (moved) saveWatches(w)
    for (const m of [this.lastCluster, this.lastAccount]) {
      const v = m.get(from)
      m.delete(from)
      if (v !== undefined) m.set(to, v)
    }
    this.schedule(to, 2_000)
    this.updateStatusBar()
    this.host.changed(null)
    return p
  }

  async deleteProfile(name: string): Promise<void> {
    removeProfile(name)
    this.pool.drop(name)
    clearTimeout(this.timers.get(name))
    this.timers.delete(name)
    await this.host.deletePassword(name)
    this.host.changed(null)
  }

  async setDefaultProfile(name: string): Promise<void> {
    const f = loadProfiles()
    if (!f.profiles.some((p) => p.name === name)) throw new RpcError('no_profile', `no profile named "${name}"`, 404)
    f.defaultProfile = name
    saveProfiles(f)
    this.host.changed(null)
  }

  async setPassword(name: string, password: string): Promise<void> {
    if (!password) throw new RpcError('invalid', 'empty password')
    const p = this.stored(name)
    this.pool.drop(name)
    await this.storePassword(p, password)
    await this.setLocked(p, false)
    this.schedule(name, 500)
    this.host.changed(name)
  }

  isLocked(p: Profile): boolean {
    return this.locks.has(loginIdentity(p))
  }

  /** Locks belong to the account, so every profile for it stops together. */
  private async setLocked(p: Profile, locked: boolean): Promise<void> {
    const id = loginIdentity(p)
    if (locked === this.locks.has(id)) return
    if (locked) this.locks.add(id)
    else this.locks.delete(id)
    try {
      await this.host.setLocks([...this.locks])
    } catch (err) {
      // The in-memory lock still holds for this run; say that persisting it failed.
      this.host.log(`could not persist the lock for ${id}: ${(err as Error).message}`)
    }
  }

  /**
   * The cluster refused a password we sent: lock the account, unless the user has stored a
   * different password since (that one has not been refused).
   */
  private async onRejected(p: Profile, password: string): Promise<void> {
    const current = await this.passwordFor(p).catch(() => null)
    if (current !== null && current !== password) return
    if (this.isLocked(p)) return
    await this.setLocked(p, true)
    this.host.notify('PBS: password rejected', `${p.name}: the cluster rejected the stored password for ${loginIdentity(p)}. Nothing will retry until you set it again (many clusters lock the account after repeated failures).`)
  }

  private onConnStatus(s: ConnStatus): void {
    this.updateStatusBar()
    this.host.changed(s.profile)
  }

  /** Open the connection, run a trivial command, and (re)discover the cluster's PBS setup. */
  async test(name: string): Promise<{ ok: boolean; message: string }> {
    const p = this.profile(name)
    let who: string
    try {
      const conn = this.pool.get(p)
      conn.retryNow()
      const r = await conn.exec('echo "$(whoami)@$(hostname)"', { timeoutMs: 30_000 })
      if (r.code !== 0) return { ok: false, message: r.stderr.trim() || `exit ${r.code}` }
      who = r.stdout.trim()
    } catch (err) {
      return { ok: false, message: (err as Error).message }
    }
    try {
      const d = await this.discoverFor(name)
      return { ok: true, message: `connected as ${who}; ${describeDiscovered(d)}${d.notes?.length ? `. Note: ${d.notes.join('; ')}` : ''}` }
    } catch (err) {
      // Discovery is what tells us the PBS servers. With servers set by hand it only adds the
      // time zone and login shell, so its failure does not make the profile unusable.
      const manual = this.stored(name).pbsServers.length > 0
      return { ok: manual, message: `connected as ${who}, but ${manual ? 'could not inspect the PBS setup' : 'this does not look usable yet'}: ${(err as Error).message}` }
    }
  }

  /** Ask the cluster about its PBS setup and remember the answer on the profile. */
  async discoverFor(name: string): Promise<NonNullable<Profile['discovered']>> {
    const p = this.stored(name)
    const conn = this.pool.get(p)
    const d = await discover((script, o) => conn.runScript(script, o))
    // Re-read: the profile may have been edited while we asked; keep the answer only if it
    // still describes the same login host.
    const f = loadProfiles()
    const cur = f.profiles.find((x) => x.name === name)
    if (cur && cur.host === p.host && (cur.port ?? 22) === (p.port ?? 22)) {
      cur.discovered = d
      // A profile that never had work folders starts with what the cluster offers.
      if (cur.folders === undefined && !cur.scratch) Object.assign(cur, suggestedFolders(d.folderSuggestions, d.home))
      saveProfiles(f)
      this.host.changed(name)
    }
    return d
  }

  // ------------------------------------------------------------ polling

  private hasActiveWatch(profile: string): boolean {
    return loadWatches().watches.some((w) => w.profile === profile && !w.done)
  }

  private nextDelayMs(profile: string): number {
    const s = this.settings
    const base = Math.max(1, s.pollMinutes) * 60_000
    return this.hasActiveWatch(profile) ? Math.min(base, Math.max(30, s.watchPollSeconds) * 1000) : base
  }

  schedule(profile: string, delayMs?: number): void {
    if (this.stopped) return
    clearTimeout(this.timers.get(profile))
    this.timers.set(
      profile,
      setTimeout(() => void this.tick(profile), delayMs ?? this.nextDelayMs(profile))
    )
  }

  private async tick(profile: string): Promise<void> {
    const p = loadProfiles().profiles.find((x) => x.name === profile)
    if (!p) return
    try {
      if (p.enabled && (p.auth === 'key' || !this.isLocked(p)) && (await this.canLogin(p))) await this.refresh(profile)
    } catch (err) {
      this.host.log(`poll ${profile}: ${(err as Error).message}`)
    } finally {
      this.schedule(profile)
    }
  }

  /** Collect now (sharing a run already in flight). */
  refresh(name: string, force: Partial<CollectPlan> = {}): Promise<Snapshot> {
    const running = this.inflight.get(name)
    if (running) return running
    const task = this.doRefresh(name, force).finally(() => this.inflight.delete(name))
    this.inflight.set(name, task)
    return task
  }

  private async doRefresh(name: string, force: Partial<CollectPlan>): Promise<Snapshot> {
    // First contact (or the host changed): learn the PBS setup before collecting.
    const st = this.stored(name)
    // Also when an older discovery predates work folders, so the profile gets its folders.
    if ((!st.discovered && !st.pbsServers.length) || (st.discovered && st.discovered.folderSuggestions === undefined && st.folders === undefined)) {
      await this.discoverFor(name).catch((err) => {
        if (!st.discovered) throw err
      })
    }
    const p = this.profile(name)
    if (!p.pbsServers.length) throw new RpcError('no_servers', `${name}: no PBS server known; press Test on the profile, or set PBS servers`)
    const s = this.settings
    const now = Date.now()
    const prev = readLatest(name)
    const plan: CollectPlan = {
      jobs: true,
      cluster: force.cluster ?? now - (this.lastCluster.get(name) ?? 0) >= s.clusterEveryMinutes * 60_000,
      account: force.account ?? now - (this.lastAccount.get(name) ?? prev?.accountCollectedAt ?? 0) >= s.accountEveryMinutes * 60_000
    }
    const conn = this.pool.get(p)
    const snap = await collect(p, (script, o) => conn.runScript(script, o), plan, prev)
    if (plan.cluster) this.lastCluster.set(name, now)
    if (plan.account) this.lastAccount.set(name, now)
    writeLatest(snap)
    try {
      recordHistory(snap, s.historyMode, plan.cluster)
      if (plan.account) pruneHistory(name, s.historyRetentionDays)
    } catch (err) {
      this.host.log(`history ${name}: ${(err as Error).message}`)
    }
    if (plan.cluster) this.recordFacts(p, snap)
    if (snap.errors.length) this.host.log(`collect ${name}: ${snap.errors.join('; ')}`)
    await this.handleEvents(p, prev, snap)
    this.updateStatusBar()
    this.host.changed(name)
    return snap
  }

  // ------------------------------------------------------------ facts

  /** Turn a fresh cluster collection into facts; announce rule changes. Never fails a poll. */
  private recordFacts(p: Profile, snap: Snapshot): void {
    try {
      const u = updateFacts(p, snap)
      if (!u || u.baseline || !u.changes.length) return
      this.host.log(`facts ${p.name}: ${u.changes.map((c) => c.text).join('; ')}`)
      const loud = u.changes.filter((c) => c.notify)
      if (loud.length && this.settings.notifyFactChanges) {
        const more = loud.length > 3 ? `\n… and ${loud.length - 3} more: opbs facts --changes` : ''
        this.host.notify(`Cluster rules changed on ${p.name}`, loud.slice(0, 3).map((c) => c.text).join('\n') + more)
      }
    } catch (err) {
      this.host.log(`facts ${p.name}: ${(err as Error).message}`)
    }
  }

  /** Facts for a profile, collecting the cluster first when there are none yet (or on request). */
  async factsFor(name: string, refresh = false): Promise<ClusterFacts> {
    const p = this.profile(name)
    let f = refresh ? null : loadFacts(p.name)
    if (!f) {
      await this.refresh(p.name, { cluster: true })
      f = loadFacts(p.name)
    }
    if (!f) throw new RpcError('no_facts', `${p.name}: no cluster facts yet (a PBS server did not answer the last collection; see \`opbs doctor\`)`)
    return f
  }

  acknowledgeFacts(name: string): void {
    ackFacts(this.profile(name).name)
    this.updateStatusBar()
    this.host.changed(name)
  }

  async adviseFor(name: string | undefined, req: AdviseRequest, script?: string, refresh = false): Promise<Advice & { text: string; factsAt: number }> {
    const p = this.profile(name)
    const f = await this.factsFor(p.name, refresh)
    const given = Object.fromEntries(Object.entries(req).filter(([, v]) => v !== undefined && v !== null && v !== '')) as AdviseRequest
    const a = advise(f, readLatest(p.name), { ...(script ? requestFromScript(script) : {}), ...given }, { defaultServer: p.defaultPbsServer, zone: p.timezone })
    return { ...a, text: renderAdvice(a), factsAt: f.at }
  }

  // ------------------------------------------------------------ agent skill

  skillStatuses(): SkillStatus[] {
    const b = this.skillBundle
    if (!b) return []
    try {
      return skillTargets().map((t) => skillStatus(b, t))
    } catch (err) {
      this.host.log(`skill status: ${(err as Error).message}`)
      return []
    }
  }

  /**
   * Install or update the skill for the agents used on this machine. Copies someone edited, or
   * folders the toolkit did not write, are reported and left alone.
   */
  installSkillForAgents(): { installed: string[]; skipped: string[] } {
    const b = this.skillBundle
    if (!b) throw new RpcError('no_skill', "the plugin's skill folder was not found")
    const installed: string[] = []
    const skipped: string[] = []
    let targets
    try {
      targets = chooseTargets(undefined)
    } catch (err) {
      if (err instanceof SkillError) throw new RpcError('no_agent', err.message)
      throw err
    }
    for (const t of targets) {
      try {
        installSkill(b, t)
        installed.push(t.label)
      } catch (err) {
        if (!(err instanceof SkillError)) throw err
        skipped.push(`${t.label}: ${err.message}`)
      }
    }
    return { installed, skipped }
  }

  // ------------------------------------------------------------ cancel

  /**
   * `qdel` one of my jobs. The job is looked up in the latest snapshot so the request goes to
   * the server that holds the real record (a routed job lives on a peer server), and its watch
   * is dropped so the agent that cancelled it is not woken by the result.
   */
  async cancel(name: string | undefined, jobId: string): Promise<{ ok: boolean; jobId: string; command: string; stdout: string; stderr: string; watchRemoved: boolean }> {
    const p = this.profile(name)
    const id = normalizeJobId(String(jobId ?? ''))
    if (!/^\d+(\[\d*\])?(\.[A-Za-z0-9._-]+)?$/.test(id)) throw new RpcError('invalid', `"${jobId}" is not a PBS job id (e.g. 1234567.pbs101 or 1234567[].pbs101)`)
    const j = findJob(readLatest(p.name)?.jobs ?? [], id)
    if (!j && !id.includes('.')) throw new RpcError('not_found', `${id}: not among your jobs on ${p.name}; give the full id (with .server), or refresh first`)
    if (j && isFinished(j.state)) throw new RpcError('finished', `${j.id} already ended (state ${j.state}); nothing to cancel`)
    const full = j?.id ?? id
    const target = j && p.pbsServers.length > 1 ? `${full}@${j.pbsServer}` : full
    const command = `${shq(`${p.pbsBin ?? '/opt/pbs/bin'}/qdel`)} ${shq(target)}`
    const r = await this.pool.get(p).exec(command, { timeoutMs: 60_000 })
    const ok = r.code === 0
    const watchRemoved = ok ? removeWatch(p.name, full) : false
    if (ok) this.schedule(p.name, 5_000)
    return { ok, jobId: full, command, stdout: r.stdout, stderr: r.stderr, watchRemoved }
  }

  // ------------------------------------------------------------ logs & submit

  /** Last `lines` of a job's live log (or its PBS output once it ended), or bytes after `offset`. */
  async tailLog(profile: string | undefined, jobId: string, lines = 200, offset?: number, stream: 'out' | 'err' = 'out', bytes?: { fromEnd?: number; chunk?: number }): Promise<LogRead & { jobId: string; state: string | null }> {
    const p = this.profile(profile)
    const job = findJob(readLatest(p.name)?.jobs ?? [], jobId)
    const id = job?.id ?? normalizeJobId(jobId)
    const fromEnd = offset === undefined ? bytes?.fromEnd : undefined
    const r = await this.pool.get(p).runScript(logReadScript(p, id, { lines, offset, fromEnd, chunk: bytes?.chunk, outputPath: job?.outputPath, errorPath: job?.errorPath, stream }), { timeoutMs: 60_000 })
    return { ...parseLogRead(r.stdout, offset !== undefined || fromEnd !== undefined), jobId: id, state: job?.state ?? null }
  }

  async submit(b: SubmitRequest): Promise<SubmitResult> {
    const p = this.profile(b.profile)
    const conn = this.pool.get(p)
    const scratch = scratchFor(p)
    let script = b.script
    let workdir = b.workdir
    let baseName = (b.name || 'job.pbs').replace(/[^A-Za-z0-9._-]/g, '_')
    if (b.remotePath) {
      if (!b.remotePath.startsWith('/')) throw new RpcError('invalid', `--remote needs an absolute path on the cluster, got "${b.remotePath}"`)
      const r = await conn.exec(`cat -- ${shq(b.remotePath)}`, { timeoutMs: 60_000 })
      if (r.code !== 0) throw new RpcError('not_found', `cannot read ${b.remotePath} on ${p.host}: ${r.stderr.trim()}`)
      script = r.stdout
      workdir ??= b.remotePath.includes('/') ? b.remotePath.slice(0, b.remotePath.lastIndexOf('/')) || '/' : undefined
      baseName = b.remotePath.split('/').pop() || baseName
    }
    if (!script?.trim()) throw new RpcError('invalid', 'empty script')
    let makeDir = false
    if (b.in) {
      try {
        workdir = resolveIn(p, b.in)
      } catch (err) {
        throw new RpcError('invalid', (err as Error).message)
      }
      makeDir = true
    }
    workdir ??= scratch ?? undefined
    if (workdir && !folderAllowed(p, workdir)) {
      const list = (p.folders ?? []).map((f) => `${f.alias} (${f.path})`).join(', ')
      throw new RpcError('folder_not_allowed', `${workdir} is not inside a work folder of profile ${p.name}. Use --in <alias>[/subdir] with one of: ${list}. (Add the folder to the profile, or turn off "Only run jobs in these folders".)`)
    }
    let tee: SubmitResult['tee'] = { injected: false, reason: 'disabled (--no-tee)' }
    // A shell chosen on the qsub command line wins over the script's own.
    const sIdx = (b.qsubArgs ?? []).indexOf('-S')
    const cliShell = sIdx >= 0 ? b.qsubArgs![sIdx + 1] : undefined
    if (b.tee !== false) {
      const loginShell = p.discovered?.loginShell
      const t = injectTee(script, liveLogDir(p), { shell: cliShell, loginShellIsBash: loginShell ? /\/bash$/.test(loginShell) : false })
      script = t.script
      tee = t.injected ? { injected: true, ...(t.warning ? { warning: t.warning } : {}) } : { injected: false, reason: t.reason }
    }
    const args = [...(b.qsubArgs ?? [])]
    const project = chargeCode(args, b.project, script, p)
    // One file per submission (time + random), written to a temporary name and renamed, so
    // two submits of the same script can never read each other's or a half-written file.
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '')
    const scriptsDir = `${scratch ?? '$HOME'}/.opbs/scripts`
    const remoteScript = `${scriptsDir}/${stamp}-${randomBytes(4).toString('hex')}-${baseName}`
    const dirQ = remoteQ(scriptsDir)
    const fileQ = remoteQ(remoteScript)
    const tmpQ = remoteQ(`${remoteScript}.part`)
    const up = await conn.exec(`umask 077 && mkdir -p ${dirQ} && cat > ${tmpQ} && mv -f ${tmpQ} ${fileQ}`, { stdin: script, timeoutMs: 60_000 })
    if (up.code !== 0) throw new RpcError('upload_failed', `could not write ${remoteScript}: ${up.stderr.trim()}`)
    const qsub = `${workdir ? `${makeDir ? `mkdir -p -- ${remoteQ(workdir)} && ` : ''}cd -- ${remoteQ(workdir)} && ` : ''}${shq(`${p.pbsBin ?? '/opt/pbs/bin'}/qsub`)} ${args.map(shq).join(' ')} ${fileQ}`
    const r = await conn.exec(qsub, { timeoutMs: 120_000 })
    const jobId = r.stdout.trim().split('\n').pop()?.trim() ?? ''
    if (r.code !== 0 || !/^\d+(\[\])?\.\S+$/.test(jobId)) {
      return { ok: false, jobId: null, command: qsub, stdout: r.stdout, stderr: r.stderr, remoteScript, workdir: workdir ?? null, folder: workdir ? (folderFor(p, workdir)?.alias ?? null) : null, project: project ?? null, tee, liveLog: null, watch: null }
    }
    const watch = b.watch === false ? null : addWatch({ jobId, profile: p.name, ...(b.watch ?? {}) })
    this.schedule(p.name, 10_000)
    return { ok: true, jobId, command: qsub, stdout: r.stdout, stderr: r.stderr, remoteScript, workdir: workdir ?? null, folder: workdir ? (folderFor(p, workdir)?.alias ?? null) : null, project: project ?? null, tee, liveLog: tee.injected ? liveLogPath(p, jobId) : null, watch }
  }

  // ------------------------------------------------------------ events

  /**
   * A watched job PBS no longer knows (it ended while this computer was asleep or offline for
   * longer than PBS keeps history, job_history_duration): read its final status from the last line the
   * tee preamble wrote to its live log.
   */
  private async recoverVanished(p: Profile, e: JobEvent): Promise<void> {
    const late = '(noticed late: this computer was asleep, offline or Orca was closed for longer than PBS keeps history)'
    const next = `Output: opbs log ${e.jobId} --profile ${p.name}`
    try {
      const arr = /^(\d+)\[\]\.(.+)$/.exec(e.jobId)
      if (arr) {
        // An array: every subjob has its own live log, <seq>[<index>].<server>.log.
        const pattern = `${remoteQ(liveLogDir(p))}/${shq(`${arr[1]}[`)}*${shq(`].${arr[2]}.log`)}`
        const r = await this.pool.get(p).runScript(`for f in ${pattern}; do [ -f "$f" ] || continue; printf '@@SUB %s\\n' "$(basename "$f" .log)"; tail -n 200 "$f"; done`, { timeoutMs: 60_000 })
        const parts = r.stdout.split(/^@@SUB /m).slice(1)
        if (!parts.length) return
        let ok = 0
        const failed: string[] = []
        let unknown = 0
        for (const part of parts) {
          const nl = part.indexOf('\n')
          const id = part.slice(0, nl).trim()
          const fin = exitFromLiveLog(part.slice(nl + 1), id)
          if (!fin) unknown++
          else if (fin.status === 0) ok++
          else failed.push(`${/\[(\d+)\]/.exec(id)?.[1] ?? id}:${fin.status}`)
        }
        e.kind = 'finished'
        e.state = 'F'
        e.exitStatus = failed.length ? 1 : unknown ? null : 0
        e.text = `[opbs] array ${e.jobId} on ${p.name} ended, read from its subjobs' live logs because PBS no longer has the record: ${ok} ok, ${failed.length} failed${failed.length ? ` (index:exit ${failed.slice(0, 20).join(' ')})` : ''}${unknown ? `, ${unknown} without an exit line` : ''} ${late}. ${next}`
        return
      }
      const r = await this.tailLog(p.name, e.jobId, 400)
      const fin = r.source === 'live' ? exitFromLiveLog(r.text, e.jobId) : null
      if (fin) {
        e.kind = 'finished'
        e.state = 'F'
        e.exitStatus = fin.status
        e.text = `[opbs] ${e.jobId} on ${p.name} finished at ${fin.at} (cluster time): ${describeExit(fin.status)}, read from its live log because PBS no longer has the record ${late}. ${next}`
      } else if (r.source !== 'none') {
        e.text = `[opbs] ${e.jobId} on ${p.name}: no longer in PBS history and its log has no exit line for its last run (killed hard, or the script replaced the toolkit's EXIT trap). ${next}`
      }
    } catch (err) {
      this.host.log(`recover ${e.jobId}: ${(err as Error).message}`)
    }
  }

  private savePending(): void {
    try {
      writeJsonAtomic(paths.pending(), this.pending)
    } catch (err) {
      this.host.log(`pending pushes: ${(err as Error).message}`)
    }
  }

  private async handleEvents(p: Profile, prev: Snapshot | null, snap: Snapshot): Promise<void> {
    const file = loadWatches()
    const events = detectEvents(file, p.name, snap.jobs, Date.now(), { walltimeWarnFraction: this.settings.walltimeWarnPercent / 100, complete: snap.jobsComplete !== false })
    // detectEvents rewrites a watch's id to the full job id before emitting, so they match.
    const watchedByEvent = new Map(events.map((e) => [e.id, file.watches.find((w) => w.profile === p.name && w.jobId === e.jobId)]))
    saveWatches(file)
    const unwatched = this.settings.notifyDesktop === 'all' ? detectUnwatchedFinishes(p.name, prev?.jobs, snap.jobs, file) : []
    const all = [...events, ...unwatched]
    if (!all.length) return
    for (const e of all) if (e.kind === 'vanished') await this.recoverVanished(p, e)
    // A watch's `on` filter applies to what the event turned out to be (after recovery).
    const wanted = all.filter((e) => {
      const w = watchedByEvent.get(e.id)
      return !w?.on || w.on.includes(e.kind)
    })
    if (!wanted.length) return
    recordEvents(wanted)
    for (const e of wanted) {
      if (this.settings.notifyDesktop !== 'off') this.host.notify(notificationTitle(e), e.text.replace(/^\[opbs\] /, ''))
      const w = watchedByEvent.get(e.id)
      if (!w) continue
      const push = w.push ?? this.settings.pushToAgents
      const terminalId = w.terminalId ?? (w.sessionId ? this.sessionTerminals.get(w.sessionId) : undefined)
      if (push && terminalId) this.pending.push({ terminalId, sessionId: w.sessionId, text: e.text, queuedAt: Date.now() })
    }
    this.savePending()
    void this.flushPushes()
  }

  /** Orca told us an agent's state changed: remember it and deliver anything queued. */
  onAgentStatus(e: { terminalId?: string; sessionId?: string; state: AgentState }): void {
    if (e.terminalId && e.sessionId) this.sessionTerminals.set(e.sessionId, e.terminalId)
    const sent = e.terminalId ? this.lastSent.get(e.terminalId) : undefined
    if (sent && e.state === 'done') sent.turnEnded = true
    if (e.state === 'done') void this.flushPushes()
  }

  private flushing = false
  private flushAgain = false

  /**
   * Type queued events into agents' terminals. Only when Orca, asked now, says the agent's turn
   * is over (`done`): never while it works, and never while it waits for a person (`blocked`,
   * `waiting`), where a typed Enter could answer a permission prompt. If the watch recorded
   * the agent's session, the terminal must still run that session. Undelivered events stay on
   * disk until delivered or expired.
   */
  async flushPushes(): Promise<void> {
    if (this.flushing) {
      this.flushAgain = true
      return
    }
    if (!this.pending.length) return
    this.flushing = true
    const settled = new Set<Pending>()
    try {
      const byTerminal = new Map<string, Pending[]>()
      for (const item of this.pending) {
        if (Date.now() - item.queuedAt > 24 * 3600_000 || (item.attempts ?? 0) >= 5) {
          settled.add(item) // expired; the notification and `opbs events` still have it
          continue
        }
        byTerminal.set(item.terminalId, [...(byTerminal.get(item.terminalId) ?? []), item])
      }
      for (const [terminalId, items] of byTerminal) {
        const recent = this.lastSent.get(terminalId)
        if (recent && !recent.turnEnded && Date.now() - recent.at < 15_000) continue // just typed; let it start
        let agent: Awaited<ReturnType<HostAdapter['agentInfo']>>
        try {
          agent = await this.host.agentInfo(terminalId)
        } catch (err) {
          this.host.log(`push: could not ask Orca about terminal ${terminalId}: ${(err as Error).message}`)
          continue // keep; try again on the next trigger
        }
        if (!agent) {
          this.host.log(`push: terminal ${terminalId} has no agent now; not typing ${items.length} event(s)`)
          items.forEach((i) => settled.add(i))
          continue
        }
        const deliverable = items.filter((i) => !i.sessionId || !agent!.sessionId || i.sessionId === agent!.sessionId)
        items.filter((i) => !deliverable.includes(i)).forEach((i) => settled.add(i)) // another session now
        if (!deliverable.length || agent.state !== 'done') continue
        const text = typedLine(deliverable.length === 1 ? deliverable[0]!.text : `${deliverable.length} events: ${deliverable.map((i) => i.text.replace(/^\[opbs\] /, '')).join(' | ')}`)
        const ok = await this.host.sendToTerminal(terminalId, text).catch(() => false)
        if (ok) {
          deliverable.forEach((i) => settled.add(i))
          this.lastSent.set(terminalId, { at: Date.now(), turnEnded: false })
        } else {
          deliverable.forEach((i) => (i.attempts = (i.attempts ?? 0) + 1))
          this.host.log(`push: terminal ${terminalId} did not accept the event`)
        }
      }
    } finally {
      // Remove only what was settled; anything queued meanwhile stays.
      this.pending = this.pending.filter((i) => !settled.has(i))
      this.savePending()
      this.flushing = false
    }
    if (this.flushAgain) {
      this.flushAgain = false
      await this.flushPushes()
    }
  }

  // ------------------------------------------------------------ status bar

  updateStatusBar(): void {
    const profiles = loadProfiles().profiles
    if (!profiles.length) return this.host.statusBar('PBS: set up', 'neutral', 'No cluster profile yet. Open the OpenPBS panel to add one.')
    let running = 0
    let queued = 0
    const problems: string[] = []
    let tone: 'neutral' | 'success' | 'warning' | 'danger' = 'neutral'
    for (const p of profiles) {
      const snap = readLatest(p.name)
      if (snap) {
        running += snap.jobs.filter((j) => j.state === 'R' || j.state === 'B').length
        queued += snap.jobs.filter((j) => j.state === 'Q' || j.state === 'H' || j.state === 'W').length
      }
      const st = this.pool.peek(p.name)?.status.state ?? (p.auth !== 'key' && this.isLocked(p) ? 'locked' : 'idle')
      if (st === 'locked') {
        problems.push(`${p.name}: password rejected`)
        tone = 'danger'
      } else if (st === 'error' || st === 'unconfigured') {
        problems.push(`${p.name}: ${this.pool.peek(p.name)?.status.message ?? st}`)
        if (tone !== 'danger') tone = 'warning'
      }
    }
    if (tone === 'neutral' && running) tone = 'success'
    // Rule changes nobody has acknowledged yet: amber, with the changes in the tooltip.
    for (const p of profiles) {
      const unacked = unackedChanges(p.name)
      if (!unacked.length) continue
      problems.push(`${p.name}: cluster rules changed (${unacked.length}); acknowledge in the OpenPBS panel or with opbs facts --ack`, ...unacked.slice(0, 3).map((c) => `  ${c.text}`))
      if (tone !== 'danger') tone = 'warning'
    }
    const text = `PBS ${running}▶ ${queued}⏸`
    this.host.statusBar(text, tone, problems.length ? problems.join('\n') : `${running} running, ${queued} queued across ${profiles.length} profile(s)`)
  }

  // ------------------------------------------------------------ panel & broker

  async panelState(): Promise<PanelState> {
    const f = loadProfiles()
    const profiles = await Promise.all(
      f.profiles.map(async (p) => ({
        ...p,
        status: this.pool.peek(p.name)?.status ?? { profile: p.name, state: p.auth !== 'key' && this.isLocked(p) ? ('locked' as const) : ('idle' as const), since: Date.now() },
        hasPassword: !!(await this.passwordFor(p))
      }))
    )
    const snapshots: Record<string, Snapshot | null> = {}
    for (const p of f.profiles) {
      const s = readLatest(p.name)
      // Keep the panel payload small: active jobs plus the 30 most recent finished ones.
      if (s) s.jobs = [...s.jobs.filter((j) => !isFinished(j.state)), ...s.jobs.filter((j) => isFinished(j.state)).slice(0, 30)]
      snapshots[p.name] = s
    }
    // Orca's bridge carries JSON only; a round trip drops `undefined` fields.
    return JSON.parse(
      JSON.stringify({
      profiles,
      defaultProfile: f.defaultProfile ?? null,
      snapshots,
      watches: loadWatches().watches.filter((w) => !w.done),
      events: readEvents(Date.now() - 3 * 86400_000).slice(-50).reverse(),
      pendingPushes: this.pending.length,
      settings: this.settings,
      brokerPort: this.brokerPort,
      facts: Object.fromEntries(f.profiles.map((p) => [p.name, factsView(p.name)])),
      skill: this.skillStatuses()
      })
    ) as PanelState
  }

  brokerHandlers(): Record<string, Handler> {
    const h: Record<string, Handler> = {
      health: async () => ({ ok: true, pid: process.pid, profiles: loadProfiles().profiles.length }),
      profiles: async () => {
        const f = loadProfiles()
        return {
          defaultProfile: f.defaultProfile,
          profiles: await Promise.all(
            f.profiles.map(async (p) => ({ ...p, status: this.pool.peek(p.name)?.status ?? null, hasPassword: !!(await this.passwordFor(p)), locked: p.auth !== 'key' && this.isLocked(p) }))
          )
        }
      },
      'profile.save': async (b) => this.saveProfile(b.profile as ProfileInput, b.password),
      'profile.remove': async (b) => this.deleteProfile(String(b.name)),
      'profile.rename': async (b) => this.renameProfile(String(b.from), String(b.to)),
      'profile.default': async (b) => this.setDefaultProfile(String(b.name)),
      'profile.password': async (b) => this.setPassword(String(b.name), String(b.password ?? '')),
      'profile.forgetHostKey': async (b) => {
        const p = this.stored(b.name)
        forgetHostKey(p.host, p.port ?? 22)
        this.pool.drop(p.name)
        return { ok: true }
      },
      'profile.test': async (b) => this.test(this.profile(b.name).name),
      exec: async (b) => {
        const p = this.profile(b.profile)
        if (typeof b.command !== 'string' || !b.command) throw new RpcError('invalid', 'command is required')
        let command = b.command as string
        if (b.in) {
          let dir: string
          try {
            dir = resolveIn(p, String(b.in))
          } catch (err) {
            throw new RpcError('invalid', (err as Error).message)
          }
          command = `cd -- ${remoteQ(dir)} && ${command}`
        }
        if (b.stdin !== undefined && typeof b.stdin !== 'string') throw new RpcError('invalid', 'stdin must be text')
        return this.pool.get(p).exec(command, { stdin: b.stdin, timeoutMs: Math.min(Number(b.timeoutMs) || 120_000, 3_600_000), maxBytes: 32 * 1024 * 1024 })
      },
      refresh: async (b) => {
        const snap = await this.refresh(this.profile(b.profile).name, { cluster: !!b.cluster || undefined, account: !!b.account || undefined })
        return { collectedAt: snap.collectedAt, ok: snap.ok, errors: snap.errors, jobs: snap.jobs.length }
      },
      snapshot: async (b) => readLatest(this.profile(b.profile).name),
      watch: async (b) => {
        const p = this.profile(b.profile)
        const w = addWatch({ jobId: String(b.jobId), profile: p.name, terminalId: b.terminalId || undefined, sessionId: b.sessionId || undefined, cwd: b.cwd, note: b.note, push: b.push, on: b.on })
        this.schedule(p.name, 5_000)
        return w
      },
      submit: async (b) => this.submit(b as SubmitRequest),
      cancel: async (b) => this.cancel(b.profile, String(b.jobId ?? '')),
      'log.read': async (b) => this.tailLog(b.profile, String(b.jobId), Number(b.lines) || 200, b.offset === undefined ? undefined : Number(b.offset), b.stream === 'err' ? 'err' : 'out'),
      unwatch: async (b) => ({ removed: removeWatch(this.profile(b.profile).name, String(b.jobId)) }),
      watches: async () => loadWatches().watches,
      events: async (b) => readEvents(Number(b.since) || 0, b.profile),
      history: async (b) => readSummary(this.profile(b.profile).name, Number(b.since) || Date.now() - 7 * 86400_000),
      'facts.get': async (b) => {
        const name = this.profile(b.profile).name
        await this.factsFor(name, !!b.refresh)
        return factsView(name)
      },
      'facts.ack': async (b) => {
        this.acknowledgeFacts(this.profile(b.profile).name)
        return { ok: true }
      },
      advise: async (b) => this.adviseFor(b.profile, (b.request ?? {}) as AdviseRequest, typeof b.script === 'string' ? b.script : undefined, !!b.refresh)
    }
    return h
  }
}

/**
 * Which charge code PBS gets, decided once and reported as such: a `-P` passed through to qsub,
 * else --project (qsub's own option, which beats the script), else the script's `#PBS -P`, else
 * the profile's default. Adds `-P` to `args` when the code is not already on the command line.
 * `--project ''` means "no default": the script must name one.
 */
export function chargeCode(args: string[], explicit: string | undefined, script: string, p: Pick<Profile, 'name' | 'defaultProject'>): string {
  const i = args.indexOf('-P')
  const passed = i >= 0 ? args[i + 1] : undefined
  if (i >= 0 && !passed) throw new RpcError('invalid', 'qsub -P needs a charge code')
  if (passed && explicit && passed !== explicit) throw new RpcError('invalid', `two charge codes: --project ${explicit} and -P ${passed}; give one`)
  const inScript = /^#PBS\s+-P\s+(\S+)/m.exec(script)?.[1]
  if (passed) return passed
  if (explicit) {
    args.unshift('-P', explicit)
    return explicit
  }
  if (inScript) return inScript
  if (explicit === undefined && p.defaultProject) {
    args.unshift('-P', p.defaultProject)
    return p.defaultProject
  }
  throw new RpcError('no_project', `no charge code: pass --project <code>, add "#PBS -P <code>" to the script, or set a default project on profile ${p.name}`)
}

function notificationTitle(e: JobEvent): string {
  const name = e.job?.name ? ` ${e.job.name}` : ''
  switch (e.kind) {
    case 'finished':
      return e.exitStatus === 0 ? `✓ PBS job done${name}` : `✗ PBS job failed${name}`
    case 'started':
      return `▶ PBS job started${name}`
    case 'held':
      return `⏸ PBS job held${name}`
    case 'walltime-warning':
      return `⏰ PBS job near walltime${name}`
    default:
      return `PBS job${name}`
  }
}

export { SshError }
