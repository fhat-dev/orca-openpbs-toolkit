// Cluster facts: the rules an agent must know before sizing a job (routing, per-user caps,
// resource ranges, node shapes, history window, maintenance), derived from the regular
// cluster collection, kept per profile, diffed to notice rule changes, and rendered as
// FACTS.md. Also `advise`: which queue a request lands in, from these facts.
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ClusterFacts, FactChange, FactChangeSet, Job, LimitEntry, PoolFact, Profile, QueueRules, ReservationFact, ServerRules, Snapshot } from './types.ts'
import { appendJsonl, ensureDir, paths, readJson, readJsonl, writeJsonAtomic } from './paths.ts'
import { formatWalltime, parseMemKb, parseWalltime } from './pbs/units.ts'
import { isFinished } from './pbs/parse.ts'
import { RES_NAME, fmtKb, fmtTime, limitLabel, perUser, range, resName, wall, yn } from './factlabels.ts'
export { fmtKb, fmtTime, limitLabel, perUser, wall } from './factlabels.ts'

const DAY = 86400_000

// ---------------------------------------------------------------- build

/**
 * Facts from a snapshot whose cluster part was just collected. Servers that did not answer
 * keep what `prev` knew of them; without a `prev`, an incomplete collection yields null, so a
 * missing server never becomes a baseline that later reads as "new queues".
 */
export function buildFacts(p: Pick<Profile, 'name' | 'host' | 'pbsServers' | 'user'>, snap: Snapshot, prev: ClusterFacts | null, now = Date.now()): ClusterFacts | null {
  const rules = snap.info.rules
  if (!rules) return null
  const failed = p.pbsServers.filter((s) => !rules.serversOk.includes(s))
  if (failed.length && !prev) return null
  const servers = [...rules.servers.filter((s) => !failed.includes(s.name)), ...(prev?.servers ?? []).filter((s) => failed.includes(s.name))]
  const queues = [...rules.queues.filter((q) => !failed.includes(q.server)), ...(prev?.queues ?? []).filter((q) => failed.includes(q.server))]
  const noNodes = p.pbsServers.filter((s) => !rules.nodesOk.includes(s))
  const pools: PoolFact[] = [
    ...snap.info.pools
      .filter((x) => rules.nodesOk.includes(x.pbsServer))
      .map((x) => ({ server: x.pbsServer, pool: x.pool, nodes: x.nodesTotal, ncpusPerNode: x.ncpusPerNode ?? null, ngpusPerNode: x.ngpusPerNode ?? null, memPerNodeKb: x.memPerNodeKb ?? null })),
    ...(prev?.pools ?? []).filter((x) => noNodes.includes(x.server))
  ]
  const reservations: ReservationFact[] =
    rules.resvOk === false
      ? (prev?.reservations ?? [])
      : snap.info.reservations.map((r) => ({
          id: r.id,
          name: r.name ?? null,
          queue: r.queue ?? null,
          start: r.start ?? null,
          end: r.end ?? null,
          nodes: r.nodes.length,
          pools: rules.resvPools[r.id] ?? {},
          mine: !!r.owner && r.owner === p.user
        }))
  const byName = <T extends { name: string; server?: string }>(a: T, b: T) => (a.server ?? '').localeCompare(b.server ?? '') || a.name.localeCompare(b.name)
  return {
    version: 1,
    profile: p.name,
    host: p.host,
    at: now,
    servers: servers.sort(byName),
    queues: queues.sort(byName),
    pools: pools.sort((a, b) => a.server.localeCompare(b.server) || a.pool.localeCompare(b.pool)),
    reservations: reservations.filter((r) => !r.end || r.end > now).sort((a, b) => (a.start ?? 0) - (b.start ?? 0) || a.id.localeCompare(b.id))
  }
}

// ---------------------------------------------------------------- labels

// ---------------------------------------------------------------- flatten & diff

type Flat = Map<string, Map<string, string>>

