// Parsers for the value formats PBS Pro / OpenPBS print.
import type { Resources, StateCount } from '../types.ts'

const MEM_UNITS: Record<string, number> = { b: 1 / 1024, kb: 1, mb: 1024, gb: 1024 ** 2, tb: 1024 ** 3, pb: 1024 ** 4 }
const MEM_RE = /^\s*([0-9]+(?:\.[0-9]+)?)\s*([kmgtp]?[bw])?\s*$/i

/** 'HH:MM:SS' (hours may exceed 24), 'MM:SS' or bare seconds -> seconds. */
export function parseWalltime(value: unknown): number | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') return Math.trunc(value)
  const s = String(value).trim()
  if (!s) return null
  if (/^\d+$/.test(s)) return Number(s)
  const parts = s.split(':')
  if (!parts.every((p) => /^\d+$/.test(p))) return null
  const n = parts.map(Number)
  if (n.length === 3) return n[0]! * 3600 + n[1]! * 60 + n[2]!
  if (n.length === 2) return n[0]! * 60 + n[1]!
  return null
}

export function formatWalltime(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return '-'
  const s = Math.max(0, Math.round(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
}

/** '64gb', '1990524kb', '440GB' -> kilobytes (PBS kb = 1024 bytes). */
export function parseMemKb(value: unknown): number | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') return Math.trunc(value)
  const m = MEM_RE.exec(String(value))
  if (!m) return null
  let num = Number(m[1])
  let unit = (m[2] ?? 'kb').toLowerCase()
  if (unit.endsWith('w')) {
    unit = unit.slice(0, -1) + 'b'
    num *= 8
  }
  const mult = MEM_UNITS[unit]
  return mult === undefined ? null : Math.round(num * mult)
}

export function parseIntOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  if (Number.isFinite(n)) return Math.trunc(n)
  const m = /^-?\d+/.exec(String(value))
  return m ? Number(m[0]) : null
}

export function numPrefix(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const m = /^-?[0-9]+(?:\.[0-9]+)?/.exec(String(value))
  return m ? Number(m[0]) : null
}

export function parseBool(value: unknown): boolean {
  return ['true', '1', 'yes'].includes(String(value).trim().toLowerCase())
}

const MONTHS: Record<string, number> = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 }

/** Offset of `zone` from UTC at the given instant, in minutes. */
function zoneOffsetMinutes(zone: string, utcMillis: number): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric'
    }).formatToParts(new Date(utcMillis))
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value)
    const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'))
    return Math.round((asUtc - utcMillis) / 60000)
  } catch {
    return 0
  }
}

/** Wall-clock fields in `zone` -> epoch ms. */
export function zonedToEpoch(zone: string, y: number, mo: number, d: number, h: number, mi: number, s: number): number {
  const guess = Date.UTC(y, mo, d, h, mi, s)
  const off1 = zoneOffsetMinutes(zone, guess)
  const first = guess - off1 * 60000
  const off2 = zoneOffsetMinutes(zone, first)
  return off1 === off2 ? first : guess - off2 * 60000
}

/** 'Tue Oct 13 01:01:54 2026' (ctime style, cluster local time) or epoch seconds -> epoch ms. */
export function parsePbsDate(value: unknown, zone = 'UTC'): number | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') return value * 1000
  const s = String(value).trim().replace(/\s+/g, ' ')
  if (!s) return null
  if (/^\d+$/.test(s)) return Number(s) * 1000
  let m = /^\w{3} (\w{3}) (\d{1,2}) (\d{1,2}):(\d{2})(?::(\d{2}))? (\d{4})$/.exec(s)
  if (m && MONTHS[m[1]!] !== undefined) {
    return zonedToEpoch(zone, Number(m[6]), MONTHS[m[1]!]!, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5] ?? 0))
  }
  m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(s)
  if (m) return zonedToEpoch(zone, Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]))
  return null
}

