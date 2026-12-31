// Mistakes in a job script or a container definition that cost a queue wait or a rebuild to find
// out. Site-neutral: queues, limits and sizes are `opbs advise`'s, from the cluster's own facts.
// A finding never repeats a secret's value.

export interface Finding {
  /** 1-based. */
  line: number
  severity: 'error' | 'warning'
  code: string
  message: string
}

export interface LintOptions {
  /** The account's home directory on the cluster, when known. */
  home?: string
  /** Jobs have a work folder outside home, so output in home is worth a warning. */
  scratch?: boolean
  /** Newest CUDA the cluster's driver takes, such as `12.8`. */
  maxCuda?: string
}

const PLACEHOLDER = /^["']?(your|my|xxx|<|\$|changeme|example|placeholder)/i
const SECRETS: [RegExp, string][] = [
  [/\bsk-(?=[A-Za-z_-]*\d)[A-Za-z0-9_-]{16,}/, 'an API key'],
  [/\b(ghp_|gho_|ghs_|github_pat_)[A-Za-z0-9_]{20,}/, 'a GitHub token'],
  [/\bhf_[A-Za-z0-9]{20,}/, 'a Hugging Face token'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'an AWS key'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key'],
  [/\b[A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|SECRET_KEY|PASSWORD)\s*=\s*(["']?[A-Za-z0-9_\-+/.]{16,})/, 'a credential']
]

function secrets(lines: string[], code: string, how: string): Finding[] {
  const out: Finding[] = []
  lines.forEach((l, i) => {
    for (const [re, what] of SECRETS) {
      const m = re.exec(l)
      if (!m || PLACEHOLDER.test(m[1] ?? '')) continue
      // A path (HF_TOKEN=/run/secrets/hf) names where the secret is, not the secret.
      if (what === 'a credential' && /^["']?[~./]/.test(m[1]!)) continue
      out.push({ line: i + 1, severity: 'error', code, message: `looks like ${what} written in the file. ${how}` })
      break
    }
  })
  return out
}

/** `#PBS -x value` options of one line, without a trailing comment. */
function pbsOptions(line: string): { flag: string; value: string }[] {
  const m = /^\s*#PBS\s+(.*)$/.exec(line)
  if (!m) return []
  const words = m[1]!.replace(/\s+#.*$/, '').split(/\s+/)
  const out: { flag: string; value: string }[] = []
  for (let i = 0; i < words.length; i++) {
    const f = /^(-[A-Za-z])(.*)$/.exec(words[i]!)
    if (f) out.push({ flag: f[1]!, value: f[2] || (words[++i] ?? '') })
  }
  return out
}

const SLURM: Record<string, string> = {
  SLURM_JOB_ID: 'PBS_JOBID', SLURM_JOBID: 'PBS_JOBID', SLURM_ARRAY_TASK_ID: 'PBS_ARRAY_INDEX', SLURM_ARRAY_JOB_ID: 'PBS_ARRAY_ID',
  SLURM_SUBMIT_DIR: 'PBS_O_WORKDIR', SLURM_JOB_NODELIST: 'PBS_NODEFILE (a file of names)', SLURM_NODELIST: 'PBS_NODEFILE (a file of names)', SLURM_JOB_NAME: 'PBS_JOBNAME'
}

export function lintScript(text: string, o: LintOptions = {}): Finding[] {
  const lines = text.split('\n')
  const out = secrets(lines, 'secret', 'It is copied to the cluster, and often committed. Set it in your shell profile on the cluster and use "$NAME" here.')
  const add = (i: number, severity: Finding['severity'], code: string, message: string) => out.push({ line: i + 1, severity, code, message })
  const hasPbs = lines.some((l) => /^\s*#PBS\s/.test(l))
  const inHome = (p: string) => /^(~|\$HOME|\$\{HOME\})(\/|$)/.test(p) || (!!o.home && (p === o.home || p.startsWith(`${o.home}/`)))
  let sbatch = false
  lines.forEach((l, i) => {
    for (const { flag, value } of pbsOptions(l)) {
      if (flag !== '-o' && flag !== '-e') continue
      const path = value.replace(/^[^/:]+:(?=\/)/, '')
      if (/%[jJAaxNu]/.test(path)) add(i, 'error', 'slurm-filename', `PBS does not expand ${/%\w/.exec(path)![0]} (that is Slurm): every job would write one file of that literal name. Give a folder ending in / and PBS names the file after the job.`)
      if (o.scratch !== false && inHome(path)) add(i, 'warning', 'log-in-home', 'job output goes to the home directory, which usually has a small quota; use a work folder (opbs folders)')
    }
    if (/^\s*#SBATCH\s/.test(l) && !sbatch) {
      sbatch = true
      add(i, hasPbs ? 'warning' : 'error', 'slurm-directive', `PBS ignores #SBATCH lines${hasPbs ? '' : ', so this script asks for no resources at all'}; write them as #PBS`)
    }
    if (/^\s*#/.test(l)) return
    const v = /\$\{?(SLURM_[A-Z_]+)/.exec(l)?.[1]
    if (v) add(i, 'warning', 'slurm-variable', `${v} is not set under PBS${SLURM[v] ? `; use ${SLURM[v]}` : ''}`)
    const tool = /(?:^|[;&|(]|\$\()\s*(qstat|qsub|qdel)\b/.exec(l)?.[1]
    if (tool) add(i, 'warning', 'pbs-not-on-path', `${tool} may not be on PATH inside a job; use its full path (often /opt/pbs/bin/${tool})`)
  })
  const run = lines.findIndex((l) => !/^\s*#/.test(l) && /\b(apptainer|singularity)\s+(exec|run|pull|build|shell)\b/.test(l))
  if (run >= 0 && o.scratch !== false && !/(APPTAINER|SINGULARITY)_CACHEDIR/.test(text)) add(run, 'warning', 'container-cache', 'containers cache in the home directory by default and can fill its quota; export APPTAINER_CACHEDIR and SINGULARITY_CACHEDIR to a work folder')
  return out.sort((a, b) => a.line - b.line)
}

const newer = (a: string, b: string) => {
  const [x, y] = [a, b].map((s) => s.split('.').map(Number)) as [number[], number[]]
  return x[0]! !== y[0]! ? x[0]! > y[0]! : (x[1] ?? 0) > (y[1] ?? 0)
}

export function lintDef(text: string, o: LintOptions = {}): Finding[] {
  const lines = text.split('\n')
  const out = secrets(lines, 'secret', 'It would stay in the image for anyone who has it. Pass it when the job runs.')
  const add = (i: number, severity: Finding['severity'], code: string, message: string) => out.push({ line: Math.max(0, i) + 1, severity, code, message })
  const from = lines.findIndex((l) => /^\s*From:/i.test(l))
  const image = from >= 0 ? lines[from]!.replace(/^\s*From:\s*/i, '').trim() : ''
  const cuda = /cuda[:_-]?(\d+\.\d+)/i.exec(image)?.[1]
  if (cuda && o.maxCuda && newer(cuda, o.maxCuda)) add(from, 'error', 'cuda-too-new', `CUDA ${cuda} is newer than the cluster's driver takes (${o.maxCuda})`)
  if (/-runtime\b/.test(image) && /pykeops|flash[-_]attn|mamba-ssm|causal-conv1d|\bnvcc\b/i.test(text)) add(from, 'warning', 'runtime-image', 'this compiles CUDA code, and a -runtime image has no nvcc; use the -devel one')
  if (!lines.some((l) => /^%runscript\b/i.test(l.trim()))) add(0, 'warning', 'no-runscript', 'no %runscript; add `exec "$@"` so `run` works like `exec`')
  // Comments may mention these paths without using them.
  const code = lines.map((l) => (/^\s*#/.test(l) ? '' : l))
  const uv = code.findIndex((l) => /UV_CACHE_DIR|\/root\/\.cache\/uv/.test(l))
  if (uv >= 0 && !/mkdir\s+-p\s+"?\$\{?(APPTAINER|SINGULARITY)_ROOTFS\}?\/root\/\.cache\/uv/.test(text)) add(uv, 'warning', 'cache-not-created', 'binding the uv cache at build time fails unless %setup first runs: mkdir -p "$APPTAINER_ROOTFS/root/.cache/uv"')
  const rm = code.findIndex((l) => /rm\s+-rf?\s+\S*\/root\/\.cache\/uv/.test(l))
  if (rm >= 0) add(rm, 'warning', 'deletes-cache', 'with the uv cache bound at build time, this deletes the cache of the machine that builds')
  let section = ''
  code.forEach((l, i) => {
    const s = /^%(\w+)/.exec(l.trim())
    if (s) section = s[1]!.toLowerCase()
    else if (section === 'files' && /(^|\/|\s)\.?venv\/?(\s|$)/.test(l)) add(i, 'warning', 'copies-venv', 'a copied virtual environment keeps absolute paths and binaries of the machine it came from; install in %post')
  })
  return out.sort((a, b) => a.line - b.line)
}

export function lintFile(name: string, text: string, o: LintOptions = {}): Finding[] {
  return /\.def$/i.test(name) || /^\s*Bootstrap:/im.test(text) ? lintDef(text, o) : lintScript(text, o)
}

export const renderFinding = (file: string, f: Finding) => `${file}:${f.line}: ${f.severity} ${f.code}: ${f.message}`
