// The latest snapshot per profile (read by the CLI, MCP server and panels) and the optional
// history the user opts into. Plain files: no native database inside Orca's worker.
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { Job, Snapshot } from './types.ts'
import { appendJsonl, ensureDir, paths, readJson, readJsonl, writeJsonAtomic } from './paths.ts'
import { isFinished } from './pbs/parse.ts'
import { ALL_PROJECTS, inOrcaProject, summarizeProjects, type ProjectSummary } from './orcakeys.ts'

export type HistoryMode = 'off' | 'jobs' | 'summary'

export function readLatest(profile: string): Snapshot | null {
  return readJson<Snapshot | null>(paths.latest(profile), null)
}

export function writeLatest(s: Snapshot): void {
  writeJsonAtomic(paths.latest(s.profile), s)
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)

export interface SummaryRow {
  at: number
  pools: { server: string; pool: string; nodes: number; free: number; busy: number; down: number; ngpusFree: number; ngpusUsable: number; ncpusFree: number; ncpusUsable: number }[]
  queues: { server: string; name: string; queued: number; running: number }[]
  mine: { running: number; queued: number; held: number }
}

export function summarize(s: Snapshot): SummaryRow {
  return {
    at: s.collectedAt,
    pools: s.info.pools.map((p) => ({
      server: p.pbsServer,
      pool: p.pool,
      nodes: p.nodesTotal,
      free: p.free,
      busy: p.busy + p.exclusive,
      down: p.down + p.offline,
      ngpusFree: p.ngpusFree,
      ngpusUsable: p.ngpusUsable,
      ncpusFree: p.ncpusFree,
      ncpusUsable: p.ncpusUsable
    })),
    queues: s.info.queues.filter((q) => q.type.toLowerCase().startsWith('exec')).map((q) => ({ server: q.pbsServer, name: q.name, queued: q.counts.queued, running: q.counts.running })),
    mine: {
      running: s.jobs.filter((j) => j.state === 'R' || j.state === 'B').length,
      queued: s.jobs.filter((j) => j.state === 'Q').length,
      held: s.jobs.filter((j) => j.state === 'H').length
    }
  }
}

interface Recorded {
  ids: string[]
}

/** Slim record of a finished job: enough for wait-time and failure statistics. */
export function jobRecord(j: Job) {
  return {
    id: j.id,
    name: j.name,
    queue: j.queue,
    project: j.project,
    orcaProject: j.orca?.project ?? null,
    exitStatus: j.exitStatus,
    ngpus: j.requested.ngpus,
    ncpus: j.requested.ncpus,
    memKb: j.requested.memKb,
    walltimeReqS: j.requested.walltimeS,
    walltimeUsedS: j.used.walltimeS,
    qtime: j.qtime,
    stime: j.stime,
    obittime: j.obittime,
    waitS: j.qtime && j.stime ? Math.round((j.stime - j.qtime) / 1000) : null,
    isArray: j.isArray,
    comment: j.comment
  }
}

/** Append what this snapshot adds to the history the user asked for. */
export function recordHistory(s: Snapshot, mode: HistoryMode, clusterCollected: boolean): void {
  if (mode === 'off') return
  const dir = paths.historyDir(s.profile)
  ensureDir(dir)
  // Finished jobs, each once (the PBS history window shows a job on many polls).
  const recFile = join(dir, 'recorded.json')
  const rec = readJson<Recorded>(recFile, { ids: [] })
  const seen = new Set(rec.ids)
  let changed = false
  for (const j of s.jobs) {
    if (!isFinished(j.state) || seen.has(j.id)) continue
    appendJsonl(join(dir, `jobs-${day(j.obittime ?? s.collectedAt).slice(0, 7)}.jsonl`), jobRecord(j))
    seen.add(j.id)
    changed = true
  }
  if (changed) writeJsonAtomic(recFile, { ids: [...seen].slice(-5000) })
  if (mode === 'summary' && clusterCollected) appendJsonl(join(dir, `summary-${day(s.collectedAt)}.jsonl`), summarize(s))
}

export function readSummary(profile: string, sinceMs: number): SummaryRow[] {
  const dir = paths.historyDir(profile)
  if (!existsSync(dir)) return []
  const first = day(sinceMs)
  return readdirSync(dir)
    .filter((f) => f.startsWith('summary-') && f.slice(8, 18) >= first)
    .sort()
    .flatMap((f) => readJsonl<SummaryRow>(join(dir, f)))
    .filter((r) => r.at >= sinceMs)
}

export function readJobHistory(profile: string): ReturnType<typeof jobRecord>[] {
  const dir = paths.historyDir(profile)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => f.startsWith('jobs-'))
    .sort()
    .flatMap((f) => readJsonl<ReturnType<typeof jobRecord>>(join(dir, f)))
}

