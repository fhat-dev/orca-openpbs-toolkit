// `opbs`: the command agents (and people) run. Talks to the Orca worker over the local
// broker for anything that touches the cluster; reads snapshots and events straight from
// ~/.openpbs-toolkit for the rest. Bundled to dist/opbs.mjs; shim in ~/.openpbs-toolkit/bin.
import { readFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { BrokerUnavailable, RpcError, call } from '../core/broker.ts'
import { getProfile, loadProfiles } from '../core/profiles.ts'
import { formatJumps, parseJumpList } from '../core/route.ts'
import { findJob, readEvents, sameJob, summarizeSubjobs } from '../core/events.ts'
import { readLatest } from '../core/store.ts'
import { isFinished } from '../core/pbs/parse.ts'
import { describeExit, formatWalltime } from '../core/pbs/units.ts'
import type { Job, JobEvent, Profile, Snapshot, Watch } from '../core/types.ts'
import type { SubmitResult } from '../worker/service.ts'
import { LOG_CHUNK, type LogRead } from '../core/livelog.ts'
import { StringDecoder } from 'node:string_decoder'
import { arraySize, factsFiles, loadFacts, readChanges, type AdviseRequest } from '../core/facts.ts'
import { fmtTime } from '../core/factlabels.ts'
import { SkillError, bundledSkillDir, chooseTargets, findPluginRoot, installSkill, skillStatus, skillTargets, uninstallSkill, type SkillStatus } from '../core/skill.ts'
import { fileURLToPath } from 'node:url'
import type { FactsView } from '../worker/service.ts'

const VERSION = '0.1.0'

// ---------------------------------------------------------------- arg parsing

interface Args {
  _: string[]
  flags: Record<string, string | boolean>
  rest: string[]
}

const BOOL_FLAGS = new Set(['force', 'stdin', 'ack', 'changes', 'path', 'stderr', 'enabled', 'no-ssh-config', 'json', 'help', 'h', 'f', 'follow', 'refresh', 'cluster', 'account', 'no-tee', 'no-watch', 'no-push', 'push', 'remote', 'password', 'password-stdin', 'all', 'disabled', 'restrict', 'no-restrict'])
/** Flags whose value is optional: `--key` alone, or `--key ~/.ssh/id_hpc`. */
const OPTIONAL_VALUE = new Set(['key'])

function parseArgs(argv: string[]): Args {
  const out: Args = { _: [], flags: {}, rest: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--') {
      out.rest = argv.slice(i + 1)
      break
    }
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split(/=(.*)/s, 2)
      if (v !== undefined) out.flags[k!] = v
      else if (BOOL_FLAGS.has(k!)) out.flags[k!] = true
      else if (OPTIONAL_VALUE.has(k!) && (i + 1 >= argv.length || argv[i + 1]!.startsWith('-'))) out.flags[k!] = true
      else out.flags[k!] = argv[++i] ?? ''
    } else if (a.startsWith('-') && a.length > 1 && !/^-\d/.test(a)) {
      const k = a.slice(1)
      if (BOOL_FLAGS.has(k)) out.flags[k] = true
      else out.flags[k] = argv[++i] ?? ''
    } else out._.push(a)
  }
  return out
}

const str = (a: Args, ...keys: string[]) => {
  for (const k of keys) if (typeof a.flags[k] === 'string') return a.flags[k] as string
  return undefined
}
const bool = (a: Args, ...keys: string[]) => keys.some((k) => a.flags[k] === true)

class UsageError extends Error {}

function die(message: string, code = 1): never {
  process.stderr.write(`opbs: ${message}\n`)
  process.exit(code)
}

function print(v: unknown, json: boolean, human: () => string): void {
  process.stdout.write(json ? JSON.stringify(v, null, 2) + '\n' : human() + '\n')
}

function parseDuration(s: string | undefined, fallbackMs: number): number {
  if (!s) return fallbackMs
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/.exec(s.trim())
  if (!m) throw new UsageError(`bad duration "${s}" (e.g. 90s, 30m, 4h)`)
  const mult = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[(m[2] ?? 's') as 'ms']
  return Number(m[1]) * mult
}

function resolveProfile(a: Args): Profile {
  const name = str(a, 'profile', 'p')
  const p = getProfile(name)
  if (!p) {
    const names = loadProfiles().profiles.map((x) => x.name)
    die(name ? `no profile "${name}" (have: ${names.join(', ') || 'none'})` : names.length ? `several profiles (${names.join(', ')}); pass --profile or set a default (opbs profile default <name>)` : 'no profile yet: add one in the OpenPBS panel in Orca, or `opbs profile add`', 5)
  }
  return p
}

/** Identity of the calling agent, so a watch can wake it. */
function callerIdentity() {
  return {
    terminalId: process.env.OPENPBS_ORCA_TERMINAL || process.env.ORCA_TERMINAL_ID || undefined,
    sessionId: process.env.ORCA_AGENT_SESSION_ID || undefined,
    cwd: process.cwd()
  }
}

// ---------------------------------------------------------------- formatting

