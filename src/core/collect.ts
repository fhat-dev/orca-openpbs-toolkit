// One poll = one SSH round trip: a batched, read-only shell script whose sections are
// delimited by markers, then parsed into a Snapshot.
import type { ClusterRules, Job, PbsNode, Profile, Snapshot } from './types.ts'
import { parseQueueRules, parseServerRules, type Me } from './pbs/rules.ts'
import {
  fillSubjobs,
  isFinished,
  mergeJobs,
  parseJobs,
  parseNodes,
  parseProjects,
  parseQueues,
  parseQuota,
  parseFolderUsage,
  parseReservations,
  parseServer,
  parseSubjobs,
  summarizePools,
  QstatParseError
} from './pbs/parse.ts'
import { expandFolder, scratchFor } from './profiles.ts'

export interface ExecResult {
  code: number | null
  stdout: string
  stderr: string
}

/** Anything that can run a shell script on the login node (the SSH pool, or a test double). */
export type RemoteRunner = (script: string, opts?: { timeoutMs?: number }) => Promise<ExecResult>

export interface Section {
  name: string
  stdout: string
  stderr: string
  rc: number
}

const MARK = '@@OPBS'

/** POSIX-sh single quoting. */
export function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`
}

/** A script that runs each command and prints its stdout, stderr and exit code between markers. */
export function batchScript(commands: { name: string; argv: string[] }[]): string {
  const lines = [
    'T=$(mktemp -d 2>/dev/null || { mkdir -p "/tmp/opbs.$$"; echo "/tmp/opbs.$$"; })',
    `run() { n=$1; shift; "$@" >"$T/o" 2>"$T/e" </dev/null; rc=$?; printf '\\n${MARK}:%s:OUT@@\\n' "$n"; cat "$T/o"; printf '\\n${MARK}:%s:ERR@@\\n' "$n"; head -c 4000 "$T/e"; printf '\\n${MARK}:%s:END:%d@@\\n' "$n" "$rc"; }`
  ]
  for (const c of commands) lines.push(`run ${shq(c.name)} ${c.argv.map(shq).join(' ')}`)
  lines.push('rm -rf "$T"')
  return lines.join('\n') + '\n'
}

export function parseSections(stdout: string): Map<string, Section> {
  const out = new Map<string, Section>()
  const re = new RegExp(`\\n${MARK}:([^:\\n]+):OUT@@\\n([\\s\\S]*?)\\n${MARK}:\\1:ERR@@\\n([\\s\\S]*?)\\n${MARK}:\\1:END:(-?\\d+)@@`, 'g')
  for (const m of ('\n' + stdout).matchAll(re)) {
    out.set(m[1]!, { name: m[1]!, stdout: m[2]!, stderr: m[3]!, rc: Number(m[4]) })
  }
  return out
}

const at = (p: Profile, server: string) => (server === p.defaultPbsServer && p.pbsServers.length === 1 ? [] : [`@${server}`])
const bin = (p: Profile, tool: string) => `${p.pbsBin ?? '/opt/pbs/bin'}/${tool}`

/** $1 is a folder path; a leading literal $HOME is expanded here, never by a quoting layer. */
const FOLDER_USAGE = [
  'd=$1',
  `case $d in '$HOME'*) d="$HOME\${d#'$HOME'}" ;; esac`,
  '[ -d "$d" ] || { echo MISSING; exit 0; }',
  'echo @@DF; df -Pk "$d" 2>/dev/null | tail -n 1',
  'if command -v lfs >/dev/null 2>&1; then echo @@LFS; lfs quota -h -u "$(id -un)" "$d" 2>&1; fi',
  'true'
].join('\n')

export interface CollectPlan {
  jobs: boolean
  cluster: boolean
  account: boolean
}

export function collectCommands(p: Profile, plan: CollectPlan): { name: string; argv: string[] }[] {
  const cmds: { name: string; argv: string[] }[] = []
  for (const s of p.pbsServers) {
    // -x: live + finished within the history window. Never -u: it silently switches to text.
    if (plan.jobs) cmds.push({ name: `qstat_x.${s}`, argv: [bin(p, 'qstat'), '-x', '-f', '-F', 'json', ...at(p, s)] })
    if (plan.cluster) {
      cmds.push({ name: `qstat_Q.${s}`, argv: [bin(p, 'qstat'), '-Q', '-f', '-F', 'json', ...at(p, s)] })
      cmds.push({ name: `qstat_B.${s}`, argv: [bin(p, 'qstat'), '-B', '-f', '-F', 'json', s] })
      const nodes = [bin(p, 'pbsnodes'), '-a', '-F', 'json']
      if (p.pbsServers.length > 1 && s !== p.defaultPbsServer) nodes.push('-s', s)
      cmds.push({ name: `pbsnodes.${s}`, argv: nodes })
    }
  }
  if (plan.cluster) cmds.push({ name: 'pbs_rstat', argv: [bin(p, 'pbs_rstat'), '-f'] })
  if (plan.account) {
    // Site-specific allocation report; absent on most clusters, which leaves projects empty.
    cmds.push({ name: 'myprojects', argv: ['bash', '-lc', 'command -v myprojects >/dev/null || exit 127; myprojects 2>&1'] })
    const scratch = scratchFor(p)
    cmds.push({ name: 'quota', argv: ['bash', '-lc', `quota -s 2>&1${scratch ? `; lfs quota -h ${shq(scratch)} 2>&1` : ''}`] })
    // Each work folder: its file system's free space, and the user's Lustre quota there if any.
    for (const f of p.folders ?? []) cmds.push({ name: `folder.${f.alias}`, argv: ['sh', '-c', FOLDER_USAGE, 'sh', expandFolder(p, f.path)] })
  }
  return cmds
}

const STATE_ORDER: Record<string, number> = { R: 0, B: 0, E: 1, Q: 2, W: 3, H: 4, S: 5, T: 6 }

export function sortJobs(jobs: Job[]): Job[] {
  const t = (j: Job) => j.stime ?? j.qtime ?? j.ctime ?? 0
  const active = jobs.filter((j) => !isFinished(j.state)).sort((a, b) => (STATE_ORDER[a.state] ?? 8) - (STATE_ORDER[b.state] ?? 8) || t(b) - t(a))
  const done = jobs.filter((j) => isFinished(j.state)).sort((a, b) => (b.obittime ?? b.mtime ?? 0) - (a.obittime ?? a.mtime ?? 0))
  return [...active, ...done]
}

const MAX_ARRAYS = 25

/**
 * Run one collection. `prev` supplies the parts this plan skips (cluster info, account),
 * so a jobs-only poll still yields a complete snapshot.
 */
export async function collect(p: Profile, run: RemoteRunner, plan: CollectPlan, prev?: Snapshot | null): Promise<Snapshot> {
  const t0 = Date.now()
  const zone = p.timezone ?? 'UTC'
  const errors: string[] = []
  const snap: Snapshot = {
    profile: p.name,
    host: p.host,
    collectedAt: t0,
    durationMs: 0,
    ok: true,
    errors,
    jobs: prev?.jobs ?? [],
    info: prev?.info ?? { servers: [], pools: [], queues: [], reservations: [] },
    projects: prev?.projects,
    quotas: prev?.quotas,
    folders: prev?.folders,
    accountCollectedAt: prev?.accountCollectedAt ?? null
  }
  const res = await run(batchScript(collectCommands(p, plan)), { timeoutMs: 120_000 })
  const sections = parseSections(res.stdout)
  if (!sections.size) {
    snap.ok = false
    errors.push(`collection produced no output (exit ${res.code}): ${res.stderr.trim().split('\n').pop() ?? ''}`.trim())
    // Every job is a copy of the last poll's.
    snap.jobsComplete = false
    snap.staleServers = [...new Set(snap.jobs.map((j) => j.pbsServer))]
    snap.durationMs = Date.now() - t0
    return snap
  }
  const sec = (name: string, what: string): Section | null => {
    const s = sections.get(name)
    if (!s) {
      errors.push(`${what}: no output`)
      return null
    }
    return s
  }

  if (plan.jobs) {
    const records: Job[] = []
    const failed = new Set<string>()
    for (const s of p.pbsServers) {
      const r = sec(`qstat_x.${s}`, `qstat -x @${s}`)
      if (!r) {
        failed.add(s)
        continue
      }
      // qstat exits non-zero with a valid body when, e.g., one array has no subjobs left.
      if (r.rc !== 0 && !r.stdout.trim().startsWith('{')) {
        errors.push(`qstat -x @${s}: rc=${r.rc} ${r.stderr.trim().slice(0, 200)}`)
        failed.add(s)
        continue
      }
      try {
        records.push(...parseJobs(r.stdout, s, zone, true))
      } catch (err) {
        errors.push(`qstat -x @${s}: ${(err as Error).message}`)
        failed.add(s)
      }
    }
    const jobs = mergeJobs(records).filter((j) => !j.owner || j.owner === p.user)
    // A server that did not answer: keep what we last knew of its jobs instead of losing them
    // (a routed job lives on the peer server; without it only the stub remains, and is dropped).
    if (failed.size && prev) {
      const have = new Set(jobs.map((j) => j.id))
      for (const j of prev.jobs) if (failed.has(j.pbsServer) && !have.has(j.id)) jobs.push(j)
    }
    snap.jobsComplete = failed.size === 0
    if (failed.size) snap.staleServers = [...failed]
    const prevById = new Map((prev?.jobs ?? []).map((j) => [j.id, j]))
    // Live arrays first: their subjobs change; finished ones only fill in history.
    const arrays = jobs.filter((j) => j.isArray).sort((a, b) => Number(isFinished(a.state)) - Number(isFinished(b.state)))
    const queried = arrays.slice(0, MAX_ARRAYS)
    const known = new Set<Job>()
    if (queried.length) {
      const cmds = queried.map((j, i) => ({
        name: `sub.${i}`,
        argv: [bin(p, 'qstat'), ...(isFinished(j.state) ? ['-x'] : []), '-t', '-f', '-F', 'json', `${j.id}@${j.pbsServer}`]
      }))
      try {
        const sub = parseSections((await run(batchScript(cmds), { timeoutMs: 60_000 })).stdout)
        queried.forEach((j, i) => {
          const s = sub.get(`sub.${i}`)
          if (!s || !s.stdout.trim().startsWith('{')) return
          try {
            j.subjobs = parseSubjobs(s.stdout, j.id, zone)
            known.add(j)
          } catch (err) {
            if (!(err instanceof QstatParseError)) throw err
            errors.push(`qstat -t ${j.id}: ${err.message}`)
          }
        })
      } catch (err) {
        errors.push(`array subjobs: ${(err as Error).message}`)
      }
    }
    for (const j of arrays) {
      // Placeholders only from a real subjob listing; otherwise keep the last known states
      // rather than guessing that unlisted indices finished.
      if (known.has(j)) fillSubjobs(j)
      else if (prevById.get(j.id)?.subjobs.length) j.subjobs = prevById.get(j.id)!.subjobs
    }
    snap.jobs = sortJobs(jobs)
  }

  if (plan.cluster) {
    const info = { servers: [] as Snapshot['info']['servers'], pools: [] as Snapshot['info']['pools'], queues: [] as Snapshot['info']['queues'], reservations: [] as Snapshot['info']['reservations'] }
    const nodes: PbsNode[] = []
    const me: Me = { user: p.user, projects: p.projects.map((x) => x.code) }
    const rules: ClusterRules = { servers: [], queues: [], serversOk: [], nodesOk: [], resvPools: {} }
    for (const s of p.pbsServers) {
      const tryParse = (name: string, what: string, fn: (out: string) => void): boolean => {
        const r = sec(name, what)
        if (!r) return false
        if (r.rc !== 0) {
          errors.push(`${what}: rc=${r.rc} ${r.stderr.trim().slice(0, 200)}`)
          return false
        }
        try {
          fn(r.stdout)
          return true
        } catch (err) {
          errors.push(`${what}: parse error: ${(err as Error).message}`)
          return false
        }
      }
      const qOk = tryParse(`qstat_Q.${s}`, `qstat -Q @${s}`, (o) => {
        info.queues.push(...parseQueues(o, s))
        rules.queues.push(...parseQueueRules(o, s, me))
      })
      const bOk = tryParse(`qstat_B.${s}`, `qstat -B ${s}`, (o) => {
        const srv = parseServer(o, s)
        if (srv) info.servers.push(srv)
        const sr = parseServerRules(o, s, me)
        if (sr) rules.servers.push(sr)
      })
      if (qOk && bOk) rules.serversOk.push(s)
      if (tryParse(`pbsnodes.${s}`, `pbsnodes ${s}`, (o) => nodes.push(...parseNodes(o, s)))) rules.nodesOk.push(s)
    }
    const r = sections.get('pbs_rstat')
    if (r && r.rc === 0) {
      try {
        info.reservations = parseReservations(r.stdout, zone)
        rules.resvOk = true
      } catch (err) {
        errors.push(`pbs_rstat: parse error: ${(err as Error).message}`)
      }
    }
    info.pools = summarizePools(nodes)
    // Which pools each reservation holds, so facts can tell maintenance from a small booking.
    const poolOf = new Map(nodes.map((n) => [n.name, `${n.pool ?? '(none)'}@${n.pbsServer}`]))
    for (const rv of info.reservations) {
      const per: Record<string, number> = {}
      for (const n of rv.nodes) {
        const key = poolOf.get(n)
        if (key) per[key] = (per[key] ?? 0) + 1
      }
      rules.resvPools[rv.id] = per
    }
    snap.info = { ...info, rules }
  }

  if (plan.account) {
    const mp = sections.get('myprojects')
    if (mp && mp.rc === 0) {
      try {
        snap.projects = parseProjects(mp.stdout)
      } catch (err) {
        errors.push(`myprojects: ${(err as Error).message}`)
      }
    }
    const q = sections.get('quota')
    if (q) {
      try {
        snap.quotas = parseQuota(q.stdout)
      } catch (err) {
        errors.push(`quota: ${(err as Error).message}`)
      }
    }
    if (p.folders?.length) {
      snap.folders = p.folders.map((f) => {
        const s = sections.get(`folder.${f.alias}`)
        try {
          return s ? parseFolderUsage(f.alias, expandFolder(p, f.path), s.stdout, snap.quotas ?? []) : { alias: f.alias, path: f.path, exists: true }
        } catch (err) {
          errors.push(`folder ${f.alias}: ${(err as Error).message}`)
          return { alias: f.alias, path: f.path, exists: true }
        }
      })
    }
    snap.accountCollectedAt = t0
  }

  snap.ok = errors.length === 0
  snap.durationMs = Date.now() - t0
  return snap
}
