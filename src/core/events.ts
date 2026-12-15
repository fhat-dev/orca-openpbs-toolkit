// Job watches and the events derived from consecutive snapshots. Pure functions: the worker
// owns the loop and the delivery (desktop notification, typing into an agent's terminal).
import { randomUUID } from 'node:crypto'
import type { Job, JobEvent, JobEventKind, Watch } from './types.ts'
import { isFinished } from './pbs/parse.ts'
import { describeExit, formatWalltime } from './pbs/units.ts'
import { appendJsonl, paths, readJson, readJsonl, writeJsonAtomic } from './paths.ts'

export interface WatchesFile {
  version: 1
  watches: Watch[]
  /** Per job: flags so an event fires once (walltime warning) and miss counts. */
  marks?: Record<string, { warned?: boolean; missing?: number; quarter?: number }>
}

export function loadWatches(): WatchesFile {
  const f = readJson<WatchesFile>(paths.watches(), { version: 1, watches: [] })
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

export function addWatch(w: Omit<Watch, 'createdAt'> & { createdAt?: number }): Watch {
  const f = loadWatches()
  const existing = f.watches.find((x) => x.profile === w.profile && sameJob(x.jobId, w.jobId) && !x.done)
  const watch: Watch = { ...existing, ...w, jobId: normalizeJobId(w.jobId), createdAt: existing?.createdAt ?? w.createdAt ?? Date.now(), done: false }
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
      }
      continue
    }
    mark.missing = 0
    if (j.id !== w.jobId) w.jobId = j.id // resolve a bare sequence number to the full id
    const prev = w.lastState
    if (isFinished(j.state)) {
      emit('finished')
      w.done = true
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
  // Forget finished watches after a day, so the file does not grow forever.
  const keep = now - 24 * 3600_000
  file.watches = file.watches.filter((w) => !w.done || (w.createdAt > keep))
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

export function readEvents(sinceMs = 0, profile?: string): JobEvent[] {
  return readJsonl<JobEvent>(paths.events()).filter((e) => e.at >= sinceMs && (!profile || e.profile === profile))
}

export { RUNNING, WAITING }
