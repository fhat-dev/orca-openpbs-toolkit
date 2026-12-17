// Which Orca project each job came from. PBS knows nothing about Orca, so `opbs submit` tells the
// worker who is calling (workspace, terminal, working directory), the worker asks Orca which
// workspace and project that is, and the answer is kept here by job id. Every snapshot the
// worker writes carries it on its jobs (`Job.orca`), so the dashboard can filter by project.
import { realpathSync } from 'node:fs'
import type { Job, Millis, OrcaOrigin } from './types.ts'
import { paths, readJson, readJsonStrict, writeJsonAtomic } from './paths.ts'
import { normalizeJobId } from './events.ts'

/** What the CLI knows about where it runs. */
export interface Caller {
  /** OPENPBS_ORCA_WORKSPACE, set for agents Orca launches. */
  workspaceId?: string
  terminalId?: string
  /** Local working directory of the `opbs` process. */
  cwd?: string
}

/** The `workspace.list` fields used here. */
export interface WorkspaceRow {
  id: string
  name: string
  project?: string | null
  projectId?: string | null
  path: string
  branch?: string | null
  hostId: string | null
}

export interface OriginLookup {
  workspaces(signal: AbortSignal): Promise<WorkspaceRow[]>
  /** Terminal ids of the agents in one workspace. */
  agentTerminals?(workspaceId: string, signal: AbortSignal): Promise<string[]>
  /** The workspace Orca last reported an agent status for in this terminal (no call needed). */
  knownTerminal?(terminalId: string): string | undefined
  /** Only workspaces on this computer can contain a local cwd. */
  isLocal?(w: WorkspaceRow): boolean
}

/** How long one workspace's agent list may take before the terminal search gives up on it. */
const AGENTS_TIMEOUT_MS = 3_000
/** Workspaces asked about a terminal at a time. */
const AGENTS_CONCURRENCY = 4
/** The whole terminal search, so the working-directory fallback still answers within a submit's lookup time. */
const TERMINAL_SEARCH_MS = 4_000

/**
 * A local path as the file system names it. `realpathSync.native` resolves links and, on macOS
 * and Windows, gives the case stored on disk, so two spellings of one folder compare equal while
 * two folders differing only in case (a case-sensitive volume) stay apart. Only Windows treats
 * `\` as a separator; on POSIX it is an ordinary character in a name.
 */
export function canonicalPath(p: string, platform: NodeJS.Platform = process.platform): string {
  let r = p
  try {
    r = realpathSync.native(p)
  } catch {
    /* gone: compare as written */
  }
  return pathAsWritten(r, platform)
}

/** A path compared as written (another host's, or one that is gone): only trailing separators dropped. */
function pathAsWritten(p: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return p.length > 1 ? p.replace(/\/+$/, '') : p
}

const inside = (dir: string, root: string) => dir === root || dir.startsWith(root.endsWith('/') ? root : `${root}/`)

/**
 * The `workspace.list` row for an id as another part of Orca gives it. The launch hook and
 * `readContext` may name a worktree `<repo-id>::<path>` where the list has another id: then the
 * row with that path (on this computer, compared as the file system does); among several, the
 * one of that repository, and only when that leaves exactly one.
 */
export function workspaceById<W extends WorkspaceRow>(id: string | undefined, rows: readonly W[], isLocal: (w: W) => boolean = () => true): W | undefined {
  if (!id) return undefined
  const exact = rows.find((r) => r.id === id)
  if (exact) return exact
  const cut = id.indexOf('::')
  if (cut < 0) return undefined
  const repo = id.slice(0, cut)
  const path = id.slice(cut + 2)
  const local = canonicalPath(path)
  const written = pathAsWritten(path)
  const byPath = rows.filter((r) => (isLocal(r) ? canonicalPath(r.path) === local : pathAsWritten(r.path) === written))
  // One row with that path is the one, whatever its project id (Orca's list may not use the
  // repository id the hook does). The project rules only pick among several.
  if (byPath.length === 1) return byPath[0]
  const ofRepo = byPath.filter((r) => r.projectId === repo)
  if (ofRepo.length === 1) return ofRepo[0]
  // A row of another known project is never this one; one with no project may be.
  const open = byPath.filter((r) => !r.projectId)
  return ofRepo.length === 0 && open.length === 1 ? open[0] : undefined
}