/** Delete history files older than `days` (0 keeps everything). */
export function pruneHistory(profile: string, days: number, now = Date.now()): number {
  if (!days || days <= 0) return 0
  const dir = paths.historyDir(profile)
  if (!existsSync(dir)) return 0
  const cutoff = day(now - days * 86400_000)
  let n = 0
  for (const f of readdirSync(dir)) {
    const m = /^summary-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f) ?? /^jobs-(\d{4}-\d{2})\.jsonl$/.exec(f)
    if (!m) continue
    // Monthly job files go when their whole month is past the cutoff.
    const stamp = m[1]!.length === 7 ? `${m[1]}-31` : m[1]!
    if (stamp < cutoff) {
      rmSync(join(dir, f), { force: true })
      n++
    }
  }
  return n
}

/**
 * The snapshot sized for one reply over Orca's frame bridge (which refuses replies above 1 MiB):
 * whole when it fits, else with the oldest finished jobs and then long array subjob lists
 * dropped until it does. A note in `errors` says what was left out.
 */
export function fitSnapshot(s: Snapshot | null, limitBytes: number): Snapshot | null {
  if (!s) return null
  const size = (x: unknown) => Buffer.byteLength(JSON.stringify(x))
  let out: Snapshot = JSON.parse(JSON.stringify(s))
  if (size(out) <= limitBytes) return out
  const active = out.jobs.filter((j) => !isFinished(j.state))
  let done = out.jobs.filter((j) => isFinished(j.state))
  for (const keep of [200, 50, 10, 0]) {
    done = done.slice(0, keep)
    out = { ...out, jobs: [...active, ...done], errors: [...s.errors, `showing the ${keep} most recent finished jobs: the full snapshot is too large to send at once`] }
    if (size(out) <= limitBytes) return out
  }
  out = { ...out, jobs: out.jobs.map((j) => (j.subjobs.length > 50 ? { ...j, subjobs: j.subjobs.slice(0, 50) } : j)) }
  if (size(out) <= limitBytes) return out
  // Still too large (thousands of live jobs): as many as fit, in the snapshot's order. The
  // largest count that fits, by binary search (size grows with the count).
  const all = out.jobs
  const cutAt = (n: number) => ({ ...out, jobs: all.slice(0, n), errors: [...s.errors, `showing ${n} of ${s.jobs.length} jobs: the snapshot is too large to send at once`] })
  let lo = 0
  let hi = all.length - 1
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (size(cutAt(mid)) <= limitBytes) lo = mid
    else hi = mid - 1
  }
  if (lo > 0) return cutAt(lo)
  // Even without jobs the cluster part is too large: drop the rule attributes (only facts use
  // them), then keep halving the longest lists, so the reply always fits.
  out = { ...out, jobs: [], info: { ...out.info, rules: undefined }, errors: [...s.errors, 'no jobs shown: the snapshot is too large to send at once'] }
  for (let i = 0; i < 64 && size(out) > limitBytes; i++) {
    const info = out.info
    const lists = (['reservations', 'queues', 'pools', 'servers'] as const).filter((k) => info[k].length)
    if (!lists.length) break
    const k = lists.reduce((a, b) => (Buffer.byteLength(JSON.stringify(info[a])) >= Buffer.byteLength(JSON.stringify(info[b])) ? a : b))
    out = { ...out, info: { ...info, [k]: info[k].slice(0, Math.floor(info[k].length / 2)) }, errors: [...s.errors, 'no jobs and only part of the cluster shown: the snapshot is too large to send at once'] }
  }
  return size(out) <= limitBytes ? out : { ...out, info: { servers: [], pools: [], queues: [], reservations: [] }, errors: ['the snapshot is too large to send at once'] }
}

/**
 * One Orca project's jobs from a snapshot (every job for ALL_PROJECTS), sized for the bridge
 * after filtering, so other projects' jobs never crowd it out; `orcaSummary` counts the whole one.
 */
export function projectSnapshot(s: Snapshot | null, orcaProject: string | undefined, limitBytes: number, keep: readonly string[] = []): (Snapshot & { orcaSummary: ProjectSummary }) | null {
  if (!s) return null
  const key = orcaProject ?? ALL_PROJECTS
  const full = summarizeProjects(s.jobs)
  // The whole reply must fit: the summary's share first (the most-used projects when there are
  // very many), then the jobs in what is left. The chosen project and `keep` (the dashboard's
  // own) are always listed, with their counts, however small.
  const wanted = new Set([key, ...keep])
  const pinned = full.projects.filter((p) => wanted.has(p.key))
  const others = full.projects.filter((p) => !wanted.has(p.key)).sort((a, b) => b.count - a.count).slice(0, Math.max(0, MAX_SUMMARY_PROJECTS - pinned.length))
  const orcaSummary = { ...full, projects: [...pinned, ...others].sort((a, b) => a.name.localeCompare(b.name)) }
  const room = limitBytes - Buffer.byteLength(JSON.stringify({ orcaSummary })) - 64
  return { ...fitSnapshot({ ...s, jobs: s.jobs.filter((j) => inOrcaProject(j, key)) }, room)!, orcaSummary }
}

/** Projects listed in the dashboard's dropdown at most (each a few dozen bytes). */
const MAX_SUMMARY_PROJECTS = 500
