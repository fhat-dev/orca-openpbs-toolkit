// Rule attributes of queues and servers (`qstat -Qf/-Bf -F json`): limits, resource bounds,
// defaults, routing. Load (state counts, assigned resources) is left to parse.ts. Limit
// entries naming other people are dropped here, so they never reach facts on disk.
import type { LimitEntry, QueueRules, ServerRules } from '../types.ts'
import { asRecord, csv, parseBool, parseIntOrNull } from './units.ts'

/** Whose limits we keep: this account's user name and project codes. */
export interface Me {
  user: string
  projects: string[]
}

/** PBS names reservation queues R123 / S123 (standing) / M123 (maintenance). */
export const RESV_QUEUE_RE = /^[RSM]\d+$/

const ENTRY_RE = /\[([ugpo]):([^=\]]+)=(\d+)\]/g

/** `[u:PBS_GENERIC=10] [u:bob=2] [o:PBS_ALL=100]` -> the entries that apply to everyone or to me. */
export function parseLimit(attr: string, value: unknown, me: Me): LimitEntry[] {
  const out: LimitEntry[] = []
  for (const m of String(value ?? '').matchAll(ENTRY_RE)) {
    const [, kind, who, n] = m
    const value = Number(n)
    if (who === 'PBS_GENERIC') {
      const scope = kind === 'u' ? 'user' : kind === 'g' ? 'group' : kind === 'p' ? 'project' : null
      if (scope) out.push({ attr, scope, value })
    } else if (who === 'PBS_ALL') {
      out.push({ attr, scope: 'all', value })
    } else if (kind === 'u' && who === me.user) {
      out.push({ attr, scope: 'me', value })
    } else if (kind === 'p' && me.projects.includes(who!)) {
      out.push({ attr, scope: 'my-project', who, value })
    }
  }
  return out
}

/** Every limit attribute of a queue or server record (`max_run`, `max_run_res.ngpus`, ...). */
function limitsOf(rec: Record<string, unknown>, me: Me): LimitEntry[] {
  const out: LimitEntry[] = []
  for (const [k, v] of Object.entries(rec)) {
    if (!/^max_(run|queued)/.test(k)) continue
    if (v && typeof v === 'object') {
      for (const [res, rv] of Object.entries(v as Record<string, unknown>)) out.push(...parseLimit(`${k}.${res}`, rv, me))
    } else out.push(...parseLimit(k, v, me))
  }
  return out.sort((a, b) => a.attr.localeCompare(b.attr) || a.scope.localeCompare(b.scope))
}

function strings(v: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, x] of Object.entries(asRecord(v)).sort(([a], [b]) => a.localeCompare(b))) {
    if (x !== null && x !== undefined) out[k] = String(x)
  }
  return out
}

/** Is `me` named in an ACL list (`alice`, `+alice@*`, `alice@host`)? */
function onAcl(list: unknown, user: string): boolean {
  return csv(list).some((e) => e.replace(/^[+]/, '').split('@')[0] === user)
}

export function parseQueueRules(raw: string, server: string, me: Me): QueueRules[] {
  const s = raw.trim()
  if (!s) return []
  const out: QueueRules[] = []
  for (const [name, recRaw] of Object.entries(asRecord(asRecord(JSON.parse(s)).Queue))) {
    if (RESV_QUEUE_RE.test(name)) continue
    const rec = asRecord(recRaw)
    const t = String(rec.queue_type ?? '').toLowerCase()
    const chunk = strings(rec.default_chunk)
    const aclUsers = parseBool(rec.acl_user_enable ?? 'False')
    out.push({
      name,
      server,
      type: t === 'route' ? 'route' : t === 'execution' ? 'execution' : 'other',
      enabled: parseBool(rec.enabled ?? 'True'),
      started: parseBool(rec.started ?? 'True'),
      priority: parseIntOrNull(rec.Priority),
      fromRouteOnly: parseBool(rec.from_route_only ?? 'False'),
      routeTo: csv(rec.route_destinations),
      nodePool: chunk.node_pool ?? null,
      min: strings(rec.resources_min),
      max: strings(rec.resources_max),
      defaults: strings(rec.resources_default),
      defaultChunk: chunk,
      limits: limitsOf(rec, me),
      aclMe: aclUsers ? onAcl(rec.acl_users, me.user) : null,
      aclGroups: parseBool(rec.acl_group_enable ?? 'False') || undefined
    })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

export function parseServerRules(raw: string, server: string, me: Me): ServerRules | null {
  const s = raw.trim()
  if (!s) return null
  const first = Object.entries(asRecord(asRecord(JSON.parse(s)).Server))[0]
  if (!first) return null
  const rec = asRecord(first[1])
  const str = (v: unknown) => (v === null || v === undefined ? null : String(v))
  return {
    name: server || first[0],
    version: str(rec.pbs_version),
    defaultQueue: str(rec.default_queue),
    history: parseBool(rec.job_history_enable ?? 'True') ? str(rec.job_history_duration) : 'off',
    maxArraySize: parseIntOrNull(rec.max_array_size),
    queryOtherJobs: rec.query_other_jobs === undefined ? null : parseBool(rec.query_other_jobs),
    defaults: strings(rec.resources_default),
    defaultChunk: strings(rec.default_chunk),
    limits: limitsOf(rec, me)
  }
}