export function originOf(w: WorkspaceRow, at: Millis = Date.now()): OrcaOrigin {
  return { projectId: w.projectId ?? null, project: w.project || w.name, workspaceId: w.id, workspace: w.name, branch: w.branch ?? null, at }
}

/** Resolves with `p`, or with undefined after `ms` or once `ac` is aborted (aborting it at `ms`). */
function within<T>(p: Promise<T>, ms: number, ac: AbortController): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<undefined>((res) => {
    timer = setTimeout(() => (ac.abort(), res(undefined)), ms)
    // A call that ignores its signal must not hold the search open.
    ac.signal.addEventListener('abort', () => res(undefined))
  })
  return Promise.race([p, late]).finally(() => clearTimeout(timer))
}

/** The workspace whose agent runs in `terminalId`: a few workspaces at a time, each bounded, stopping at the first hit. */
async function findTerminal(terminalId: string, rows: WorkspaceRow[], api: OriginLookup, signal: AbortSignal): Promise<WorkspaceRow | undefined> {
  const ask = api.agentTerminals
  if (!ask) return undefined
  const done = new AbortController()
  const stop = () => done.abort()
  signal.addEventListener('abort', stop)
  const deadline = setTimeout(stop, TERMINAL_SEARCH_MS)
  let hit: WorkspaceRow | undefined
  let next = 0
  const lane = async () => {
    while (!hit && !done.signal.aborted && next < rows.length) {
      const w = rows[next++]!
      const ac = new AbortController()
      const cancel = () => ac.abort()
      done.signal.addEventListener('abort', cancel)
      try {
        const ids = await within(ask(w.id, ac.signal), AGENTS_TIMEOUT_MS, ac)
        if (ids?.includes(terminalId)) {
          hit ??= w
          done.abort() // the other lanes' calls are no longer needed
        }
      } catch {
        /* a workspace on a host that is gone */
      } finally {
        done.signal.removeEventListener('abort', cancel)
      }
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(AGENTS_CONCURRENCY, rows.length) }, lane))
  } finally {
    clearTimeout(deadline)
    signal.removeEventListener('abort', stop)
  }
  return hit
}

/**
 * The workspace the caller is in: the one Orca launched it in, else the one whose agent owns its
 * terminal, else the innermost local workspace containing its working directory. `signal` ends
 * the lookup (and the Orca calls it has in flight).
 */
export async function resolveOrigin(c: Caller, api: OriginLookup, at: Millis = Date.now(), signal: AbortSignal = new AbortController().signal): Promise<OrcaOrigin | null> {
  if (!c.workspaceId && !c.terminalId && !c.cwd) return null
  const all = await api.workspaces(signal)
  const isLocal = api.isLocal ?? (() => true)
  const byId = workspaceById(c.workspaceId, all, isLocal)
  if (byId) return originOf(byId, at)
  if (c.terminalId) {
    const known = workspaceById(api.knownTerminal?.(c.terminalId), all, isLocal)
    const w = known ?? (signal.aborted ? undefined : await findTerminal(c.terminalId, all, api, signal))
    if (w) return originOf(w, at)
  }
  if (c.cwd) {
    const cwd = canonicalPath(c.cwd)
    const hits = all
      .filter((w) => isLocal(w) && w.path)
      .map((w) => ({ w, path: canonicalPath(w.path) }))
      .filter((x) => inside(cwd, x.path))
    // Innermost first: a worktree inside a project folder belongs to the worktree.
    hits.sort((a, b) => b.path.length - a.path.length)
    if (hits[0]) return originOf(hits[0].w, at)
  }
  return null
}

// ---------------------------------------------------------------- store

