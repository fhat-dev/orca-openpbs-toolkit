// Job watches and the events derived from consecutive snapshots. Pure functions: the worker
// owns the loop and the delivery (desktop notification, typing into an agent's terminal).
import { randomUUID } from 'node:crypto'
import type { Job, JobEvent, JobEventKind, Watch } from './types.ts'
import { isFinished } from './pbs/parse.ts'
import { describeExit, formatWalltime } from './pbs/units.ts'
import { existsSync, readFileSync } from 'node:fs'
import { appendJsonl, paths, readJson, readJsonStrict, readJsonl, writeJsonAtomic, writeTextAtomic } from './paths.ts'

export interface WatchesFile {
  version: 1
  watches: Watch[]
  /** Per job: flags so an event fires once (walltime warning) and miss counts. */
  marks?: Record<string, { warned?: boolean; missing?: number; quarter?: number }>
}

/** `strict`: an unreadable file throws instead of reading as empty (for cleanups that must not miss entries). */
export function loadWatches(strict = false): WatchesFile {
  const f = (strict ? readJsonStrict : readJson)<WatchesFile>(paths.watches(), { version: 1, watches: [] })
  if (!Array.isArray(f.watches)) f.watches = []
  return f
}

export function saveWatches(f: WatchesFile): void {
  writeJsonAtomic(paths.watches(), f)
}

/** Same job id with or without the `@server` suffix and with `[]` for arrays. */
export function normalizeJobId(id: string): string {
  return id.trim().split('@')[0]!
}

export function sameJob(a: string, b: string): boolean {
  const na = normalizeJobId(a)
  const nb = normalizeJobId(b)
  if (na === nb) return true
  // Accept a bare sequence number ('123456') for '123456.pbs101'.
  const seq = (s: string) => s.split('.')[0]!
  return (!na.includes('.') || !nb.includes('.')) && seq(na) === seq(nb)
}

/**
 * A job by id. A subjob id (`123[4].pbs101`, or `123[4]`) is looked up inside its array and
 * returned as a job of its own, with the parent's queue and request and the subjob's state.
 */
export function findJob(jobs: Job[], id: string): Job | undefined {
  const top = jobs.find((j) => sameJob(j.id, id))
  if (top) return top
  const m = /^(\d+)\[(\d+)\](?:\.([^@]+))?/.exec(normalizeJobId(id))
  if (!m) return undefined
  const parent = jobs.find((j) => j.isArray && j.id.startsWith(`${m[1]}[]`) && (!m[3] || j.id.endsWith(`.${m[3]}`)))
  const sj = parent?.subjobs.find((x) => x.index === Number(m[2]))
  if (!parent || !sj) return undefined
  return {
    ...parent,
    id: sj.id,
    name: `${parent.name}[${sj.index}]`,
    state: sj.state,
    nodes: sj.nodes,
    stime: sj.stime ?? null,
    obittime: sj.obittime ?? null,
    exitStatus: sj.exitStatus ?? null,
    comment: sj.comment ?? null,
    used: {},
    isArray: false,
    array: null,
    subjobs: []
  }
}

/** A watch's "who asked and how to reach them" fields, replaced together on re-registration. */
const OWNER_FIELDS = ['route', 'terminalId', 'sessionId'] as const

export function addWatch(w: Omit<Watch, 'createdAt'> & { createdAt?: number }): Watch {
  const f = loadWatches()
  const existing = f.watches.find((x) => x.profile === w.profile && sameJob(x.jobId, w.jobId) && !x.done)
  // Who to reach is the new caller's, whole: none of the previous watcher's routing survives.
  const kept: Partial<Watch> = { ...existing }
  // (paneKey, agentSessionId, jobCreated: fields older workers recorded.)
  for (const k of [...OWNER_FIELDS, 'paneKey', 'agentSessionId', 'jobCreated']) delete (kept as Record<string, unknown>)[k]
  // Re-watching by the bare number keeps the full id an earlier poll resolved (and its marks).
  const jobId = existing && existing.jobId.length > normalizeJobId(w.jobId).length ? existing.jobId : normalizeJobId(w.jobId)
  const watch: Watch = { ...kept, ...w, jobId, createdAt: existing?.createdAt ?? w.createdAt ?? Date.now(), done: false }
  f.watches = f.watches.filter((x) => x !== existing)
  f.watches.push(watch)
  saveWatches(f)
  return watch
}

