// The toolkit's long-running half: SSH pool, poll loop, events, delivery to agents, and the
// broker the CLI/MCP call. Talks to Orca only through `HostAdapter`, so tests can fake it.
import type { ConnStatus, Job, JobEvent, OrcaOrigin, Profile, Snapshot, Watch } from '../core/types.ts'
import { applyOrigins, forgetOrigins, recordOrigin, renameOrigins, type Caller } from '../core/origins.ts'
import { SshPool, SshError, TransportLost, forgetHostKey, loginIdentity, type TransportPin } from '../core/ssh.ts'
import { collect, type CollectPlan } from '../core/collect.ts'
import { PROFILE_NAME_RE, buildProfile, connectionPin, effectiveProfile, loadProfiles, loadProfilesStrict, removeProfile, saveProfiles, upsertProfile, type ProfileInput } from '../core/profiles.ts'
import { describeDiscovered, discover } from '../core/discover.ts'
import { injectTee, liveLogDir, liveLogPath, logReadScript, parseLogRead, type LogRead } from '../core/livelog.ts'
import { shq } from '../core/collect.ts'
import { randomBytes, randomUUID } from 'node:crypto'
import { passwordFileWarning } from './passwords.ts'
import { addOrcaTag } from '../core/orcatag.ts'
import { describeImport, parseProfileExport, takenMessage, takenNames, type ImportResult } from '../core/profileio.ts'

import { Pushes, remoteQ, type PushStatus } from './push.ts'
import { beginSubmission, earlierSubmission, forgetSubmissions, renameSubmissions, requestHash, settleSubmission, type Submission } from '../core/submissions.ts'
import { folderAllowed, folderFor, resolveIn, scratchFor, suggestedFolders } from '../core/profiles.ts'
import { ensureDir, paths, readJson, writeJsonAtomic } from '../core/paths.ts'
import { existsSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute } from 'node:path'
import { addWatch, agentEventText, detectEvents, forgetEvents, renameEvents, renamedText, recoveredText, type Recovered, detectUnwatchedFinishes, exitFromLiveLog, findJob, normalizeJobId, loadWatches, readEvents, recordEvents, removeWatch, sameJob, saveWatches } from '../core/events.ts'
import { pruneHistory, readLatest, readSummary, recordHistory, writeLatest, type HistoryMode } from '../core/store.ts'
import { RpcError, startBroker, type Handler } from '../core/broker.ts'
import { loadJobsDocument, isFinished } from '../core/pbs/parse.ts'
import { ackFacts, advise, factsFiles, loadFacts, readChanges, renderAdvice, requestFromScript, unackedChanges, updateFacts, type Advice, type AdviseRequest } from '../core/facts.ts'
import type { ClusterFacts, FactChange, FactChangeSet } from '../core/types.ts'
import type { ChatSendResult, SessionInfo } from './chat.ts'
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

/** How long a submit waits for Orca to say where the caller is (it runs alongside the upload). */
const ORIGIN_TIMEOUT_MS = 10_000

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
  watch?: false | (Partial<Pick<Watch, 'terminalId' | 'sessionId' | 'push' | 'cwd' | 'note'>> & { chat?: boolean })
  /** Sent with the job (`opbs push` into a snapshot): the project's folder, and what it held. */
  pushed?: { of: string; digest: string }
  /** Also refuse a repeat of a request submitted in the last ten minutes (`opbs run`). */
  noRepeat?: boolean
  /** Submit even if it repeats an earlier request. */
  force?: boolean
  /** Where the caller runs, to record the Orca project the job came from (default: the watch's fields). */
  caller?: Caller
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
  watch: (Watch & { delivery?: string }) | null
  /** The Orca project and workspace recorded for the job, when the caller was found in one and it was saved. */
  orca: OrcaOrigin | null
  /** The job is in PBS, but its Orca project could not be saved (the dashboard will not file it under one). */
  orcaWarning?: string
  /** The profile was removed while qsub ran: the job is in PBS, but nothing here watches or files it. */
  profileRemoved?: boolean
}

export interface HostAdapter {
  getPassword(profile: string): Promise<string | null>
  setPassword(profile: string, password: string): Promise<void>
  deletePassword(profile: string): Promise<void>
  /** Whether this profile's password is in the plain file (no usable key store); omitted: never. */
  passwordInFile?(profile: string): boolean
  /** Whether a password saved now goes to an OS key store; omitted: yes. */
  passwordKeyring?(): Promise<boolean>
  /** Locked accounts (`user@host:port`), persisted. */
  getLocks(): Promise<string[]>
  setLocks(identities: string[]): Promise<void>
  settings(): Promise<Partial<ToolkitSettings>>
  notify(title: string, body: string): void
  statusBar(text: string, tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger', tooltip: string): void
  changed(profile: string | null): void
  /**
   * Post one message to an agent in Orca's chat view, by its Orca session id. Orca queues it
   * behind the agent's current turn. Absent when this host cannot reach chats.
   */
  sendToChat?(sessionId: string, text: string): Promise<ChatSendResult>
  /** What Orca says an Orca session is (chat or terminal agent, its pane). Null: could not ask. */
  describeSession?(sessionId: string): Promise<SessionInfo | null>
  /** Whether chat delivery can work here, and why not; for `opbs doctor` and watch replies. */
  chatStatus?(): { ok: boolean; message: string; /** A send has gone through, so the running Orca (not only its CLI) supports it. */ verified?: boolean; /** A check of the launcher is still running; `ok` is the previous result. */ checking?: boolean }
  /** The Orca workspace and project a caller is in, or null when it is in none Orca knows. */
  orcaOrigin?(caller: Caller, signal: AbortSignal): Promise<OrcaOrigin | null>
  /** Orca's projects on every host it reaches (`project.list`), to match a job's carried project to this computer's id for it. */
  projects?(): Promise<{ id: string; name: string; hostId: string | null }[]>
  log(message: string): void
}

/**
 * A job event queued for an agent in Orca's chat view. Agents in terminals are not sent events
 * (nothing is typed into terminals); they run `opbs wait` in the background instead.
 */
interface Pending {
  /**
   * `chat`: posted with `orca agent send`. `unresolved`: known only by its Orca session, and
   * Orca could not yet say whether it is a chat; asked again (with a backoff) until it answers
   * or the event expires.
   */
  route: 'chat' | 'unresolved'
  /** The profile whose job it is about: removing the profile drops what is still queued. */
  profile?: string
  /** The asking agent's Orca session id (`ORCA_AGENT_SESSION_ID`): what `orca agent send/show` take. */
  sessionId: string
  /** Asked for explicitly (`opbs watch --push`): delivered even with agent delivery off in settings. */
  forced?: boolean
  text: string
  queuedAt: number
  attempts?: number
  /** After a failed attempt: not tried again before this time (backoff). */
  nextAt?: number
  /** A "waiting for ..." line was logged for it already. */
  noted?: boolean
}

interface FlushLock {
  current: Promise<void> | null
  again: boolean
}

/** How long a queued event is kept, and how many failed attempts it gets. */
const PENDING_TTL_MS = 24 * 3600_000
const MAX_ATTEMPTS = 5
/** Queued events are retried this often, so recovery does not wait for a new PBS event. */
const RETRY_MS = 60_000
/** Most `orca agent show` processes running at once, across registrations and route lookups. */
const MAX_SHOWS = 3
/** How long a registration (an agent waiting on `opbs watch`/`submit`) waits for Orca's answer. */
const REGISTER_LOOKUP_MS = 15_000

/**
 * A queued event read from disk, or null when it is not a chat event this worker can send.
 * Events an older worker queued for a terminal are not typed any more and are dropped.
 */
function validPending(x: unknown): Pending | null {
  if (!x || typeof x !== 'object') return null
  const i = x as Record<string, unknown>
  if (typeof i.text !== 'string' || !i.text || typeof i.queuedAt !== 'number' || !Number.isFinite(i.queuedAt)) return null
  if (!(i.route === 'chat' || i.route === 'unresolved') || typeof i.sessionId !== 'string' || !i.sessionId) return null
  if (!(i.attempts === undefined || typeof i.attempts === 'number') || !(i.nextAt === undefined || typeof i.nextAt === 'number')) return null
  return { route: i.route, sessionId: i.sessionId, text: i.text, queuedAt: i.queuedAt, ...(typeof i.profile === 'string' ? { profile: i.profile } : {}), ...(i.forced === true ? { forced: true } : {}), ...(typeof i.attempts === 'number' ? { attempts: i.attempts } : {}), ...(typeof i.nextAt === 'number' ? { nextAt: i.nextAt } : {}) }
}

/** Longest batch of event lines in one message; one longer event is cut by typedLine. */
const BATCH_CHARS = 1400

/** The first run of whole events that fits one message, and that message's text. */
export function packEvents<T extends { text: string }>(items: T[]): { items: T[]; text: string } {
  if (!items.length) return { items: [], text: '' }
  const strip = (t: string) => t.replace(/^\[opbs\]\s*/, '')
  let n = 1
  let len = strip(items[0]!.text).length
  while (n < items.length && len + 3 + strip(items[n]!.text).length <= BATCH_CHARS) len += 3 + strip(items[n++]!.text).length
  const batch = items.slice(0, n)
  return { items: batch, text: n === 1 ? batch[0]!.text : `${n} events: ${batch.map((i) => strip(i.text)).join(' | ')}` }
}

/**
 * The text of a chat message: one line of plain characters (nothing that could read as markup,
 * a command or a new line), starting with plain words.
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
  /** `passwordWarning`: set when the password is kept in a plain file (no usable key store here). */
  profiles: (Profile & { status: ConnStatus; hasPassword: boolean; passwordWarning?: string })[]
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
  /** Set when this machine has no key store Orca can use: a password saved now goes to a plain file. */
  passwordFileWarning?: string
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

/** A PBS job id: `123`, `123.server`, `123[].server`, `123[4].server.domain` (no slash, no `..` path part). */
/** The profile's latest snapshot, only when its current account collected it (else null). */
export function ownSnapshot(p: Profile): Snapshot | null {
  const s = readLatest(p.name)
  return s && s.account === loginIdentity(p) ? s : null
}

/** What qsub prints for a job it took. */
const JOB_ID_LINE = /^\d+(\[\])?\.\S+$/

export const PBS_JOB_ID = /^\d+(\[\d*\])?(\.[A-Za-z0-9][A-Za-z0-9_-]*)*$/

export class Toolkit {
  readonly pool: SshPool
  readonly pushes = new Pushes()
  /** Submissions whose qsub is being waited for right now. */
  private readonly openSubmits = new Set<string>()
  /** Waits before each look for a job whose qsub gave no answer. */
  lookupDelays = [0, 5_000, 15_000]
  private locks = new Set<string>()
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  private inflight = new Map<string, Promise<Snapshot>>()
  /**
   * Submits in progress, by the profile name they write their watch and origin under. A rename
   * updates them, so a submit that began before it records under the new name; a profile that
   * takes the old name later is not affected.
   */
  private submitting = new Set<{ profile: string }>()
  /** Old names of renames still deleting their stored password: not available to a new profile yet. */
  private renamingFrom = new Set<string>()
  /** New names of renames in progress: reserved from the first await, so no profile takes them meanwhile. */
  private renamingTo = new Set<string>()
  /** Names being removed: no profile may take one until its data and password are gone. */
  private removing = new Set<string>()
  /** Names a save or a password change is writing (it awaits the secret store meanwhile). */
  private saving = new Set<string>()
  private lastCluster = new Map<string, number>()
  private lastAccount = new Map<string, number>()
  private pending: Pending[] = []
  /** Per Orca session: when Orca may be asked again what it is, after an answer that settled nothing. */
  private lookAfter = new Map<string, { at: number; wait: number }>()
  private showsRunning = 0
  /** Waiting `orca agent show` calls, oldest first; registrations (an agent waits on them) go before background lookups. */
  private fgWaiters: (() => void)[] = []
  /** How long a registration waits for Orca's answer (REGISTER_LOOKUP_MS; tests shorten it). */
  registerLookupMs = REGISTER_LOOKUP_MS
  private bgWaiters: (() => void)[] = []
  private retryTimer: ReturnType<typeof setInterval> | null = null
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
    try {
      this.assignUids()
    } catch (err) {
      this.host.log(`uids: ${(err as Error).message}`)
    }
    const b = await startBroker(this.brokerHandlers(), (m) => this.host.log(m))
    this.brokerStop = b.stop
    this.brokerPort = b.info.port
    // Chat events not yet delivered when the worker last stopped. Entries an older worker queued
    // for terminals (no longer typed) or cannot read are dropped.
    const saved = readJson<unknown>(paths.pending(), [])
    const valid = (Array.isArray(saved) ? saved : []).map(validPending).filter((i): i is Pending => !!i)
    if (Array.isArray(saved) && valid.length !== saved.length) this.host.log(`push: dropped ${saved.length - valid.length} queued event(s) that were for terminals or unreadable`)
    this.pending = valid.filter((i) => Date.now() - i.queuedAt < PENDING_TTL_MS)
    // An older worker could leave one session's events on different routes: find it again.
    for (const id of new Set(this.pending.map((i) => i.sessionId))) {
      if (new Set(this.pending.filter((i) => i.sessionId === id).map((i) => i.route)).size > 1) this.setSessionRoute(id, 'unresolved')
    }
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
    this.retryTimer = setInterval(() => {
      if (this.pending.length) void this.flushPushes()
    }, RETRY_MS)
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
    if (this.retryTimer) clearInterval(this.retryTimer)
    for (const t of this.timers.values()) clearTimeout(t)
    this.timers.clear()
    this.pushes.stop()
    this.pool.closeAll()
    this.brokerStop?.()
  }

