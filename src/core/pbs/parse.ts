// PBS Pro / OpenPBS output -> typed records, checked against real dumps from a production
// cluster (test/fixtures).
import type {
  FolderUsage,
  ArrayInfo,
  GpuUsage,
  Job,
  NodeStatus,
  PbsNode,
  PbsServerInfo,
  PoolSummary,
  Project,
  Queue,
  Quota,
  Reservation,
  Subjob
} from '../types.ts'
import { ORCA_TAG_VAR, decodeOrcaTag } from '../orcatag.ts'
import {
  asRecord,
  csv,
  execHostNodes,
  execVnodeNodes,
  numPrefix,
  parseBool,
  parseIntOrNull,
  parseMemKb,
  parsePbsDate,
  parseResources,
  parseStateCount,
  parseWalltime,
  pbsAllLimit,
  pbsGenericLimit
} from './units.ts'

export const FINISHED_STATES = new Set(['F', 'X'])
export const isFinished = (state: string) => FINISHED_STATES.has(state)

export class QstatParseError extends Error {}

/** qstat JSON document -> its `Jobs` map. Text output (e.g. `-u` with `-F json`) is an error. */
export function loadJobsDocument(raw: string): Record<string, unknown> {
  const s = raw.trim()
  if (!s) return {}
  if (!s.startsWith('{')) throw new QstatParseError(s.split('\n')[0]!.slice(0, 200))
  let doc: unknown
  try {
    doc = JSON.parse(s)
  } catch (err) {
    throw new QstatParseError(`invalid JSON from qstat: ${(err as Error).message}`)
  }
  return asRecord(asRecord(doc).Jobs)
}

/** 'host(cuda.3.smUtilization_avg=72%, cuda.0.energyConsumed=7084J, ...)' -> per-GPU rows. */
export function parseGpuUsage(value: unknown): GpuUsage[] {
  if (!value) return []
  const out: GpuUsage[] = []
  for (const hm of String(value).matchAll(/([A-Za-z0-9_.-]+)\(([^()]*)\)/g)) {
    const perGpu = new Map<number, Record<string, string>>()
    for (const km of hm[2]!.matchAll(/cuda\.(\d+)\.([A-Za-z_]+)=([^,\s]+)/g)) {
      const idx = Number(km[1])
      const rec = perGpu.get(idx) ?? {}
      rec[km[2]!] = km[3]!
      perGpu.set(idx, rec)
    }
    for (const idx of [...perGpu.keys()].sort((a, b) => a - b)) {
      const m = perGpu.get(idx)!
      out.push({
        host: hm[1]!,
        index: idx,
        smUtilAvg: numPrefix(m.smUtilization_avg),
        smUtilMax: numPrefix(m.smUtilization_max),
        memUtilAvg: numPrefix(m.memoryUtilization_avg),
        maxMemUsedMb: numPrefix(m.maxGpuMemoryUsed),
        energyJ: numPrefix(m.energyConsumed)
      })
    }
  }
  return out
}

const owner = (v: unknown) => String(v ?? '').split('@')[0]!

function parseArrayInfo(rec: Record<string, unknown>): ArrayInfo | null {
  if (String(rec.array ?? '').toLowerCase() !== 'true' && !('array_state_count' in rec)) return null
  const s = (v: unknown) => (v === null || v === undefined ? null : String(v))
  const info: ArrayInfo = {
    indicesSubmitted: s(rec.array_indices_submitted),
    indicesRemaining: s(rec.array_indices_remaining),
    queued: 0,
    running: 0,
    exiting: 0,
    expired: 0
  }
  for (const m of String(rec.array_state_count ?? '').matchAll(/([A-Za-z]+):(\d+)/g)) {
    const k = m[1]!.toLowerCase()
    if (k === 'queued' || k === 'running' || k === 'exiting' || k === 'expired') info[k] = Number(m[2])
  }
  return info
}

function orcaTagOf(vars: Record<string, unknown>): { orcaTag?: ReturnType<typeof decodeOrcaTag> & object } {
  const tag = decodeOrcaTag(vars[ORCA_TAG_VAR])
  return tag ? { orcaTag: tag } : {}
}