/** A recorded origin, the cluster account it was submitted to, and PBS's creation time once seen. */
export interface OriginRecord extends OrcaOrigin {
  /** `user@host:port` of the profile at submit time: a profile pointed at another cluster does not inherit them. */
  account?: string
  /** The job's PBS `ctime`, bound on the first poll that shows it; later polls must match it exactly. */
  ctime?: Millis
  /** The time zone `ctime` was read in: after the profile's zone changes it is bound again (see originFits). */
  ctimeZone?: string
}

/** How a snapshot's jobs were read, to decide whether a job's creation time may be bound. */
export interface PollInfo {
  /** The zone PBS times were read in (the profile's). */
  zone: string
  /** When the poll started: only a poll that began after the submit can show the submitted job. */
  startedAt: Millis
  /** PBS servers that did not answer: their rows are copies from an earlier poll. */
  staleServers?: string[]
}

interface OriginsFile {
  version: 1
  /** profile -> job id -> origin */
  jobs: Record<string, Record<string, OriginRecord>>
}

/** Records PBS no longer shows go after this long, or past KEEP_PER_PROFILE (oldest first). */
const KEEP_MS = 400 * 86400_000
const KEEP_PER_PROFILE = 5000
/** A record not yet seen by a poll is kept at least this long, whatever the count. */
const UNSEEN_GRACE_MS = 7 * 86400_000
/**
 * Before a poll has bound a record to PBS's creation time, the job's `ctime` must be this close
 * to the submit: enough for the cluster's clock to differ from this computer's, while a server
 * that reuses a sequence number (reinstalled, or wrapped) makes a job with an old id that is
 * hours or days off. Once bound, only the exact `ctime` matches.
 */
export const CTIME_SKEW_MS = 30 * 60_000
/**
 * A profile's time zone can be wrong (discovery fell back to UTC) or change later. PBS times read
 * in the wrong zone are off by the zone difference: a whole number of quarter hours, at most
 * ZONE_OFFSET_MAX_MS. So before binding, a `ctime` that far from the submit also counts when it
 * is within ZONE_RESIDUE_MS of such an offset (the clocks' own skew).
 */
const QUARTER_HOUR_MS = 15 * 60_000
const ZONE_OFFSET_MAX_MS = 14 * 3600_000
const ZONE_RESIDUE_MS = 5 * 60_000

/** `delta` is a time-zone difference (plus at most `residue` of clock skew). */
function zoneShift(delta: number, residue: number): boolean {
  const steps = Math.round(delta / QUARTER_HOUR_MS)
  return Math.abs(steps * QUARTER_HOUR_MS) <= ZONE_OFFSET_MAX_MS && Math.abs(delta - steps * QUARTER_HOUR_MS) <= residue
}

export function loadOrigins(): OriginsFile {
  const f = readJson<OriginsFile>(paths.origins(), { version: 1, jobs: {} })
  return f && typeof f.jobs === 'object' && f.jobs ? f : { version: 1, jobs: {} }
}

/**
 * Drop old records. Kept regardless: those of jobs PBS still shows (`visible`) and those no poll
 * has seen yet (submitted lately). Of the rest, the newest `limit` within KEEP_MS.
 */
function prune(entries: [string, OriginRecord][], visible: Set<string>, now: Millis, limit: number): [string, OriginRecord][] {
  const pinned = (k: string, v: OriginRecord) => visible.has(k) || (v.ctime === undefined && now - v.at < UNSEEN_GRACE_MS)
  const keep = entries.filter(([k, v]) => pinned(k, v))
  const rest = entries
    .filter(([k, v]) => !pinned(k, v) && now - (v.at ?? 0) < KEEP_MS)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, limit)
  return [...keep, ...rest]
}

/** Keep the origin of a job just submitted. `visible`: ids in the profile's latest snapshot. */
export function recordOrigin(profile: string, jobId: string, o: OriginRecord, visible: Iterable<string> = [], now = Date.now(), limit = KEEP_PER_PROFILE): void {
  const f = loadOrigins()
  const id = normalizeJobId(jobId)
  const entries = Object.entries({ ...(f.jobs[profile] ?? {}), [id]: o })
  f.jobs[profile] = Object.fromEntries(prune(entries, new Set([...visible].map(normalizeJobId)), now, limit))
  writeJsonAtomic(paths.origins(), f)
}

