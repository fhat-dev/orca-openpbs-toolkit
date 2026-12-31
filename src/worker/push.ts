// `opbs push` and the per-run snapshots: drives one transfer over a profile's own connection.
// A transfer runs in the worker and the CLI polls it, so no request stays open for the hours a
// large image may take. One nobody has asked about for two minutes is cancelled (its CLI is gone).
import { randomBytes } from 'node:crypto'
import { shq } from '../core/collect.ts'
import { LARGE, PERL_HELPER, SNAPSHOT_NAME, fileStream, matchRecords, partialName, scanDigest, scanProject, tarStream, type Entry } from '../core/transfer.ts'
import type { Connection } from '../core/ssh.ts'

/** Quote a remote path; a leading `$HOME` stays expandable, the rest is literal. */
export function remoteQ(path: string): string {
  return path.startsWith('$HOME/') || path === '$HOME' ? `"$HOME"${path.length > 5 ? shq(path.slice(5)) : ''}` : shq(path)
}

export interface PushOptions {
  localDir: string
  /** The project's folder on the cluster. */
  dest: string
  /** Send to a new `<dest>/.opbs/snapshots/<name>` instead of `dest` itself. */
  snapshot?: boolean
  /** With `snapshot`: full copies of unchanged files, not hard links to the last snapshot's. */
  copy?: boolean
}

export interface PushResult {
  /** Where the project now is. */
  dir: string
  files: number
  bytes: number
  sentFiles: number
  sentBytes: number
  /** Files the cluster had already. */
  reused: number
  ignoreFrom: string
  warnings: string[]
  /** Of the project as sent: the same contents give the same digest. */
  digest: string
}

export interface PushStatus {
  id: string
  phase: 'scanning' | 'comparing' | 'sending' | 'done' | 'failed' | 'cancelled'
  /** Bytes to send and sent so far. */
  total: number
  sent: number
  current: string | null
  result?: PushResult
  error?: string
}

interface Running {
  status: PushStatus
  abort: AbortController
  polled: number
  dest: string
  finished: number | null
}

const HELPER = `perl -e ${shq(PERL_HELPER)}`
const QUICK = { timeoutMs: 120_000 }

export class Pushes {
  private readonly runs = new Map<string, Running>()
  private readonly timer: ReturnType<typeof setInterval>
  private readonly orphanMs: number

  constructor(orphanMs = 120_000) {
    this.orphanMs = orphanMs
    this.timer = setInterval(() => this.sweep(), Math.min(10_000, orphanMs))
    this.timer.unref?.()
  }

  private sweep(now = Date.now()): void {
    for (const [id, r] of this.runs) {
      if (r.finished === null && now - r.polled > this.orphanMs) r.abort.abort()
      if (r.finished !== null && now - r.finished > 10 * 60_000) this.runs.delete(id)
    }
  }

  stop(): void {
    clearInterval(this.timer)
    for (const r of this.runs.values()) r.abort.abort()
  }

  /** `account` keeps two transfers from writing one folder at once. */
  start(conn: Connection, account: string, o: PushOptions): PushStatus {
    const dest = `${account}:${o.dest}`
    for (const r of this.runs.values()) if (r.finished === null && r.dest === dest) throw new Error(`another push to ${o.dest} is still running; wait for it or stop it first`)
    const id = randomBytes(8).toString('hex')
    const run: Running = { status: { id, phase: 'scanning', total: 0, sent: 0, current: null }, abort: new AbortController(), polled: Date.now(), dest, finished: null }
    this.runs.set(id, run)
    void push(conn, o, run.status, run.abort.signal)
      .then(
        (result) => Object.assign(run.status, { phase: 'done', result, current: null }),
        (err: Error) => Object.assign(run.status, run.abort.signal.aborted ? { phase: 'cancelled', error: 'cancelled' } : { phase: 'failed', error: err.message })
      )
      .finally(() => (run.finished = Date.now()))
    return run.status
  }

  get(id: string): PushStatus | null {
    const r = this.runs.get(id)
    if (r) r.polled = Date.now()
    return r?.status ?? null
  }

  cancel(id: string): PushStatus | null {
    const r = this.runs.get(id)
    r?.abort.abort()
    return r?.status ?? null
  }
}