export function jobFromRecord(jobId: string, rec: Record<string, unknown>, pbsServer: string, zone: string, fromHistory: boolean): Job {
  const vars = asRecord(rec.Variable_List)
  const rl = asRecord(rec.Resource_List)
  const usedRaw = asRecord(rec.resources_used)
  const queue = String(rec.queue ?? '')
  const array = parseArrayInfo(rec)
  const str = (v: unknown) => (v === null || v === undefined ? null : String(v))
  return {
    id: jobId,
    name: String(rec.Job_Name ?? ''),
    owner: owner(rec.Job_Owner),
    state: String(rec.job_state ?? 'U'),
    queue: queue.split('@')[0]!,
    pbsServer,
    movedTo: queue.includes('@') ? queue.split('@')[1]! : null,
    project: str(rec.project),
    comment: str(rec.comment),
    requested: parseResources(rl),
    used: parseResources(usedRaw),
    select: str(rl.select),
    nodes: execHostNodes(rec.exec_host).length ? execHostNodes(rec.exec_host) : execVnodeNodes(rec.exec_vnode),
    ctime: parsePbsDate(rec.ctime, zone),
    qtime: parsePbsDate(rec.qtime, zone),
    stime: parsePbsDate(rec.stime, zone),
    mtime: parsePbsDate(rec.mtime, zone),
    obittime: parsePbsDate(rec.obittime, zone),
    exitStatus: parseIntOrNull(rec.Exit_status),
    runCount: parseIntOrNull(rec.run_count),
    workdir: str(vars.PBS_O_WORKDIR),
    ...orcaTagOf(vars),
    outputPath: str(rec.Output_Path),
    errorPath: str(rec.Error_Path),
    isArray: array !== null,
    array,
    subjobs: [],
    gpuUsage: parseGpuUsage(usedRaw.gpu_usage),
    fromHistory
  }
}

/** Every top-level job in a `qstat -f/-x -F json` document (array subjob rows are skipped). */
export function parseJobs(raw: string, pbsServer: string, zone = 'UTC', fromHistory = false): Job[] {
  const out: Job[] = []
  for (const [id, rec] of Object.entries(loadJobsDocument(raw))) {
    const r = asRecord(rec)
    if ('array_index' in r) continue
    try {
      out.push(jobFromRecord(id, r, pbsServer, zone, fromHistory))
    } catch (err) {
      // One odd record must not take the whole collection down.
      const queue = String(r.queue ?? '')
      out.push({
        id,
        name: String(r.Job_Name ?? id),
        owner: owner(r.Job_Owner),
        state: String(r.job_state ?? 'U'),
        queue: queue.split('@')[0]!,
        pbsServer,
        movedTo: queue.includes('@') ? queue.split('@')[1]! : null,
        comment: `could not parse this record: ${String((err as Error).message).slice(0, 200)}`,
        requested: {},
        used: {},
        nodes: [],
        isArray: false,
        subjobs: [],
        gpuUsage: [],
        fromHistory
      })
    }
  }
  return out
}

const ARRAY_ID_RE = /^(\d+)\[(\d*)\](\..*)?$/

/** `qstat -t -f -F json '<id>[]'` -> that array's subjobs only. */
export function parseSubjobs(raw: string, parentId: string, zone = 'UTC'): Subjob[] {
  const parentNum = ARRAY_ID_RE.exec(parentId)?.[1] ?? parentId.split('.')[0]
  const out: Subjob[] = []
  for (const [id, rec] of Object.entries(loadJobsDocument(raw))) {
    const r = asRecord(rec)
    if (!('array_index' in r)) continue
    const m = ARRAY_ID_RE.exec(id)
    if (!m || m[1] !== parentNum) continue
    out.push({
      id,
      index: Number(r.array_index),
      state: String(r.job_state ?? 'U'),
      nodes: execHostNodes(r.exec_host).length ? execHostNodes(r.exec_host) : execVnodeNodes(r.exec_vnode),
      stime: parsePbsDate(r.stime, zone),
      obittime: parsePbsDate(r.obittime, zone),
      exitStatus: parseIntOrNull(r.Exit_status),
      comment: r.comment === undefined ? null : String(r.comment)
    })
  }
  return out.sort((a, b) => a.index - b.index)
}

function recordScore(j: Job): number {
  // Higher wins: real record over M stub, then has a start time, then live over history.
  return (j.state === 'M' ? 0 : 4) + (j.stime ? 2 : 0) + (j.fromHistory ? 0 : 1)
}

/**
 * Collapse records of one job seen on several PBS servers. A job sent by a routing queue to a
 * peer server leaves an `M` stub on the first server and runs on the peer; the real record wins. Jobs
 * that exist only as a stub (the real record aged out) are dropped.
 */