export function originsFor(profile: string): Record<string, OriginRecord> {
  return loadOrigins().jobs[profile] ?? {}
}

/** Move a profile's origins to its new name. */
export function renameOrigins(from: string, to: string): void {
  const f = loadOrigins()
  if (!f.jobs[from]) return
  f.jobs[to] = { ...(f.jobs[to] ?? {}), ...f.jobs[from] }
  delete f.jobs[from]
  writeJsonAtomic(paths.origins(), f)
}

/** Forget a removed profile's origins, so a later profile of that name starts with none. */
export function forgetOrigins(profile: string, strict = false): void {
  const f = strict ? readJsonStrict<OriginsFile>(paths.origins(), { version: 1, jobs: {} }) : loadOrigins()
  if (!f || typeof f.jobs !== 'object' || !f.jobs) throw new Error(`${paths.origins()} has no job list`)
  if (!f.jobs[profile]) return
  delete f.jobs[profile]
  writeJsonAtomic(paths.origins(), f)
}

const isBound = (o: OriginRecord, zone?: string) => o.ctime !== undefined && (zone === undefined || o.ctimeZone === undefined || o.ctimeZone === zone)

/**
 * Whether a recorded origin is this job's: same cluster account, and PBS created it when it was
 * submitted. Once bound: exactly the bound creation time, read in the same zone; after the
 * profile's zone changed, the bound time read in the old zone and this one differ by the zones'
 * difference (exactly whole quarter hours), and the record is bound again in the new zone.
 * Before binding: within CTIME_SKEW_MS of the submit, or off by a zone difference (the profile's
 * zone may be wrong).
 */
export function originFits(j: Pick<Job, 'ctime'>, o: OriginRecord, account?: string, zone?: string): boolean {
  if (o.account && account && o.account !== account) return false
  if (!j.ctime) return o.ctime === undefined
  if (isBound(o, zone)) return j.ctime === o.ctime
  if (o.ctime !== undefined) return zoneShift(j.ctime - o.ctime, 0)
  const delta = j.ctime - o.at
  return Math.abs(delta) <= CTIME_SKEW_MS || zoneShift(delta, ZONE_RESIDUE_MS)
}

/**
 * Put each job's recorded origin on it (in place); jobs without one get none. With `poll`,
 * returns the records to bind to the creation time seen now: only for a row PBS gave on a poll
 * that began after the submit (not a copy kept from an earlier poll).
 */
export function attachOrigins(jobs: Job[], origins: Record<string, OriginRecord>, account?: string, poll?: PollInfo): Record<string, OriginRecord> {
  const bound: Record<string, OriginRecord> = {}
  const stale = new Set(poll?.staleServers ?? [])
  for (const j of jobs) {
    const id = normalizeJobId(j.id)
    const rec = origins[id]
    if (rec && originFits(j, rec, account, poll?.zone)) {
      const { account: _a, ctime: _c, ctimeZone: _z, ...o } = rec
      j.orca = o
      if (poll && j.ctime && !isBound(rec, poll.zone) && !stale.has(j.pbsServer) && poll.startedAt >= rec.at) bound[id] = { ...rec, ctime: j.ctime, ctimeZone: poll.zone }
    } else if (j.orcaTag) j.orca = j.orcaTag // sent from another computer: the job says where from
    else delete j.orca
  }
  return bound
}

/**
 * Put the profile's origins on a snapshot's jobs, store the creation times seen for the first
 * time, and drop old records that PBS no longer shows.
 */
export function applyOrigins(profile: string, jobs: Job[], account: string | undefined, poll: PollInfo, now = Date.now()): void {
  const f = loadOrigins()
  const mine = f.jobs[profile] ?? {}
  const bound = attachOrigins(jobs, mine, account, poll)
  if (!Object.keys(bound).length) return
  const entries = Object.entries({ ...mine, ...bound })
  f.jobs[profile] = Object.fromEntries(prune(entries, new Set(jobs.map((j) => normalizeJobId(j.id))), now, KEEP_PER_PROFILE))
  writeJsonAtomic(paths.origins(), f)
}
