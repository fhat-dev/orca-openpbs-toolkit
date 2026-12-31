// `opbs`: the command agents (and people) run. Talks to the Orca worker over the local
// broker for anything that touches the cluster; reads snapshots and events straight from
// ~/.openpbs-toolkit for the rest. Bundled to dist/opbs.mjs; shim in ~/.openpbs-toolkit/bin.
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { BrokerUnavailable, MAX_STDIN, RpcError, call } from '../core/broker.ts'
import { connectionPin, defaultFolder, getProfile, loadProfiles, scratchFor } from '../core/profiles.ts'
import { describeImport, exportProfiles, parseProfileExport, takenMessage, takenNames, type ExportedProfile, type ImportResult } from '../core/profileio.ts'
import { formatJumps, parseJumpList } from '../core/route.ts'
import { findJob, loadWatches, readEvents, sameJob, summarizeSubjobs } from '../core/events.ts'
import { readLatest } from '../core/store.ts'
import { isFinished } from '../core/pbs/parse.ts'
import { describeExit, formatWalltime } from '../core/pbs/units.ts'
import type { Job, JobEvent, Profile, Snapshot, Watch } from '../core/types.ts'
import type { SubmitResult } from '../worker/service.ts'
import type { PushResult, PushStatus } from '../worker/push.ts'
import { scanDigest, scanProject } from '../core/transfer.ts'
import { LOG_CHUNK, type LogRead } from '../core/livelog.ts'
import { lintFile, renderFinding, type Finding, type LintOptions } from '../core/lint.ts'
import { RunError, commandFromWords, jobName, parseCommands, renderRun, selectFor } from '../core/runner.ts'
import { TargetError, checkTarget, findTargets, getTarget, saveTarget, type Target } from '../core/targets.ts'
import { StringDecoder } from 'node:string_decoder'
import { arraySize, factsFiles, loadFacts, readChanges, type AdviseRequest } from '../core/facts.ts'
import { fmtTime } from '../core/factlabels.ts'
import { SkillError, bundledSkillDir, chooseTargets, findPluginRoot, installSkill, skillStatus, skillTargets, uninstallSkill, type SkillStatus } from '../core/skill.ts'
import { fileURLToPath } from 'node:url'
import type { FactsView } from '../worker/service.ts'

const VERSION = '0.2.0'

// ---------------------------------------------------------------- arg parsing

interface Args {
  _: string[]
  flags: Record<string, string | boolean>
  rest: string[]
  /** Values of the flags that may be given several times (MANY). */
  many: Record<string, string[]>
}

const BOOL_FLAGS = new Set(['force', 'stdin', 'ack', 'changes', 'path', 'stderr', 'enabled', 'no-ssh-config', 'json', 'help', 'h', 'f', 'follow', 'refresh', 'cluster', 'account', 'no-tee', 'no-watch', 'no-push', 'push', 'remote', 'password', 'password-stdin', 'all', 'disabled', 'restrict', 'no-restrict', 'dry-run', 'copy', 'no-snapshot'])
/** Flags whose value is optional: `--key` alone, or `--key ~/.ssh/id_hpc`. */
const OPTIONAL_VALUE = new Set(['key'])
/** Flags that add up when given again. */
const MANY = new Set(['cmd', 'setup', 'pass-env'])

function parseArgs(argv: string[]): Args {
  const out: Args = { _: [], flags: {}, rest: [], many: {} }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--') {
      out.rest = argv.slice(i + 1)
      break
    }
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split(/=(.*)/s, 2)
      if (MANY.has(k!)) (out.many[k!] ??= []).push(v ?? argv[++i] ?? '')
      else if (v !== undefined) out.flags[k!] = v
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

interface UsedTarget {
  name: string
  target: Target
  root: string
}

/** The target a command names (--target or OPBS_TARGET), from the project `from` is in. */
function usedTarget(a: Args, from = process.cwd()): UsedTarget | null {
  const name = str(a, 'target') ?? (process.env.OPBS_TARGET || undefined)
  if (name === undefined) return null
  const t = getTarget(from, name)
  const other = str(a, 'profile', 'p') ?? (process.env.OPBS_PROFILE || undefined)
  if (other && t.target.profile && other !== t.target.profile) throw new UsageError(`target ${name} runs on profile ${t.target.profile}, but ${str(a, 'profile', 'p') ? '--profile' : 'OPBS_PROFILE'} says ${other}; give one`)
  return { name, target: t.target, root: t.root }
}

function resolveProfile(a: Args, t: UsedTarget | null = null): Profile {
  const name = str(a, 'profile', 'p') ?? t?.target.profile
  const p = getProfile(name)
  if (!p) {
    const names = loadProfiles().profiles.map((x) => x.name)
    die(name ? `no profile "${name}" (have: ${names.join(', ') || 'none'})` : names.length ? `several profiles (${names.join(', ')}); pass --profile or set a default (opbs profile default <name>)` : 'no profile yet: add one in the OpenPBS panel in Orca, or `opbs profile add`', 5)
  }
  return p
}

/** Identity of the calling agent: a chat-view agent gets events as chat messages; a terminal agent runs `opbs wait`. */
function callerIdentity() {
  return {
    terminalId: process.env.OPENPBS_ORCA_TERMINAL || process.env.ORCA_TERMINAL_ID || undefined,
    sessionId: process.env.ORCA_AGENT_SESSION_ID || undefined,
    /** A hint for the worker when it cannot ask Orca what this session is. */
    chat: inOrcaChat() || undefined,
    cwd: process.cwd()
  }
}

/** Orca's chat view: an agent session that job events are posted to. */
function inOrcaChat(): boolean {
  return process.env.ORCA_STRUCTURED_SESSION === '1'
}

