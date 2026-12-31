// What was handed to qsub, written down before qsub runs: when its answer is lost (a timeout, a
// dropped connection) the job may exist all the same, and sending the request again would run it
// twice. Kept per profile in ~/.openpbs-toolkit/submissions.json.
import { createHash, randomBytes } from 'node:crypto'
import { paths, readJson, readJsonStrict, writeJsonAtomic } from './paths.ts'

export interface Submission {
  id: string
  profile: string
  /** Of everything that makes two requests the same (requestHash). */
  hash: string
  at: number
  /** The uploaded script: a name used once, which PBS keeps in the job's Submit_arguments. */
  script: string
  /** `open`: handed to qsub, no answer yet or none that says what happened. */
  state: 'open' | 'submitted' | 'failed'
  jobId?: string
}

interface File {
  version: 1
  items: Submission[]
}

const KEEP_MS = 14 * 86400_000
const KEEP = 1000
/** An identical `opbs run` within this long is taken for a repeat of the same call. */
export const REPEAT_MS = 10 * 60_000

export function requestHash(parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function load(): File {
  const f = readJson<File>(paths.submissions(), { version: 1, items: [] })
  return Array.isArray(f?.items) ? f : { version: 1, items: [] }
}

export function beginSubmission(s: Pick<Submission, 'profile' | 'hash' | 'script'>, now = Date.now()): Submission {
  const f = load()
  const item: Submission = { id: randomBytes(8).toString('hex'), at: now, state: 'open', ...s }
  const kept = f.items.filter((x) => now - x.at < KEEP_MS).slice(-KEEP)
  writeJsonAtomic(paths.submissions(), { version: 1, items: [...kept, item] })
  return item
}

export function settleSubmission(id: string, state: 'submitted' | 'failed', jobId?: string): void {
  const f = load()
  const item = f.items.find((x) => x.id === id)
  if (!item) return
  item.state = state
  if (jobId) item.jobId = jobId
  writeJsonAtomic(paths.submissions(), f)
}

/**
 * The earlier request that a new one repeats, or null. One whose outcome is unknown always counts;
 * with `recent`, so does one submitted in the last ten minutes. `running`: ids whose qsub is still
 * being waited for, which count only with `recent`.
 */
export function earlierSubmission(profile: string, hash: string, o: { recent: boolean; running: ReadonlySet<string>; now?: number }): Submission | null {
  const now = o.now ?? Date.now()
  return (
    load()
      .items.filter((x) => x.profile === profile && x.hash === hash)
      .reverse()
      .find((x) => (x.state === 'open' ? o.recent || !o.running.has(x.id) : x.state === 'submitted' && o.recent && now - x.at < REPEAT_MS)) ?? null
  )
}

export function renameSubmissions(from: string, to: string): void {
  const f = load()
  if (!f.items.some((x) => x.profile === from)) return
  for (const x of f.items) if (x.profile === from) x.profile = to
  writeJsonAtomic(paths.submissions(), f)
}

export function forgetSubmissions(profile: string): void {
  const f = readJsonStrict<File>(paths.submissions(), { version: 1, items: [] })
  if (!Array.isArray(f?.items)) throw new Error(`${paths.submissions()} has no list`)
  if (f.items.some((x) => x.profile === profile)) writeJsonAtomic(paths.submissions(), { version: 1, items: f.items.filter((x) => x.profile !== profile) })
}
