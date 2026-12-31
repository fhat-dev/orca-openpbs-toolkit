// The job script `opbs run` writes. The commands are inside it, quoted, so nothing a queued job
// runs is read from a file that could change.
import { shq } from './collect.ts'

export interface RunSpec {
  name: string
  commands: string[]
  select: string
  walltime: string
  queue?: string
  gpu: boolean
  /** Relative to the project, or absolute on the cluster. */
  image?: string
  setup: string[]
  passEnv: string[]
  /** For the container runtime's cache; may start with $HOME. */
  cacheDir: string
}

export class RunError extends Error {}

/** One command per line; blank and # lines are dropped here, before the commands are numbered. */
export function parseCommands(text: string): string[] {
  return text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
}

/** `-- python train.py --lr 0.1`: several words are one command's arguments, a single one is shell. */
export function commandFromWords(words: string[]): string {
  return words.length === 1 ? words[0]!.trim() : words.map((w) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(w) ? w : shq(w))).join(' ')
}

export function jobName(s: string): string {
  return s.replace(/\s+/g, '-').replace(/[^A-Za-z0-9._-]/g, '').replace(/^[^A-Za-z0-9]+/, '').slice(0, 60) || 'job'
}

export function selectFor(o: { ngpus?: number; ncpus?: number; mem?: string }): string {
  if (o.ngpus === undefined && o.ncpus === undefined) throw new RunError('say what the job needs: --ngpus N and/or --ncpus N (or --select for anything else)')
  return ['1', o.ngpus ? `ngpus=${o.ngpus}` : null, o.ncpus !== undefined ? `ncpus=${o.ncpus}` : o.ngpus ? null : 'ncpus=1', o.mem ? `mem=${o.mem}` : null].filter(Boolean).join(':')
}

const q = (p: string) => (p.startsWith('$HOME') ? `"$HOME"${shq(p.slice(5))}` : shq(p))

export function renderRun(r: RunSpec): string {
  if (!r.commands.length) throw new RunError('no command to run')
  for (const c of r.commands) {
    if (/[\0\n]/.test(c)) throw new RunError('a command must be one line')
    if (/^\S+\.py(\s|$)/.test(c)) throw new RunError(`"${c.slice(0, 80)}" starts with a .py file, which runs as a program of its own; write the interpreter first: python ${c.slice(0, 60)}`)
  }
  for (const [what, v] of [['name', r.name], ['select', r.select], ['walltime', r.walltime], ['queue', r.queue ?? '']]) if (/[\s\0]/.test(v!)) throw new RunError(`${what} must have no spaces: ${JSON.stringify(v)}`)
  const n = r.commands.length
  const L = [
    '#!/bin/bash',
    `#PBS -N ${r.name}`,
    `#PBS -l select=${r.select}`,
    `#PBS -l walltime=${r.walltime}`,
    ...(r.queue ? [`#PBS -q ${r.queue}`] : []),
    '#PBS -j oe',
    ...(n > 1 ? [`#PBS -J 1-${n}`] : []),
    '# Written by opbs run.',
    'set -o pipefail',
    'cd "$PBS_O_WORKDIR" || exit 2'
  ]
  if (r.setup.some((s) => /\bmodule\b/.test(s))) L.push('type module >/dev/null 2>&1 || for f in /etc/profile.d/modules.sh /etc/profile.d/lmod.sh; do [ -r "$f" ] && . "$f"; done')
  for (const s of r.setup) L.push(`${s} || { echo ${shq(`[opbs] setup failed: ${s}`)} >&2; exit 2; }`)
  L.push('OPBS_CMDS=(', ...r.commands.map((c) => `  ${shq(c)}`), ')')
  L.push(n > 1 ? 'OPBS_CMD=${OPBS_CMDS[PBS_ARRAY_INDEX - 1]}' : 'OPBS_CMD=${OPBS_CMDS[0]}')
  L.push('[ -n "$OPBS_CMD" ] || { echo "[opbs] no command number ${PBS_ARRAY_INDEX:-1}" >&2; exit 2; }')
  L.push('echo "[opbs] in $PWD on $(hostname): $OPBS_CMD"')
  if (!r.image) {
    L.push('eval "$OPBS_CMD"')
    return L.join('\n') + '\n'
  }
  L.push(
    `OPBS_IMAGE=${shq(r.image)}`,
    '[ -r "$OPBS_IMAGE" ] || { echo "[opbs] no image $OPBS_IMAGE" >&2; exit 2; }',
    'OPBS_RUNTIME=$(command -v apptainer || command -v singularity) || { echo "[opbs] no apptainer or singularity here; add its module to the setup (module load ...)" >&2; exit 2; }',
    `export APPTAINER_CACHEDIR=${q(`${r.cacheDir}/cache`)} APPTAINER_TMPDIR=${q(`${r.cacheDir}/tmp`)}`,
    'export SINGULARITY_CACHEDIR="$APPTAINER_CACHEDIR" SINGULARITY_TMPDIR="$APPTAINER_TMPDIR"',
    'mkdir -p "$APPTAINER_CACHEDIR" "$APPTAINER_TMPDIR"'
  )
  // Through the environment, not --env: a command line is visible to everyone on the node. An
  // unset one is left out, since an empty value would hide the project's own .env.
  for (const v of r.passEnv) L.push(`if [ -n "\${${v}:-}" ]; then export APPTAINERENV_${v}="$${v}" SINGULARITYENV_${v}="$${v}"; else echo "[opbs] ${v} is not set on the cluster; not passed on"; fi`)
  // The whole command runs inside, `&&` and all.
  L.push(`"$OPBS_RUNTIME" exec ${r.gpu ? '--nv ' : ''}--bind "$PWD":/workspace --pwd /workspace "$OPBS_IMAGE" /bin/sh -c "$OPBS_CMD"`)
  return L.join('\n') + '\n'
}