export function mergeJobs(records: Iterable<Job>): Job[] {
  const byId = new Map<string, Job[]>()
  for (const j of records) byId.set(j.id, [...(byId.get(j.id) ?? []), j])
  const out: Job[] = []
  for (const candidates of byId.values()) {
    const best = candidates.reduce((a, b) => (recordScore(b) > recordScore(a) ? b : a))
    if (best.state === 'M') continue
    const stub = candidates.find((c) => c.state === 'M' && c.movedTo)
    out.push(stub && !best.movedTo ? { ...best, movedTo: stub.movedTo } : best)
  }
  return out
}

/** '0-16', '10-12,16', '0-73:2' -> sorted indices. */
export function parseIndexRanges(spec: string | null | undefined): number[] {
  const out = new Set<number>()
  if (!spec || spec.trim() === '-') return []
  for (let part of spec.split(',')) {
    part = part.trim()
    if (!part) continue
    let step = 1
    if (part.includes(':')) {
      const [p, s] = part.split(':')
      part = p!
      step = Math.max(Number(s), 1)
    }
    if (part.includes('-')) {
      const [lo, hi] = part.split('-').map(Number)
      for (let i = lo!; i <= hi!; i += step) out.add(i)
    } else out.add(Number(part))
  }
  return [...out].sort((a, b) => a - b)
}

/** Add placeholders for subjob indices PBS no longer (or not yet) lists. */
export function fillSubjobs(job: Job): void {
  if (!job.isArray || !job.array) return
  const submitted = parseIndexRanges(job.array.indicesSubmitted)
  if (!submitted.length) return
  const remaining = new Set(parseIndexRanges(job.array.indicesRemaining))
  const have = new Set(job.subjobs.map((s) => s.index))
  const [seqPart, ...rest] = job.id.split('.')
  const seq = seqPart!.replace('[]', '')
  const suffix = rest.join('.')
  for (const idx of submitted) {
    if (have.has(idx)) continue
    const id = `${seq}[${idx}]${suffix ? '.' + suffix : ''}`
    job.subjobs.push(
      remaining.has(idx)
        ? { id, index: idx, state: 'Q', nodes: [], placeholder: true }
        : { id, index: idx, state: 'X', nodes: [], placeholder: true, comment: 'finished; record no longer in PBS history' }
    )
  }
  job.subjobs.sort((a, b) => a.index - b.index)
}

// ---------------------------------------------------------------- nodes

export function classifyNodeState(state: string): NodeStatus {
  const s = state.toLowerCase()
  if (s.includes('down') || s.includes('state-unknown') || s.includes('stale')) return 'down'
  if (s.includes('offline')) return 'offline'
  if (s.includes('job-exclusive') || s.includes('resv-exclusive')) return 'exclusive'
  if (s.includes('busy')) return 'busy'
  if (s === 'free') return 'free'
  return 'other'
}

export function parseNodes(raw: string, pbsServer: string): PbsNode[] {
  const s = raw.trim()
  if (!s) return []
  const nodes = asRecord(asRecord(JSON.parse(s)).nodes)
  const out: PbsNode[] = []
  for (const [name, recRaw] of Object.entries(nodes)) {
    const rec = asRecord(recRaw)
    const avail = asRecord(rec.resources_available)
    const assigned = asRecord(rec.resources_assigned)
    let jobsRaw: unknown = rec.jobs ?? []
    if (typeof jobsRaw === 'string') jobsRaw = jobsRaw.split(',')
    const jobs = [...new Set((jobsRaw as unknown[]).map((j) => String(j).trim().split('/')[0]!).filter(Boolean))]
    const state = String(rec.state ?? '')
    out.push({
      name,
      pbsServer,
      state,
      status: classifyNodeState(state),
      pool: avail.node_pool === undefined ? null : String(avail.node_pool),
      ncpusAvail: parseIntOrNull(avail.ncpus) ?? 0,
      ncpusAssigned: parseIntOrNull(assigned.ncpus) ?? 0,
      ngpusAvail: parseIntOrNull(avail.ngpus) ?? 0,
      ngpusAssigned: parseIntOrNull(assigned.ngpus) ?? 0,
      memAvailKb: parseMemKb(avail.mem) ?? 0,
      memAssignedKb: parseMemKb(assigned.mem) ?? 0,
      jobs,
      resv: csv(rec.resv),
      comment: rec.comment === undefined ? null : String(rec.comment)
    })
  }
  return out
}

