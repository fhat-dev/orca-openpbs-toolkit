// Wording for facts, shared by the worker, the CLI and the panel (no Node imports here).
import type { LimitEntry } from './types.ts'
import { formatWalltime } from './pbs/units.ts'

export const RES_NAME: Record<string, string> = { ngpus: 'GPUs', ncpus: 'CPUs', mem: 'memory', nodect: 'nodes', walltime: 'walltime', mpiprocs: 'MPI ranks' }
export const resName = (r: string) => RES_NAME[r] ?? r

export function limitLabel(e: LimitEntry): string {
  const [base0, res] = e.attr.split('.', 2) as [string, string | undefined]
  const soft = base0.endsWith('_soft') ? ' (soft)' : ''
  const base = base0.replace(/_soft$/, '')
  const what =
    base === 'max_run' ? 'running jobs'
    : base === 'max_queued' ? 'queued jobs'
    : base === 'max_run_res' ? `${resName(res ?? '?')} in running jobs`
    : base === 'max_queued_res' ? `${resName(res ?? '?')} in queued jobs`
    : e.attr
  const who = { user: 'per user', group: 'per group', project: 'per project', all: 'all users together', me: 'for you', 'my-project': `for project ${e.who ?? '?'}` }[e.scope]
  return `${what} ${who}${soft}`
}

export function fmtKb(kb: number | null | undefined): string {
  if (kb === null || kb === undefined) return '-'
  const gb = kb / 1024 / 1024
  if (gb >= 1) return `${gb >= 100 ? Math.round(gb) : Math.round(gb * 10) / 10} GB`
  return `${Math.round(kb / 1024)} MB`
}

export function fmtTime(ms: number | null | undefined, zone = 'UTC'): string {
  if (!ms) return '?'
  try {
    return new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(ms)
  } catch {
    return new Date(ms).toISOString().slice(0, 16).replace('T', ' ')
  }
}

export const yn = (b: boolean | null | undefined) => (b ? 'yes' : 'no')

/** Seconds as PBS writes walltime: HH:MM:SS. */
export const wall = (s: number) => formatWalltime(s).replace(/^(\d):/, '0$1:')

export const range = (min?: string, max?: string) => (min && max ? (min === max ? min : `${min}–${max}`) : min ? `≥ ${min}` : max ? (Number(max) === 0 ? '0' : `≤ ${max}`) : '-')

/** The per-user value of a limit: an entry for this account beats the generic one. */
export function perUser(q: { limits: LimitEntry[] }, attr: string): number | null {
  return q.limits.find((l) => l.attr === attr && l.scope === 'me')?.value ?? q.limits.find((l) => l.attr === attr && l.scope === 'user')?.value ?? null
}