export function removeWatch(profile: string, jobId: string): boolean {
  const f = loadWatches()
  const before = f.watches.length
  f.watches = f.watches.filter((x) => !(x.profile === profile && sameJob(x.jobId, jobId)))
  saveWatches(f)
  return f.watches.length !== before
}

function runtime(j: Job): string {
  if (j.used.walltimeS) return formatWalltime(j.used.walltimeS)
  if (j.stime && j.obittime) return formatWalltime((j.obittime - j.stime) / 1000)
  return '?'
}

function label(j: Job): string {
  return j.name ? `${j.id} (${j.name})` : j.id
}

export function eventText(kind: JobEventKind, j: Job | undefined, profile: string, jobId: string): string {
  const head = `[opbs] ${j ? label(j) : jobId} on ${profile}`
  const next = `Details: opbs job ${jobId} --profile ${profile}; output: opbs log ${jobId} --profile ${profile}`
  if (!j) return `${head}: no longer in PBS history, final state unknown. ${next}`
  switch (kind) {
    case 'started':
      return `${head} started in ${j.queue}${j.nodes.length ? ` on ${j.nodes.slice(0, 3).join(',')}${j.nodes.length > 3 ? '…' : ''}` : ''}, walltime ${formatWalltime(j.requested.walltimeS)}.`
    case 'finished': {
      const arr = j.isArray && j.subjobs.length ? ` Subjobs: ${summarizeSubjobs(j)}.` : ''
      const comment = j.comment ? ` PBS comment: "${j.comment.slice(0, 160)}".` : ''
      return `${head} finished: ${describeExit(j.exitStatus)} after ${runtime(j)} in ${j.queue}.${arr}${comment}${lateNote(j.obittime)} ${next}`
    }
    case 'held':
      return `${head} is held${j.comment ? `: "${j.comment.slice(0, 160)}"` : ''}. ${next}`
    case 'walltime-warning':
      return `${head} has used ${formatWalltime(j.used.walltimeS)} of ${formatWalltime(j.requested.walltimeS)} walltime; it will be killed (exit 143) at the limit.`
    case 'array-progress':
      return `${head}: ${summarizeSubjobs(j)}.`
    case 'vanished':
      return `${head}: no longer in PBS history, final state unknown. ${next}`
  }
}

/** A PBS-supplied identifier (job id, queue, profile) as a plain token, or `?`. */
function token(s: string | null | undefined): string {
  const t = String(s ?? '').trim()
  return /^[A-Za-z0-9._@\[\]-]{1,128}$/.test(t) ? t : '?'
}

/**
 * The line sent to an agent (typed into its terminal or posted to its chat). Unlike
 * `eventText`, which notifications show, it carries only validated identifiers and fixed
 * status words: no job name, PBS comment or node list, which come from the cluster and could
 * read as instructions. The agent reads those with `opbs job`.
 */
export function agentEventText(e: Pick<JobEvent, 'kind' | 'jobId' | 'profile' | 'exitStatus' | 'job'>): string {
  const id = token(e.jobId)
  const profile = token(e.profile)
  const j = e.job
  const head = `[opbs] ${id} on ${profile}`
  const next = `Details: opbs job ${id} --profile ${profile}; output: opbs log ${id} --profile ${profile}`
  const queue = j?.queue ? ` in ${token(j.queue)}` : ''
  const subjobs = agentSubjobs
  switch (e.kind) {
    case 'started':
      return `${head} started${queue}${j ? `, walltime ${formatWalltime(j.requested.walltimeS)}` : ''}.`
    case 'finished': {
      const arr = j?.isArray && j.subjobs.length ? ` Subjobs: ${subjobs(j)}.` : ''
      return `${head} finished: ${describeExit(e.exitStatus)}${j ? ` after ${runtime(j)}` : ''}${queue}.${arr}${lateNote(j?.obittime)} ${next}`
    }
    case 'held':
      return `${head} is held (the reason is in opbs job). ${next}`
    case 'walltime-warning':
      return j ? `${head} has used ${formatWalltime(j.used.walltimeS)} of ${formatWalltime(j.requested.walltimeS)} walltime; it will be killed (exit 143) at the limit.` : `${head} is near its walltime limit.`
    case 'array-progress':
      return j ? `${head}: ${subjobs(j)}.` : `${head}: array progress. ${next}`
    case 'vanished':
      return `${head}: no longer in PBS history, final state unknown. ${next}`
  }
}