/** How a watch's events reach the agent: the worker's own words, which know the settings. */
function deliveryNote(w: { delivery?: string; terminalId?: string; sessionId?: string; push?: boolean }): string {
  if (w.delivery) return w.delivery
  // An older worker that does not say.
  if (!w.terminalId && !w.sessionId) return 'desktop notification (no Orca agent detected); run `opbs wait <id>` in the background to be told when it ends'
  return w.push === false ? 'desktop notification only' : 'see `opbs doctor` for whether events can reach this agent'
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
  if (j.orca) lines.push(`orca       project ${j.orca.project}, workspace ${j.orca.workspace}`)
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
  if (bool(a, 'refresh')) await call('refresh', { profile: p.name, uid: p.uid ?? null, cluster: bool(a, 'cluster') })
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
        // Character codes, not '\u0003' literals: esbuild writes those as raw control bytes,
        // which makes the bundle look binary (and the plugin directory refuses binary files).
        const code = c.charCodeAt(0)
        if (code === 3) {
          stdin.setRawMode(false)
          process.stderr.write('\n')
          return reject(new UsageError('cancelled'))
        }
        if (code === 127 || code === 8) pw = pw.slice(0, -1)
        else pw += c
      }
    }
    stdin.on('data', onData)
  })
}

/** The plain-file password warning, once, for the profiles it applies to (stderr: it is advice, not output). */
function warnPasswordFile(profiles: { name: string; passwordWarning?: string }[]): void {
  const hit = profiles.filter((p) => p.passwordWarning)
  if (hit.length) process.stderr.write(`warning (${hit.map((p) => p.name).join(', ')}): ${hit[0]!.passwordWarning}\n`)
}

async function warnPasswordFileFor(name: string): Promise<void> {
  const r = await call<{ profiles: { name: string; passwordWarning?: string }[] }>('profiles').catch(() => null)
  warnPasswordFile((r?.profiles ?? []).filter((p) => p.name === name))
}

async function cmdProfile(a: Args): Promise<void> {
  const sub = a._[1] ?? 'list'
  const json = bool(a, 'json')
  if (sub === 'list') {
    const r = await call<{ defaultProfile?: string; profiles: (Profile & { status: { state: string; message?: string } | null; hasPassword: boolean; locked: boolean; passwordWarning?: string })[] }>('profiles').catch((err) => {
      if (!(err instanceof BrokerUnavailable)) throw err
      const f = loadProfiles()
      return { offline: true, defaultProfile: f.defaultProfile, profiles: f.profiles.map((p) => ({ ...p, status: null, hasPassword: false, locked: false, passwordWarning: undefined as string | undefined })) }
    })
    print(r, json, () =>
      r.profiles.length
        ? table([
            ['', 'NAME', 'AUTH', 'USER@HOST', 'PROJECTS', 'CONNECTION'],
            ...r.profiles.map((p) => [
              p.name === r.defaultProfile ? '*' : '',
              p.name,
              p.passwordWarning ? 'password (file)' : (p.auth ?? 'password'),
              `${p.user}@${p.host}${p.jumps?.length ? ` via ${formatJumps(p.jumps)}` : ''}`,
              p.projects.map((x) => (x.code === p.defaultProject ? `${x.code}*` : x.code)).join(',') || '-',
              'offline' in r ? '(Orca not running)' : p.locked ? 'LOCKED (password rejected)' : p.auth !== 'key' && !p.hasPassword ? 'no password' : p.status ? `${p.status.state}${p.status.message ? `: ${p.status.message}` : ''}` : 'not connected yet'
            ])
          ])
        : 'No profiles. Add one: opbs profile add --name hpc --host <login-host> --user <user> [--key [PATH] | --password]'
    )
    if (!json && !('offline' in r)) warnPasswordFile(r.profiles)
    return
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
    // The profile this edits (or none, for a new one), as read before any prompt: if it is
    // removed or replaced meanwhile, the worker refuses instead of saving over the new one.
    // ('' for a profile read before the worker gave it a uid: refused, run the command again.)
    const saved = await call<Profile>('profile.save', { profile, password, expectUid: existing ? (existing.uid ?? '') : null })
    process.stdout.write(`saved profile ${saved.name} (${saved.user}@${saved.host})\n`)
    if (password) await warnPasswordFileFor(saved.name)
    const t = await call<{ ok: boolean; message: string }>('profile.test', { name: saved.name, uid: saved.uid ?? null })
    process.stdout.write(t.ok ? `connection ok: ${t.message}\n` : `connection failed: ${t.message}\n`)
    return
  }
  if (sub === 'export') return cmdProfileExport(a)
  if (sub === 'import') return cmdProfileImport(a)
  const name = a._[2] ?? str(a, 'name', 'profile')
  if (!name) throw new UsageError(`opbs profile ${sub} <name>`)
  // Which profile this means, fixed now: if it is removed and the name reused while a prompt is
  // open, the worker refuses instead of acting on (or sending a password to) the new one.
  const local = getProfile(name)
  if (!local) die(`no profile named "${name}" (have: ${loadProfiles().profiles.map((x) => x.name).join(', ') || 'none'})`, 5)
  const pin = { name, uid: local.uid ?? null }
  if (sub === 'set-password') {
    // Also where the login goes: a host or route edited while the prompt is open refuses it.
    const stored = await call<{ passwordWarning?: string } | null>('profile.password', { ...pin, conn: connectionPin(local), password: await readPassword(a) })
    if (stored?.passwordWarning) process.stderr.write(`warning: ${stored.passwordWarning}\n`)
    const t = await call<{ ok: boolean; message: string }>('profile.test', { ...pin, conn: connectionPin(local) })
    process.stdout.write(t.ok ? `password stored; ${t.message}\n` : `password stored, but: ${t.message}\n`)
  } else if (sub === 'test') {
    const t = await call<{ ok: boolean; message: string }>('profile.test', pin)
    print(t, json, () => (t.ok ? `ok: ${t.message}` : `failed: ${t.message}`))
    if (!t.ok) process.exitCode = 1
  } else if (sub === 'remove') {
    await call('profile.remove', pin)
    process.stdout.write(`removed ${name} and its stored password\n`)
  } else if (sub === 'rename') {
    const to = a._[3] ?? str(a, 'to')
    if (!to) throw new UsageError('opbs profile rename <name> <new-name>')
    await call('profile.rename', { from: name, to, uid: pin.uid })
    process.stdout.write(`renamed ${name} to ${to} (password, snapshot and watches moved)\n`)
  } else if (sub === 'default') {
    await call('profile.default', pin)
    process.stdout.write(`default profile: ${name}\n`)
  } else if (sub === 'forget-host-key') {
    await call('profile.forgetHostKey', pin)
    process.stdout.write(`forgot the pinned host key for ${name}; the next connection pins the new one\n`)
  } else throw new UsageError(`unknown: opbs profile ${sub}`)
}