export function emptyStateCount(): StateCount {
  return { transit: 0, queued: 0, held: 0, waiting: 0, running: 0, exiting: 0, begun: 0 }
}

/** 'Transit:0 Queued:5 Held:0 Waiting:0 Running:6 Exiting:0 Begun:0' -> StateCount. */
export function parseStateCount(value: unknown): StateCount {
  const out = emptyStateCount()
  if (!value) return out
  for (const m of String(value).matchAll(/([A-Za-z]+):(\d+)/g)) {
    const k = m[1]!.toLowerCase() as keyof StateCount
    if (k in out) out[k] = Number(m[2])
  }
  return out
}

export function asRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

export function parseResources(block: unknown): Resources {
  const b = asRecord(block)
  return {
    ncpus: parseIntOrNull(b.ncpus),
    ngpus: parseIntOrNull(b.ngpus),
    memKb: parseMemKb(b.mem),
    walltimeS: parseWalltime(b.walltime),
    cputS: parseWalltime(b.cput),
    cpupercent: parseIntOrNull(b.cpupercent),
    nodect: parseIntOrNull(b.nodect)
  }
}

function uniq(items: string[]): string[] {
  return [...new Set(items.filter(Boolean))]
}

/** 'x1002c7s5b1n0/0*64+x1002c7s5b1n1/0*64' -> hosts. */
export function execHostNodes(execHost: unknown): string[] {
  if (!execHost) return []
  return uniq(String(execHost).split('+').map((c) => c.split('/')[0]!.trim()))
}

/** '(x1000c0s0b0n0:ncpus=64:mem=1kb)+(x1000c0s0b0n1:ncpus=64)' -> hosts. */
export function execVnodeNodes(execVnode: unknown): string[] {
  if (!execVnode) return []
  return uniq(String(execVnode).split('+').map((c) => c.trim().replace(/^\(|\)$/g, '').split(':')[0]!.trim()))
}

function limitFrom(value: unknown, re: RegExp): number | null {
  if (value === null || value === undefined) return null
  const items = Array.isArray(value) ? value : [value]
  for (const item of items) {
    const m = re.exec(String(item))
    if (m) return Number(m[1])
  }
  return null
}

/** '[u:PBS_GENERIC=10]' -> 10: the per-user default limit. */
export const pbsGenericLimit = (v: unknown) => limitFrom(v, /\[u:PBS_GENERIC=(\d+)\]/)
/** '[o:PBS_ALL=256]' -> 256: the overall limit. */
export const pbsAllLimit = (v: unknown) => limitFrom(v, /\[o:PBS_ALL=(\d+)\]/)

export function csv(v: unknown): string[] {
  if (!v) return []
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean)
  return String(v)
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
}

/** Shell convention: 128 + signal. What each common value usually means under PBS. */
export function describeExit(status: number | null | undefined): string {
  if (status === null || status === undefined) return 'no exit status'
  if (status === 0) return 'exit 0 (success)'
  if (status === 143) return 'exit 143 (SIGTERM: qdel or walltime kill)'
  if (status === 137) return 'exit 137 (SIGKILL: usually out of memory, or qdel -W force)'
  if (status === 139) return 'exit 139 (SIGSEGV: crash)'
  if (status === 134) return 'exit 134 (SIGABRT: crash/assert)'
  // PBS's own convention for a job its MoM killed: 256 + signal (271 = SIGTERM, 265 = SIGKILL).
  if (status === 271) return 'exit 271 (killed by PBS with SIGTERM: qdel or walltime)'
  if (status === 265) return 'exit 265 (killed by PBS with SIGKILL: qdel -W force, or memory limit)'
  if (status > 256) return `exit ${status} (killed by PBS with signal ${status - 256})`
  if (status > 128) return `exit ${status} (signal ${status - 128})`
  if (status < 0) return `exit ${status} (PBS failure before the script ran)`
  return `exit ${status} (program's own exit code)`
}