/** PBS job states; any other state text is shown as `?`. */
const PBS_STATES = new Set(['B', 'E', 'F', 'H', 'M', 'Q', 'R', 'S', 'T', 'U', 'W', 'X'])

/** `summarizeSubjobs` for agents: counts and PBS state letters only, nothing else from PBS. */
function agentSubjobs(j: Job): string {
  const by = new Map<string, number>()
  let failed = 0
  for (const s of j.subjobs) {
    const st = PBS_STATES.has(s.state) ? s.state : '?'
    by.set(st, (by.get(st) ?? 0) + 1)
    if (isFinished(s.state) && typeof s.exitStatus === 'number' && s.exitStatus !== 0) failed++
  }
  const parts = [...by.entries()].map(([k, v]) => `${v} ${k}`)
  return `${j.subjobs.length} total (${parts.join(', ')})${failed ? `, ${failed} failed` : ''}`
}

const LATE_RECOVERY = '(noticed late: this computer was asleep, offline or Orca was closed for longer than PBS keeps history)'

/** What a vanished job's live log showed, as typed fields. */
export type Recovered =
  | { kind: 'array'; ok: number; failed: number; /** The failed subjobs whose index is known. */ failures: { index: number; exit: number }[]; unknown: number }
  | { kind: 'finished'; exitStatus: number; at: string }
  | { kind: 'no-exit-line' }

/**
 * The text for a vanished job recovered from its live log. `forAgent` keeps it to validated
 * identifiers, numbers and a plain timestamp, like `agentEventText`.
 */
export function recoveredText(jobId: string, profile: string, r: Recovered, forAgent: boolean): string {
  const id = forAgent ? token(jobId) : jobId
  const prof = forAgent ? token(profile) : profile
  const next = `Output: opbs log ${id} --profile ${prof}`
  switch (r.kind) {
    case 'array': {
      const list = r.failures.slice(0, 20).map((f) => `${f.index}:${f.exit}`).join(' ')
      return `[opbs] array ${id} on ${prof} ended, read from its subjobs' live logs because PBS no longer has the record: ${r.ok} ok, ${r.failed} failed${list ? ` (index:exit ${list})` : ''}${r.unknown ? `, ${r.unknown} without an exit line` : ''} ${LATE_RECOVERY}. ${next}`
    }
    case 'finished': {
      const at = forAgent && !/^[0-9TZ:.+\- ]{1,40}$/.test(r.at) ? 'an unknown time' : r.at
      return `[opbs] ${id} on ${prof} finished at ${at} (cluster time): ${describeExit(r.exitStatus)}, read from its live log because PBS no longer has the record ${LATE_RECOVERY}. ${next}`
    }
    case 'no-exit-line':
      return `[opbs] ${id} on ${prof}: no longer in PBS history and its log has no exit line for its last run (killed hard, or the script replaced the toolkit's EXIT trap). ${next}`
  }
}

/** Said when an event is noticed long after it happened (computer asleep, offline, Orca closed). */
export function lateNote(at: number | null | undefined, now = Date.now()): string {
  if (!at || now - at < 15 * 60_000) return ''
  const m = Math.round((now - at) / 60_000)
  return ` (It ended ${m < 120 ? `${m} min` : `${Math.round(m / 60)} h`} ago; noticed late because this computer was asleep, offline or Orca was closed.)`
}

/**
 * The exit status the tee preamble recorded for this job's latest run: the last
 * `[opbs] job <id> exited with status N` that follows the last `[opbs] job <id> started`
 * line. Lines for other job ids (output that merely looks like ours) and earlier runs are ignored.
 */
export function exitFromLiveLog(text: string, jobId: string): { status: number; at: string } | null {
  const id = jobId.split('@')[0]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const lines = text.split('\n')
  let lastStart = -1
  lines.forEach((l, i) => {
    if (new RegExp(`^\\[opbs\\] job ${id} (started|on) `).test(l)) lastStart = i
  })
  let found: { status: number; at: string } | null = null
  for (let i = lastStart + 1; i < lines.length; i++) {
    const m = new RegExp(`^\\[opbs\\] job ${id} exited with status (-?\\d+) at (.+)$`).exec(lines[i]!)
    if (m) found = { status: Number(m[1]), at: m[2]!.trim() }
  }
  return lastStart >= 0 ? found : null
}