/** Facts as entity -> (what -> value): the unit of comparison. */
export function flatten(f: ClusterFacts, zone = 'UTC'): Flat {
  const out: Flat = new Map()
  const put = (entity: string, what: string, v: string | number | null | undefined) => {
    if (v === null || v === undefined || v === '') return
    let m = out.get(entity)
    if (!m) out.set(entity, (m = new Map()))
    m.set(what, String(v))
  }
  for (const s of f.servers) {
    const e = `server ${s.name}`
    put(e, 'PBS version', s.version ?? 'unknown')
    put(e, 'default queue', s.defaultQueue)
    put(e, 'finished jobs visible for', s.history)
    put(e, 'max array size', s.maxArraySize)
    if (s.queryOtherJobs !== null && s.queryOtherJobs !== undefined) put(e, "other users' jobs visible", yn(s.queryOtherJobs))
    for (const [k, v] of Object.entries(s.defaults)) put(e, `default ${resName(k)}`, v)
    for (const [k, v] of Object.entries(s.defaultChunk)) put(e, `default chunk ${resName(k)}`, v)
    for (const l of s.limits) put(e, limitLabel(l), l.value)
  }
  for (const q of f.queues) {
    const e = `queue ${q.name}@${q.server}`
    put(e, 'type', q.type)
    put(e, 'enabled', yn(q.enabled))
    put(e, 'started', yn(q.started))
    put(e, 'priority', q.priority)
    if (q.fromRouteOnly) put(e, 'only via routing', 'yes')
    if (q.routeTo.length) put(e, 'routes to', q.routeTo.join(', '))
    put(e, 'node pool', q.nodePool)
    for (const [k, v] of Object.entries(q.min)) put(e, `min ${resName(k)}`, v)
    for (const [k, v] of Object.entries(q.max)) put(e, `max ${resName(k)}`, v)
    for (const [k, v] of Object.entries(q.defaults)) put(e, `default ${resName(k)}`, v)
    for (const [k, v] of Object.entries(q.defaultChunk)) if (k !== 'node_pool') put(e, `default chunk ${resName(k)}`, v)
    for (const l of q.limits) put(e, limitLabel(l), l.value)
    if (q.aclMe !== null && q.aclMe !== undefined) put(e, 'access', q.aclMe ? 'restricted; you are on the list' : 'restricted; you are not on the list')
    if (q.aclGroups) put(e, 'group access list', 'yes')
  }
  for (const p of f.pools) {
    const e = `pool ${p.pool}@${p.server}`
    put(e, 'nodes', p.nodes)
    put(e, 'CPUs per node', p.ncpusPerNode)
    put(e, 'GPUs per node', p.ngpusPerNode)
    if (p.memPerNodeKb) put(e, 'memory per node', fmtKb(p.memPerNodeKb))
  }
  for (const r of f.reservations) {
    const e = `reservation ${r.id}`
    put(e, 'name', r.name)
    put(e, 'window', `${fmtTime(r.start, zone)} → ${fmtTime(r.end, zone)}`)
    put(e, 'nodes', `${r.nodes}${Object.keys(r.pools).length ? ` (${Object.entries(r.pools).map(([k, n]) => `${n} in ${k}`).join(', ')})` : ''}`)
    if (r.mine) put(e, 'yours', 'yes')
  }
  return out
}

/** A reservation big and soon enough to matter to everyone: maintenance, not a booking. */
export function isMaintenanceSized(r: ReservationFact, pools: PoolFact[], now = Date.now()): boolean {
  if (r.mine) return false
  if (!r.start || r.start - now > 7 * DAY || (r.end && r.end < now)) return false
  for (const [key, n] of Object.entries(r.pools)) {
    const pool = pools.find((p) => `${p.pool}@${p.server}` === key)
    if (pool && pool.nodes > 0 && n / pool.nodes >= 0.25) return true
  }
  return false
}

export function diffFacts(before: ClusterFacts, after: ClusterFacts, zone = 'UTC', now = Date.now()): FactChange[] {
  const A = flatten(before, zone)
  const B = flatten(after, zone)
  const changes: FactChange[] = []
  const entities = [...new Set([...A.keys(), ...B.keys()])].sort()
  for (const entity of entities) {
    const a = A.get(entity)
    const b = B.get(entity)
    const isResv = entity.startsWith('reservation ')
    const kind = isResv ? ('reservation' as const) : ('rule' as const)
    const resv = isResv ? after.reservations.find((r) => `reservation ${r.id}` === entity) : undefined
    const loud = (added: boolean) => (isResv ? added && !!resv && isMaintenanceSized(resv, after.pools, now) : true)
    const summary = (m: Map<string, string>) =>
      isResv ? [m.get('name') && `"${m.get('name')}"`, m.get('window'), m.get('nodes') && `${m.get('nodes')} nodes`].filter(Boolean).join(', ') : ''
    if (!a && b) {
      const s = summary(b)
      changes.push({ entity, after: s || 'added', text: `new ${entity}${s ? `: ${s}` : ''}`, kind, notify: loud(true) })
      continue
    }
    if (a && !b) {
      // A reservation that simply ended is not news.
      if (isResv) continue
      changes.push({ entity, before: 'present', text: `${entity} removed`, kind, notify: true })
      continue
    }
    for (const what of [...new Set([...a!.keys(), ...b!.keys()])].sort()) {
      const x = a!.get(what) ?? null
      const y = b!.get(what) ?? null
      if (x === y) continue
      const text = x === null ? `${entity}: ${what} is now ${y}` : y === null ? `${entity}: ${what} ${x} → no longer set` : `${entity}: ${what} ${x} → ${y}`
      changes.push({ entity, what, before: x, after: y, text, kind, notify: loud(true) })
    }
  }
  return changes
}