function mode(counts: Map<number, number>): number | null {
  let best: number | null = null
  let bestN = -1
  for (const [v, n] of counts) if (n > bestN) [best, bestN] = [v, n]
  return best
}

export function summarizePools(nodes: PbsNode[]): PoolSummary[] {
  const pools = new Map<string, PoolSummary & { _jobs: Set<string>; _c: Map<number, number>; _g: Map<number, number>; _m: Map<number, number> }>()
  for (const n of nodes) {
    const key = `${n.pbsServer}\u0000${n.pool ?? '(none)'}`
    let p = pools.get(key)
    if (!p) {
      p = {
        pbsServer: n.pbsServer,
        pool: n.pool ?? '(none)',
        nodesTotal: 0,
        free: 0,
        busy: 0,
        exclusive: 0,
        down: 0,
        offline: 0,
        other: 0,
        nodesIdle: 0,
        ncpusUsable: 0,
        ngpusUsable: 0,
        memUsableKb: 0,
        ncpusFree: 0,
        ngpusFree: 0,
        memFreeKb: 0,
        jobsRunning: 0,
        _jobs: new Set(),
        _c: new Map(),
        _g: new Map(),
        _m: new Map()
      }
      pools.set(key, p)
    }
    p.nodesTotal++
    p[n.status]++
    if (n.status !== 'down' && n.status !== 'offline') {
      p.ncpusUsable += n.ncpusAvail
      p.ngpusUsable += n.ngpusAvail
      p.memUsableKb += n.memAvailKb
      p.ncpusFree += Math.max(n.ncpusAvail - n.ncpusAssigned, 0)
      p.ngpusFree += Math.max(n.ngpusAvail - n.ngpusAssigned, 0)
      p.memFreeKb += Math.max(n.memAvailKb - n.memAssignedKb, 0)
      if (n.ncpusAssigned === 0 && n.ngpusAssigned === 0 && n.jobs.length === 0) p.nodesIdle++
    }
    n.jobs.forEach((j) => p!._jobs.add(j))
    p._c.set(n.ncpusAvail, (p._c.get(n.ncpusAvail) ?? 0) + 1)
    p._g.set(n.ngpusAvail, (p._g.get(n.ngpusAvail) ?? 0) + 1)
    p._m.set(n.memAvailKb, (p._m.get(n.memAvailKb) ?? 0) + 1)
  }
  return [...pools.values()].map(({ _jobs, _c, _g, _m, ...p }) => ({
    ...p,
    jobsRunning: _jobs.size,
    ncpusPerNode: mode(_c),
    ngpusPerNode: mode(_g),
    memPerNodeKb: mode(_m)
  }))
}

// ---------------------------------------------------------------- queues & server

export function parseQueues(raw: string, pbsServer: string): Queue[] {
  const s = raw.trim()
  if (!s) return []
  const queues = asRecord(asRecord(JSON.parse(s)).Queue)
  const out: Queue[] = []
  for (const [name, recRaw] of Object.entries(queues)) {
    const rec = asRecord(recRaw)
    const rmax = asRecord(rec.resources_max)
    const rmin = asRecord(rec.resources_min)
    const chunk = asRecord(rec.default_chunk)
    out.push({
      name,
      pbsServer,
      type: String(rec.queue_type ?? ''),
      enabled: parseBool(rec.enabled ?? 'True'),
      started: parseBool(rec.started ?? 'True'),
      priority: parseIntOrNull(rec.Priority),
      totalJobs: parseIntOrNull(rec.total_jobs) ?? 0,
      counts: parseStateCount(rec.state_count),
      fromRouteOnly: parseBool(rec.from_route_only ?? 'False'),
      routeDestinations: csv(rec.route_destinations),
      nodePool: chunk.node_pool === undefined ? null : String(chunk.node_pool),
      maxWalltimeS: parseWalltime(rmax.walltime),
      minWalltimeS: parseWalltime(rmin.walltime),
      maxNcpus: parseIntOrNull(rmax.ncpus),
      minNcpus: parseIntOrNull(rmin.ncpus),
      maxNgpus: parseIntOrNull(rmax.ngpus),
      minNgpus: parseIntOrNull(rmin.ngpus),
      maxMemKb: parseMemKb(rmax.mem),
      maxRunPerUser: pbsGenericLimit(rec.max_run),
      maxRunTotal: pbsAllLimit(rec.max_run),
      maxQueuedPerUser: pbsGenericLimit(rec.max_queued),
      aclUserEnable: parseBool(rec.acl_user_enable ?? 'False')
    })
  }
  return out
}

