// Pure helpers for the dashboard (also unit-tested in Node).
import type { Job, PoolSummary, Queue } from '../core/types.ts'
import { ALL_PROJECTS } from '../core/orcakeys.ts'
export { ALL_PROJECTS, NO_PROJECT, inOrcaProject, orcaKey, orcaProjects, projectKey, type ProjectCount } from '../core/orcakeys.ts'

export const FINISHED = new Set(['F', 'X'])
export const isDone = (j: Pick<Job, 'state'>) => FINISHED.has(j.state)

export function bytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return '-'
  const u = ['B', 'K', 'M', 'G', 'T', 'P']
  let v = n
  let i = 0
  while (v >= 1024 && i < u.length - 1) (v /= 1024), i++
  return `${v >= 10 || i === 0 ? Math.round(v) : Number(v.toFixed(1))}${u[i]}`
}

export const kb = (n: number | null | undefined) => (n === null || n === undefined ? '-' : bytes(n * 1024))

export function duration(s: number | null | undefined): string {
  if (s === null || s === undefined) return '-'
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return h ? `${h}h${String(m).padStart(2, '0')}` : `${m}m${String(Math.floor(s % 60)).padStart(2, '0')}`
}

export function ago(ms: number | null | undefined, now = Date.now()): string {
  if (!ms) return '-'
  const s = Math.round((now - ms) / 1000)
  if (s < 0) return `in ${ago(now, ms)}`
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.round(s / 60)}m ago`
  if (s < 172800) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86400)}d ago`
}

export const STATE_LABEL: Record<string, string> = {
  Q: 'queued',
  R: 'running',
  B: 'running',
  E: 'exiting',
  H: 'held',
  W: 'waiting',
  S: 'suspended',
  T: 'moving',
  M: 'moved',
  F: 'finished',
  X: 'finished'
}

export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export function jobTone(j: Pick<Job, 'state' | 'exitStatus'>): Tone {
  if (isDone(j)) return j.exitStatus === 0 ? 'success' : 'danger'
  if (j.state === 'R' || j.state === 'B') return 'accent'
  if (j.state === 'H' || j.state === 'S') return 'warning'
  return 'neutral'
}

/** Fraction of requested walltime used, 0..1, or null. */
export function wallFraction(j: Job): number | null {
  const used = j.used.walltimeS
  const req = j.requested.walltimeS
  return used !== null && used !== undefined && req ? Math.min(1, used / req) : null
}

export function jobTime(j: Job): number {
  return (isDone(j) ? j.obittime : j.state === 'Q' ? j.qtime : j.stime) ?? j.qtime ?? j.ctime ?? 0
}

export function matches(j: Job, q: string): boolean {
  if (!q.trim()) return true
  const s = q.toLowerCase()
  return [j.id, j.name, j.queue, j.project ?? '', j.orca?.project ?? '', j.state, STATE_LABEL[j.state] ?? '', j.nodes.join(' ')].some((x) => x.toLowerCase().includes(s))
}

/** Where the dashboard remembers the project filter: one choice per Orca project it is opened in. */
export const filterStorageKey = (current: string | null) => `dashboard.orcaProject${current ? `:${current}` : ''}`

/** The filter to start with: the remembered choice, else the current project, else every job. */
/**
 * The project a dashboard placeholder says to start on, written when the tab had to open in a
 * workspace other than the focused one: `{"startProject":{"key":..., "name":...}}`. Null for the
 * usual empty placeholder, or anything else.
 */
export function startProjectOf(content: unknown): { key: string; name: string } | null {
  const text = content && typeof content === 'object' && (content as { kind?: unknown }).kind === 'text' ? (content as { text?: unknown }).text : null
  if (typeof text !== 'string' || !text.trim()) return null
  try {
    const sp = (JSON.parse(text) as { startProject?: { key?: unknown; name?: unknown } }).startProject
    return sp && typeof sp.key === 'string' && sp.key && sp.key.length <= 400 && typeof sp.name === 'string' && sp.name.length <= 400 ? { key: sp.key, name: sp.name } : null
  } catch {
    return null
  }
}

export function initialProjectFilter(remembered: unknown, current: string | null): string {
  return typeof remembered === 'string' && remembered ? remembered : (current ?? ALL_PROJECTS)
}

export type SortDir = 1 | -1
export function sortBy<T>(rows: T[], key: (r: T) => string | number | null | undefined, dir: SortDir): T[] {
  return [...rows].sort((a, b) => {
    const x = key(a)
    const y = key(b)
    if (x === y) return 0
    if (x === null || x === undefined) return 1
    if (y === null || y === undefined) return -1
    return (x < y ? -1 : 1) * dir
  })
}

export function poolUse(p: PoolSummary): { gpu: number | null; cpu: number | null } {
  return {
    gpu: p.ngpusUsable ? 1 - p.ngpusFree / p.ngpusUsable : null,
    cpu: p.ncpusUsable ? 1 - p.ncpusFree / p.ncpusUsable : null
  }
}

export function queueLimits(q: Queue): string {
  const range = (a?: number | null, b?: number | null) => (a === null || a === undefined) && (b === null || b === undefined) ? null : `${a ?? 0}–${b ?? '∞'}`
  return [range(q.minNgpus, q.maxNgpus) ? `${range(q.minNgpus, q.maxNgpus)} GPU` : null, range(q.minNcpus, q.maxNcpus) ? `${range(q.minNcpus, q.maxNcpus)} CPU` : null, q.maxMemKb ? `≤${kb(q.maxMemKb)}` : null]
    .filter(Boolean)
    .join(' · ') || '-'
}

/** Decode base64 log chunks across calls without splitting UTF-8 characters. */
export function chunkDecoder(): (b64: string) => string {
  const dec = new TextDecoder('utf-8')
  return (b64) => {
    const bin = atob(b64)
    const bytesArr = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytesArr[i] = bin.charCodeAt(i)
    return dec.decode(bytesArr, { stream: true })
  }
}