async function push(conn: Connection, o: PushOptions, st: PushStatus, signal: AbortSignal): Promise<PushResult> {
  const must = async (what: string, command: string, opts: { stdin?: string | Buffer; timeoutMs?: number } = QUICK) => {
    signal.throwIfAborted()
    const r = await conn.exec(command, { ...QUICK, ...opts })
    if (r.code !== 0) throw new Error(`${what}: ${r.stderr.trim().split('\n').slice(-3).join(' ') || `exit ${r.code}`}`)
    return r.stdout
  }
  const scan = await scanProject(o.localDir)
  const warnings = [...scan.warnings]
  const digest = scanDigest(scan)
  const own = `${o.dest}/.opbs`
  const partials = `${own}/partial`
  const name = `${new Date().toISOString().replace(/[-:]|\.\d+/g, '')}-${randomBytes(4).toString('hex')}`
  const final = o.snapshot ? `${own}/snapshots/${name}` : o.dest
  /** What this push writes into: a snapshot under its unfinished name, else a staging folder. */
  const work = o.snapshot ? `${final}.partial` : `${own}/staging-${name}`

  st.phase = 'comparing'
  const probe = await must(`cannot create ${o.dest}`, `mkdir -p -- ${remoteQ(o.dest)} ${remoteQ(partials)} ${remoteQ(work)} && { command -v perl >/dev/null 2>&1 && echo perl || echo none; } && { ls -1 -- ${remoteQ(`${own}/snapshots`)} 2>/dev/null || :; }`)
  try {
    const [perl, ...names] = probe.trim().split('\n')
    const hasPerl = perl === 'perl'
    const last = names.filter((n) => SNAPSHOT_NAME.test(n)).sort().at(-1)
    const same = new Set<number>()
    if (hasPerl) {
      const base = o.snapshot ? (last ? remoteQ(`${own}/snapshots/${last}`) : "''") : remoteQ(o.dest)
      const out = await must('cannot compare with the cluster', `${HELPER} match ${base} ${o.snapshot ? remoteQ(work) : "''"} ${o.copy ? 'copy' : 'link'}`, { stdin: matchRecords(scan.entries), timeoutMs: 30 * 60_000 })
      for (const n of out.split('\n')) if (n) same.add(Number(n))
    } else {
      warnings.push('the cluster has no perl, so unchanged files cannot be told apart: everything was sent')
      const dirs = scan.entries.filter((e) => e.type === 'dir').map((e) => `./${e.path}\0`).join('')
      if (dirs) await must('cannot create folders', `cd -- ${remoteQ(o.snapshot ? work : o.dest)} && xargs -0 mkdir -p --`, { stdin: dirs })
    }
    const todo = scan.entries.filter((e, i) => e.type !== 'dir' && !same.has(i))
    const small = todo.filter((e) => e.type === 'link' || e.size < LARGE)
    const large = todo.filter((e) => e.type === 'file' && e.size >= LARGE)
    st.total = todo.reduce((n, e) => n + e.size, 0)
    st.phase = 'sending'

    // Large files first: an image that cannot arrive should fail before anything is put in place.
    for (const e of large) await sendLarge(conn, o.localDir, e, `${partials}/${partialName(e)}`, `${o.snapshot ? work : o.dest}/${e.path}`, hasPerl, st, signal, must)

    if (small.length) {
      st.current = `${small.length} file${small.length === 1 ? '' : 's'}`
      const before = st.sent
      const r = await conn.execStream(`tar -xpf - -C ${remoteQ(work)}`, tarStream(o.localDir, small), { signal, onBytes: (n) => (st.sent = Math.min(st.total, st.sent + n)) })
      if (r.code !== 0) throw new Error(`the cluster could not unpack the files: ${r.stderr.trim().split('\n').slice(-3).join(' ') || `exit ${r.code}`}`)
      st.sent = before + small.reduce((n, e) => n + e.size, 0)
      if (!o.snapshot) {
        if (hasPerl) await must('could not put the files in place', `${HELPER} commit ${remoteQ(work)} ${remoteQ(o.dest)}`, { stdin: small.map((e) => `${e.path}\0`).join(''), timeoutMs: 30 * 60_000 })
        else await must('could not put the files in place', `cp -a -- ${remoteQ(work)}/. ${remoteQ(o.dest)}/`, { timeoutMs: 30 * 60_000 })
      }
    }
    if (o.snapshot) await must('could not finish the snapshot', `mv -- ${remoteQ(work)} ${remoteQ(final)}`)
    return { dir: final, files: scan.files, bytes: scan.bytes, sentFiles: todo.length, sentBytes: st.total, reused: same.size, ignoreFrom: scan.ignoreFrom, warnings, digest }
  } finally {
    // This push's own scratch folder (a random name it made above); gone already when renamed.
    // Best effort, and never over a new login: a lost connection leaves it behind.
    if (conn.connected) await conn.exec(`rm -rf -- ${remoteQ(work)}`, { timeoutMs: 10 * 60_000 }).catch(() => {})
  }
}

async function sendLarge(conn: Connection, root: string, e: Entry, part: string, dest: string, hasPerl: boolean, st: PushStatus, signal: AbortSignal, must: (what: string, command: string, opts?: { timeoutMs?: number }) => Promise<string>): Promise<void> {
  st.current = e.path
  const base = st.sent
  for (let attempt = 0; ; attempt++) {
    const have = Number((await must(`cannot read ${part}`, `if [ -f ${remoteQ(part)} ]; then wc -c < ${remoteQ(part)}; else echo 0; fi`)).trim())
    const offset = have <= e.size ? have : 0
    st.sent = base + offset
    let local = ''
    const r = await conn.execStream(`cat ${offset ? '>>' : '>'} ${remoteQ(part)}`, fileStream(root, e, offset, (h) => (local = h)), { signal, onBytes: (n) => (st.sent += n) })
    if (r.code !== 0) throw new Error(`could not write ${e.path} on the cluster: ${r.stderr.trim() || `exit ${r.code}`}`)
    const remote = (await must(`cannot check ${e.path}`, `{ sha256sum || shasum -a 256; } < ${remoteQ(part)} 2>/dev/null`, { timeoutMs: 60 * 60_000 })).trim().split(/\s+/)[0]
    if (remote === local) break
    await must('cannot restart the file', `rm -f -- ${remoteQ(part)}`)
    // A partial copy that turned out not to be this file: once more, from the start.
    if (!offset || attempt) throw new Error(`${e.path} arrived damaged (checksums differ); it was not put in place. Push again.`)
  }
  const mode = e.mode.toString(8)
  await must(`could not put ${e.path} in place`, hasPerl ? `${HELPER} place ${remoteQ(part)} ${remoteQ(dest)} ${e.mode} ${e.mtime}` : `chmod ${mode} ${remoteQ(part)} && touch -d @${e.mtime} ${remoteQ(part)} && mv -f -- ${remoteQ(part)} ${remoteQ(dest)}`, { timeoutMs: 60 * 60_000 })
  st.sent = base + e.size
}