const ago = (ms: number | null | undefined) => {
  if (!ms) return '-'
  const s = Math.round((Date.now() - ms) / 1000)
  if (s < 90) return `${s}s ago`
  if (s < 5400) return `${Math.round(s / 60)}m ago`
  if (s < 172800) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86400)}d ago`
}

function table(rows: string[][]): string {
  if (!rows.length) return ''
  const w = rows[0]!.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? '').length)))
  return rows.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(w[i]!))).join('  ')).join('\n')
}

function jobRow(j: Job): string[] {
  const res = `${j.requested.ngpus ? `${j.requested.ngpus}g ` : ''}${j.requested.ncpus ?? '?'}c`
  const wall = `${formatWalltime(j.used.walltimeS)}/${formatWalltime(j.requested.walltimeS)}`
  const tail = isFinished(j.state) ? `exit ${j.exitStatus ?? '?'} ${ago(j.obittime)}` : j.state === 'Q' ? `queued ${ago(j.qtime)}` : (j.comment ?? '').slice(0, 50)
  return [j.id, j.name.slice(0, 24), j.state, j.queue, res, wall, j.isArray && j.subjobs.length ? `[${summarizeSubjobs(j)}] ${tail}` : tail]
}

function jobDetail(j: Job, p: Profile): string {
  const lines = [
    `${j.id}  ${j.name}  (profile ${p.name}, ${p.host})`,
    `state      ${j.state}${j.movedTo ? ` (routed to ${j.movedTo})` : ''}   queue ${j.queue}   server ${j.pbsServer}   project ${j.project ?? '-'}`,
    `requested  ${j.requested.ngpus ?? 0} GPU, ${j.requested.ncpus ?? '?'} CPU, ${j.requested.memKb ? Math.round(j.requested.memKb / 1048576) + ' GB' : '?'} mem, walltime ${formatWalltime(j.requested.walltimeS)}${j.select ? `   select=${j.select}` : ''}`,
    `used       walltime ${formatWalltime(j.used.walltimeS)}, cput ${formatWalltime(j.used.cputS)}, mem ${j.used.memKb ? Math.round(j.used.memKb / 1048576) + ' GB' : '-'}`,
    `times      queued ${j.qtime ? new Date(j.qtime).toLocaleString() : '-'}, started ${j.stime ? new Date(j.stime).toLocaleString() : '-'}, ended ${j.obittime ? new Date(j.obittime).toLocaleString() : '-'}`
  ]
  if (j.nodes.length) lines.push(`nodes      ${j.nodes.join(', ')}`)
  if (isFinished(j.state)) lines.push(`outcome    ${describeExit(j.exitStatus)} (scheduler outcome; check the log for the program's own result)`)
  if (j.comment) lines.push(`comment    ${j.comment}`)
  if (j.gpuUsage.length) lines.push(`gpus       ${j.gpuUsage.map((g) => `${g.host}#${g.index} sm ${g.smUtilAvg ?? '?'}% mem ${g.maxMemUsedMb ?? '?'}MB`).join('; ')}`)
  if (j.isArray && j.subjobs.length) {
    lines.push(`subjobs    ${summarizeSubjobs(j)}`)
    const failed = j.subjobs.filter((s) => isFinished(s.state) && s.exitStatus && s.exitStatus !== 0)
    if (failed.length) lines.push(`failed     ${failed.slice(0, 20).map((s) => `${s.index}:${s.exitStatus}`).join(' ')}`)
  }
  lines.push(`output     ${j.outputPath ?? '-'}`)
  lines.push(`next       opbs log ${j.id}${p.name !== loadProfiles().defaultProfile ? ` --profile ${p.name}` : ''}`)
  return lines.join('\n')
}

async function snapshot(a: Args, p: Profile): Promise<Snapshot | null> {
  if (bool(a, 'refresh')) await call('refresh', { profile: p.name, cluster: bool(a, 'cluster') })
  return readLatest(p.name)
}

// ---------------------------------------------------------------- commands

async function readPassword(a: Args): Promise<string> {
  if (bool(a, 'password-stdin')) return readFileSync(0, 'utf8').replace(/\r?\n$/, '')
  if (!process.stdin.isTTY) throw new UsageError('no terminal to read the password from; use --password-stdin, or set it in the OpenPBS panel in Orca')
  process.stderr.write('Cluster password (not echoed): ')
  return new Promise((resolve, reject) => {
    const stdin = process.stdin
    let pw = ''
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf8')
    const onData = (ch: string) => {
      for (const c of ch) {
        if (c === '\r' || c === '\n') {
          stdin.setRawMode(false)
          stdin.pause()
          stdin.off('data', onData)
          process.stderr.write('\n')
          return resolve(pw)
        }
        if (c === '\u0003') {
          stdin.setRawMode(false)
          process.stderr.write('\n')
          return reject(new UsageError('cancelled'))
        }
        if (c === '\u007f' || c === '\b') pw = pw.slice(0, -1)
        else pw += c
      }
    }
    stdin.on('data', onData)
  })
}

async function cmdProfile(a: Args): Promise<void> {
  const sub = a._[1] ?? 'list'
  const json = bool(a, 'json')
  if (sub === 'list') {
    const r = await call<{ defaultProfile?: string; profiles: (Profile & { status: { state: string; message?: string } | null; hasPassword: boolean; locked: boolean })[] }>('profiles').catch((err) => {
      if (!(err instanceof BrokerUnavailable)) throw err
      const f = loadProfiles()
      return { offline: true, defaultProfile: f.defaultProfile, profiles: f.profiles.map((p) => ({ ...p, status: null, hasPassword: false, locked: false })) }
    })
    return print(r, json, () =>
      r.profiles.length
        ? table([
            ['', 'NAME', 'AUTH', 'USER@HOST', 'PROJECTS', 'CONNECTION'],
            ...r.profiles.map((p) => [
              p.name === r.defaultProfile ? '*' : '',
              p.name,
              p.auth ?? 'password',
              `${p.user}@${p.host}${p.jumps?.length ? ` via ${formatJumps(p.jumps)}` : ''}`,
              p.projects.map((x) => (x.code === p.defaultProject ? `${x.code}*` : x.code)).join(',') || '-',
              'offline' in r ? '(Orca not running)' : p.locked ? 'LOCKED (password rejected)' : p.auth !== 'key' && !p.hasPassword ? 'no password' : p.status ? `${p.status.state}${p.status.message ? `: ${p.status.message}` : ''}` : 'not connected yet'
            ])
          ])
        : 'No profiles. Add one: opbs profile add --name hpc --host <login-host> --user <user> [--key [PATH] | --password]'
    )
  }
  if (sub === 'add' || sub === 'update') {
    const name = str(a, 'name') ?? a._[2]
    if (!name) throw new UsageError(PROFILE_ADD_USAGE)
    const existing = getProfile(name)
    if (!existing && (!str(a, 'host') || !str(a, 'user'))) throw new UsageError(PROFILE_ADD_USAGE)
    // --key [PATH] or --auth key: key login (agent, then key files); --password: a stored password.
    const keyFlag = a.flags.key
    const authFlag = str(a, 'auth')
    if (authFlag && authFlag !== 'key' && authFlag !== 'password') throw new UsageError('--auth key|password')
    const auth = keyFlag !== undefined || authFlag === 'key' ? 'key' : bool(a, 'password') || authFlag === 'password' ? 'password' : (existing?.auth ?? (existing ? 'password' : 'key'))
    const projects = str(a, 'project', 'projects')?.split(',').map((c) => ({ code: c.trim() })).filter((x) => x.code)
    // --jump a,b is ProxyJump a,b; 'none' clears it. Hosts may be ~/.ssh/config aliases.
    const jumpSpec = str(a, 'jump')
    let jumps = existing?.jumps
    try {
      if (jumpSpec !== undefined) jumps = parseJumpList(jumpSpec).map((j) => ({ ...j, keyPath: str(a, 'jump-key') }))
    } catch (err) {
      throw new UsageError((err as Error).message)
    }
    const profile = {
      name,
      user: str(a, 'user') ?? existing?.user ?? '',
      host: str(a, 'host') ?? existing?.host,
      port: str(a, 'port') ? Number(str(a, 'port')) : undefined,
      auth,
      keyPath: typeof keyFlag === 'string' && keyFlag ? keyFlag : undefined,
      pbsServers: str(a, 'pbs-servers')?.split(','),
      timezone: str(a, 'timezone'),
      pbsBin: str(a, 'pbs-bin'),
      folders: parseFolders(str(a, 'folders')),
      defaultFolder: str(a, 'default-folder'),
      restrictFolders: bool(a, 'no-restrict') ? false : bool(a, 'restrict') ? true : undefined,
      projects: projects ?? existing?.projects,
      defaultProject: str(a, 'default-project') ?? projects?.[0]?.code ?? existing?.defaultProject,
      jumps,
      sshConfig: bool(a, 'no-ssh-config') ? false : (existing?.sshConfig ?? true),
      enabled: bool(a, 'disabled') ? false : bool(a, 'enabled') ? true : undefined
    }
    const needPassword = auth === 'password' && (!existing || existing.auth === 'key' || bool(a, 'password-stdin'))
    const password = needPassword ? await readPassword(a) : undefined
    const saved = await call<Profile>('profile.save', { profile, password })
    process.stdout.write(`saved profile ${saved.name} (${saved.user}@${saved.host})\n`)
    const t = await call<{ ok: boolean; message: string }>('profile.test', { name: saved.name })
    process.stdout.write(t.ok ? `connection ok: ${t.message}\n` : `connection failed: ${t.message}\n`)
    return
  }
  const name = a._[2] ?? str(a, 'name', 'profile')
  if (!name) throw new UsageError(`opbs profile ${sub} <name>`)
  if (sub === 'set-password') {
    await call('profile.password', { name, password: await readPassword(a) })
    const t = await call<{ ok: boolean; message: string }>('profile.test', { name })
    process.stdout.write(t.ok ? `password stored; ${t.message}\n` : `password stored, but: ${t.message}\n`)
  } else if (sub === 'test') {
    const t = await call<{ ok: boolean; message: string }>('profile.test', { name })
    print(t, json, () => (t.ok ? `ok: ${t.message}` : `failed: ${t.message}`))
    if (!t.ok) process.exitCode = 1
  } else if (sub === 'remove') {
    await call('profile.remove', { name })
    process.stdout.write(`removed ${name} and its stored password\n`)
  } else if (sub === 'rename') {
    const to = a._[3] ?? str(a, 'to')
    if (!to) throw new UsageError('opbs profile rename <name> <new-name>')
    await call('profile.rename', { from: name, to })
    process.stdout.write(`renamed ${name} to ${to} (password, snapshot and watches moved)\n`)
  } else if (sub === 'default') {
    await call('profile.default', { name })
    process.stdout.write(`default profile: ${name}\n`)
  } else if (sub === 'forget-host-key') {
    await call('profile.forgetHostKey', { name })
    process.stdout.write(`forgot the pinned host key for ${name}; the next connection pins the new one\n`)
  } else throw new UsageError(`unknown: opbs profile ${sub}`)
}

async function cmdStatus(a: Args): Promise<void> {
  const p = resolveProfile(a)
  const s = await snapshot(a, p)
  const json = bool(a, 'json')
  if (!s) return print(null, json, () => `${p.name}: no snapshot yet (the Orca plugin polls every few minutes; \`opbs status --refresh\` collects now)`)
  const jobs = bool(a, 'all') ? s.jobs : [...s.jobs.filter((j) => !isFinished(j.state)), ...s.jobs.filter((j) => isFinished(j.state)).slice(0, 10)]
  print({ ...s, jobs }, json, () => {
    const head = `${p.name} (${p.host}) — snapshot ${ago(s.collectedAt)}${s.ok ? '' : `, with errors: ${s.errors.join('; ')}`}`
    if (!jobs.length) return `${head}\nNo jobs in PBS (live or within its history window).`
    return `${head}\n${table([['JOB', 'NAME', 'S', 'QUEUE', 'RES', 'WALL USED/REQ', 'NOTE'], ...jobs.map(jobRow)])}`
  })
}

async function cmdJob(a: Args): Promise<void> {
  const id = a._[1]
  if (!id) throw new UsageError('opbs job <job-id>')
  const p = resolveProfile(a)
  let s = await snapshot(a, p)
  let j = s && findJob(s.jobs, id)
  if (!j && !bool(a, 'refresh')) {
    await call('refresh', { profile: p.name })
    s = readLatest(p.name)
    j = s && findJob(s.jobs, id)
  }
  if (!j) die(`${id}: not in PBS on ${p.name} (live or history). PBS keeps finished jobs only for its history window.`, 4)
  print(j, bool(a, 'json'), () => jobDetail(j!, p))
}

async function cmdQueues(a: Args): Promise<void> {
  const p = resolveProfile(a)
  if (bool(a, 'refresh')) a.flags.cluster = true
  const s = await snapshot(a, p)
  if (!s?.info.queues.length) die(`${p.name}: no queue data yet; try \`opbs queues --refresh\``, 4)
  const json = bool(a, 'json')
  print(s.info, json, () => {
    const q = s.info.queues
      .filter((x) => x.enabled)
      .map((x) => [
        x.name,
        x.pbsServer,
        x.type.slice(0, 5),
        x.routeDestinations.length ? `→ ${x.routeDestinations.join(',')}` : `${x.minNgpus ?? 0}-${x.maxNgpus ?? '∞'} gpu, ${x.minNcpus ?? 1}-${x.maxNcpus ?? '∞'} cpu, ≤${formatWalltime(x.maxWalltimeS)}`,
        x.maxRunPerUser === null || x.maxRunPerUser === undefined ? '-' : String(x.maxRunPerUser),
        x.maxQueuedPerUser === null || x.maxQueuedPerUser === undefined ? '-' : String(x.maxQueuedPerUser),
        `${x.counts.running}R ${x.counts.queued}Q`
      ])
    const pools = s.info.pools.map((x) => [x.pool, x.pbsServer, `${x.nodesTotal} nodes`, `${x.ngpusFree}/${x.ngpusUsable} GPU free`, `${x.ncpusFree}/${x.ncpusUsable} CPU free`, `${x.down + x.offline} down`])
    return `Queues on ${p.name} (snapshot ${ago(s.collectedAt)}):\n${table([['QUEUE', 'SERVER', 'TYPE', 'LIMITS / ROUTE', 'RUN/USER', 'QUEUED/USER', 'NOW'], ...q])}\n\nNode pools:\n${table(pools)}`
  })
}

async function cmdSubmit(a: Args): Promise<void> {
  const target = a._[1]
  if (!target) throw new UsageError('opbs submit <script.pbs | --remote /path/on/cluster.pbs> [--cwd REMOTE_DIR] [--project CODE] [--no-tee] [--no-watch] [--no-push] [-- extra qsub args]')
  const p = resolveProfile(a)
  const remote = bool(a, 'remote')
  const req = {
    profile: p.name,
    script: remote ? undefined : readFileSync(target, 'utf8'),
    remotePath: remote ? target : undefined,
    name: basename(target),
    workdir: str(a, 'cwd'),
    in: str(a, 'in'),
    qsubArgs: a.rest,
    project: str(a, 'project'),
    tee: !bool(a, 'no-tee'),
    watch: bool(a, 'no-watch') ? (false as const) : { ...callerIdentity(), push: bool(a, 'no-push') ? false : undefined }
  }
  const r = await call<SubmitResult>('submit', req)
  print(r, bool(a, 'json'), () => {
    if (!r.ok) return `qsub failed on ${p.name}:\n$ ${r.command}\n${(r.stderr || r.stdout).trim()}`
    return [
      `submitted ${r.jobId} on ${p.name}${r.project ? ` (project ${r.project})` : ''}`,
      `runs in    ${r.workdir ?? '(home)'}${r.folder ? `   (folder ${r.folder})` : ''}`,
      `script     ${r.remoteScript}`,
      r.tee.injected ? `live log   ${r.liveLog}   → opbs log ${r.jobId} -f` : `live log   not added: ${r.tee.reason}`,
      r.watch ? `watching   yes — ${r.watch.terminalId || r.watch.sessionId ? 'events will be typed into this agent’s terminal when idle' : 'desktop notification; use `opbs wait` to block'}` : 'watching   no'
    ].join('\n')
  })
  if (!r.ok) process.exitCode = 1
}

async function cmdLog(a: Args): Promise<void> {
  const id = a._[1]
  if (!id) throw new UsageError('opbs log <job-id> [-n LINES] [-f] [--stderr]')
  const p = resolveProfile(a)
  const lines = Number(str(a, 'n', 'lines') ?? 200)
  const follow = bool(a, 'f', 'follow')
  const stream = bool(a, 'stderr') ? 'err' : 'out'
  type Read = LogRead & { jobId: string; state: string | null }
  const first = await call<Read>('log.read', { profile: p.name, jobId: id, lines, stream })
  if (bool(a, 'json') && !follow) return print(first, true, () => '')
  if (first.source === 'none') {
    process.stderr.write(`no log yet for ${first.jobId} (${first.state ? `state ${first.state}` : 'job not in snapshot'}). Live logs exist only for jobs submitted with \`opbs submit\` (or scripts that tee themselves); PBS's own .OU/.ER appear when the job ends.\n`)
    if (!follow) return void (process.exitCode = 4)
  } else {
    process.stderr.write(`== ${first.source === 'live' ? 'live log' : `PBS ${stream === 'err' ? 'stderr' : 'output'}`}: ${first.path}\n`)
    process.stdout.write(first.text)
  }
  if (!follow) return
  // Follow by exact byte offsets; decode UTF-8 across chunk boundaries.
  const decoder = new StringDecoder('utf8')
  let source = first.source
  let path = first.path
  let offset = first.size
  const interval = parseDuration(str(a, 'interval'), 5000)
  let endedAt = 0
  let quietSinceEnd = 0
  for (;;) {
    const r = await call<Read>('log.read', { profile: p.name, jobId: id, offset, stream })
    if (r.source !== 'none' && (r.source !== source || r.path !== path)) {
      // The live log appeared, or the job ended and PBS's copy is what we read now.
      if (source !== 'none') process.stderr.write(`== now reading ${r.source === 'live' ? 'live log' : 'PBS copy'}: ${r.path}\n`)
      source = r.source
      path = r.path
      offset = 0
      continue
    }
    const n = r.bytes ?? 0
    if (n) {
      process.stdout.write(decoder.write(Buffer.from(r.data ?? '', 'base64')))
      offset += n
    }
    if (n >= LOG_CHUNK) continue // more is waiting: read it now
    const state = findJob(readLatest(p.name)?.jobs ?? [], id)?.state
    const ended = (state && isFinished(state)) || readEvents(Date.now() - 7 * 86400_000, p.name).some((e) => sameJob(e.jobId, id) && (e.kind === 'finished' || e.kind === 'vanished'))
    if (ended) {
      endedAt ||= Date.now()
      quietSinceEnd = n ? 0 : quietSinceEnd + 1
      // Drain: stop once the log stopped growing for two reads, or 90 s after the end (PBS
      // may still be staging .OU back).
      if ((quietSinceEnd >= 2 && source !== 'none') || Date.now() - endedAt > 90_000) {
        process.stdout.write(decoder.end())
        process.stderr.write(`== job ${id} ended${state ? ` (state ${state})` : ''}; stopped following\n`)
        return
      }
    }
    await new Promise((res) => setTimeout(res, ended ? 3000 : interval))
  }
}

async function cmdCancel(a: Args): Promise<void> {
  const ids = a._.slice(1)
  if (!ids.length) throw new UsageError('opbs cancel <job-id> [<job-id>...]')
  const p = resolveProfile(a)
  const out: unknown[] = []
  for (const id of ids) {
    try {
      const r = await call<{ ok: boolean; jobId: string; command: string; stdout: string; stderr: string }>('cancel', { profile: p.name, jobId: id })
      out.push(r)
      if (!bool(a, 'json')) process.stdout.write(r.ok ? `cancelled ${r.jobId} on ${p.name}\n` : `qdel failed for ${r.jobId}:\n$ ${r.command}\n${(r.stderr || r.stdout).trim()}\n`)
      if (!r.ok) process.exitCode = 1
    } catch (err) {
      if (!(err instanceof RpcError)) throw err
      out.push({ ok: false, jobId: id, error: err.message })
      process.stderr.write(`opbs: ${err.message}\n`)
      process.exitCode = 1
    }
  }
  if (bool(a, 'json')) process.stdout.write(JSON.stringify(out, null, 2) + '\n')
}

async function cmdWatch(a: Args): Promise<void> {
  const id = a._[1]
  if (!id) throw new UsageError('opbs watch <job-id> [--no-push] [--note TEXT]')
  const p = resolveProfile(a)
  const w = await call<Watch>('watch', { profile: p.name, jobId: id, ...callerIdentity(), push: bool(a, 'no-push') ? false : bool(a, 'push') ? true : undefined, note: str(a, 'note') })
  print(w, bool(a, 'json'), () => `watching ${w.jobId} on ${p.name}: ${w.terminalId || w.sessionId ? (w.push === false ? 'desktop notification only' : 'events are typed into this agent’s terminal when it is idle') : 'desktop notification (no Orca terminal detected; use `opbs wait` to block)'}`)
}

async function cmdUnwatch(a: Args): Promise<void> {
  const id = a._[1]
  if (!id) throw new UsageError('opbs unwatch <job-id>')
  const p = resolveProfile(a)
  const r = await call<{ removed: boolean }>('unwatch', { profile: p.name, jobId: id })
  process.stdout.write(r.removed ? `stopped watching ${id}\n` : `${id} was not watched\n`)
}

async function cmdWatches(a: Args): Promise<void> {
  const ws = await call<Watch[]>('watches')
  print(ws, bool(a, 'json'), () => (ws.length ? table([['JOB', 'PROFILE', 'LAST', 'PUSH TO', 'SINCE'], ...ws.map((w) => [w.jobId, w.profile, w.done ? 'done' : (w.lastState ?? '?'), w.terminalId ?? w.sessionId ?? '-', ago(w.createdAt)])]) : 'No watches.'))
}

/**
 * Block until the job finishes. Reads the worker's snapshot file, so many waiters cost no
 * extra SSH; registering the watch makes the worker poll quickly. Exit: 0 job exit 0,
 * 1 job failed, 2 timeout, 3 job vanished from PBS, 4 not found, 5 setup problem.
 */
async function cmdWait(a: Args): Promise<void> {
  const id = a._[1]
  if (!id) throw new UsageError('opbs wait <job-id> [--timeout 4h]')
  const p = resolveProfile(a)
  const timeout = parseDuration(str(a, 'timeout'), 4 * 3_600_000)
  const started = Date.now()
  const existing = (await call<Watch[]>('watches', {}, 30_000)).find((w) => w.profile === p.name && sameJob(w.jobId, id) && !w.done)
  if (!existing) await call('watch', { profile: p.name, jobId: id, push: false, note: 'opbs wait' }, 30_000)
  let lastState = ''
  let lastCollected = 0
  let missing = 0
  let staleNoted = false
  for (;;) {
    // The worker's verdict first: a finish recovered from the live log after PBS forgot the
    // job only exists as an event.
    const ev = readEvents(started - 60_000, p.name)
      .filter((e) => sameJob(e.jobId, id) && (e.kind === 'finished' || e.kind === 'vanished'))
      .at(-1)
    const s = readLatest(p.name)
    const j = s && findJob(s.jobs, id)
    if (j && isFinished(j.state)) {
      print(j, bool(a, 'json'), () => jobDetail(j, p))
      process.exitCode = j.exitStatus === 0 ? 0 : 1
      return
    }
    if (ev && !(j && !isFinished(j.state))) {
      print(ev, bool(a, 'json'), () => ev.text)
      if (ev.kind === 'vanished') die(ev.text, 3)
      process.exitCode = ev.exitStatus === 0 ? 0 : 1
      return
    }
    if (j) {
      missing = 0
      if (j.state !== lastState) {
        process.stderr.write(`[${new Date().toLocaleTimeString()}] ${j.id}: ${j.state} (${j.queue})\n`)
        lastState = j.state
      }
    } else if (s && s.collectedAt > started && s.collectedAt !== lastCollected && s.jobsComplete !== false) {
      // Count each fresh, complete snapshot once, not each re-read of the same one.
      lastCollected = s.collectedAt
      if (++missing >= 3) die(`${id}: not in PBS on ${p.name} (live or history)`, 4)
    }
    // After sleep the wall clock may pass the timeout while the snapshot is still from before
    // the lid closed: give the worker up to 3 minutes to take a fresh look before giving up.
    const stale = !s || Date.now() - s.collectedAt > 90_000
    if (Date.now() - started > timeout && stale && Date.now() - started < timeout + 180_000) {
      if (!staleNoted) process.stderr.write(`[${new Date().toLocaleTimeString()}] timeout reached but the last snapshot is ${s ? Math.round((Date.now() - s.collectedAt) / 1000) + ' s' : 'not'} old (asleep or offline?); waiting for a fresh poll\n`)
      staleNoted = true
    } else if (Date.now() - started > timeout) die(`timed out after ${formatWalltime(timeout / 1000)} waiting for ${id} (last state ${lastState || 'unknown'}); run opbs wait again to keep waiting`, 2)
    await new Promise((res) => setTimeout(res, Math.min(15_000, Math.max(1000, timeout - (Date.now() - started)))))
  }
}

async function cmdEvents(a: Args): Promise<void> {
  const since = Date.now() - parseDuration(str(a, 'since'), 24 * 3_600_000)
  const profile = str(a, 'profile', 'p')
  const show = (es: JobEvent[]) => es.forEach((e) => process.stdout.write(bool(a, 'json') ? JSON.stringify(e) + '\n' : `${new Date(e.at).toLocaleString()}  ${e.text}\n`))
  let es = readEvents(since, profile)
  show(es)
  if (!bool(a, 'f', 'follow')) return
  let last = es.at(-1)?.at ?? since
  for (;;) {
    await new Promise((res) => setTimeout(res, 5000))
    es = readEvents(last + 1, profile)
    show(es)
    last = es.at(-1)?.at ?? last
  }
}

/** `scratch=/scratch/{user},home=$HOME` -> folders; 'none' -> []. */
function parseFolders(spec: string | undefined): { alias: string; path: string }[] | undefined {
  if (spec === undefined) return undefined
  if (spec.trim() === 'none') return []
  return spec.split(',').filter((x) => x.trim()).map((x) => {
    const i = x.indexOf('=')
    if (i <= 0) throw new UsageError(`--folders alias=path[,alias=path...], got "${x}"`)
    return { alias: x.slice(0, i).trim(), path: x.slice(i + 1).trim() }
  })
}

const size = (b: number | null | undefined) => {
  if (b === null || b === undefined) return '-'
  const u = ['B', 'K', 'M', 'G', 'T', 'P']
  let v = b
  let i = 0
  while (v >= 1024 && i < u.length - 1) (v /= 1024), i++
  return `${v >= 10 || i === 0 ? Math.round(v) : Number(v.toFixed(1))}${u[i]}`
}

async function cmdFacts(a: Args): Promise<void> {
  const p = resolveProfile(a)
  const json = bool(a, 'json')
  const files = factsFiles(p.name)
  if (bool(a, 'path')) return print({ facts: files.md, notes: files.notes, dir: files.dir }, json, () => files.md)
  if (bool(a, 'ack')) {
    await call('facts.ack', { profile: p.name })
    return print({ ok: true }, json, () => `${p.name}: rule changes acknowledged`)
  }
  let view: FactsView | null = null
  if (bool(a, 'refresh') || !loadFacts(p.name)) view = await call<FactsView>('facts.get', { profile: p.name, refresh: bool(a, 'refresh') }, 240_000)
  const zone = p.timezone ?? p.discovered?.timezone ?? 'UTC'
  if (bool(a, 'changes')) {
    const since = Date.now() - parseDuration(str(a, 'since'), 30 * 86_400_000)
    const sets = readChanges(p.name, since)
    return print(sets, json, () =>
      sets.length
        ? sets.flatMap((c) => c.changes.map((x) => `${fmtTime(c.at, zone)}  ${x.notify ? '!' : ' '} ${x.text}`)).join('\n')
        : `${p.name}: no rule changes recorded since ${fmtTime(since, zone)}`
    )
  }
  if (json) {
    view ??= await call<FactsView>('facts.get', { profile: p.name })
    return print(view, true, () => '')
  }
  try {
    process.stdout.write(readFileSync(files.md, 'utf8'))
  } catch {
    die(`${p.name}: no FACTS.md yet; try \`opbs facts --refresh\``, 4)
  }
}

async function cmdAdvise(a: Args): Promise<void> {
  const p = resolveProfile(a)
  const file = a._[1]
  let script: string | undefined
  if (file) {
    try {
      script = readFileSync(file, 'utf8')
    } catch (err) {
      throw new UsageError(`cannot read ${file}: ${(err as Error).message}`)
    }
  }
  const num = (k: string) => {
    const v = str(a, k)
    if (v === undefined) return undefined
    const n = Number(v)
    if (!Number.isFinite(n) || n < 0) throw new UsageError(`--${k} needs a number`)
    return n
  }
  const arr = str(a, 'array', 'J')
  const request: AdviseRequest = {
    select: str(a, 'select'),
    ncpus: num('ncpus'),
    ngpus: num('ngpus'),
    mem: str(a, 'mem'),
    walltime: str(a, 'walltime'),
    queue: str(a, 'queue', 'q'),
    array: arr === undefined ? undefined : /^\d+$/.test(arr) ? Number(arr) : (arraySize(arr) ?? undefined)
  }
  if (!script && Object.values(request).every((v) => v === undefined)) throw new UsageError('opbs advise [job.pbs] [--select 1:ncpus=16:ngpus=1] [--ncpus N] [--ngpus N] [--mem 64gb] [--walltime HH:MM:SS] [--queue Q] [--array N]')
  const r = await call<{ text: string; queue: unknown; factsAt: number }>('advise', { profile: p.name, request: JSON.parse(JSON.stringify(request)), script, refresh: bool(a, 'refresh') }, 240_000)
  print(r, bool(a, 'json'), () => `${r.text}\nFacts from ${fmtTime(r.factsAt, p.timezone ?? p.discovered?.timezone ?? 'UTC')} (\`opbs facts\` for all queues and limits).`)
  if (!r.queue) process.exitCode = 1
}

async function cmdSkill(a: Args): Promise<void> {
  const sub = a._[1] ?? 'status'
  const root = findPluginRoot(dirname(fileURLToPath(import.meta.url)))
  if (!root) die('cannot find the plugin folder this opbs belongs to')
  const bundled = bundledSkillDir(root)
  const json = bool(a, 'json')
  const line = (s: SkillStatus) => {
    const what = {
      'not-installed': 'not installed',
      current: `installed, current (${s.installed ?? '?'})`,
      outdated: `installed ${s.installed ?? '?'}; ${s.bundled ?? '?'} available (updates when the plugin starts, or opbs skill install)`,
      modified: `installed ${s.installed ?? '?'}, edited since: left alone`,
      foreign: 'a skill of that name not installed by the toolkit: left alone'
    }[s.state]
    return `${s.label.padEnd(12)} ${what}${s.agentPresent ? '' : ' (agent not found on this machine)'}\n${' '.repeat(13)}${s.dir}`
  }
  try {
    if (sub === 'status') {
      const st = skillTargets().map((t) => skillStatus(bundled, t))
      return print(st, json, () => st.map(line).join('\n'))
    }
    if (sub === 'install' || sub === 'uninstall') {
      const targets = chooseTargets(str(a, 'agent'))
      const st = targets.map((t) => (sub === 'install' ? installSkill(bundled, t, { force: bool(a, 'force') }) : uninstallSkill(bundled, t, { force: bool(a, 'force') })))
      return print(st, json, () => st.map(line).join('\n') + (sub === 'install' ? '\nNew agent sessions pick it up; a running session may need a restart.' : ''))
    }
  } catch (err) {
    if (err instanceof SkillError) die(err.message)
    throw err
  }
  throw new UsageError('opbs skill [status | install | uninstall] [--agent claude|codex|all] [--force]')
}

async function cmdFolders(a: Args): Promise<void> {
  const p = resolveProfile(a)
  if (bool(a, 'refresh')) await call('refresh', { profile: p.name, account: true })
  const usage = readLatest(p.name)?.folders ?? []
  const rows = (p.folders ?? []).map((f) => {
    const u = usage.find((x) => x.alias === f.alias)
    return { ...f, default: f.alias === (p.defaultFolder ?? p.folders?.[0]?.alias), resolved: f.path.replace(/\{user\}/g, p.user).replace(/^\$HOME/, p.discovered?.home ?? '$HOME'), usage: u ?? null }
  })
  print({ profile: p.name, restricted: p.restrictFolders !== false && rows.length > 0, folders: rows }, bool(a, 'json'), () => {
    if (!rows.length) return `${p.name}: no work folders yet (they are filled in on first connect; add some in the OpenPBS panel or with opbs profile update ${p.name} --folders alias=path,...)`
    const body = table([
      ['', 'ALIAS', 'PATH', 'USED / QUOTA', 'FREE ON DISK'],
      ...rows.map((r) => [
        r.default ? '*' : '',
        r.alias,
        r.resolved,
        r.usage && !r.usage.exists ? 'MISSING' : r.usage?.quotaBytes ? `${size(r.usage.usedBytes)} / ${size(r.usage.quotaBytes)}` : r.usage?.usedBytes ? size(r.usage.usedBytes) : '-',
        size(r.usage?.fsFreeBytes)
      ])
    ])
    const note = p.restrictFolders !== false ? 'Jobs may only run inside these folders: opbs submit job.pbs --in <alias>[/subdir].' : 'Jobs may run anywhere; --in <alias> picks a folder.'
    return `${p.name} work folders (* = default: qsub runs there and .opbs keeps job scripts and live logs)\n${body}\n${note}${usage.length ? '' : '\nNo space figures yet: opbs folders --refresh'}`
  })
}

async function cmdExec(a: Args): Promise<void> {
  const p = resolveProfile(a)
  const command = a.rest.length ? a.rest.join(' ') : a._.slice(1).join(' ')
  if (!command) throw new UsageError('opbs exec [--profile P] -- <remote command>')
  let stdin: string | undefined
  if (bool(a, 'stdin')) {
    const buf = readFileSync(0)
    if (buf.length > 16 * 1024 * 1024) throw new UsageError('--stdin takes at most 16 MB; copy bigger files another way')
    if (buf.includes(0)) throw new UsageError('--stdin carries text only (this input has NUL bytes)')
    stdin = buf.toString('utf8')
  }
  const r = await call<{ code: number | null; stdout: string; stderr: string }>('exec', { profile: p.name, command, in: str(a, 'in'), stdin, timeoutMs: parseDuration(str(a, 'timeout'), 120_000) })
  process.stdout.write(r.stdout)
  process.stderr.write(r.stderr)
  process.exitCode = r.code ?? 1
}

async function cmdRefresh(a: Args): Promise<void> {
  const p = resolveProfile(a)
  const r = await call<{ ok: boolean; errors: string[]; jobs: number }>('refresh', { profile: p.name, cluster: bool(a, 'cluster'), account: bool(a, 'account') })
  print(r, bool(a, 'json'), () => `${p.name}: ${r.jobs} jobs${r.ok ? '' : `; errors: ${r.errors.join('; ')}`}`)
}

async function cmdDoctor(): Promise<void> {
  const out: string[] = []
  try {
    const h = await call<{ pid: number }>('health', {}, 5000)
    out.push(`✓ Orca plugin running (worker pid ${h.pid})`)
  } catch (err) {
    out.push(`✗ Orca plugin not reachable: ${(err as Error).message}`)
    process.stdout.write(out.join('\n') + '\n')
    return void (process.exitCode = 5)
  }
  const r = await call<{ defaultProfile?: string; profiles: (Profile & { hasPassword: boolean; locked: boolean })[] }>('profiles')
  if (!r.profiles.length) out.push('✗ no profiles: add one in the OpenPBS panel or with `opbs profile add`')
  for (const p of r.profiles) {
    if (p.locked) {
      out.push(`✗ ${p.name}: password was rejected; set it again (opbs profile set-password ${p.name}) — nothing retries until then`)
      continue
    }
    if (p.auth !== 'key' && !p.hasPassword) {
      out.push(`✗ ${p.name}: no password stored`)
      continue
    }
    const t = await call<{ ok: boolean; message: string }>('profile.test', { name: p.name })
    out.push(`${t.ok ? '✓' : '✗'} ${p.name}: ${t.message}`)
    const s = readLatest(p.name)
    out.push(`  snapshot: ${s ? `${ago(s.collectedAt)}, ${s.jobs.length} jobs${s.ok ? '' : `, errors: ${s.errors.join('; ')}`}` : 'none yet'}`)
  }
  const id = callerIdentity()
  out.push(id.terminalId ? `✓ this shell is Orca terminal ${id.terminalId}: job events can be typed into it` : id.sessionId ? `~ Orca agent session ${id.sessionId}: events reach this agent if Orca reports its terminal` : '~ not inside an Orca agent terminal: watches give desktop notifications; use `opbs wait` to block')
  process.stdout.write(out.join('\n') + '\n')
}

const PROFILE_ADD_USAGE =
  'opbs profile add --name <name> --host <login-host> --user <user> [--key [PATH] | --password] [--port N] [--project CODE[,CODE]] [--folders alias=path,...] [--default-folder ALIAS] [--no-restrict] [--jump user@host[:port][,next...]|none] [--jump-key PATH] [--no-ssh-config] [--pbs-servers a,b] [--timezone ZONE]'

const HELP = `opbs ${VERSION} — PBS Pro / OpenPBS clusters from Orca (needs the OpenPBS Toolkit plugin running in Orca)

  opbs doctor                          check plugin, profiles, connections
  opbs profile list|add|set-password|test|rename|default|remove|forget-host-key
  opbs status [--refresh] [--all]      my jobs (live + PBS history)
  opbs job <id>                        one job: state, resources, outcome, next step
  opbs queues [--refresh]              queue limits, per-user caps, backlog, free GPUs
  opbs facts [--refresh] [--changes] [--ack] [--path]
                                         the cluster's rules for agents (FACTS.md): routing, limits, node shapes
  opbs advise [job.pbs] [--ngpus N] [--walltime T] [--select ...] [--queue Q] [--array N]
                                         which queue a request lands in, its limits, and what will slow it down
  opbs submit <script> [--in ALIAS[/SUBDIR] | --cwd DIR] [--project CODE] [--no-tee] [--no-watch] [-- qsub args]
  opbs submit --remote <path-on-cluster> ...
                                         upload, add live-log tee, qsub, watch for you
  opbs cancel <id> [<id>...]           qdel (on the server that holds the job); stops watching it
  opbs log <id> [-n N] [-f]            live output (tee'd log) or PBS .OU when ended
  opbs watch <id> [--no-push]          get an event (typed into this agent's terminal) on start/finish
  opbs wait <id> [--timeout 4h]        block until it ends (exit 0 ok, 1 failed, 2 timeout)
  opbs events [--since 24h] [-f]       job events
  opbs folders [--refresh]               work folders (aliases), free space and quota
  opbs exec [--in ALIAS] [--stdin] -- <command>
                                         run a command on the login node over the shared connection
                                         (--stdin: pipe local text in, e.g. < notes.txt -- 'cat > notes.txt')
  opbs refresh [--cluster] [--account] collect now
  opbs skill [status|install|uninstall] [--agent claude|codex|all] [--force]
                                         the agent skill (how to use all this) for Claude Code / Codex

Global: --profile NAME (or OPBS_PROFILE), --json for machine-readable output.`

async function main(): Promise<void> {
  const a = parseArgs(process.argv.slice(2))
  const cmd = a._[0]
  if (!cmd || bool(a, 'help', 'h') || cmd === 'help') return void process.stdout.write(HELP + '\n')
  const table: Record<string, (a: Args) => Promise<void>> = {
    profile: cmdProfile,
    profiles: async (x) => cmdProfile({ ...x, _: ['profile', 'list'] }),
    status: cmdStatus,
    jobs: cmdStatus,
    job: cmdJob,
    queues: cmdQueues,
    facts: cmdFacts,
    advise: cmdAdvise,
    submit: cmdSubmit,
    cancel: cmdCancel,
    log: cmdLog,
    watch: cmdWatch,
    unwatch: cmdUnwatch,
    watches: cmdWatches,
    wait: cmdWait,
    events: cmdEvents,
    exec: cmdExec,
    refresh: cmdRefresh,
    folders: cmdFolders,
    skill: cmdSkill,
    doctor: cmdDoctor,
    version: async () => void process.stdout.write(VERSION + '\n')
  }
  const fn = table[cmd]
  if (!fn) throw new UsageError(`unknown command "${cmd}" (opbs help)`)
  await fn(a)
}

main().catch((err) => {
  if (err instanceof UsageError) die(err.message, 64)
  if (err instanceof BrokerUnavailable) die(err.message, 5)
  if (err instanceof RpcError) {
    const code = err.code === 'locked' || err.code === 'no_password' || err.code === 'no_profile' ? 5 : 1
    die(`${err.message}${err.code !== 'error' ? ` [${err.code}]` : ''}`, code)
  }
  die((err as Error).stack ?? String(err))
})