/** All profiles (or the named ones) as one JSON file; nothing machine-specific. Works without Orca running. */
async function cmdProfileExport(a: Args): Promise<void> {
  let out
  try {
    out = exportProfiles(loadProfiles().profiles, a._.slice(2))
  } catch (err) {
    throw new UsageError((err as Error).message)
  }
  if (!out.profiles.length) throw new UsageError('no profiles to export')
  const text = JSON.stringify(out, null, 2) + '\n'
  const file = str(a, 'output', 'o')
  if (!file || file === '-') return void process.stdout.write(text)
  try {
    writeFileSync(file, text, { flag: bool(a, 'force') ? 'w' : 'wx' })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new UsageError(`${file} already exists; pass --force to overwrite it`)
    throw err
  }
  process.stdout.write(`exported ${out.profiles.length} profile(s) to ${file}: ${out.profiles.map((p) => p.name).join(', ')}\n`)
  process.stdout.write('not included (they belong to this computer): passwords, key files, jump hosts\n')
}

/** Add every profile in an export, all or none; a name already used here refuses the import. */
async function cmdProfileImport(a: Args): Promise<void> {
  const file = a._[2]
  const extra = Object.keys(a.flags).filter((k) => k !== 'json')
  if (!file || a._.length > 3 || extra.length || a.rest.length) throw new UsageError(`opbs profile import <file|->  (one file${extra.length ? `; unknown option --${extra[0]}` : ''})`)
  let incoming: ExportedProfile[]
  try {
    incoming = parseProfileExport(readFileSync(file === '-' ? 0 : file, 'utf8'))
  } catch (err) {
    throw new UsageError(`${file === '-' ? 'stdin' : file}: ${(err as Error).message}`)
  }
  // Said here already when it can be; the worker checks again.
  const taken = takenNames(incoming, loadProfiles().profiles)
  if (taken.length) die(takenMessage(taken), 1)
  const r = await call<{ results: ImportResult[] }>('profile.import', { profiles: incoming })
  print(r.results, bool(a, 'json'), () => {
    const lines = describeImport(r.results)
    const pw = r.results.filter((x) => x.needsPassword).map((x) => x.name)
    if (pw.length) lines.push(`passwords are not in the file; set them: ${pw.map((n) => `opbs profile set-password ${n}`).join(' ; ')}`)
    return lines.join('\n')
  })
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
    await call('refresh', { profile: p.name, uid: p.uid ?? null })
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
  if (!target) throw new UsageError('opbs submit <script.pbs | --remote /path/on/cluster.pbs> [--cwd REMOTE_DIR] [--project CODE] [--push[=DIR]] [--no-tee] [--no-watch] [--no-push] [--force] [-- extra qsub args]')
  const t = usedTarget(a)
  const p = resolveProfile(a, t)
  const remote = bool(a, 'remote')
  const req = {
    profile: p.name,
    uid: p.uid ?? null,
    script: remote ? undefined : readFileSync(target, 'utf8'),
    remotePath: remote ? target : undefined,
    name: basename(target),
    workdir: str(a, 'cwd'),
    in: str(a, 'in') ?? (str(a, 'cwd') ? undefined : t?.target.in),
    qsubArgs: a.rest,
    // A charge code on qsub's own arguments is the caller's word for this one job.
    project: str(a, 'project') ?? (a.rest.includes('-P') ? undefined : t?.target.project),
    tee: !bool(a, 'no-tee'),
    watch: bool(a, 'no-watch') ? (false as const) : { ...callerIdentity(), push: bool(a, 'no-push') ? false : undefined },
    caller: { workspaceId: process.env.OPENPBS_ORCA_WORKSPACE || undefined, terminalId: callerIdentity().terminalId, cwd: process.cwd() }
  }
  if (!remote) warnFindings(target, lintFile(target, req.script!, lintOptions(p, t)))
  await submitRequest(a, p, req, a.flags.push === undefined ? null : resolve(str(a, 'push') ?? '.'))
}

function lintOptions(p: Profile | null, t: UsedTarget | null): LintOptions {
  const d = p ? defaultFolder(p) : null
  return { home: p?.discovered?.home, scratch: !!d && d.path !== '$HOME', maxCuda: t?.target.maxCuda }
}

function warnFindings(file: string, found: Finding[]): void {
  for (const f of found) process.stderr.write(`${renderFinding(basename(file), f)}\n`)
}

/** What `submit` and `run` share: the repeat check, the project's snapshot, qsub, the report. */
async function submitRequest(a: Args, p: Profile, base: Record<string, unknown> & { in?: string }, dir: string | null): Promise<void> {
  let req: Record<string, unknown> = { ...base, force: bool(a, 'force') }
  if (dir !== null) {
    if (str(a, 'cwd')) throw new UsageError('--push makes the folder the job runs in: use --in, not --cwd')
    if (!base.in) throw new UsageError('--push needs --in ALIAS[/SUBDIR]: the project\'s folder on the cluster')
    // Asked before a push that may be long; the submit itself checks again.
    await call('submit.check', { ...req, pushed: { of: base.in, digest: scanDigest(await scanProject(dir)) } })
    const sent = await pushProject(p, { dir, in: base.in, snapshot: true, copy: bool(a, 'copy') })
    if (!bool(a, 'json')) process.stdout.write(`snapshot   ${pushLine(sent)}\n`)
    req = { ...req, in: undefined, workdir: sent.dir, pushed: { of: base.in, digest: sent.digest } }
  }
  // Longer than qsub's own limit plus the search for a job whose qsub gave no answer.
  const r = await call<SubmitResult>('submit', req, 420_000)
  print(r, bool(a, 'json'), () => {
    if (!r.ok) return `qsub failed on ${p.name}:\n$ ${r.command}\n${(r.stderr || r.stdout).trim()}`
    return [
      `submitted ${r.jobId} on ${p.name}${r.project ? ` (project ${r.project})` : ''}`,
      `runs in    ${r.workdir ?? '(home)'}${r.folder ? `   (folder ${r.folder})` : ''}`,
      `from       ${r.orca ? `Orca project ${r.orca.project}${r.orca.workspace !== r.orca.project ? ` (workspace ${r.orca.workspace})` : ''}` : r.orcaWarning ? `warning: ${r.orcaWarning}` : 'no Orca project found for this directory'}`,
      `script     ${r.remoteScript}`,
      r.tee.injected ? `live log   ${r.liveLog}   → opbs log ${r.jobId} -f` : `live log   not added: ${r.tee.reason}`,
      r.watch ? `watching   yes — ${deliveryNote(r.watch)}` : r.profileRemoved ? `watching   no — profile ${p.name} was removed while qsub ran; the job runs, but nothing here follows it (qstat/qdel it on the cluster)` : 'watching   no'
    ].join('\n')
  })
  if (!r.ok) process.exitCode = 1
}

