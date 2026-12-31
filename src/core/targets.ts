// A project's workflows: `.openpbs/targets.json` in the project says which cluster profile each
// one runs on, the charge code its user approved, and its usual size. Used only when a command
// names it (--target): a cloned project never decides by itself where jobs go or who pays.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'

export interface Target {
  profile?: string
  project?: string
  in?: string
  queue?: string
  ngpus?: number
  ncpus?: number
  mem?: string
  walltime?: string
  image?: string
  /** Shell lines run in the job before the command, such as `module load singularity`. */
  setup?: string[]
  /** Variables handed into the container when they are set on the cluster. */
  passEnv?: string[]
  maxCuda?: string
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const CHECKS: Record<keyof Target, (v: unknown) => boolean> = {
  profile: (v) => typeof v === 'string' && NAME.test(v),
  project: (v) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v),
  in: (v) => typeof v === 'string' && v !== '',
  queue: (v) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._@-]*$/.test(v),
  ngpus: (v) => Number.isInteger(v) && (v as number) >= 0,
  ncpus: (v) => Number.isInteger(v) && (v as number) > 0,
  mem: (v) => typeof v === 'string' && /^\d+[kmgt]?b$/i.test(v),
  walltime: (v) => typeof v === 'string' && /^\d+:[0-5]\d:[0-5]\d$/.test(v),
  image: (v) => typeof v === 'string' && v !== '' && !/[\0\n]/.test(v),
  setup: (v) => Array.isArray(v) && v.every((x) => typeof x === 'string' && !/[\0\n]/.test(x)),
  passEnv: (v) => Array.isArray(v) && v.every((x) => typeof x === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(x)),
  maxCuda: (v) => typeof v === 'string' && /^\d+\.\d+$/.test(v)
}
export const TARGET_KEYS = Object.keys(CHECKS) as (keyof Target)[]

export class TargetError extends Error {}

export function checkTarget(name: string, t: unknown): Target {
  if (!NAME.test(name)) throw new TargetError(`"${name}" is not a target name (letters, digits and ._-)`)
  if (!t || typeof t !== 'object' || Array.isArray(t)) throw new TargetError(`target ${name} must be an object`)
  for (const [k, v] of Object.entries(t)) {
    const ok = CHECKS[k as keyof Target]
    if (!ok) throw new TargetError(`target ${name}: unknown field "${k}" (fields: ${TARGET_KEYS.join(', ')})`)
    if (!ok(v)) throw new TargetError(`target ${name}: ${k} has a value that does not fit: ${JSON.stringify(v)}`)
  }
  return t as Target
}

export interface TargetsFile {
  /** The project: the folder that holds `.openpbs`. */
  root: string
  file: string
  targets: Record<string, Target>
}

/** The targets file of the project `from` is in: here or above, up to the repository's top. */
export function findTargets(from: string): TargetsFile | null {
  const home = homedir()
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    const file = join(dir, '.openpbs', 'targets.json')
    if (existsSync(file)) return { root: dir, file, targets: read(file) }
    if (existsSync(join(dir, '.git')) || dir === home || dirname(dir) === dir) return null
  }
}

function read(file: string): Record<string, Target> {
  let doc: { targets?: unknown }
  try {
    doc = JSON.parse(readFileSync(file, 'utf8'))
  } catch (err) {
    throw new TargetError(`cannot read ${file}: ${(err as Error).message}`)
  }
  if (!doc?.targets || typeof doc.targets !== 'object' || Array.isArray(doc.targets)) throw new TargetError(`${file} has no "targets"`)
  return Object.fromEntries(Object.entries(doc.targets).map(([k, v]) => [k, checkTarget(k, v)]))
}

export function getTarget(from: string, name: string): { target: Target; root: string; file: string } {
  const f = findTargets(from)
  if (!f) throw new TargetError(`no .openpbs/targets.json in this project; make one with opbs target init ${name} --profile <profile> --project <charge code>`)
  if (!Object.hasOwn(f.targets, name)) throw new TargetError(`no target "${name}" in ${f.file} (have: ${Object.keys(f.targets).join(', ') || 'none'})`)
  return { target: f.targets[name]!, root: f.root, file: f.file }
}

/** Add a target to the project's file (made in `from` when the project has none). */
export function saveTarget(from: string, name: string, t: Target, force = false): string {
  checkTarget(name, t)
  const f = findTargets(from)
  const file = f?.file ?? join(resolve(from), '.openpbs', 'targets.json')
  if (f && Object.hasOwn(f.targets, name) && !force) throw new TargetError(`${file} already has a target "${name}"; --force replaces it`)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ targets: { ...f?.targets, [name]: t } }, null, 2) + '\n')
  return file
}