export function summarizeSubjobs(j: Job): string {
  const by = new Map<string, number>()
  let failed = 0
  for (const s of j.subjobs) {
    by.set(s.state, (by.get(s.state) ?? 0) + 1)
    if (isFinished(s.state) && s.exitStatus !== null && s.exitStatus !== undefined && s.exitStatus !== 0) failed++
  }
  const parts = [...by.entries()].map(([k, v]) => `${v} ${k}`)
  return `${j.subjobs.length} total (${parts.join(', ')})${failed ? `, ${failed} failed` : ''}`
}

const RUNNING = new Set(['R', 'B', 'E'])
const WAITING = new Set(['Q', 'W', 'H', 'T', 'S'])

/**
 * Compare the jobs a watch saw last time with the new snapshot and produce events.
 * Mutates `file` (lastState, done, marks); the caller saves it.
 */
export function detectEvents(
  file: WatchesFile,
  profile: string,
  jobs: Job[],
  now = Date.now(),
  /** complete: every PBS server answered this poll, so a job's absence means something. */
  opts: { walltimeWarnFraction?: number; complete?: boolean } = {}
): JobEvent[] {
  const out: JobEvent[] = []
  const marks = (file.marks ??= {})
  const warnAt = opts.walltimeWarnFraction ?? 0.9
  for (const w of file.watches) {
    if (w.profile !== profile || w.done) continue
    const j = findJob(jobs, w.jobId)
    // Marks are kept under the full job id. A bare id resolving to the full one brings its
    // counters along (merged with any the full id already has), so flags are never lost.
    if (j && j.id !== w.jobId) {
      const bare = `${profile}/${w.jobId}`
      const full = `${profile}/${j.id}`
      if (marks[bare]) marks[full] = { ...marks[bare], ...marks[full] }
      delete marks[bare]
      w.jobId = j.id // resolve a bare sequence number to the full id
    }
    const key = `${profile}/${w.jobId}`
    const mark = (marks[key] ??= {})
    const emit = (kind: JobEventKind) => {
      // `vanished` always goes out: the service may recover it into `finished` and filters after.
      if (w.on && !w.on.includes(kind) && kind !== 'vanished') return
      out.push({
        id: randomUUID(),
        at: now,
        profile,
        jobId: j?.id ?? w.jobId,
        kind,
        state: j?.state ?? '?',
        queue: j?.queue,
        exitStatus: j?.exitStatus,
        comment: j?.comment,
        text: eventText(kind, j, profile, j?.id ?? w.jobId),
        watchCreatedAt: w.createdAt,
        job: j
      })
    }
    if (!j) {
      // A watch made seconds after qsub may not be visible yet; give it a few polls. A poll in
      // which some server did not answer proves nothing and does not count.
      if (opts.complete === false) continue
      mark.missing = (mark.missing ?? 0) + 1
      if (mark.missing >= 3 && now - w.createdAt > 10 * 60_000) {
        emit('vanished')
        w.done = true
        w.doneAt = now
      }
      continue
    }
    mark.missing = 0
    const prev = w.lastState
    if (isFinished(j.state)) {
      emit('finished')
      w.done = true
      w.doneAt = now
    } else if (RUNNING.has(j.state) && (prev === undefined ? (j.stime ?? 0) >= w.createdAt - 60_000 : !RUNNING.has(prev))) {
      emit('started')
    } else if (j.state === 'H' && prev !== 'H') {
      emit('held')
    }
    if (RUNNING.has(j.state) && !mark.warned && j.requested.walltimeS && j.used.walltimeS && j.used.walltimeS >= warnAt * j.requested.walltimeS) {
      mark.warned = true
      emit('walltime-warning')
    }
    // Arrays: a progress event at each quarter of subjobs finished (25/50/75 %).
    if (j.isArray && j.subjobs.length && !isFinished(j.state)) {
      const doneCount = j.subjobs.filter((x) => isFinished(x.state)).length
      const quarter = Math.floor((doneCount * 4) / j.subjobs.length)
      if (quarter > (mark.quarter ?? 0) && quarter < 4) {
        mark.quarter = quarter
        emit('array-progress')
      }
    }
    w.lastState = j.state
  }
  // Forget finished watches a day after they finished (not after they were made: a watch that
  // just finished must still be there when its event is routed), so the file does not grow
  // forever. Marks go with their watches.
  const keep = now - 24 * 3600_000
  file.watches = file.watches.filter((w) => !w.done || (w.doneAt ?? w.createdAt) > keep)
  const live = new Set(file.watches.map((w) => `${w.profile}/${w.jobId}`))
  for (const k of Object.keys(marks)) if (k.startsWith(`${profile}/`) && !live.has(k)) delete marks[k]
  return out
}