const fmtBytes = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`)

/** Send a project and wait for it, with progress on stderr. Ctrl-C stops the transfer too. */
async function pushProject(p: Profile, o: { dir: string; in?: string; snapshot?: boolean; copy?: boolean }): Promise<PushResult> {
  const who = { profile: p.name, uid: p.uid ?? null }
  let s = await call<PushStatus>('push.start', { ...who, dir: o.dir, in: o.in, snapshot: !!o.snapshot, copy: !!o.copy })
  const stop = () => void call('push.cancel', { id: s.id }, 5000).catch(() => {}).finally(() => process.exit(130))
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  const tty = process.stderr.isTTY
  const t0 = Date.now()
  let said = 0
  try {
    for (let i = 0; s.phase !== 'done'; i++) {
      if (s.phase === 'failed' || s.phase === 'cancelled') throw new RpcError('push_failed', s.error ?? 'the transfer failed')
      await new Promise((r) => setTimeout(r, i < 10 ? 100 : 1000))
      s = await call<PushStatus>('push.status', { id: s.id })
      const every = tty ? 1000 : 15_000
      if (s.phase === 'sending' && s.total && Date.now() - Math.max(said, t0) >= every) {
        said = Date.now()
        const line = `sending ${fmtBytes(s.sent)} of ${fmtBytes(s.total)} (${Math.floor((100 * s.sent) / s.total)}%)${s.current ? `  ${s.current}` : ''}`
        process.stderr.write(tty ? `\r\x1b[K${line.slice(0, 110)}` : `${line}\n`)
      }
    }
  } finally {
    if (tty && said) process.stderr.write('\r\x1b[K')
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
  for (const w of s.result!.warnings) process.stderr.write(`warning: ${w}\n`)
  return s.result!
}

const pushLine = (r: PushResult) => `${r.dir}   ${r.files} files, ${fmtBytes(r.bytes)}: sent ${r.sentFiles} (${fmtBytes(r.sentBytes)}), ${r.reused} already there   (skipping by ${r.ignoreFrom})`

/**
 * Run commands on the cluster without writing a job script: one is a job, several are an array.
 * The project goes along as a snapshot, so the job runs what was there when it was submitted.
 */
async function cmdRun(a: Args): Promise<void> {
  const t = usedTarget(a)
  const p = resolveProfile(a, t)
  const file = str(a, 'commands-file')
  const given = [a.rest.length > 0, !!a.many.cmd, file !== undefined].filter(Boolean).length
  if (given !== 1 || a._.length > 1) throw new UsageError(`${RUN_USAGE}\n${a._.length > 1 ? `not expected: ${a._.slice(1).join(' ')} (put the command after --)` : 'give the command after --, or --cmd (once per command), or --commands-file'}`)
  const commands = a.rest.length ? [commandFromWords(a.rest)] : (a.many.cmd?.map((c) => c.trim()) ?? parseCommands(readFileSync(file!, 'utf8')))
  // Checked as a target's fields are, wherever a value came from.
  const flags = targetFromFlags(a)
  const v: Target = checkTarget(t?.name ?? 'run', { ...t?.target, ...flags })
  const walltime = v.walltime
  if (!walltime) throw new UsageError('say how long it may take: --walltime HH:MM:SS (or a target that has one)')
  const dir = bool(a, 'no-snapshot') ? null : resolve(str(a, 'push') ?? t?.root ?? '.')
  const to = v.in ?? (dir ? defaultFolder(p)?.alias : undefined)
  if (!to) throw new UsageError('say where on the cluster: --in ALIAS[/SUBDIR]')
  const name = jobName(str(a, 'name') ?? t?.name ?? basename(dir ?? to))
  const scan = dir ? await scanProject(dir) : null
  if (v.image && !v.image.startsWith('/') && scan && !scan.entries.some((e) => e.type !== 'dir' && e.path === v.image!.replace(/^\.\//, ''))) throw new RunError(`no image ${v.image} in what would be sent from ${dir} (missing, or skipped by ${scan.ignoreFrom}). Build it first, or give an absolute path of one on the cluster.`)
  const select = str(a, 'select') ?? selectFor(v)
  const script = renderRun({ name, commands, select, walltime, queue: v.queue, gpu: /ngpus=[1-9]/.test(select), image: v.image, setup: v.setup ?? [], passEnv: v.passEnv ?? [], cacheDir: `${scratchFor(p) ?? '$HOME'}/.opbs/container` })
  const found = lintFile('run.pbs', script, lintOptions(p, t))
  const project = v.project ?? p.defaultProject
  if (bool(a, 'dry-run')) {
    let advice: string
    try {
      advice = (await call<{ text: string }>('advise', { profile: p.name, uid: p.uid ?? null, request: {}, script }, 240_000)).text
    } catch (err) {
      if (err instanceof BrokerUnavailable) throw err
      advice = `(no advice: ${(err as Error).message})`
    }
    const plan = { profile: p.name, target: t?.name ?? null, project: project ?? null, in: to, name, commands, script, findings: found, advice, push: scan ? { dir, files: scan.files, bytes: scan.bytes, ignoreFrom: scan.ignoreFrom, warnings: scan.warnings } : null }
    print(plan, bool(a, 'json'), () =>
      [
        `profile    ${p.name} (${p.host})${t ? `, target ${t.name}` : ''}`,
        `charge     ${project ?? 'NONE: give --project, or set one in the target or profile'}`,
        scan ? `project    ${dir} -> a snapshot in ${to}: ${scan.files} files, ${fmtBytes(scan.bytes)} (skipping by ${scan.ignoreFrom})` : `runs in    ${to}, as it is there now (--no-snapshot)`,
        `job        ${name}: ${commands.length === 1 ? 'one command' : `an array of ${commands.length} commands`}`,
        ...(scan?.warnings.map((w) => `warning: ${w}`) ?? []),
        ...found.map((f) => renderFinding('script', f)),
        '',
        advice,
        '',
        script.trimEnd(),
        '',
        'Dry run: nothing was sent or submitted.'
      ].join('\n')
    )
    if (!project || found.some((f) => f.severity === 'error')) process.exitCode = 1
    return
  }
  warnFindings('script', found)
  if (found.some((f) => f.severity === 'error')) throw new RunError('not submitted: fix the errors above')
  await submitRequest(a, p, { profile: p.name, uid: p.uid ?? null, script, name: `${name}.pbs`, in: to, qsubArgs: [], project: v.project, noRepeat: true, watch: bool(a, 'no-watch') ? false : { ...callerIdentity(), push: bool(a, 'no-push') ? false : undefined }, caller: { workspaceId: process.env.OPENPBS_ORCA_WORKSPACE || undefined, terminalId: callerIdentity().terminalId, cwd: process.cwd() } }, dir)
}

const RUN_USAGE = 'opbs run [--target T] [--in ALIAS[/SUBDIR]] [--ngpus N] [--ncpus N] [--mem 64gb] [--walltime HH:MM:SS] [--queue Q] [--project CODE] [--image FILE.sif] [--setup LINE]... [--pass-env VAR]... [--dry-run] (-- COMMAND | --cmd COMMAND... | --commands-file FILE)'

/** The target fields given as flags. */
function targetFromFlags(a: Args): Target {
  const n = (k: string) => (str(a, k) === undefined ? undefined : /^\d+$/.test(str(a, k)!) ? Number(str(a, k)) : NaN)
  const t: Record<string, unknown> = { profile: str(a, 'profile', 'p'), project: str(a, 'project'), in: str(a, 'in'), queue: str(a, 'queue', 'q'), ngpus: n('ngpus'), ncpus: n('ncpus'), mem: str(a, 'mem'), walltime: str(a, 'walltime'), image: str(a, 'image'), setup: a.many.setup, passEnv: a.many['pass-env'], maxCuda: str(a, 'max-cuda') }
  return Object.fromEntries(Object.entries(t).filter(([, v]) => v !== undefined)) as Target
}

async function cmdTarget(a: Args): Promise<void> {
  const [, sub = 'list', name] = a._
  const json = bool(a, 'json')
  if (sub === 'list') {
    const f = findTargets(process.cwd())
    return print(f ?? { targets: {} }, json, () => (f ? `${f.file}\n${table([['TARGET', 'PROFILE', 'CHARGE', 'FOLDER', 'SIZE'], ...Object.entries(f.targets).map(([k, t]) => [k, t.profile ?? '-', t.project ?? '-', t.in ?? '-', `${t.ngpus ?? 0}g ${t.ncpus ?? '?'}c ${t.walltime ?? 'no walltime'}`])])}` : 'no targets in this project (opbs target init <name> --profile P --project CODE)'))
  }
  if (sub === 'show' && name) {
    const t = getTarget(process.cwd(), name)
    return print(t.target, json, () => `${name} (${t.file})\n${Object.entries(t.target).map(([k, v]) => `  ${k.padEnd(9)} ${Array.isArray(v) ? v.join(' ; ') : v}`).join('\n')}`)
  }
  if (sub === 'init' && name) {
    const t = targetFromFlags(a)
    // Both are the user's decisions: asked for, never filled in.
    if (!t.profile || !t.project) throw new UsageError(`opbs target init ${name} needs --profile (which cluster and account) and --project (the charge code): ask the user, there is no default`)
    if (!getProfile(t.profile)) throw new UsageError(`no profile "${t.profile}" (have: ${loadProfiles().profiles.map((p) => p.name).join(', ') || 'none'})`)
    const file = saveTarget(process.cwd(), name, t, bool(a, 'force'))
    return print({ file, target: t }, json, () => `wrote target ${name} to ${file}`)
  }
  throw new UsageError('opbs target [list | show NAME | init NAME --profile P --project CODE [--in ALIAS/DIR] [--ngpus N] [--ncpus N] [--mem M] [--walltime T] [--queue Q] [--image F] [--setup LINE]... [--pass-env VAR]... [--max-cuda X.Y] [--force]]')
}

async function cmdLint(a: Args): Promise<void> {
  const files = a._.slice(1)
  if (!files.length) throw new UsageError('opbs lint <job.pbs | image.def>... [--target T] [--max-cuda X.Y]')
  const t = usedTarget(a)
  const name = str(a, 'profile', 'p') ?? t?.target.profile
  // Works without a profile; one adds what is known of the cluster.
  const o = { ...lintOptions(name || t ? resolveProfile(a, t) : getProfile(), t), ...(str(a, 'max-cuda') ? { maxCuda: checkTarget('lint', { maxCuda: str(a, 'max-cuda') }).maxCuda } : {}) }
  const all = files.map((file) => ({ file, findings: lintFile(file, readFileSync(file, 'utf8'), o) }))
  print(all, bool(a, 'json'), () => all.map((x) => (x.findings.length ? x.findings.map((f) => renderFinding(x.file, f)).join('\n') : `${x.file}: nothing found`)).join('\n') + '\n(opbs advise checks queue and size)')
  if (all.some((x) => x.findings.some((f) => f.severity === 'error'))) process.exitCode = 1
}

async function cmdPush(a: Args): Promise<void> {
  const t = usedTarget(a, a._[1])
  const dir = resolve(a._[1] ?? t?.root ?? '.')
  if (bool(a, 'dry-run')) {
    const s = await scanProject(dir)
    const list = s.entries.filter((e) => e.type !== 'dir')
    return print({ dir, files: s.files, bytes: s.bytes, ignoreFrom: s.ignoreFrom, warnings: s.warnings, entries: list.map((e) => ({ path: e.path, size: e.size, type: e.type })) }, bool(a, 'json'), () =>
      [...list.map((e) => `${fmtBytes(e.size).padStart(10)}  ${e.path}${e.target !== undefined ? ` -> ${e.target}` : ''}`), ...s.warnings.map((w) => `warning: ${w}`), `${s.files} files, ${fmtBytes(s.bytes)} (skipping by ${s.ignoreFrom}). Nothing was sent; files the cluster already has are skipped in a real push.`].join('\n')
    )
  }
  const p = resolveProfile(a, t)
  const to = str(a, 'in') ?? t?.target.in
  if (!to) throw new UsageError('opbs push [DIR] --in ALIAS[/SUBDIR] [--dry-run]   (see opbs folders)')
  const r = await pushProject(p, { dir, in: to })
  print(r, bool(a, 'json'), () => `pushed to ${pushLine(r)}`)
}

async function cmdLog(a: Args): Promise<void> {
  const id = a._[1]
  if (!id) throw new UsageError('opbs log <job-id> [-n LINES] [-f] [--stderr]')
  const p = resolveProfile(a)
  const lines = Number(str(a, 'n', 'lines') ?? 200)
  const follow = bool(a, 'f', 'follow')
  const stream = bool(a, 'stderr') ? 'err' : 'out'
  type Read = LogRead & { jobId: string; state: string | null }
  const first = await call<Read>('log.read', { profile: p.name, uid: p.uid ?? null, jobId: id, lines, stream })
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
    const r = await call<Read>('log.read', { profile: p.name, uid: p.uid ?? null, jobId: id, offset, stream })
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
      const r = await call<{ ok: boolean; jobId: string; command: string; stdout: string; stderr: string }>('cancel', { profile: p.name, uid: p.uid ?? null, jobId: id })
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
  const w = await call<Watch & { delivery?: string }>('watch', { profile: p.name, uid: p.uid ?? null, jobId: id, ...callerIdentity(), push: bool(a, 'no-push') ? false : bool(a, 'push') ? true : undefined, note: str(a, 'note') })
  print(w, bool(a, 'json'), () => `watching ${w.jobId} on ${p.name}: ${deliveryNote(w)}`)
}

async function cmdUnwatch(a: Args): Promise<void> {
  const id = a._[1]
  if (!id) throw new UsageError('opbs unwatch <job-id>')
  const p = resolveProfile(a)
  const r = await call<{ removed: boolean }>('unwatch', { profile: p.name, uid: p.uid ?? null, jobId: id })
  process.stdout.write(r.removed ? `stopped watching ${id}\n` : `${id} was not watched\n`)
}

async function cmdWatches(a: Args): Promise<void> {
  const ws = await call<Watch[]>('watches')
  print(ws, bool(a, 'json'), () => (ws.length ? table([['JOB', 'PROFILE', 'LAST', 'AGENT', 'SINCE'], ...ws.map((w) => [w.jobId, w.profile, w.done ? 'done' : (w.lastState ?? '?'), w.route === 'chat' ? `chat ${w.sessionId}` : w.terminalId ? `terminal ${w.terminalId}` : (w.sessionId ?? '-'), ago(w.createdAt)])]) : 'No watches.'))
}

/**
 * Block until the job finishes. Reads the worker's snapshot and event files, so many waiters
 * cost no extra SSH; making sure a watch exists makes the worker poll quickly. An outcome
 * already recorded (the job ended while no wait was running) is returned at once, even with the
 * worker stopped. Exit: 0 job exit 0, 1 job failed or its exit status is unknown, 2 this wait's
 * timeout passed (the job may still be running: wait again), 3 the job vanished from PBS with
 * no recorded outcome, 4 not found, 5 setup problem.
 *
 * Known limit: outcomes are matched by job id and time (since the job's watch was made, else
 * the last 7 days), not by PBS's job identity; PBS reuses ids only after a long time.
 */
async function cmdWait(a: Args): Promise<void> {
  const id = a._[1]
  if (!id) throw new UsageError('opbs wait <job-id> [--timeout 4h]')
  const p = resolveProfile(a)
  const timeout = parseDuration(str(a, 'timeout'), 4 * 3_600_000)
  const started = Date.now()
  const json = bool(a, 'json')
  // The job's newest watch (from submit or watch) marks when the job began, so a result the
  // worker recorded before this wait started still counts; without one, a recent result does.
  const watch = loadWatches()
    .watches.filter((w) => w.profile === p.name && sameJob(w.jobId, id))
    .sort((x, y) => y.createdAt - x.createdAt)[0]
  // (Reassigned to the ensured watch's time once there is one.)
  let since = watch ? watch.createdAt - 60_000 : started - 7 * 86_400_000

  /** The job's outcome, if the snapshot or the event log has one: printed, and true. */
  const outcome = (): boolean => {
    // Removed (and the name maybe reused for another account) since the wait began: whatever
    // is stored under the name now is not this job's.
    const now = getProfile(p.name)
    if (!now || (now.uid ?? null) !== (p.uid ?? null)) die(`profile ${p.name} was removed while waiting for ${id}; its outcome is not known here`, 5)
    const s = readLatest(p.name)
    const j = s && findJob(s.jobs, id)
    if (j && isFinished(j.state)) {
      print(j, json, () => jobDetail(j, p))
      process.exitCode = j.exitStatus === 0 ? 0 : 1
      return true
    }
    if (j) return false // PBS shows it still going: newer than any recorded event
    // The worker's verdict: a finish recovered from the live log after PBS forgot the job
    // exists only as an event.
    const ev = readEvents(since, p.name)
      .filter((e) => sameJob(e.jobId, id) && (e.kind === 'finished' || e.kind === 'vanished'))
      .at(-1)
    if (!ev) return false
    print(ev, json, () => ev.text)
    if (ev.kind === 'vanished') {
      process.stderr.write(`opbs: ${ev.text}\n`)
      process.exitCode = 3 // set, not exit(): a large --json document must finish writing
    } else process.exitCode = ev.exitStatus === 0 ? 0 : 1
    return true
  }

  // Already decided: needs neither the worker nor a watch.
  if (outcome()) return
  // Make sure a watch exists (the worker then polls quickly and records the outcome), keeping
  // an existing one exactly as it is: its agent may get chat messages. This also checks the
  // worker is running; failing here is a setup problem (exit 5), never "the job failed".
  let adopted: boolean
  try {
    const w = await call<Watch & { created?: boolean }>('watch.ensure', { profile: p.name, uid: p.uid ?? null, jobId: id, note: 'opbs wait' }, 30_000)
    adopted = w.created === false
    // From here on the watch decides the window: one just made (or made concurrently) means
    // an outcome recorded before it belongs to an earlier job.
    since = w.createdAt - 60_000
  } catch (err) {
    die(`cannot watch ${id}: ${(err as Error).message}`, 5)
  }
  let lastState = ''
  let lastCollected = 0
  let missing = 0
  let seen = false
  let staleNoted = false
  for (;;) {
    if (outcome()) return
    const s = readLatest(p.name)
    const j = s && findJob(s.jobs, id)
    if (j) {
      missing = 0
      seen = true
      if (j.state !== lastState) {
        process.stderr.write(`[${new Date().toLocaleTimeString()}] ${j.id}: ${j.state} (${j.queue})\n`)
        lastState = j.state
      }
    } else if (!adopted && !seen && s && s.collectedAt > started && s.collectedAt !== lastCollected && s.jobsComplete !== false) {
      // An id nobody watched and PBS does not show: count each fresh, complete snapshot once.
      // A job that was watched or seen is left to the worker, which records its outcome (it may
      // still be recovering it from the live log); the wait's own timeout bounds that.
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
    await call('facts.ack', { profile: p.name, uid: p.uid ?? null })
    return print({ ok: true }, json, () => `${p.name}: rule changes acknowledged`)
  }
  let view: FactsView | null = null
  if (bool(a, 'refresh') || !loadFacts(p.name)) view = await call<FactsView>('facts.get', { profile: p.name, uid: p.uid ?? null, refresh: bool(a, 'refresh') }, 240_000)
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
    view ??= await call<FactsView>('facts.get', { profile: p.name, uid: p.uid ?? null })
    return print(view, true, () => '')
  }
  try {
    process.stdout.write(readFileSync(files.md, 'utf8'))
  } catch {
    die(`${p.name}: no FACTS.md yet; try \`opbs facts --refresh\``, 4)
  }
}