export function parseServer(raw: string, pbsServer: string): PbsServerInfo | null {
  const s = raw.trim()
  if (!s) return null
  const servers = asRecord(asRecord(JSON.parse(s)).Server)
  const first = Object.entries(servers)[0]
  if (!first) return null
  const rec = asRecord(first[1])
  const str = (v: unknown) => (v === null || v === undefined ? null : String(v))
  return {
    name: pbsServer || first[0],
    state: str(rec.server_state),
    totalJobs: parseIntOrNull(rec.total_jobs) ?? 0,
    counts: parseStateCount(rec.state_count),
    defaultQueue: str(rec.default_queue),
    jobHistoryDurationS: parseWalltime(rec.job_history_duration),
    pbsVersion: str(rec.pbs_version)
  }
}

// ---------------------------------------------------------------- reservations

export function parseReservations(raw: string, zone = 'UTC'): Reservation[] {
  const blocks: Record<string, string>[] = []
  let cur: Record<string, string> | null = null
  for (const line of raw.split('\n')) {
    if (line.startsWith('Resv ID:')) {
      cur = { id: line.slice(line.indexOf(':') + 1).trim() }
      blocks.push(cur)
      continue
    }
    if (!cur || !line.includes('=')) continue
    const i = line.indexOf('=')
    cur[line.slice(0, i).trim()] = line.slice(i + 1).trim()
  }
  return blocks
    .filter((b) => b.id)
    .map((b) => ({
      id: b.id!,
      name: b.Reserve_Name ?? null,
      owner: (b.Reserve_Owner ?? '').split('@')[0] || null,
      state: (b.reserve_state ?? '').replace('RESV_', '') || null,
      queue: b.queue ?? null,
      start: parsePbsDate(b.reserve_start, zone),
      end: parsePbsDate(b.reserve_end, zone),
      nodes: execVnodeNodes(b.resv_nodes),
      ncpus: parseIntOrNull(b['Resource_List.ncpus']),
      ngpus: parseIntOrNull(b['Resource_List.ngpus'])
    }))
}

// ---------------------------------------------------------------- account

const num = (s: string) => {
  const n = Number(s.replace(/,/g, ''))
  return Number.isFinite(n) ? n : null
}

/** A site's `myprojects` text (where the site provides one) -> projects with SU grant/used/balance. */
export function parseProjects(raw: string): Project[] {
  const projects = new Map<string, Project>()
  let current: Project | null = null
  let lastField: string | null = null
  let tableFor: string | null = null
  let tableKind: 'balance' | 'breakdown' | null = null
  for (const line of raw.split('\n')) {
    if (!line.trim()) {
      lastField = null
      continue
    }
    let m = /^Project\s+(\S+)\s+balance as of\s+(.+?)\s*$/.exec(line)
    if (m) {
      ;[tableFor, tableKind] = [m[1]!, 'balance']
      const p = projects.get(tableFor)
      if (p) p.balanceAsOf = m[2]!
      current = null
      continue
    }
    m = /^Project\s+(\S+)\s+SU Usage breakdown/.exec(line)
    if (m) {
      ;[tableFor, tableKind] = [m[1]!, 'breakdown']
      current = null
      continue
    }
    if (line.startsWith('|') && tableFor && projects.has(tableFor)) {
      const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim())
      const p = projects.get(tableFor)!
      if (tableKind === 'balance' && cells[0] === 'SU' && cells.length >= 5) {
        ;[p.grant, p.used, p.balance, p.inDoubt] = cells.slice(1, 5).map(num)
      } else if (tableKind === 'breakdown' && cells.length >= 4) {
        if (cells[0]!.startsWith('CPU')) p.cpuSu = num(cells[3]!)
        else if (cells[0]!.startsWith('GPU')) p.gpuSu = num(cells[3]!)
      }
      continue
    }
    if (line.startsWith('+') || line.startsWith('In doubt')) continue
    m = /^Project\t?\s*:\s*(\S+)/.exec(line)
    if (m && !line.includes('balance') && !line.includes('breakdown')) {
      current = { code: m[1]! }
      projects.set(current.code, current)
      lastField = null
      continue
    }
    if (!current) continue
    m = /^([A-Za-z.]+)\t?\s*:\s*(.*)$/.exec(line)
    if (m) {
      lastField = m[1]!
      const value = m[2]!.trim()
      if (lastField === 'ExpDate') current.expires = value
      else if (lastField === 'P.Title') current.title = value
      continue
    }
    if ((line[0] === ' ' || line[0] === '\t') && lastField === 'P.Title') {
      current.title = `${current.title ?? ''} ${line.trim()}`.trim()
    }
  }
  return [...projects.values()]
}