/** Events for jobs nobody watches: only finishes, for desktop notifications. */
export function detectUnwatchedFinishes(profile: string, prevJobs: Job[] | undefined, jobs: Job[], watched: WatchesFile, now = Date.now()): JobEvent[] {
  if (!prevJobs) return []
  const out: JobEvent[] = []
  for (const j of jobs) {
    if (!isFinished(j.state)) continue
    const before = findJob(prevJobs, j.id)
    if (!before || isFinished(before.state)) continue
    if (watched.watches.some((w) => w.profile === profile && sameJob(w.jobId, j.id))) continue
    out.push({ id: randomUUID(), at: now, profile, jobId: j.id, kind: 'finished', state: j.state, queue: j.queue, exitStatus: j.exitStatus, comment: j.comment, text: eventText('finished', j, profile, j.id) })
  }
  return out
}

export function recordEvents(events: JobEvent[]): void {
  for (const e of events) {
    const { job: _job, ...slim } = e
    appendJsonl(paths.events(), slim)
  }
}

/**
 * Rewrite the event log's lines for one profile: `to` renames them, null drops them (a removed
 * profile, so a later profile of that name, maybe another account, never reports them, e.g. to
 * `opbs wait`). Lines that do not parse are kept as they are.
 */
function rewriteEvents(profile: string, to: string | null): void {
  const file = paths.events()
  if (!existsSync(file)) return
  const lines = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim())
  let changed = false
  const out: string[] = []
  for (const l of lines) {
    let e: { profile?: string } | null = null
    try {
      e = JSON.parse(l) as { profile?: string }
    } catch {
      /* kept as it is */
    }
    if (!e || e.profile !== profile) out.push(l)
    else if (to !== null) out.push(JSON.stringify(renamedEvent(e, profile, to)))
    changed ||= e?.profile === profile
  }
  if (changed) writeTextAtomic(file, out.length ? out.join('\n') + '\n' : '')
}

/**
 * Generated text under a profile's new name: the leading "[opbs] [array ]<job>[ (name)] on NAME"
 * and the command hints the toolkit always ends an event with. Nothing else is touched, so a PBS
 * comment that happens to mention the name stays as PBS wrote it.
 */
export function renamedText(t: string, from: string, to: string): string {
  // The job name may hold any text: the heading's NAME is the first one followed by the words
  // the toolkit always puts after it.
  const head = new RegExp(`^(\\[opbs\\] (?:array )?\\S+(?: \\(.*?\\))? on )${from}(?=:| started| finished| is held| is near| has used| ended)`)
  const details = new RegExp(`( Details: opbs job \\S+ --profile )${from}(; output: opbs log \\S+ --profile )${from}$`)
  const output = new RegExp(`( Output: opbs log \\S+ --profile )${from}$`)
  return t.replace(head, `$1${to}`).replace(details, `$1${to}$2${to}`).replace(output, `$1${to}`)
}

function renamedEvent(e: { profile?: string; text?: unknown; agentText?: unknown }, from: string, to: string): object {
  const fix = (t: unknown) => (typeof t === 'string' ? renamedText(t, from, to) : t)
  return { ...e, profile: to, ...(e.text !== undefined ? { text: fix(e.text) } : {}), ...(e.agentText !== undefined ? { agentText: fix(e.agentText) } : {}) }
}

export function forgetEvents(profile: string): void {
  rewriteEvents(profile, null)
}

export function renameEvents(from: string, to: string): void {
  rewriteEvents(from, to)
}

export function readEvents(sinceMs = 0, profile?: string): JobEvent[] {
  return readJsonl<JobEvent>(paths.events()).filter((e) => e.at >= sinceMs && (!profile || e.profile === profile))
}

export { RUNNING, WAITING }