// ---------------------------------------------------------------- files

export const factsFiles = (profile: string) => {
  const dir = paths.factsDir(profile)
  return {
    dir,
    current: join(dir, 'current.json'),
    changes: join(dir, 'changes.jsonl'),
    md: join(dir, 'FACTS.md'),
    notes: join(dir, 'notes.md'),
    ack: join(dir, 'ack.json'),
    days: join(dir, 'days')
  }
}

export function loadFacts(profile: string): ClusterFacts | null {
  const f = readJson<ClusterFacts | null>(factsFiles(profile).current, null)
  return f && f.version === 1 ? f : null
}

export function readChanges(profile: string, sinceMs = 0): FactChangeSet[] {
  return readJsonl<FactChangeSet>(factsFiles(profile).changes).filter((c) => c.at >= sinceMs)
}

export function ackedAt(profile: string): number {
  return readJson<{ at: number }>(factsFiles(profile).ack, { at: 0 }).at
}

export function ackFacts(profile: string, now = Date.now()): void {
  writeJsonAtomic(factsFiles(profile).ack, { at: now })
}

/** Notifying changes the user has not acknowledged yet. */
export function unackedChanges(profile: string): FactChange[] {
  const since = ackedAt(profile)
  return readChanges(profile)
    .filter((c) => c.at > since)
    .flatMap((c) => c.changes.filter((x) => x.notify))
}

export function readNotes(profile: string): string {
  try {
    return readFileSync(factsFiles(profile).notes, 'utf8')
  } catch {
    return ''
  }
}

function ensureNotes(profile: string, host: string): void {
  const file = factsFiles(profile).notes
  if (existsSync(file)) return
  ensureDir(factsFiles(profile).dir)
  writeFileSync(
    file,
    `# Notes about ${host}\n\n<!-- What the cluster cannot tell the toolkit: conventions, quirks, module names, who to ask.\n     Written by you or an agent; the toolkit never overwrites this file. It is copied into FACTS.md. -->\n`,
    { mode: 0o600, flag: 'wx' }
  )
}

const KEEP_DAYS = 60

export interface FactsUpdate {
  facts: ClusterFacts
  /** First facts for this profile: nothing to compare with. */
  baseline: boolean
  changes: FactChange[]
}

/**
 * Store facts from a fresh cluster collection, record what changed since last time, and
 * rewrite FACTS.md. Null when the collection cannot yield facts (no rules, or incomplete
 * without anything to fill in from).
 */
export function updateFacts(p: Pick<Profile, 'name' | 'host' | 'pbsServers' | 'user' | 'timezone'>, snap: Snapshot, now = Date.now()): FactsUpdate | null {
  const files = factsFiles(p.name)
  const prev = loadFacts(p.name)
  const facts = buildFacts(p, snap, prev, now)
  if (!facts) return null
  const zone = p.timezone ?? 'UTC'
  // A different cluster behind the same profile name is a new baseline, not a change list.
  const comparable = !!prev && prev.host.toLowerCase() === facts.host.toLowerCase()
  const changes = comparable ? diffFacts(prev!, facts, zone, now) : []
  ensureDir(files.dir)
  if (changes.length) appendJsonl(files.changes, { at: now, profile: p.name, changes } satisfies FactChangeSet)
  if (!comparable || changes.some((c) => c.kind === 'rule')) {
    writeJsonAtomic(join(files.days, `${new Date(now).toISOString().slice(0, 10)}.json`), facts)
    pruneDays(files.days, now)
  }
  writeJsonAtomic(files.current, facts)
  ensureNotes(p.name, p.host)
  writeFileSync(files.md, renderFactsMd(facts, { zone, changes: readChanges(p.name, now - 7 * DAY), notes: readNotes(p.name), now }), { mode: 0o600 })
  return { facts, baseline: !comparable, changes }
}

function pruneDays(dir: string, now: number): void {
  try {
    for (const f of readdirSync(dir)) {
      const t = Date.parse(f.slice(0, 10))
      if (Number.isFinite(t) && now - t > KEEP_DAYS * DAY) rmSync(join(dir, f), { force: true })
    }
  } catch {
    /* nothing to prune */
  }
}

// ---------------------------------------------------------------- FACTS.md


function otherLimits(q: { limits: LimitEntry[] }): string {
  return q.limits
    .filter((l) => !((l.attr === 'max_run' || l.attr === 'max_queued') && (l.scope === 'user' || l.scope === 'me')))
    .map((l) => `${limitLabel(l)}: ${l.value}`)
    .join('; ')
}