const SIZE_RE = /^([0-9]+(?:\.[0-9]+)?)([kmgtpKMGTP]?)[bB]?$/
const GRACE_RE = /^(-|none|\d+days?|\d+d\S*|\d+h\S*|\d+m\d+s|\d+s|\d+:\d+\S*)$/i
const BYTES: Record<string, number> = { '': 1024, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4, p: 1024 ** 5 }
const COUNTS: Record<string, number> = { '': 1, k: 1e3, m: 1e6, g: 1e9, t: 1e12, p: 1e15 }

function sizeOf(tok: string, table: Record<string, number>): number | null {
  const m = SIZE_RE.exec(tok)
  return m ? Math.trunc(Number(m[1]) * table[m[2]!.toLowerCase()]!) : null
}

/** `quota -s` and `lfs quota -h` text -> per-user quotas. */
export function parseQuota(raw: string): Quota[] {
  const out: Quota[] = []
  let userSection = false
  let pendingFs: string | null = null
  for (const line of raw.split('\n')) {
    const s = line.trim()
    if (!s) continue
    const h = /^Disk quotas for (user|usr|group|grp)\b/i.exec(s)
    if (h) {
      userSection = ['user', 'usr'].includes(h[1]!.toLowerCase())
      pendingFs = null
      continue
    }
    if (!userSection || s.startsWith('Filesystem') || s.startsWith('quota:') || s.endsWith('quota setting')) continue
    const tokens = s.split(/\s+/)
    let fs: string | null
    let values: string[]
    const isValue = (t: string) => SIZE_RE.test(t) || GRACE_RE.test(t)
    if (!isValue(tokens[0]!)) {
      fs = tokens[0]!
      values = tokens.slice(1)
      if (!values.length) {
        pendingFs = fs
        continue
      }
    } else {
      fs = pendingFs
      values = tokens
      pendingFs = null
    }
    if (!fs) continue
    const nums = values.filter((t) => !GRACE_RE.test(t))
    if (nums.length < 6) continue
    const base = fs.split(':').pop()!
    out.push({
      name: base.startsWith('/scratch') ? 'scratch' : base.startsWith('/home') ? 'home' : base.replace(/^\/+/, '').split('/')[0] || base,
      path: fs,
      usedBytes: sizeOf(nums[0]!, BYTES),
      quotaBytes: sizeOf(nums[1]!, BYTES),
      limitBytes: sizeOf(nums[2]!, BYTES),
      filesUsed: sizeOf(nums[3]!, COUNTS),
      filesQuota: sizeOf(nums[4]!, COUNTS)
    })
  }
  return out
}

/**
 * One folder's `@@DF` (`df -Pk` last line) and optional `@@LFS` (`lfs quota -h -u`) output ->
 * free space and quota. Without a Lustre quota, a `quota -s` entry for the same file system
 * (by device or mount) supplies it.
 */
export function parseFolderUsage(alias: string, path: string, raw: string, quotas: Quota[] = []): FolderUsage {
  if (/^MISSING\s*$/m.test(raw)) return { alias, path, exists: false }
  const df = /@@DF\n([^\n]*)/.exec(raw)?.[1]?.trim().split(/\s+/) ?? []
  // Filesystem 1024-blocks Used Available Capacity Mounted-on
  const [fs, size, , avail, , ...mountParts] = df
  const mount = mountParts.join(' ') || null
  const kb = (v?: string) => (v && /^\d+$/.test(v) ? Number(v) * 1024 : null)
  const out: FolderUsage = { alias, path, exists: true, mount, fsSizeBytes: kb(size), fsFreeBytes: kb(avail) }
  const lfs = raw.includes('@@LFS') ? parseQuota(raw.slice(raw.indexOf('@@LFS') + 5)) : []
  const q = lfs[0] ?? quotas.find((x) => (fs && x.path === fs) || (mount && (x.path === mount || x.path.endsWith(`:${mount}`))))
  if (q) Object.assign(out, { usedBytes: q.usedBytes, quotaBytes: q.quotaBytes, limitBytes: q.limitBytes, filesUsed: q.filesUsed, filesQuota: q.filesQuota })
  return out
}