  async reloadSettings(): Promise<ToolkitSettings> {
    this.settingsCache = { ...DEFAULT_SETTINGS, ...(await this.host.settings()) }
    this.prune() // agent delivery turned off: unforced queued events go now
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

  /**
   * Give profiles made before uids one. Their stored password is not moved: it is bound to no
   * uid, so it no longer matches and is asked for once more (moving it would mean reading and
   * rewriting secrets at startup, where a locked key store could lose or downgrade them).
   */
  assignUids(): void {
    const f = loadProfiles()
    const old = f.profiles.filter((p) => !p.uid)
    if (!old.length) return
    for (const p of old) p.uid = randomUUID()
    saveProfiles(f)
    this.host.log(`gave ${old.length} older profile(s) a uid: ${old.map((p) => p.name).join(', ')}; a password profile among them asks for its password again`)
  }

  /** Can this profile log in without asking anyone? */
  private async canLogin(p: Profile): Promise<boolean> {
    return p.auth === 'key' || !!(await this.passwordFor(p))
  }

  /**
   * The stored password, but only for the account and the profile it was entered for. A secret
   * is bound to `user@host:port`; after an edit that changes any of them it no longer matches, so
   * the old password can never be sent to a new server (whose key would be trusted on first use).
   * It also carries the profile's uid: a later profile that reuses the name (even for the same
   * account, before the old secret is deleted) never gets it.
   */
  async passwordFor(p: Profile): Promise<string | null> {
    const raw = await this.host.getPassword(p.name)
    if (!raw) return null
    try {
      const v = JSON.parse(raw) as { v?: number; identity?: string; uid?: string; password?: string }
      return v.v === 1 && v.identity === loginIdentity(p) && (v.uid ?? null) === (p.uid ?? null) && v.password ? v.password : null
    } catch {
      return null // an unbound secret from an older build: ask again rather than guess
    }
  }

  /** `{ passwordWarning }` when this password profile's password sits in the plain file, else nothing. */
  passwordWarning(p: Pick<Profile, 'name' | 'auth'>): { passwordWarning?: string } {
    return p.auth !== 'key' && this.host.passwordInFile?.(p.name) ? { passwordWarning: passwordFileWarning() } : {}
  }

  private async storePassword(p: Profile, password: string): Promise<void> {
    await this.host.setPassword(p.name, JSON.stringify({ v: 1, identity: loginIdentity(p), ...(p.uid ? { uid: p.uid } : {}), password }))
  }

  /** The profile `uid` names, under `name` now, or null once it was removed (or the name reused). */
  private current(name: string, uid: string | undefined): Profile | null {
    const p = loadProfiles().profiles.find((x) => x.name === name)
    return p && p.uid === uid ? p : null
  }

  /**
   * The caller picked the profile earlier (a prompt, a long wait, a panel card): it must still be
   * that one, not a later profile of the same name. `uid` null: it saw a profile without one,
   * which only matches while that profile still has none.
   */
  expectUid(name: string, uid: unknown): void {
    const p = loadProfiles().profiles.find((x) => x.name === name)
    if (!p) throw new RpcError('no_profile', `no profile named "${name}"`, 404)
    const ok = uid === null ? !p.uid : typeof uid === 'string' && p.uid === uid
    if (!ok) throw new RpcError('replaced', `profile "${name}" was removed (and the name reused) since this command started`, 410)
  }

  /** The caller asked for a password for this login: refuse if where it goes changed since. */
  expectConnection(name: string, pin: unknown): void {
    const p = loadProfiles().profiles.find((x) => x.name === name)
    if (!p) throw new RpcError('no_profile', `no profile named "${name}"`, 404)
    if (connectionPin(p) !== pin) throw new RpcError('changed', `profile "${name}" changed (login, host, port or route) since this command started; nothing was stored, run it again`, 409)
  }

  /** A name a rename or a removal holds; null when it is free. */
  private nameBusy(name: string): string | null {
    if (this.removing.has(name)) return `profile "${name}" is being removed; try again in a moment`
    if (this.saving.has(name)) return `profile "${name}" is being saved; try again in a moment`
    if (this.renamingFrom.has(name) || this.renamingTo.has(name)) return `profile "${name}" is being renamed; try again in a moment`
    return null
  }

  /**
   * `expect`: what the caller saw when it opened the form or ran the command. A uid: that profile
   * must still be the one under the name; null: the name must be free (a new profile). Absent:
   * no check (older callers).
   */
  async saveProfile(input: ProfileInput, password?: string, expect?: string | null): Promise<Profile> {
    // One change to a name at a time: no removal, rename or import of it while this one awaits.
    const busy = this.nameBusy(input.name)
    if (busy) throw new RpcError('busy', busy, 409)
    if (expect !== undefined) {
      const now = loadProfiles().profiles.find((p) => p.name === input.name)
      if (expect === null && now) throw new RpcError('exists', `a profile named "${input.name}" already exists`)
      if (typeof expect === 'string' && now?.uid !== expect) throw new RpcError('replaced', `profile "${input.name}" was removed (or replaced) since this form or command was opened; nothing was saved`, 410)
    }
    this.saving.add(input.name)
    try {
      return await this.saveHeld(input, password)
    } finally {
      this.saving.delete(input.name)
    }
  }

  private async saveHeld(input: ProfileInput, password?: string): Promise<Profile> {
    const existing = loadProfiles().profiles.find((p) => p.name === input.name)
    const p = buildProfile(input, existing)
    // A new profile starts clean: nothing a removed profile left under the name is its.
    if (!existing) this.clearName(p.name)
    const identityChanged = !!existing && loginIdentity(existing) !== loginIdentity(p)
    // Stop the old connection first, so an in-flight login with the old settings cannot finish.
    clearTimeout(this.timers.get(p.name))
    this.pool.drop(p.name)
    if (password) {
      await this.storePassword(p, password) // bound to the new account, before it is visible
      await this.setLocked(p, false)
    } else if (identityChanged || (existing && existing.auth !== 'key' && p.auth === 'key')) {
      // A new account would not match it anyway, and a key login never uses it: do not keep it.
      await this.host.deletePassword(p.name)
    }
    upsertProfile(p)
    this.schedule(p.name, 500)
    this.host.changed(p.name)
    return p
  }

  /**
   * Add the profiles from an export, all or none: every one is checked first, and a name already
   * used here (or being renamed) refuses the whole import. Only new profiles are ever written, so
   * nothing here is changed or replaced. The file has no passwords, key files or jump hosts.
   */
  async importProfiles(incoming: unknown): Promise<ImportResult[]> {
    // Only the fields an export carries.
    let list
    try {
      list = parseProfileExport(JSON.stringify({ profiles: incoming }))
    } catch (err) {
      throw new RpcError('invalid', (err as Error).message)
    }
    const problems: string[] = []
    for (const one of list) {
      try {
        buildProfile(one as ProfileInput)
      } catch (err) {
        problems.push(`${one.name}: ${(err as Error).message}`)
      }
    }
    if (problems.length) throw new RpcError('invalid', `nothing imported: ${problems.join('; ')}`)
    // Checked and written in one go, with nothing awaited in between, so no other change can
    // come in the middle; one write of the profile list adds all of them or none.
    let f
    try {
      f = loadProfilesStrict()
    } catch (err) {
      throw new RpcError('invalid', `nothing imported: ${(err as Error).message}`)
    }
    const taken = takenNames(list, f.profiles)
    for (const one of list) if (!taken.includes(one.name) && this.nameBusy(one.name)) taken.push(one.name)
    if (taken.length) throw new RpcError('exists', takenMessage(taken))
    const saved = list.map((one) => buildProfile(one as ProfileInput))
    // New profiles start clean (what a removed profile of the same name left goes first).
    for (const p of saved) this.clearName(p.name)
    f.profiles.push(...saved)
    f.defaultProfile ??= saved[0]!.name
    saveProfiles(f)
    for (const p of saved) this.schedule(p.name, 500)
    this.host.changed(null)
    const out: ImportResult[] = []
    for (const p of saved) {
      const needsPassword = p.auth !== 'key' && !(await this.passwordFor(p))
      out.push({ name: p.name, ...(needsPassword ? { needsPassword } : {}), ...(p.auth === 'key' ? { warning: 'logs in with the SSH agent or your default keys here; set a key file or jump hosts in the panel if it needs them' } : {}) })
    }
    this.host.log(`import: ${describeImport(out).join('; ')}`)
    return out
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
    const busy = this.nameBusy(from) ?? this.nameBusy(to)
    if (busy) throw new RpcError('busy', busy, 409)
    // Reserve both names before anything is awaited: the new one until the profile list has
    // moved, the old one until everything under it (snapshot, origins, secret) has. Meanwhile no
    // profile can be made, imported or removed under either.
    this.renamingTo.add(to)
    this.renamingFrom.add(from)
    try {
      return await this.renameReserved(p, from, to)
    } finally {
      this.renamingFrom.delete(from)
    }
  }

  private async renameReserved(p: Profile, from: string, to: string): Promise<Profile> {
    let secret: string | null = null
    let q: Profile | undefined
    try {
      // The new name holds no profile, so whatever is still kept under it is left over (an older
      // version, a removal cut short): it goes, so nothing of it mixes with this profile's.
      this.clearName(to)
      // Stop polling and the connection under the old name first.
      clearTimeout(this.timers.get(from))
      this.timers.delete(from)
      await this.inflight.get(from)?.catch(() => {})
      // The login is unchanged: commands still running (a submit's qsub) finish before it closes.
      this.pool.retire(from)
      // The secret is bound to the account (user@host:port), not the name: move it as it is.
      secret = await this.host.getPassword(from)
      if (secret) await this.host.setPassword(to, secret)
      // Read the list again: it may have changed while the secret moved.
      const g = loadProfiles()
      q = g.profiles.find((x) => x.name === from)
      if (!q || q.uid !== p.uid) throw new RpcError('no_profile', `profile "${from}" was removed while it was being renamed`, 404)
      if (g.profiles.some((x) => x.name === to)) throw new RpcError('exists', `a profile named "${to}" already exists`)
      q.name = to
      if (g.defaultProfile === from) g.defaultProfile = to
      // Everything keyed by the name moves with the profile list, before anything else is awaited:
      // a profile created under the old name, or a submit, never sees the move half done.
      saveProfiles(g)
    } catch (err) {
      // Nothing moved: drop the copy of the password made for the new name, and poll the
      // profile again under its old name (unless it is gone).
      if (secret) await this.host.deletePassword(to).catch(() => {})
      if (loadProfiles().profiles.some((x) => x.name === from)) this.schedule(from, 2_000)
      throw err
    } finally {
      this.renamingTo.delete(to)
    }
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
    try {
      if (existsSync(paths.factsDir(from)) && !existsSync(paths.factsDir(to))) {
        ensureDir(dirname(paths.factsDir(to)))
        renameSync(paths.factsDir(from), paths.factsDir(to))
      }
    } catch (err) {
      this.host.log(`rename ${from} -> ${to}: could not move its cluster facts (${(err as Error).message})`)
    }
    try {
      renameEvents(from, to)
    } catch (err) {
      this.host.log(`rename ${from} -> ${to}: could not move its job events (${(err as Error).message})`)
    }
    for (const t of this.submitting) if (t.profile === from) t.profile = to
    let queued = 0
    for (const i of this.pending) if (i.profile === from) (i.profile = to), (i.text = renamedText(i.text, from, to)), queued++
    if (queued) this.savePending()
    try {
      renameOrigins(from, to)
    } catch (err) {
      this.host.log(`rename ${from} -> ${to}: could not move its job origins (${(err as Error).message})`)
    }
    try {
      renameSubmissions(from, to)
    } catch (err) {
      this.host.log(`rename ${from} -> ${to}: could not move its submission records (${(err as Error).message})`)
    }
    const w = loadWatches()
    let moved = 0
    for (const x of w.watches) if (x.profile === from) (x.profile = to), moved++
    // Watch counters (warned, progress, missed polls) move with their watches.
    for (const k of Object.keys(w.marks ?? {})) {
      if (!k.startsWith(`${from}/`)) continue
      w.marks![`${to}/${k.slice(from.length + 1)}`] = w.marks![k]!
      delete w.marks![k]
      moved++
    }
    if (moved) saveWatches(w)
    for (const m of [this.lastCluster, this.lastAccount]) {
      const v = m.get(from)
      m.delete(from)
      if (v !== undefined) m.set(to, v)
    }
    // The facts document names the profile: the next poll collects the cluster and rewrites it.
    this.lastCluster.delete(to)
    // Last, the old name's copy of the secret. Until it is gone no profile may take that name
    // (the caller holds it), so the deletion can never reach a new profile's own password.
    if (secret) {
      try {
        await this.host.deletePassword(from)
      } catch (err) {
        this.host.log(`rename ${from} -> ${to}: could not delete the old name's stored password (${(err as Error).message})`)
      }
    }
    this.schedule(to, 2_000)
    this.updateStatusBar()
    this.host.changed(null)
    return q
  }

  /**
   * Remove a profile and everything kept under its name: watches, snapshot and history, cluster
   * facts, job events, job origins, counters and the stored password. The name stays reserved
   * until all of that is gone, so a profile made later under it (maybe for another account)
   * starts clean and never reports the old one's jobs.
   */
  async deleteProfile(name: string): Promise<void> {
    // Only a profile that exists: the name also picks the folders deleted below.
    if (!PROFILE_NAME_RE.test(name) || !loadProfiles().profiles.some((p) => p.name === name)) throw new RpcError('no_profile', `no profile named "${name}"`, 404)
    const busy = this.nameBusy(name)
    if (busy) throw new RpcError('busy', busy, 409)
    this.removing.add(name)
    let failed: string[] = []
    try {
      removeProfile(name)
      clearTimeout(this.timers.get(name))
      this.timers.delete(name)
      // A poll already running finishes first, so nothing it writes outlives the removal.
      await this.inflight.get(name)?.catch(() => {})
      this.pool.drop(name)
      failed = this.forgetData(name)
      try {
        await this.host.deletePassword(name)
      } catch (err) {
        failed.push('stored password')
        this.host.log(`remove ${name}: could not delete its stored password (${(err as Error).message})`)
      }
    } finally {
      this.removing.delete(name)
      this.updateStatusBar()
      this.host.changed(null)
    }
    // Whatever is left is deleted when a profile next takes the name, so nothing reaches it.
    if (failed.length) throw new RpcError('partial', `removed ${name}, but could not delete its ${failed.join(', ')} yet (see the plugin log); a profile added later under this name starts clean anyway`, 500)
  }

  /** For a name no profile holds yet: delete what is left under it, or refuse to reuse it. */
  private clearName(name: string): void {
    const failed = this.forgetData(name)
    if (failed.length) throw new RpcError('leftovers', `"${name}" still has a removed profile's ${failed.join(', ')} that could not be deleted (see the plugin log); fix that or pick another name`, 500)
  }

  /**
   * Delete what is kept on this computer under a profile's name (not the profile or its secret):
   * watches and their counters, queued chat events, snapshot and history, cluster facts, job
   * events, job origins. Returns what failed.
   */
  private forgetData(name: string): string[] {
    if (!PROFILE_NAME_RE.test(name)) throw new RpcError('invalid', `not a profile name: "${name}"`)
    const failed: string[] = []
    const step = (what: string, fn: () => void) => {
      try {
        fn()
      } catch (err) {
        failed.push(what)
        this.host.log(`forget ${name}: could not delete its ${what} (${(err as Error).message})`)
      }
    }
    step('watches', () => {
      const w = loadWatches(true)
      const before = w.watches.length
      w.watches = w.watches.filter((x) => x.profile !== name)
      const marks = Object.keys(w.marks ?? {}).filter((k) => k.startsWith(`${name}/`))
      for (const k of marks) delete w.marks![k]
      if (w.watches.length !== before || marks.length) saveWatches(w)
    })
    step('queued chat events', () => {
      // The queue in memory changes only once the file does: a failed write is tried again by
      // the next cleanup of this name, and a restart cannot bring the old entries back.
      const kept = this.pending.filter((i) => i.profile !== name)
      if (kept.length === this.pending.length) return
      writeJsonAtomic(paths.pending(), kept)
      this.pending = kept
    })
    // Each folder is exactly <root>/<name>, never a root or anything above it.
    const child = (dir: string) => {
      if (basename(dir) !== name || dirname(dir) === dir) throw new Error(`refusing to delete ${dir}`)
      rmSync(dir, { recursive: true, force: true })
    }
    step('snapshot and history', () => child(paths.monitorDir(name)))
    step('cluster facts', () => child(paths.factsDir(name)))
    step('job events', () => forgetEvents(name))
    step('job origins', () => forgetOrigins(name, true))
    step('submission records', () => forgetSubmissions(name))
    this.lastCluster.delete(name)
    this.lastAccount.delete(name)
    return failed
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
    const busy = this.nameBusy(p.name)
    if (busy) throw new RpcError('busy', busy, 409)
    this.saving.add(p.name)
    try {
      this.pool.drop(p.name)
      await this.storePassword(p, password)
      await this.setLocked(p, false)
    } finally {
      this.saving.delete(p.name)
    }
    this.schedule(p.name, 500)
    this.host.changed(p.name)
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

  private projectCache: { at: number; list: { id: string; name: string; hostId: string | null }[] } | null = null

  /**
   * A job filed by the project it carries (sent from another computer): that computer's Orca may
   * name the project by an id this one does not use. Then take the project of the same name on
   * another host, only if exactly one has it; never one on this computer (the job did not come
   * from here, or this computer would have its own record). Otherwise the id stays as carried,
   * so the job is listed under its own entry rather than under a wrong project.
   */
  private async alignTags(jobs: Job[]): Promise<void> {
    const carried = jobs.filter((j) => j.orca && j.orca === j.orcaTag && j.orca.projectId)
    if (!carried.length || !this.host.projects) return
    if (!this.projectCache || Date.now() - this.projectCache.at > 5 * 60_000) {
      try {
        this.projectCache = { at: Date.now(), list: await this.host.projects() }
      } catch (err) {
        this.host.log(`projects: ${(err as Error).message}`)
        return
      }
    }
    const list = this.projectCache.list
    for (const j of carried) {
      const o = j.orca!
      if (o.nameCut || list.some((p) => p.id === o.projectId)) continue
      const remote = list.filter((p) => p.name === o.project && p.hostId && p.hostId !== 'local')
      if (remote.length === 1) j.orca = { ...o, projectId: remote[0]!.id, workspaceId: `tag:${remote[0]!.id}` }
    }
  }

  /** Collect now (sharing a run already in flight). */
  refresh(name: string, force: Partial<CollectPlan> = {}): Promise<Snapshot> {
    const running = this.inflight.get(name)
    if (running) return running
    // Renamed or removed meanwhile: a poll started now would write under a name being retired.
    if (this.renamingFrom.has(name) || this.removing.has(name)) return Promise.reject(new RpcError('busy', this.nameBusy(name)!, 409))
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
    // Only this account's own earlier snapshot fills in what this poll skips or cannot reach.
    const prev = ownSnapshot(p)
    const plan: CollectPlan = {
      jobs: true,
      cluster: force.cluster ?? now - (this.lastCluster.get(name) ?? 0) >= s.clusterEveryMinutes * 60_000,
      account: force.account ?? now - (this.lastAccount.get(name) ?? prev?.accountCollectedAt ?? 0) >= s.accountEveryMinutes * 60_000
    }
    const conn = this.pool.get(p)
    const snap = await collect(p, (script, o) => conn.runScript(script, o), plan, prev)
    if (plan.cluster) this.lastCluster.set(name, now)
    if (plan.account) this.lastAccount.set(name, now)
    try {
      applyOrigins(name, snap.jobs, loginIdentity(p), { zone: p.timezone ?? 'UTC', startedAt: snap.collectedAt, staleServers: snap.staleServers })
    } catch (err) {
      this.host.log(`job origins ${name}: ${(err as Error).message}`)
    }
    await this.alignTags(snap.jobs)
    snap.account = loginIdentity(p)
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
    // qdel took a moment: if the profile was removed meanwhile, a later one's watch is not ours.
    const still = !!this.current(p.name, p.uid)
    const watchRemoved = ok && still ? removeWatch(p.name, full) : false
    if (ok && still) this.schedule(p.name, 5_000)
    return { ok, jobId: full, command, stdout: r.stdout, stderr: r.stderr, watchRemoved }
  }

  // ------------------------------------------------------------ logs & submit

  /** Last `lines` of a job's live log (or its PBS output once it ended), or bytes after `offset`. */
  /** `seen`: the job's output paths when it was listed, used only when the snapshot no longer has it. */
  async tailLog(profile: string | undefined, jobId: string, lines = 200, offset?: number, stream: 'out' | 'err' = 'out', bytes?: { fromEnd?: number; chunk?: number }, seen?: { outputPath?: string | null; errorPath?: string | null }): Promise<LogRead & { jobId: string; state: string | null }> {
    const p = this.profile(profile)
    // Paths come only from a job this account's own snapshot lists.
    const listed = findJob(ownSnapshot(p)?.jobs ?? [], jobId)
    const job = listed ?? (seen ? { id: jobId, state: null, outputPath: seen.outputPath ?? null, errorPath: seen.errorPath ?? null } : undefined)
    const id = job?.id ?? normalizeJobId(jobId)
    // The id becomes part of a remote path: only a PBS job id, never a path (`../x`, `a/b`).
    if (!PBS_JOB_ID.test(id)) throw new RpcError('bad_request', `not a PBS job id: ${JSON.stringify(jobId.slice(0, 80))}`, 400)
    const fromEnd = offset === undefined ? bytes?.fromEnd : undefined
    const r = await this.pool.get(p).runScript(logReadScript(p, id, { lines, offset, fromEnd, chunk: bytes?.chunk, outputPath: job?.outputPath, errorPath: job?.errorPath, stream }), { timeoutMs: 60_000 })
    return { ...parseLogRead(r.stdout, offset !== undefined || fromEnd !== undefined), jobId: id, state: job?.state ?? null }
  }

  /** How long qsub may take to answer. */
  qsubTimeoutMs = 120_000

  /** Two requests with the same hash ask for the same job: same folder, script, options and project contents. */
  private hashOf(p: Profile, b: SubmitRequest): string {
    return requestHash([p.uid ?? p.name, b.pushed?.of ?? b.in ?? b.workdir ?? null, b.remotePath ?? null, b.script ?? null, b.qsubArgs ?? [], b.project ?? null, b.pushed?.digest ?? null])
  }

  private refuseKnown(profile: string, hash: string, b: SubmitRequest): Submission | null {
    if (b.force) return null
    const e = earlierSubmission(profile, hash, { recent: !!b.noRepeat, running: this.openSubmits })
    if (!e) return null
    const ago = `${Math.max(1, Math.round((Date.now() - e.at) / 60_000))} min ago`
    if (e.state === 'submitted') throw new RpcError('duplicate', `this same request was submitted ${ago} as ${e.jobId}: nothing was submitted. See opbs job ${e.jobId}; --force submits it a second time.`, 409)
    if (this.openSubmits.has(e.id)) throw new RpcError('duplicate', 'this same request is being submitted right now: nothing more was submitted', 409)
    return e
  }

  /** As refuseKnown, after asking PBS once more about an earlier request that got no answer. */
  private async refuseRepeat(p: Profile, profile: string, hash: string, b: SubmitRequest): Promise<void> {
    const e = this.refuseKnown(profile, hash, b)
    if (!e) return
    const found = await this.findSubmitted(profile, p, e.script, [0])
    const when = new Date(e.at).toLocaleString()
    if (!found) throw new RpcError('outcome_unknown', `this same request was sent to qsub at ${when} and got no answer; no job from it was found in PBS now. Nothing was submitted. If you are sure it never ran (opbs status --all), --force submits it.`, 409)
    settleSubmission(e.id, 'submitted', found)
    throw new RpcError('duplicate', `this same request, sent at ${when}, did become a job: ${found}. Nothing was submitted now. See opbs job ${found}; --force submits it a second time.`, 409)
  }

  /** The job made from an uploaded script: PBS keeps qsub's arguments, the script's path among them. */
  private async findSubmitted(name: string, p: Profile, script: string, delays = this.lookupDelays): Promise<string | null> {
    const file = basename(script)
    for (const ms of delays) {
      if (ms) await new Promise((r) => setTimeout(r, ms))
      for (const s of p.pbsServers.length ? p.pbsServers : ['']) {
        try {
          if (!this.current(name, p.uid)) return null
          const r = await this.pool.get(p).exec(`${shq(`${p.pbsBin ?? '/opt/pbs/bin'}/qstat`)} -x -f -F json${s ? ` ${shq(`@${s}`)}` : ''}`, { timeoutMs: 60_000 })
          for (const [id, rec] of Object.entries(loadJobsDocument(r.stdout))) if (JSON.stringify((rec as Record<string, unknown>)?.Submit_arguments ?? '').includes(file)) return id
        } catch (err) {
          this.host.log(`submit: could not ask ${s || p.host} about ${file}: ${(err as Error).message}`)
        }
      }
    }
    return null
  }

  private pushStatus(s: PushStatus | null): PushStatus {
    if (!s) throw new RpcError('not_found', 'no such transfer (Orca or the plugin restarted?); run the same command again to continue', 404)
    return s
  }

  /** The folder a project goes to: `--in`, plus the project's own name when that is a bare alias. */
  private startPush(b: { profile: string; dir?: unknown; in?: unknown; snapshot?: unknown; copy?: unknown }): PushStatus {
    const p = this.profile(b.profile)
    const dir = String(b.dir ?? '')
    if (!isAbsolute(dir) || !statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new RpcError('invalid', `not a folder on this computer: ${dir}`)
    let dest: string
    try {
      dest = resolveIn(p, pushTarget(String(b.in ?? ''), dir))
    } catch (err) {
      throw new RpcError('invalid', (err as Error).message)
    }
    if (!folderAllowed(p, dest)) throw new RpcError('folder_not_allowed', `${dest} is not inside a work folder of profile ${p.name} (${(p.folders ?? []).map((f) => f.alias).join(', ')}); see opbs folders`)
    try {
      return this.pushes.start(this.pool.get(p), loginIdentity(p), { localDir: dir, dest, snapshot: !!b.snapshot, copy: !!b.copy })
    } catch (err) {
      throw new RpcError('busy', (err as Error).message, 409)
    }
  }

  async submit(b: SubmitRequest): Promise<SubmitResult> {
    const p = this.profile(b.profile)
    const ticket = { profile: p.name }
    this.submitting.add(ticket)
    try {
      return await this.submitAs(p, ticket, b)
    } finally {
      this.submitting.delete(ticket)
    }
  }

  private async submitAs(p: Profile, ticket: { profile: string }, b: SubmitRequest): Promise<SubmitResult> {
    // Who asked, read now while it is certainly the caller (before the slow remote work).
    const who = b.watch === false ? null : await this.resolveCaller(b.watch)
    // Asking Orca who the caller is takes a moment: the profile may have been removed since.
    if (!this.current(ticket.profile, p.uid)) throw new RpcError('no_profile', `profile "${ticket.profile}" was removed meanwhile; nothing was submitted`, 404)
    const conn = this.pool.get(p)
    // Ask Orca where the caller is while the script uploads, so the answer is ready after qsub.
    // If the submit fails before that, the lookup is cancelled (finally, below).
    const origin = this.lookupOrigin(b)
    let originUsed = false
    try {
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
      const hash = this.hashOf(p, b)
      await this.refuseRepeat(p, ticket.profile, hash, b)
      // qsub must run over the very SSH transport that wrote the script (see below).
      const transport: TransportPin = {}
      const up = await conn.exec(`umask 077 && mkdir -p ${dirQ} && cat > ${tmpQ} && mv -f ${tmpQ} ${fileQ}`, { stdin: script, timeoutMs: 60_000, transport })
      if (up.code !== 0) throw new RpcError('upload_failed', `could not write ${remoteScript}: ${up.stderr.trim()}`)
      // The Orca project rides along in the job's environment (OPBS_ORCA), so another computer
      // polling this account (the laptop whose panel shows it) files the job under it too. Waited
      // for only now, after the upload, so a slow lookup (bounded by its timeout) delays only qsub.
      const tagged = addOrcaTag(args, script, await origin.result)
      if (typeof tagged === 'string') this.host.log(`submit: the job will not carry its Orca project (${tagged}); only this computer knows it`)
      // qsub must reach exactly where the script went: over the same connection, for the same,
      // unchanged profile. A removal, rename (it retires that connection) or edit of the login,
      // route or PBS path during the wait stops the submit here, before anything is submitted.
      const now = this.current(ticket.profile, p.uid)
      const qp = now && now.name === p.name ? this.profile(now.name) : null
      if (!qp || connectionPin(qp) !== connectionPin(p) || (qp.pbsBin ?? '') !== (p.pbsBin ?? '')) {
        throw new RpcError('changed', `profile "${p.name}" was ${!now ? 'removed' : now.name !== p.name ? `renamed to ${now.name}` : 'changed (login, host, port, route or PBS path)'} while submitting; nothing was submitted (the script was uploaded to ${remoteScript} on ${p.host}), submit again`, 409)
      }
      const qsub = `${workdir ? `${makeDir ? `mkdir -p -- ${remoteQ(workdir)} && ` : ''}cd -- ${remoteQ(workdir)} && ` : ''}${shq(`${p.pbsBin ?? '/opt/pbs/bin'}/qsub`)} ${args.map(shq).join(' ')} ${fileQ}`
      // The same transport too: if it dropped during the wait, a new login could reach another
      // machine (an SSH alias or route changed meanwhile), so stop rather than reconnect.
      // Once more, with nothing awaited between the check and the record: two calls at once.
      this.refuseKnown(ticket.profile, hash, b)
      // The record only guards against repeats: failing to write it never fails the submit.
      const note = <T>(fn: () => T): T | null => {
        try {
          return fn()
        } catch (err) {
          this.host.log(`submit: could not record ${remoteScript} (${(err as Error).message}); a repeat of it will not be noticed`)
          return null
        }
      }
      const sub = note(() => beginSubmission({ profile: ticket.profile, hash, script: remoteScript }))
      const settle = (state: 'submitted' | 'failed', id?: string) => sub && note(() => settleSubmission(sub.id, state, id))
      if (sub) this.openSubmits.add(sub.id)
      let r: Awaited<ReturnType<typeof conn.exec>>
      try {
        r = await conn.exec(qsub, { timeoutMs: this.qsubTimeoutMs, transport })
        const said = r.stdout.trim().split('\n').pop()?.trim() ?? ''
        // No exit status: the connection went while qsub ran. Its answer may still have come.
        if (!JOB_ID_LINE.test(said) && (r.code === null || r.code === 0)) throw new SshError('closed', r.code === null ? 'the connection dropped while qsub ran' : `qsub gave no job id: ${said.slice(0, 200)}`)
        if (JOB_ID_LINE.test(said)) r = { ...r, code: 0 }
      } catch (err) {
        // Only the pin's own refusal proves qsub was never sent.
        if (err instanceof TransportLost) {
          settle('failed')
          throw new RpcError('changed', `the connection to ${p.host} dropped while submitting; nothing was submitted (the script was uploaded to ${remoteScript}), submit again`, 409)
        }
        const found = await this.findSubmitted(ticket.profile, p, remoteScript)
        if (!found) throw new RpcError('outcome_unknown', `qsub gave no answer (${(err as Error).message}), and no job from it was found in PBS yet. It may still have been submitted: check opbs status --refresh before sending it again. The same request is refused until then; --force overrides that. (script: ${remoteScript})`, 504)
        this.host.log(`submit: qsub gave no answer (${(err as Error).message}); found its job ${found}`)
        r = { code: 0, stdout: found, stderr: '' }
      } finally {
        if (sub) this.openSubmits.delete(sub.id)
      }
      const jobId = r.stdout.trim().split('\n').pop()?.trim() ?? ''
      const accepted = r.code === 0 && JOB_ID_LINE.test(jobId)
      settle(accepted ? 'submitted' : 'failed', accepted ? jobId : undefined)
      if (!accepted) {
        return { ok: false, jobId: null, command: qsub, stdout: r.stdout, stderr: r.stderr, remoteScript, workdir: workdir ?? null, folder: workdir ? (folderFor(p, workdir)?.alias ?? null) : null, project: project ?? null, tee, liveLog: null, watch: null, orca: null }
      }
      // Removed while qsub ran (a later profile may hold the name now): leave no watch or origin
      // behind for it to inherit.
      if (!this.current(ticket.profile, p.uid)) {
        this.host.log(`submit ${jobId}: profile ${ticket.profile} was removed meanwhile; the job is not watched`)
        return { ok: true, jobId, command: qsub, stdout: r.stdout, stderr: r.stderr, remoteScript, workdir: workdir ?? null, folder: workdir ? (folderFor(p, workdir)?.alias ?? null) : null, project: project ?? null, tee, liveLog: tee.injected ? liveLogPath(p, jobId) : null, watch: null, orca: null, profileRemoved: true }
      }
      const added = who && b.watch !== false ? addWatch({ jobId, profile: ticket.profile, ...who, cwd: b.watch?.cwd, note: b.watch?.note, push: typeof b.watch?.push === 'boolean' ? b.watch.push : undefined }) : null
      const watch = added ? { ...added, delivery: this.deliveryNote(added) } : null
      originUsed = true
      const { orca, warning } = await this.recordOrigin(p, ticket, jobId, origin.result)
      // Removed while the origin lookup ran: its watch went with it, and nothing is to be polled.
      if (!this.current(ticket.profile, p.uid)) {
        return { ok: true, jobId, command: qsub, stdout: r.stdout, stderr: r.stderr, remoteScript, workdir: workdir ?? null, folder: workdir ? (folderFor(p, workdir)?.alias ?? null) : null, project: project ?? null, tee, liveLog: tee.injected ? liveLogPath(p, jobId) : null, watch: null, orca: null, profileRemoved: true }
      }
      this.schedule(ticket.profile, 10_000)
      return { ok: true, jobId, command: qsub, stdout: r.stdout, stderr: r.stderr, remoteScript, workdir: workdir ?? null, folder: workdir ? (folderFor(p, workdir)?.alias ?? null) : null, project: project ?? null, tee, liveLog: tee.injected ? liveLogPath(p, jobId) : null, watch, orca, ...(warning ? { orcaWarning: warning } : {}) }
    } finally {
      if (!originUsed) origin.abort()
    }
  }

  /**
   * Note which Orca project a submitted job came from: the origin as stored, or none with a
   * warning saying why it could not be. Never fails the submit: the job is in PBS already, and
   * a job without an origin only misses the dashboard's project filter.
   */
  private async recordOrigin(p: Profile, ticket: { profile: string }, jobId: string, lookup: Promise<OrcaOrigin | null>): Promise<{ orca: OrcaOrigin | null; warning?: string }> {
    const o = await lookup
    if (!o) return { orca: null }
    // Read the name now: the profile may have been renamed while qsub or the lookup ran.
    const name = ticket.profile
    if (!this.current(name, p.uid)) return { orca: null, warning: `profile ${name} was removed meanwhile, so its Orca project was not saved` }
    try {
      recordOrigin(name, jobId, { ...o, account: loginIdentity(p) }, (readLatest(name)?.jobs ?? []).map((j) => j.id))
    } catch (err) {
      const why = `could not save that it came from Orca project ${o.project}: ${(err as Error).message}`
      this.host.log(`submit ${jobId}: ${why}`)
      return { orca: null, warning: why }
    }
    return { orca: o }
  }

  /**
   * Which Orca project the caller is in, within ORIGIN_TIMEOUT_MS; null when unknown. `result`
   * never rejects. At the deadline, or when `abort()` is called (the submit failed and nobody
   * will read the answer), the lookup is cancelled, with the Orca calls it still has open.
   */
  private lookupOrigin(b: SubmitRequest): { result: Promise<OrcaOrigin | null>; abort: () => void } {
    if (!this.host.orcaOrigin) return { result: Promise.resolve(null), abort: () => {} }
    const w = b.watch === false ? undefined : b.watch
    const caller: Caller = { workspaceId: b.caller?.workspaceId, terminalId: b.caller?.terminalId ?? w?.terminalId, cwd: b.caller?.cwd ?? w?.cwd }
    const ac = new AbortController()
    const found = this.host.orcaOrigin(caller, ac.signal).catch((err: Error) => {
      if (!ac.signal.aborted) this.host.log(`submit: could not tell which Orca project the caller is in: ${err.message}`)
      return null
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<null>((res) => {
      timer = setTimeout(() => (ac.abort(), res(null)), ORIGIN_TIMEOUT_MS)
    })
    const result = Promise.race([found, late]).finally(() => clearTimeout(timer))
    return {
      result,
      abort: () => {
        clearTimeout(timer)
        ac.abort()
      }
    }
  }

  // ------------------------------------------------------------ events

  /**
   * A watched job PBS no longer knows (it ended while this computer was asleep or offline for
   * longer than PBS keeps history, job_history_duration): read its final status from the last line the
   * tee preamble wrote to its live log.
   */
  private async recoverVanished(p: Profile, e: JobEvent): Promise<void> {
    const set = (r: Recovered) => {
      e.text = recoveredText(e.jobId, p.name, r, false)
      e.agentText = recoveredText(e.jobId, p.name, r, true)
    }
    try {
      const arr = /^(\d+)\[\]\.(.+)$/.exec(e.jobId)
      if (arr) {
        // An array: every subjob has its own live log, <seq>[<index>].<server>.log.
        const pattern = `${remoteQ(liveLogDir(p))}/${shq(`${arr[1]}[`)}*${shq(`].${arr[2]}.log`)}`
        const r = await this.pool.get(p).runScript(`for f in ${pattern}; do [ -f "$f" ] || continue; printf '@@SUB %s\\n' "$(basename "$f" .log)"; tail -n 200 "$f"; done`, { timeoutMs: 60_000 })
        const parts = r.stdout.split(/^@@SUB /m).slice(1)
        if (!parts.length) return
        let ok = 0
        let failed = 0
        const failures: { index: number; exit: number }[] = []
        let unknown = 0
        for (const part of parts) {
          const nl = part.indexOf('\n')
          const id = part.slice(0, nl).trim()
          const fin = exitFromLiveLog(part.slice(nl + 1), id)
          if (!fin) unknown++
          else if (fin.status === 0) ok++
          else {
            failed++
            const index = /\[(\d+)\]/.exec(id)?.[1]
            if (index) failures.push({ index: Number(index), exit: fin.status })
          }
        }
        e.kind = 'finished'
        e.state = 'F'
        e.exitStatus = failed ? 1 : unknown ? null : 0
        set({ kind: 'array', ok, failed, failures, unknown })
        return
      }
      const r = await this.tailLog(p.name, e.jobId, 400)
      const fin = r.source === 'live' ? exitFromLiveLog(r.text, e.jobId) : null
      if (fin) {
        e.kind = 'finished'
        e.state = 'F'
        e.exitStatus = fin.status
        set({ kind: 'finished', exitStatus: fin.status, at: fin.at })
      } else if (r.source !== 'none') {
        set({ kind: 'no-exit-line' })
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

  /** Take delivered or abandoned items off the queue and write it at once. */
  private settle(items: Iterable<Pending>): void {
    const gone = new Set(items)
    if (!gone.size) return
    this.pending = this.pending.filter((i) => !gone.has(i))
    this.savePending()
  }

  private async handleEvents(p: Profile, prev: Snapshot | null, snap: Snapshot): Promise<void> {
    const file = loadWatches()
    const events = detectEvents(file, p.name, snap.jobs, Date.now(), { walltimeWarnFraction: this.settings.walltimeWarnPercent / 100, complete: snap.jobsComplete !== false })
    // Each event belongs to the exact watch that produced it (not another watch of the same id,
    // such as a finished one for an earlier job that had this id).
    const watchedByEvent = new Map(events.map((e) => [e.id, file.watches.find((w) => w.profile === p.name && w.createdAt === e.watchCreatedAt && sameJob(w.jobId, e.jobId))]))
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
      if (!w || !(w.push ?? this.settings.pushToAgents)) continue
      const route = this.routeOf(w)
      if (!route) {
        // A terminal agent (or no agent): nothing is typed into terminals. The agent learns of
        // the event through `opbs wait`; the user through the desktop notification.
        continue
      }
      // A session already queued keeps its route (found at runtime).
      const queued = this.pending.find((i) => i.sessionId === route.sessionId)
      this.pending.push({ route: queued?.route ?? route.route, profile: e.profile, sessionId: route.sessionId, ...(w.push === true ? { forced: true } : {}), text: e.agentText ?? agentEventText(e), queuedAt: Date.now() })
    }
    this.savePending()
    void this.flushPushes()
  }

  /**
   * Who is asking, recorded with a watch. An agent in Orca's chat view gets events as chat
   * messages; an agent in a terminal (or one Orca cannot place) is told to run `opbs wait`.
   * Orca is asked with a time limit and ahead of background lookups: the agent is waiting.
   */
  async resolveCaller(c: { terminalId?: unknown; sessionId?: unknown; chat?: unknown } | undefined): Promise<Partial<Pick<Watch, 'route' | 'terminalId' | 'sessionId'>>> {
    const terminalId = typeof c?.terminalId === 'string' && c.terminalId ? c.terminalId : undefined
    const sessionId = typeof c?.sessionId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(c.sessionId) ? c.sessionId : undefined
    if (!sessionId) return terminalId ? { route: 'terminal', terminalId } : {}
    const d = await this.describe(sessionId, { foreground: true })
    if (d?.kind === 'chat') return { route: 'chat', sessionId }
    if (d?.kind === 'terminal') return { route: 'terminal', sessionId, ...(terminalId ? { terminalId } : {}) }
    // Orca could not say in time: trust the caller's own hints.
    if (c?.chat === true) return { route: 'chat', sessionId }
    if (terminalId) return { route: 'terminal', sessionId, terminalId }
    return { sessionId }
  }

  /**
   * `orca agent show`, at most MAX_SHOWS at once. `foreground` (an agent waiting on a watch or
   * submit) is served before queued background lookups, oldest first, and gives up after
   * registerLookupMs; one that gives up while still queued leaves the queue without running.
   */
  private async describe(sessionId: string, opts: { foreground?: boolean } = {}): Promise<SessionInfo | null> {
    if (!this.host.describeSession) return null
    const queue = opts.foreground ? this.fgWaiters : this.bgWaiters
    let leave: (() => void) | undefined
    const slot = (): Promise<boolean> => {
      if (this.showsRunning < MAX_SHOWS) {
        this.showsRunning++
        return Promise.resolve(true)
      }
      return new Promise<boolean>((resolve) => {
        const go = () => resolve(true)
        queue.push(go)
        leave = () => {
          const i = queue.indexOf(go)
          if (i >= 0) queue.splice(i, 1)
          resolve(false) // no effect if the slot was already handed over
        }
      })
    }
    const run = async (): Promise<SessionInfo | null> => {
      if (!(await slot())) return null
      try {
        return await this.host.describeSession!(sessionId).catch(() => null)
      } finally {
        // Hand the slot straight to the next waiter: nothing can slip in between, and the
        // count never exceeds MAX_SHOWS. It is released only when the CLI call has ended.
        const next = this.fgWaiters.shift() ?? this.bgWaiters.shift()
        if (next) next()
        else this.showsRunning--
      }
    }
    if (!opts.foreground) return run()
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<null>((r) => {
      timer = setTimeout(() => {
        leave?.()
        r(null)
      }, this.registerLookupMs)
    })
    try {
      return await Promise.race([run(), late])
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * The route for a watch's events: `chat`, or `unresolved` for a watch known only by its Orca
   * session (looked up at delivery). Null for a terminal agent or no agent: no event is sent.
   */
  private routeOf(w: Watch): { route: Pending['route']; sessionId: string } | null {
    if (!w.sessionId || w.route === 'terminal') return null
    if (!w.route && w.terminalId) return null // a watch from before routes, made in a terminal
    return { route: w.route === 'chat' ? 'chat' : 'unresolved', sessionId: w.sessionId }
  }

  /** Every queued event of a session shares one route: a change moves them all. */
  private setSessionRoute(sessionId: string, route: Pending['route']): void {
    let changed = false
    for (const i of this.pending) {
      if (i.sessionId !== sessionId || i.route === route) continue
      i.route = route
      changed = true
    }
    if (changed) this.savePending()
  }

  private mayLook(sessionId: string): boolean {
    return (this.lookAfter.get(sessionId)?.at ?? 0) <= Date.now()
  }

  /** Orca's answer settled nothing: ask again after a growing wait. */
  private lookLater(sessionId: string): void {
    const wait = Math.min((this.lookAfter.get(sessionId)?.wait ?? 15_000) * 2, 10 * 60_000)
    this.lookAfter.set(sessionId, { at: Date.now() + wait, wait })
  }

  /** How a watch's events will reach the agent, in words for the CLI. */
  deliveryNote(w: Pick<Watch, 'route' | 'terminalId' | 'sessionId' | 'push' | 'jobId'>): string {
    const wait = `run \`opbs wait ${w.jobId}\` in the background to be told when it ends`
    if (w.push === false) return `desktop notification only; ${wait}`
    if (w.route === 'terminal' || (!w.route && w.terminalId)) return `desktop notification; nothing is typed into terminals, so ${wait}`
    if (!w.sessionId) return `desktop notification (no Orca agent detected); ${wait}`
    if (!(w.push ?? this.settings.pushToAgents)) return `desktop notification only: sending job events to agents is off in the plugin settings (\`opbs watch --push\` overrides it); ${wait}`
    if (w.route === 'chat') {
      const c = this.host.chatStatus?.() ?? { ok: false, message: 'this plugin host cannot post to chats' }
      return c.ok ? 'events are posted to this chat as a message after your turn' : `desktop notification only: ${c.message}; ${wait}`
    }
    return `events are posted to this agent if Orca confirms it runs in the chat view; otherwise ${wait}`
  }

  /** Drop what has expired, failed too often, or may no longer be sent (setting turned off). */
  private prune(): void {
    const drop: Pending[] = []
    for (const item of this.pending) {
      if (Date.now() - item.queuedAt > PENDING_TTL_MS || (item.attempts ?? 0) >= MAX_ATTEMPTS) {
        this.host.log(`push: gave up on an event for session ${item.sessionId} after ${item.attempts ?? 0} attempt(s)${item.noted ? ' (Orca could not say where it runs)' : ''}`)
        drop.push(item) // the notification and `opbs events` still have it
      } else if (!this.settings.pushToAgents && !item.forced) {
        this.host.log(`push: sending job events to agents is off; not delivering an event for session ${item.sessionId}`)
        drop.push(item)
      }
    }
    this.settle(drop)
  }

  /**
   * May this item be sent right now? Checked again immediately before every send: still
   * queued, still a chat event, not expired, not out of attempts, and agent delivery still on
   * (or asked for explicitly).
   */
  private sendable(item: Pending): boolean {
    return this.pending.includes(item) && item.route === 'chat' && Date.now() - item.queuedAt <= PENDING_TTL_MS && (item.attempts ?? 0) < MAX_ATTEMPTS && (!!item.forced || this.settings.pushToAgents)
  }

  /** Not in a backoff after a failed attempt. */
  private due(item: Pending): boolean {
    return !item.nextAt || item.nextAt <= Date.now()
  }

  /** The items of one attempt failed: count it, and wait before the next try. */
  private failed(items: Pending[]): void {
    for (const i of items) {
      i.attempts = (i.attempts ?? 0) + 1
      i.nextAt = Date.now() + Math.min(30_000 * 2 ** (i.attempts - 1), 30 * 60_000)
    }
    this.savePending()
  }

  private noteOnce(item: Pending, why: string): void {
    if (item.noted) return
    item.noted = true
    this.host.log(`push: holding an event for session ${item.sessionId}: ${why}`)
    this.savePending()
  }

  /**
   * Deliver queued events: route lookups and chat posting, each in its own lane, so a slow
   * lookup never holds up a send. Undelivered events stay on disk until delivered or expired.
   * Never rejects.
   */
  async flushPushes(): Promise<void> {
    await Promise.all([this.resolvePending(), this.flushChats()])
  }

  private resolveFlush: FlushLock = { current: null, again: false }
  private chatFlush: FlushLock = { current: null, again: false }

  /**
   * One pass of a lane at a time. A request during a pass makes it run once more, and the
   * caller gets that same promise, so awaiting it means "delivered what could be". A pass that
   * throws is logged; the promise never rejects (most callers do not wait for it).
   */
  private exclusive(lock: FlushLock, run: () => Promise<void>): Promise<void> {
    if (lock.current) {
      lock.again = true
      return lock.current
    }
    lock.current = (async () => {
      try {
        do {
          lock.again = false
          try {
            await run()
          } catch (err) {
            this.host.log(`push: delivery pass failed: ${(err as Error).message}`)
          }
        } while (lock.again)
      } finally {
        lock.current = null
      }
    })()
    return lock.current
  }

  /** Run `one` over `items`, a few at a time; each call's error is its own (logged). */
  private async fewAtATime<T>(items: T[], one: (x: T) => Promise<void>, what: (x: T) => string): Promise<void> {
    const queue = [...items]
    await Promise.all(
      Array.from({ length: Math.min(3, queue.length) }, async () => {
        for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
          const x = next
          await one(x).catch((err: Error) => this.host.log(`push: ${what(x)}: ${err.message}`))
        }
      })
    )
  }

  /**
   * Ask Orca what each `unresolved` session is: a chat (its events are posted), a terminal agent
   * or gone (its events are dropped: nothing is typed into terminals), or no answer (asked again
   * after a growing wait).
   */
  private resolvePending(): Promise<void> {
    return this.exclusive(this.resolveFlush, async () => {
      const waiting = [...new Set(this.pending.filter((i) => i.route === 'unresolved').map((i) => i.sessionId))]
      for (const id of this.lookAfter.keys()) if (!this.pending.some((i) => i.sessionId === id)) this.lookAfter.delete(id)
      await this.fewAtATime(waiting.filter((id) => this.mayLook(id)), async (sessionId) => {
        const d = await this.describe(sessionId)
        const items = this.pending.filter((i) => i.sessionId === sessionId)
        if (!items.length || items.some((i) => i.route !== 'unresolved')) return // settled or moved meanwhile
        if (d?.kind === 'chat') {
          this.lookAfter.delete(sessionId)
          this.setSessionRoute(sessionId, 'chat')
          void this.flushChats()
        } else if (d?.kind === 'terminal' || d?.kind === 'gone') {
          this.host.log(`push: session ${sessionId} ${d.kind === 'gone' ? 'is gone' : 'is a terminal agent (nothing is typed into terminals; it uses opbs wait)'}; dropping ${items.length} event(s)`)
          this.settle(items)
        } else {
          this.lookLater(sessionId)
          for (const i of items) this.noteOnce(i, 'Orca could not say whether it runs in the chat view; asking again later')
        }
      }, (id) => `looking up session ${id}`)
    })
  }

  /**
   * Post queued events to chat-view agents with `orca agent send`. Orca queues each message
   * behind the agent's turn, so there is no state check. Sessions go a few at a time; within a
   * session, messages go in order. A send whose outcome is unknown is never repeated.
   */
  private flushChats(): Promise<void> {
    return this.exclusive(this.chatFlush, async () => {
      this.prune()
      const bySession = new Map<string, Pending[]>()
      for (const item of this.pending) if (item.route === 'chat') bySession.set(item.sessionId, [...(bySession.get(item.sessionId) ?? []), item])
      // A session waits whole while one of its messages is in backoff, to keep the order.
      for (const [id, items] of bySession) if (items.some((i) => !this.due(i))) bySession.delete(id)
      if (!bySession.size) return
      const send = this.host.sendToChat?.bind(this.host)
      if (!send) {
        this.host.log(`push: this plugin host cannot post to chats; ${[...bySession.values()].flat().length} event(s) left to the desktop notification`)
        this.settle([...bySession.values()].flat())
        return
      }
      await this.fewAtATime([...bySession], async ([sessionId, items]) => {
        let rest = items
        for (;;) {
          // Settings, expiry and the queue can change during a send: check before each one.
          rest = rest.filter((i) => this.sendable(i))
          if (!rest.length) return
          const batch = packEvents(rest)
          const r: ChatSendResult = await send(sessionId, typedLine(batch.text)).catch((err: Error) => ({ status: 'uncertain' as const, message: err.message }))
          if (r.status === 'sent' || r.status === 'uncertain') {
            if (r.status === 'uncertain') this.host.log(`push: chat ${sessionId}: ${r.message}; the message may have arrived, so it is not sent again (${batch.items.length} event(s))`)
            this.settle(batch.items)
            rest = rest.filter((i) => !batch.items.includes(i))
            continue
          }
          if (r.status === 'gone' || r.status === 'not-chat') {
            const all = this.pending.filter((i) => i.sessionId === sessionId)
            this.host.log(`push: chat ${sessionId}: ${r.status === 'gone' ? r.message : 'it is a terminal agent (nothing is typed into terminals; it uses opbs wait)'}; dropping ${all.length} event(s)`)
            this.settle(all)
          } else {
            // Only the message that was tried counts; the ones after it wait their turn.
            this.failed(batch.items)
            this.host.log(`push: chat ${sessionId} did not take the event: ${r.message}`)
          }
          return
        }
      }, ([id]) => `chat ${id}`)
    })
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
        hasPassword: !!(await this.passwordFor(p)),
        ...this.passwordWarning(p)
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
      skill: this.skillStatuses(),
      ...((await this.host.passwordKeyring?.()) === false ? { passwordFileWarning: passwordFileWarning() } : {})
      })
    ) as PanelState
  }

  brokerHandlers(): Record<string, Handler> {
    const h: Record<string, Handler> = {
      health: async () => ({ ok: true, pid: process.pid, profiles: loadProfiles().profiles.length, pushToAgents: this.settings.pushToAgents, chat: this.host.chatStatus?.() ?? null }),
      profiles: async () => {
        const f = loadProfiles()
        return {
          defaultProfile: f.defaultProfile,
          profiles: await Promise.all(
            f.profiles.map(async (p) => ({ ...p, status: this.pool.peek(p.name)?.status ?? null, hasPassword: !!(await this.passwordFor(p)), locked: p.auth !== 'key' && this.isLocked(p), ...this.passwordWarning(p) }))
          )
        }
      },
      'profile.save': async (b) => this.saveProfile(b.profile as ProfileInput, b.password, b.expectUid === null || typeof b.expectUid === 'string' ? b.expectUid : undefined),
      'profile.import': async (b) => ({ results: await this.importProfiles(b.profiles) }),
      'profile.remove': async (b) => this.deleteProfile(String(b.name)),
      'profile.rename': async (b) => this.renameProfile(String(b.from), String(b.to)),
      'profile.default': async (b) => this.setDefaultProfile(String(b.name)),
      'profile.password': async (b) => {
        await this.setPassword(String(b.name), String(b.password ?? ''))
        return { ok: true, ...this.passwordWarning(this.profile(String(b.name))) }
      },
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
        if (b.stdinB64 !== undefined && typeof b.stdinB64 !== 'string') throw new RpcError('invalid', 'stdinB64 must be base64 text')
        const stdin = b.stdinB64 === undefined ? undefined : Buffer.from(b.stdinB64, 'base64')
        return this.pool.get(p).exec(command, { stdin, timeoutMs: Math.min(Number(b.timeoutMs) || 120_000, 3_600_000), maxBytes: 32 * 1024 * 1024 })
      },
      refresh: async (b) => {
        const snap = await this.refresh(this.profile(b.profile).name, { cluster: !!b.cluster || undefined, account: !!b.account || undefined })
        return { collectedAt: snap.collectedAt, ok: snap.ok, errors: snap.errors, jobs: snap.jobs.length }
      },
      snapshot: async (b) => readLatest(this.profile(b.profile).name),
      watch: async (b) => {
        const p = this.profile(b.profile)
        const who = await this.resolveCaller(b)
        // Asking Orca who the caller is takes a moment: the profile may be gone (or renamed) since.
        if (!this.current(p.name, p.uid)) throw new RpcError('no_profile', `profile "${p.name}" was removed or renamed meanwhile; nothing is watched`, 404)
        const w = addWatch({ jobId: String(b.jobId), profile: p.name, ...who, cwd: b.cwd, note: b.note, push: typeof b.push === 'boolean' ? b.push : undefined, on: b.on })
        this.schedule(p.name, 5_000)
        return { ...w, delivery: this.deliveryNote(w) }
      },
      // For `opbs wait`: make sure the job has a watch, keeping an active one exactly as it is
      // (its agent, route and settings). Check and create happen in this one handler, so a
      // concurrent `opbs watch` is never overwritten. A separate method, so a CLI newer than the
      // worker gets "unknown method" instead of an ordinary watch that would take over.
      'watch.ensure': async (b) => {
        const p = this.profile(b.profile)
        const jobId = String(b.jobId)
        const active = loadWatches().watches.find((x) => x.profile === p.name && sameJob(x.jobId, jobId) && !x.done)
        if (active) return { ...active, created: false }
        const w = addWatch({ jobId, profile: p.name, push: false, note: typeof b.note === 'string' ? b.note : 'opbs wait' })
        this.schedule(p.name, 5_000)
        return { ...w, created: true }
      },
      submit: async (b) => this.submit(b as SubmitRequest),
      // Before a long push: would this submit be refused as a repeat?
      'submit.check': async (b) => {
        const p = this.profile(b.profile)
        await this.refuseRepeat(p, p.name, this.hashOf(p, b as SubmitRequest), b as SubmitRequest)
        return { ok: true }
      },
      'push.start': async (b) => this.startPush(b),
      'push.status': async (b) => this.pushStatus(this.pushes.get(String(b.id))),
      'push.cancel': async (b) => this.pushStatus(this.pushes.cancel(String(b.id))),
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
    // A CLI that picked a profile says which one (`uid`): if that profile was removed and the
    // name taken by another meanwhile (a long `opbs wait` or `opbs log -f`), refuse.
    for (const [k, fn] of Object.entries(h)) {
      // The field each handler is addressed by, the one it acts on: `from` for a rename, `name`
      // for the other profile.* requests, `profile` for the rest (where `name` may be a file).
      const field = k === 'profile.rename' ? 'from' : k.startsWith('profile.') ? 'name' : 'profile'
      h[k] = async (b) => {
        const name = typeof b?.[field] === 'string' ? (b[field] as string) : null
        if (name !== null && b && 'uid' in b) this.expectUid(name, b.uid)
        if (name !== null && b && 'conn' in b) this.expectConnection(name, b.conn)
        return fn(b)
      }
    }
    return h
  }
}

/** `scratch` alone means a folder of the project's own there, never files strewn over scratch itself. */
export function pushTarget(spec: string, dir: string): string {
  const s = spec.trim().replace(/\/+$/, '')
  if (!s) throw new Error('say where on the cluster: --in <alias>[/subdir] (opbs folders)')
  return s.includes('/') || s.startsWith('$HOME') ? s : `${s}/${basename(dir).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^\.+$/, 'project')}`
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