const cell = (s: string | number | null | undefined) => String(s ?? '-').replace(/\|/g, '\\|')

export function renderFactsMd(f: ClusterFacts, o: { zone: string; changes: FactChangeSet[]; notes: string; now?: number }): string {
  const now = o.now ?? Date.now()
  const L: string[] = []
  L.push(`# Cluster facts: ${f.profile} (${f.host})`, '')
  L.push(`Verified ${fmtTime(f.at, o.zone)} (${o.zone}) from the cluster's own PBS settings; refreshed with every cluster poll.`)
  L.push('Ask `opbs advise --ngpus N --walltime HH:MM:SS` (or `opbs advise job.pbs`) which queue a job lands in.', '')

  const recent = o.changes
    .filter((c) => now - c.at <= 7 * DAY)
    .reverse()
    .flatMap((c) => c.changes.filter((x) => x.kind === 'rule' || x.notify).map((x) => ({ at: c.at, x })))
  if (recent.length) {
    L.push('## Changed recently', '')
    for (const { at, x } of recent.slice(0, 30)) L.push(`- ${fmtTime(at, o.zone)}: ${x.text}`)
    if (recent.length > 30) L.push(`- … and ${recent.length - 30} more (\`opbs facts --changes\`)`)
    L.push('')
  }

  L.push('## How jobs are routed', '')
  const routes = f.queues.filter((q) => q.type === 'route')
  for (const s of f.servers) {
    const dq = s.defaultQueue ? f.queues.find((q) => q.name === s.defaultQueue && q.server === s.name) : undefined
    L.push(`- Server **${s.name}**: a job without \`-q\` goes to **${s.defaultQueue ?? '?'}**${dq?.type === 'route' ? ' (a routing queue)' : ''}.`)
  }
  for (const q of routes) {
    L.push(`- Route **${q.name}@${q.server}**${q.enabled ? '' : ' (disabled)'} tries, in order: ${q.routeTo.join(', ') || '(none)'}. The first queue whose limits fit the request takes the job.`)
  }
  L.push('')

  const exec = f.queues.filter((q) => q.type === 'execution')
  if (exec.length) {
    L.push('## Queues and per-user limits', '')
    L.push('| Queue | Walltime | CPUs | GPUs | Memory | Pool | Running / user | Queued / user | Other limits | Notes |')
    L.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
    for (const q of exec) {
      const notes = [
        !q.enabled && 'disabled',
        q.enabled && !q.started && 'not started (jobs wait)',
        q.fromRouteOnly && 'via routing only',
        q.aclMe === false && 'restricted; you are not on the list',
        q.aclMe === true && 'restricted; you are on the list',
        q.aclGroups && 'group-restricted'
      ].filter(Boolean)
      L.push(
        `| ${cell(`${q.name}@${q.server}`)} | ${cell(range(q.min.walltime, q.max.walltime))} | ${cell(range(q.min.ncpus, q.max.ncpus))} | ${cell(range(q.min.ngpus, q.max.ngpus))} | ${cell(range(q.min.mem, q.max.mem))} | ${cell(q.nodePool)} | ${cell(perUser(q, 'max_run'))} | ${cell(perUser(q, 'max_queued'))} | ${cell(otherLimits(q) || '-')} | ${cell(notes.join('; ') || '-')} |`
      )
    }
    L.push('', 'Ranges are what the queue accepts (min–max); `-` means no bound. A per-user limit of `-` means none is set on the queue.', '')
  }

  if (f.pools.length) {
    L.push('## Node pools', '')
    L.push('| Pool | Nodes | CPUs / node | GPUs / node | Memory / node | Per GPU (node share) |')
    L.push('| --- | --- | --- | --- | --- | --- |')
    for (const p of f.pools) {
      const g = p.ngpusPerNode ?? 0
      const share = g > 0 ? `${p.ncpusPerNode ? Math.floor(p.ncpusPerNode / g) : '?'} CPUs, ${fmtKb(p.memPerNodeKb ? p.memPerNodeKb / g : null)}` : '-'
      L.push(`| ${cell(`${p.pool}@${p.server}`)} | ${p.nodes} | ${cell(p.ncpusPerNode)} | ${cell(p.ngpusPerNode)} | ${cell(fmtKb(p.memPerNodeKb))} | ${cell(share)} |`)
    }
    L.push('')
  }

  L.push('## Servers', '')
  for (const s of f.servers) {
    const bits = [
      `PBS ${s.version ?? '?'}`,
      s.history && s.history !== 'off' ? `finished jobs stay visible in \`qstat -x\` for ${s.history}` : 'no job history (finished jobs vanish at once)',
      s.maxArraySize ? `array jobs up to ${s.maxArraySize} subjobs` : null,
      Object.keys(s.defaults).length ? `defaults for unspecified requests: ${Object.entries(s.defaults).filter(([k]) => RES_NAME[k]).map(([k, v]) => `${resName(k)} ${v}`).join(', ') || '-'}` : null,
      s.limits.length ? `limits: ${s.limits.map((l) => `${limitLabel(l)} ${l.value}`).join('; ')}` : null
    ].filter(Boolean)
    L.push(`- **${s.name}**: ${bits.join('; ')}.`)
  }
  L.push('')

  const upcoming = f.reservations.filter((r) => !r.end || r.end > now)
  L.push('## Reservations and maintenance', '')
  if (!upcoming.length) L.push('None scheduled.')
  for (const r of upcoming) {
    const where = Object.entries(r.pools).map(([k, n]) => `${n} in ${k}`).join(', ')
    const big = isMaintenanceSized(r, f.pools, now) || (r.start && r.start <= now && Object.entries(r.pools).some(([k, n]) => { const p = f.pools.find((x) => `${x.pool}@${x.server}` === k); return !!p && n / p.nodes >= 0.25 }))
    L.push(`- ${r.name ? `**${r.name}** ` : ''}(${r.id}): ${fmtTime(r.start, o.zone)} → ${fmtTime(r.end, o.zone)}, ${r.nodes} node(s)${where ? ` (${where})` : ''}${r.mine ? ', yours' : ''}${big ? ' — **large: jobs on these pools that would run into it wait**' : ''}`)
  }
  L.push('')

  const notes = o.notes.trim()
  L.push('## Notes (curated)', '')
  L.push(notes && notes.replace(/<!--[\s\S]*?-->/g, '').replace(/^#.*$/m, '').trim() ? notes.replace(/^# .*\n/, '').trim() : `None yet. Add what the cluster cannot report to \`${factsFiles(f.profile).notes}\`.`)
  L.push('')
  return L.join('\n')
}

// ---------------------------------------------------------------- advise

export interface AdviseRequest {
  ncpus?: number
  ngpus?: number
  /** As PBS writes it: `64gb`. */
  mem?: string
  /** `HH:MM:SS` or seconds. */
  walltime?: string
  /** `q` or `q@server`. */
  queue?: string
  /** `2:ncpus=8:ngpus=1+1:ncpus=4`. */
  select?: string
  /** Number of array subjobs. */
  array?: number
}

/** Request fields from a job script's `#PBS` lines (first PBS block only, as qsub reads it). */
export function requestFromScript(script: string): AdviseRequest {
  const r: AdviseRequest = {}
  for (const line of script.split('\n')) {
    const t = line.trim()
    if (t.startsWith('#!') || t === '') continue
    if (!t.startsWith('#')) break
    const m = /^#PBS\s+(.*)$/.exec(t)
    if (!m) continue
    const args = m[1]!.replace(/\s+#.*$/, '').split(/\s+/)
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!
      const val = (flag: string) => (a === flag ? args[++i] : a.startsWith(flag) ? a.slice(flag.length) : undefined)
      const l = val('-l')
      if (l !== undefined) {
        for (const kv of l.split(',')) {
          const eq = kv.indexOf('=')
          if (eq < 0) continue
          const k = kv.slice(0, eq)
          const v = kv.slice(eq + 1)
          if (k === 'select') r.select = v
          else if (k === 'walltime') r.walltime = v
          else if (k === 'ncpus') r.ncpus = Number(v)
          else if (k === 'ngpus') r.ngpus = Number(v)
          else if (k === 'mem') r.mem = v
        }
        continue
      }
      const q = val('-q')
      if (q !== undefined) {
        r.queue = q
        continue
      }
      const j = val('-J')
      if (j !== undefined) r.array = arraySize(j) ?? undefined
    }
  }
  return r
}

/** `1-100`, `1-100:2`, `0-9%2` -> number of subjobs. */
export function arraySize(spec: string): number | null {
  const m = /^(\d+)-(\d+)(?::(\d+))?/.exec(spec.trim())
  if (!m) return null
  const [a, b, step] = [Number(m[1]), Number(m[2]), Number(m[3] ?? 1)]
  return b >= a && step > 0 ? Math.floor((b - a) / step) + 1 : null
}

interface Chunk {
  count: number
  res: Record<string, string>
}

export function parseSelect(select: string): Chunk[] {
  return select
    .split('+')
    .filter(Boolean)
    .map((part) => {
      const bits = part.split(':')
      let count = 1
      if (/^\d+$/.test(bits[0]!)) count = Number(bits.shift())
      const res: Record<string, string> = {}
      for (const b of bits) {
        const eq = b.indexOf('=')
        if (eq > 0) res[b.slice(0, eq)] = b.slice(eq + 1)
      }
      return { count, res }
    })
}

/** Comparable number for a resource value: seconds, kB, or a plain count. */
function resValue(res: string, v: string | number): number | null {
  if (res === 'walltime') return parseWalltime(v)
  if (res === 'mem' || res === 'vmem') return parseMemKb(v)
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

export interface Advice {
  request: { ncpus: number | null; ngpus: number | null; memKb: number | null; walltimeS: number | null; chunks: number; array: number | null; assumed: string[] }
  start: string | null
  /** The execution queue the job lands in, or null when nothing accepts it. */
  queue: QueueRules | null
  path: string[]
  rejected: { queue: string; reason: string }[]
  limits: { runningPerUser: number | null; queuedPerUser: number | null; other: string[] }
  mine: { running: number; queued: number }
  backlog: { queued: number; running: number } | null
  /** Free counts are null without a live snapshot of the pool. */
  pool: { name: string; nodes: number; free: number | null; ngpusFree: number | null; ncpusFree: number | null; perNode: PoolFact | null } | null
  warnings: string[]
  notes: string[]
}

/** Why `q` would refuse the request, or null when it accepts. */
function refusal(q: QueueRules, req: Record<string, number | null>): string | null {
  if (!q.enabled) return 'disabled'
  for (const [res, v] of Object.entries(req)) {
    if (v === null) continue
    const lo = q.min[res] !== undefined ? resValue(res, q.min[res]!) : null
    const hi = q.max[res] !== undefined ? resValue(res, q.max[res]!) : null
    const show = (x: number) => (res === 'walltime' ? wall(x) : res === 'mem' ? fmtKb(x) : String(x))
    if (lo !== null && v < lo) return `${resName(res)} ${show(v)} is below its minimum ${q.min[res]}`
    if (hi !== null && v > hi) return `${resName(res)} ${show(v)} is above its maximum ${q.max[res]}`
  }
  if (q.aclMe === false) return 'restricted to a list of users you are not on'
  return null
}

const RUNNING = new Set(['R', 'B', 'E'])

export function advise(facts: ClusterFacts, snap: Snapshot | null, input: AdviseRequest, o: { defaultServer?: string; now?: number; zone?: string } = {}): Advice {
  const now = o.now ?? Date.now()
  const warnings: string[] = []
  const notes: string[] = ['An estimate from the queue settings: site hooks can still change a request when it is submitted.']
  const server = facts.servers.find((s) => s.name === o.defaultServer) ?? facts.servers[0]
  const findQ = (name: string, srv: string | undefined) => facts.queues.find((q) => q.name === name && (!srv || q.server === srv))
  let start: QueueRules | undefined
  if (input.queue) {
    const [n, s] = input.queue.split('@')
    start = findQ(n!, s ?? server?.name) ?? findQ(n!, undefined)
  } else if (server?.defaultQueue) start = findQ(server.defaultQueue, server.name)
  const srvRules: ServerRules | undefined = facts.servers.find((s) => s.name === (start?.server ?? server?.name)) ?? server

  // Request totals; unset values from the entry queue's defaults, then the server's.
  const assumed: string[] = []
  const dflt = (res: string): string | undefined => start?.defaults[res] ?? srvRules?.defaults[res]
  const chunkDefault = (res: string): string | undefined => start?.defaultChunk[res] ?? srvRules?.defaultChunk[res]
  let ncpus: number | null = input.ncpus ?? null
  let ngpus: number | null = input.ngpus ?? null
  let memKb: number | null = input.mem ? parseMemKb(input.mem) : null
  let chunks = 1
  let perChunk: { ncpus: number; ngpus: number; memKb: number | null }[] = []
  if (input.select) {
    const cs = parseSelect(input.select)
    chunks = cs.reduce((n, c) => n + c.count, 0)
    perChunk = cs.map((c) => ({
      ncpus: Number(c.res.ncpus ?? chunkDefault('ncpus') ?? 1),
      ngpus: Number(c.res.ngpus ?? chunkDefault('ngpus') ?? 0),
      memKb: c.res.mem ? parseMemKb(c.res.mem) : null
    }))
    const sum = (f: (x: (typeof perChunk)[number]) => number) => cs.reduce((n, c, i) => n + c.count * f(perChunk[i]!), 0)
    ncpus ??= sum((x) => x.ncpus)
    ngpus ??= sum((x) => x.ngpus)
    if (memKb === null && perChunk.every((x) => x.memKb !== null)) memKb = sum((x) => x.memKb ?? 0)
  }
  const fill = (res: string, cur: number | null): number | null => {
    if (cur !== null && Number.isFinite(cur)) return cur
    const d = dflt(res)
    if (d === undefined) return null
    assumed.push(`${resName(res)} ${d} (default)`)
    return resValue(res, d)
  }
  ncpus = fill('ncpus', ncpus)
  ngpus = fill('ngpus', ngpus)
  memKb = fill('mem', memKb)
  const walltimeS = fill('walltime', input.walltime ? parseWalltime(input.walltime) : null)
  const array = input.array ?? null
  const req: Record<string, number | null> = { walltime: walltimeS, ncpus, ngpus, mem: memKb }

  const path: string[] = []
  const rejected: Advice['rejected'] = []
  const seen = new Set<string>()
  const route = (q: QueueRules | undefined, label: string, depth: number): QueueRules | null => {
    if (!q) {
      rejected.push({ queue: label, reason: 'not known (on a server this profile does not poll?)' })
      return null
    }
    const id = `${q.name}@${q.server}`
    if (seen.has(id) || depth > 6) return null
    seen.add(id)
    // PBS takes jobs for such a queue from a routing queue only, never from qsub itself.
    const why = depth === 0 && q.fromRouteOnly ? 'takes jobs only from a routing queue, not from qsub; submit to the routing queue instead' : refusal(q, req)
    if (why) {
      rejected.push({ queue: id, reason: why })
      return null
    }
    path.push(id)
    if (q.type !== 'route') return q
    for (const d of q.routeTo) {
      const [n, s] = d.split('@')
      const hit = route(findQ(n!, s ?? q.server), s ? d : `${d}@${q.server}`, depth + 1)
      if (hit) return hit
    }
    path.pop()
    return null
  }
  const queue = start ? route(start, start ? `${start.name}@${start.server}` : '?', 0) : null
  if (!start) warnings.push(input.queue ? `queue ${input.queue} is not in the facts` : 'no default queue known; pass --queue')

  const runningPerUser = queue ? perUser(queue, 'max_run') : null
  const queuedPerUser = queue ? perUser(queue, 'max_queued') : null
  const other = queue ? queue.limits.filter((l) => !((l.attr === 'max_run' || l.attr === 'max_queued') && (l.scope === 'user' || l.scope === 'me'))).map((l) => `${limitLabel(l)}: ${l.value}`) : []
  for (const l of srvRules?.limits ?? []) other.push(`server ${srvRules!.name}: ${limitLabel(l)}: ${l.value}`)

  const sameQueue = (j: Job) => !!queue && j.queue === queue.name && (facts.queues.filter((q) => q.name === queue.name).length === 1 || j.pbsServer === queue.server)
  const active = (snap?.jobs ?? []).filter((j) => !isFinished(j.state) && sameQueue(j))
  const mine = { running: active.filter((j) => RUNNING.has(j.state)).length, queued: active.length - active.filter((j) => RUNNING.has(j.state)).length }
  const qLoad = queue ? snap?.info.queues.find((x) => x.name === queue.name && x.pbsServer === queue.server) : undefined
  const backlog = qLoad ? { queued: qLoad.counts.queued + qLoad.counts.held + qLoad.counts.waiting, running: qLoad.counts.running } : null
  const poolFact = queue?.nodePool ? facts.pools.find((p) => p.pool === queue.nodePool && p.server === queue.server) ?? null : null
  const poolLoad = queue?.nodePool ? snap?.info.pools.find((p) => p.pool === queue.nodePool && p.pbsServer === queue.server) : undefined
  const pool = queue?.nodePool
    ? { name: `${queue.nodePool}@${queue.server}`, nodes: poolLoad?.nodesTotal ?? poolFact?.nodes ?? 0, free: poolLoad?.nodesIdle ?? null, ngpusFree: poolLoad?.ngpusFree ?? null, ncpusFree: poolLoad?.ncpusFree ?? null, perNode: poolFact }
    : null

  if (queue) {
    if (!queue.started) warnings.push(`${queue.name} is not started: jobs are accepted but do not run until it is`)
    if (runningPerUser !== null && mine.running >= runningPerUser) warnings.push(`you already run ${mine.running} of the ${runningPerUser} jobs allowed per user in ${queue.name}: this one waits for one of them to finish`)
    if (queuedPerUser !== null && mine.running + mine.queued >= queuedPerUser) warnings.push(`you have ${mine.running + mine.queued} jobs in ${queue.name}, the per-user queued limit is ${queuedPerUser}: qsub may refuse this one`)
    if (array && runningPerUser !== null && array > runningPerUser) warnings.push(`an array of ${array} runs at most ${runningPerUser} subjobs at a time in ${queue.name} (per-user running limit)`)
    if (poolFact) {
      const tooBig = (what: string, need: number | null, have: number | null | undefined) =>
        need !== null && have && need > have ? `${what}: ${need} asked, a ${queue.nodePool} node has ${have}` : null
      const checks = perChunk.length
        ? perChunk.flatMap((c) => [tooBig('CPUs in one chunk', c.ncpus, poolFact.ncpusPerNode), tooBig('GPUs in one chunk', c.ngpus, poolFact.ngpusPerNode), c.memKb !== null && poolFact.memPerNodeKb && c.memKb > poolFact.memPerNodeKb ? `memory in one chunk: ${fmtKb(c.memKb)} asked, a ${queue.nodePool} node has ${fmtKb(poolFact.memPerNodeKb)}` : null])
        : [tooBig('CPUs', ncpus, poolFact.ncpusPerNode), tooBig('GPUs', ngpus, poolFact.ngpusPerNode)]
      for (const c of checks) if (c) warnings.push(`${c}${perChunk.length ? ': no node can hold this chunk' : ': needs several nodes; ask with select=N:... chunks'}`)
    }
    if (walltimeS !== null) {
      const end = now + walltimeS * 1000
      for (const r of facts.reservations) {
        if (r.mine || !queue.nodePool) continue
        const n = r.pools[`${queue.nodePool}@${queue.server}`]
        if (!n || !r.start || r.start > end || (r.end && r.end < now)) continue
        warnings.push(`reservation ${r.name ?? r.id} holds ${n} ${queue.nodePool} node(s) ${fmtTime(r.start, o.zone)} → ${fmtTime(r.end, o.zone)}; a job started now would overlap it, so it may wait until after`)
      }
    }
  }
  if (array && srvRules?.maxArraySize && array > srvRules.maxArraySize) warnings.push(`arrays are limited to ${srvRules.maxArraySize} subjobs on ${srvRules.name}`)
  if (walltimeS !== null && assumed.some((a) => a.startsWith('walltime')) && walltimeS <= 3600) warnings.push(`no walltime given: the default ${wall(walltimeS)} applies; set -l walltime=`)
  if (!queue && start) warnings.push('no queue accepts this request as given; see the refusals')

  return {
    request: { ncpus, ngpus, memKb, walltimeS, chunks, array, assumed },
    start: start ? `${start.name}@${start.server}` : null,
    queue,
    path,
    rejected,
    limits: { runningPerUser, queuedPerUser, other },
    mine,
    backlog,
    pool,
    warnings,
    notes
  }
}

export function renderAdvice(a: Advice): string {
  const L: string[] = []
  const r = a.request
  const req = [
    r.chunks > 1 ? `${r.chunks} chunks` : null,
    `${r.ncpus ?? '?'} CPUs`,
    `${r.ngpus ?? 0} GPUs`,
    r.memKb !== null ? fmtKb(r.memKb) : null,
    r.walltimeS !== null ? `walltime ${wall(r.walltimeS)}` : 'no walltime',
    r.array ? `array of ${r.array}` : null
  ].filter(Boolean)
  L.push(`Request: ${req.join(', ')}${r.assumed.length ? `  (assumed: ${r.assumed.join(', ')})` : ''}`)
  if (a.queue) {
    L.push(`Lands in: ${a.queue.name}@${a.queue.server}${a.path.length > 1 ? `  (via ${a.path.slice(0, -1).join(' → ')})` : ''}`)
    L.push(`Per-user limits there: running ${a.limits.runningPerUser ?? 'no limit'}, queued ${a.limits.queuedPerUser ?? 'no limit'}; you have ${a.mine.running} running, ${a.mine.queued} waiting`)
    if (a.limits.other.length) L.push(`Other limits: ${a.limits.other.join('; ')}`)
    if (a.backlog) L.push(`Queue now: ${a.backlog.running} running, ${a.backlog.queued} waiting (all users)`)
    if (a.pool) {
      const shape = a.pool.perNode ? ` (per node: ${a.pool.perNode.ncpusPerNode ?? '?'} CPUs, ${a.pool.perNode.ngpusPerNode ?? 0} GPUs, ${fmtKb(a.pool.perNode.memPerNodeKb)})` : ''
      L.push(a.pool.free === null ? `Node pool ${a.pool.name}: ${a.pool.nodes} nodes${shape}` : `Node pool ${a.pool.name}: ${a.pool.free} of ${a.pool.nodes} nodes idle, ${a.pool.ngpusFree} GPUs and ${a.pool.ncpusFree} CPUs free${shape}`)
    }
  } else L.push(`Lands in: nothing — no queue reachable from ${a.start ?? 'the default queue'} accepts it`)
  if (a.rejected.length) {
    L.push('Passed over:')
    for (const x of a.rejected) L.push(`  ${x.queue}: ${x.reason}`)
  }
  for (const w of a.warnings) L.push(`Warning: ${w}`)
  for (const n of a.notes) L.push(`Note: ${n}`)
  return L.join('\n')
}