async function cmdAdvise(a: Args): Promise<void> {
  const t = usedTarget(a)
  const p = resolveProfile(a, t)
  const file = a._[1]
  let script: string | undefined
  if (file) {
    try {
      script = readFileSync(file, 'utf8')
    } catch (err) {
      throw new UsageError(`cannot read ${file}: ${(err as Error).message}`)
    }
  }
  // A script says its own size; without one, the target's is what is asked about.
  const d: Target = file ? {} : (t?.target ?? {})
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
    ncpus: num('ncpus') ?? d.ncpus,
    ngpus: num('ngpus') ?? d.ngpus,
    mem: str(a, 'mem') ?? d.mem,
    walltime: str(a, 'walltime') ?? d.walltime,
    queue: str(a, 'queue', 'q') ?? d.queue,
    array: arr === undefined ? undefined : /^\d+$/.test(arr) ? Number(arr) : (arraySize(arr) ?? undefined)
  }
  if (!script && Object.values(request).every((v) => v === undefined)) throw new UsageError('opbs advise [job.pbs] [--select 1:ncpus=16:ngpus=1] [--ncpus N] [--ngpus N] [--mem 64gb] [--walltime HH:MM:SS] [--queue Q] [--array N]')
  const r = await call<{ text: string; queue: unknown; factsAt: number }>('advise', { profile: p.name, uid: p.uid ?? null, request: JSON.parse(JSON.stringify(request)), script, refresh: bool(a, 'refresh') }, 240_000)
  if (file) warnFindings(file, lintFile(file, script!, lintOptions(p, t)))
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
  if (bool(a, 'refresh')) await call('refresh', { profile: p.name, uid: p.uid ?? null, account: true })
  const usage = readLatest(p.name)?.folders ?? []
  const rows = (p.folders ?? []).map((f) => {
    const u = usage.find((x) => x.alias === f.alias)
    return { ...f, default: f.alias === (p.defaultFolder ?? p.folders?.[0]?.alias), resolved: f.path.replace(/\{user\}/g, p.user).replace(/^\$HOME/, p.discovered?.home ?? '$HOME'), usage: u ?? null }
  })
  print({ profile: p.name, uid: p.uid ?? null, restricted: p.restrictFolders !== false && rows.length > 0, folders: rows }, bool(a, 'json'), () => {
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
  let stdinB64: string | undefined
  if (bool(a, 'stdin')) {
    const buf = readFileSync(0)
    if (buf.length > MAX_STDIN) throw new UsageError(`--stdin takes at most ${MAX_STDIN / 1048576} MB; send bigger files with opbs push`)
    stdinB64 = buf.toString('base64')
  }
  const r = await call<{ code: number | null; stdout: string; stderr: string }>('exec', { profile: p.name, uid: p.uid ?? null, command, in: str(a, 'in'), stdinB64, timeoutMs: parseDuration(str(a, 'timeout'), 120_000) })
  process.stdout.write(r.stdout)
  process.stderr.write(r.stderr)
  process.exitCode = r.code ?? 1
}

async function cmdRefresh(a: Args): Promise<void> {
  const p = resolveProfile(a)
  const r = await call<{ ok: boolean; errors: string[]; jobs: number }>('refresh', { profile: p.name, uid: p.uid ?? null, cluster: bool(a, 'cluster'), account: bool(a, 'account') })
  print(r, bool(a, 'json'), () => `${p.name}: ${r.jobs} jobs${r.ok ? '' : `; errors: ${r.errors.join('; ')}`}`)
}

/** `opbs doctor`'s line on whether job events can reach the calling agent. */
export function eventDeliveryLine(id: { terminalId?: string; sessionId?: string; chat?: boolean }, h: { pushToAgents?: boolean; chat?: { ok: boolean; message: string; verified?: boolean; checking?: boolean } | null }): string {
  const wait = 'run `opbs wait <id>` in the background to be told when a job ends'
  if (!id.terminalId && !id.sessionId) return `~ not inside an Orca agent: watches give desktop notifications; ${wait}`
  if (!id.chat) return `~ this agent runs in a terminal: nothing is typed into terminals, so ${wait} (exit 2 = timed out: run it again)`
  if (h.pushToAgents === false) return `~ sending job events to agents is off in the plugin settings (\`opbs watch --push\` overrides it); ${wait}`
  if (h.chat === undefined) return `~ Orca chat session ${id.sessionId}: this plugin version cannot post to chats; ${wait}`
  if (h.chat?.checking && !h.chat.verified) return `~ Orca chat session ${id.sessionId}: still checking Orca's CLI; run \`opbs doctor\` again in a few seconds`
  if (h.chat?.ok && !h.chat.verified) return `✓ Orca chat session ${id.sessionId}: Orca's CLI can post chat messages, so job events should arrive after your turn (detected; confirmed by the first one delivered)`
  return h.chat?.ok ? `✓ Orca chat session ${id.sessionId}: job events arrive as chat messages after your turn` : `✗ Orca chat session ${id.sessionId}: job events cannot reach this chat (${h.chat?.message ?? 'unknown'}); ${wait}`
}

async function cmdDoctor(): Promise<void> {
  const out: string[] = []
  let health: { pushToAgents?: boolean; chat?: { ok: boolean; message: string; verified?: boolean; checking?: boolean } | null } = {}
  try {
    const h = await call<{ pid: number; pushToAgents?: boolean; chat?: { ok: boolean; message: string; verified?: boolean; checking?: boolean } | null }>('health', {}, 5000)
    health = h
    out.push(`✓ Orca plugin running (worker pid ${h.pid})`)
  } catch (err) {
    out.push(`✗ Orca plugin not reachable: ${(err as Error).message}`)
    process.stdout.write(out.join('\n') + '\n')
    return void (process.exitCode = 5)
  }
  const r = await call<{ defaultProfile?: string; profiles: (Profile & { hasPassword: boolean; locked: boolean; passwordWarning?: string })[] }>('profiles')
  if (!r.profiles.length) out.push('✗ no profiles: add one in the OpenPBS panel or with `opbs profile add`')
  for (const p of r.profiles) {
    if (p.passwordWarning) out.push(`! ${p.name}: ${p.passwordWarning}`)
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
  out.push(eventDeliveryLine(id, health))
  process.stdout.write(out.join('\n') + '\n')
}

const PROFILE_ADD_USAGE =
  'opbs profile add --name <name> --host <login-host> --user <user> [--key [PATH] | --password] [--port N] [--project CODE[,CODE]] [--folders alias=path,...] [--default-folder ALIAS] [--no-restrict] [--jump user@host[:port][,next...]|none] [--jump-key PATH] [--no-ssh-config] [--pbs-servers a,b] [--timezone ZONE]'

const HELP = `opbs ${VERSION} — PBS Pro / OpenPBS clusters from Orca (needs the OpenPBS Toolkit plugin running in Orca)

  opbs doctor                          check plugin, profiles, connections
  opbs profile list|add|set-password|test|rename|default|remove|forget-host-key
  opbs profile export [NAME...] [-o FILE]   profiles as one JSON file (no passwords, key files or jump hosts)
  opbs profile import <FILE|->          add the profiles from an export (all or none: a name already used here is an error)
  opbs status [--refresh] [--all]      my jobs (live + PBS history)
  opbs job <id>                        one job: state, resources, outcome, next step
  opbs queues [--refresh]              queue limits, per-user caps, backlog, free GPUs
  opbs facts [--refresh] [--changes] [--ack] [--path]
                                         the cluster's rules for agents (FACTS.md): routing, limits, node shapes
  opbs advise [job.pbs] [--ngpus N] [--walltime T] [--select ...] [--queue Q] [--array N]
                                         which queue a request lands in, its limits, and what will slow it down
  opbs submit <script> [--in ALIAS[/SUBDIR] | --cwd DIR] [--project CODE] [--push[=DIR]] [--no-tee] [--no-watch] [--force] [-- qsub args]
                                         --push: run in a snapshot of this project, so later edits cannot reach a queued job
  opbs submit --remote <path-on-cluster> ...
                                         upload, add live-log tee, qsub, watch for you
  opbs run [--target T] [--ngpus N] [--walltime T] [--image F.sif] [--dry-run] -- <command>
                                         run a command as a job, in a snapshot of this project (several --cmd: an array)
  opbs target [list|show NAME|init NAME ...]
                                         this project's workflows: cluster, charge code, size (.openpbs/targets.json)
  opbs lint <job.pbs|image.def>...     mistakes in a job script or container definition
  opbs push [DIR] --in ALIAS[/SUBDIR] [--dry-run]
                                         send a project folder (only what changed; .opbsignore says what to skip)
  opbs cancel <id> [<id>...]           qdel (on the server that holds the job); stops watching it
  opbs log <id> [-n N] [-f]            live output (tee'd log) or PBS .OU when ended
  opbs watch <id> [--no-push]          events on start/finish: a chat message in Orca's chat view, else a notification
  opbs wait <id> [--timeout 4h]        block until it ends (0 ok, 1 failed, 2 wait timed out, 5 setup)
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
    push: cmdPush,
    run: cmdRun,
    target: cmdTarget,
    lint: cmdLint,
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
  if (err instanceof RunError || err instanceof TargetError) die(err.message)
  if (err instanceof BrokerUnavailable) die(err.message, 5)
  if (err instanceof RpcError) {
    const code = err.code === 'duplicate' || err.code === 'outcome_unknown' ? 3 : err.code === 'locked' || err.code === 'no_password' || err.code === 'no_profile' ? 5 : 1
    die(`${err.message}${err.code !== 'error' ? ` [${err.code}]` : ''}`, code)
  }
  die((err as Error).stack ?? String(err))
})
