// Live job output. PBS buffers a job's -o/-e on the execution host and copies them back
// only when the job ends, so nothing is visible while it runs. On submit we insert a
// preamble right after the #PBS directives that tees stdout and stderr into
// <scratch>/.opbs/live/$PBS_JOBID.log. PBS still gets its own copy; exit codes are unchanged.
import type { Profile } from './types.ts'
import { scratchFor } from './profiles.ts'
import { shq } from './collect.ts'

export const TEE_MARKER = 'openpbs-toolkit: live log'

/** Remote directory that holds live logs for a profile (scratch: /home has a tight quota). */
export function liveLogDir(p: Profile): string {
  const scratch = scratchFor(p)
  return scratch ? `${scratch}/.opbs/live` : '$HOME/.opbs/live'
}

export function liveLogPath(p: Profile, jobId: string): string {
  return `${liveLogDir(p)}/${jobId.split('@')[0]}.log`
}

export function teePreamble(dir: string): string {
  const d = dir.startsWith('$HOME') ? `"$HOME"${shq(dir.slice(5))}` : shq(dir)
  return [
    `# --- ${TEE_MARKER} (PBS holds -o/-e until the job ends) ---`,
    // Never let the preamble itself kill the job: suspend errexit, restore it at the end.
    'case $- in *e*) OPBS_ERREXIT=1; set +e ;; *) OPBS_ERREXIT= ;; esac',
    `OPBS_LIVE_LOG=${d}/"\${PBS_JOBID:-manual.$$}.log"`,
    'mkdir -p "$(dirname "$OPBS_LIVE_LOG")" 2>/dev/null',
    // No writable log: run exactly as without the toolkit.
    'if : >> "$OPBS_LIVE_LOG" 2>/dev/null; then',
    '  exec > >(tee -a "$OPBS_LIVE_LOG") 2> >(tee -a "$OPBS_LIVE_LOG" >&2)',
    'fi',
    // Python block-buffers stdout into a pipe; without this, prints arrive in bursts or at exit.
    'export PYTHONUNBUFFERED="${PYTHONUNBUFFERED:-1}"',
    // One start line per run: recovery only trusts an exit line after the latest start.
    `echo "[opbs] job \${PBS_JOBID:-?} started on $(hostname) at $(date '+%F %T')"`,
    // Let tee drain before the shell exits; the trap does not change the exit status.
    `opbs_live_exit() { echo "[opbs] job \${PBS_JOBID:-?} exited with status $1 at $(date '+%F %T')"; sleep 1; }`,
    `trap 'opbs_live_exit $?' EXIT`,
    'if [ -n "$OPBS_ERREXIT" ]; then set -e; fi',
    '# --- end openpbs-toolkit ---'
  ].join('\n')
}

export type TeeResult =
  | { injected: true; script: string; warning?: string }
  | { injected: false; script: string; reason: string }

export interface TeeOptions {
  /** Shell given on the qsub command line (`-S`), which wins over the script's own. */
  shell?: string
  /** PBS runs a script with no shebang in the login shell; false when that is known not to be bash. */
  loginShellIsBash?: boolean
}

/**
 * Insert the tee preamble after the shebang and the leading block of #PBS directives,
 * comments and blank lines (PBS stops reading directives at the first command).
 */
export function injectTee(script: string, dir: string, opts: TeeOptions = {}): TeeResult {
  if (script.includes(TEE_MARKER)) return { injected: false, script, reason: 'already instrumented' }
  const lines = script.split('\n')
  const shebang = lines[0]?.startsWith('#!') ? lines[0] : null
  const shellDirective = lines.find((l) => /^#PBS\s+-S\s+/.test(l))
  const shell = opts.shell ?? shellDirective?.replace(/^#PBS\s+-S\s+/, '').trim() ?? shebang?.slice(2).trim() ?? ''
  // `exec > >(...)` is bash.
  if (shell && !/\bbash\b/.test(shell)) return { injected: false, script, reason: `script runs under "${shell}", not bash; add tee yourself or use #!/bin/bash` }
  if (!shell && opts.loginShellIsBash === false) return { injected: false, script, reason: 'no shebang and the cluster login shell is not known to be bash; add #!/bin/bash to get a live log' }
  let i = shebang ? 1 : 0
  let lastDirective = i - 1
  for (; i < lines.length; i++) {
    const t = lines[i]!.trim()
    if (t.startsWith('#PBS')) lastDirective = i
    else if (t === '' || t.startsWith('#')) continue
    else break
  }
  const at = lastDirective + 1
  const out = [...lines.slice(0, at), teePreamble(dir), ...lines.slice(at)]
  // A later `trap ... EXIT` replaces ours: live output still works, the exit line does not.
  const ownExitTrap = /^\s*trap\s+.*\s(EXIT|0)\s*$/m.test(lines.slice(at).join('\n'))
  return {
    injected: true,
    script: out.join('\n'),
    ...(ownExitTrap ? { warning: 'the script sets its own EXIT trap, so the live log will not record the exit status (recovery after PBS forgets the job will say "unknown")' } : {})
  }
}

export interface LogRead {
  /** live: the tee'd log; pbs: the .OU/.ER PBS copies back at the end; none: nothing yet. */
  source: 'live' | 'pbs' | 'none'
  path: string | null
  /** Byte size of the file, for `--follow` offsets. */
  size: number
  /** Tail mode: the last lines, as text. */
  text: string
  /** Offset mode: the bytes after the offset (at most 1 MiB), base64; `bytes` is their count. */
  data?: string
  bytes?: number
}

export const LOG_CHUNK = 1024 * 1024

/** PBS `Output_Path` is `host:/path`; given a directory it names the file `<jobid>.OU`/`.ER`. */
export function pbsOutputFile(outputPath: string | null | undefined, jobId: string, ext: 'OU' | 'ER'): string | null {
  if (!outputPath) return null
  const path = outputPath.includes(':') ? outputPath.slice(outputPath.indexOf(':') + 1) : outputPath
  return path.endsWith('/') ? `${path}${jobId}.${ext}` : path
}

/**
 * A script that prints one header line `@@LOG <source> <size> <path>`, then either the last
 * `lines` lines (text), or bytes as base64 (exact byte counts for following; no UTF-8 split can
 * shift offsets): with `offset`, the bytes after it; with `fromEnd`, the last `fromEnd` bytes.
 * The size is measured once and the bytes returned never go past it, so a cursor of `size`
 * after a read is exactly where the next one starts, even while the job keeps writing.
 */
export function logReadScript(p: Profile, jobId: string, opts: { lines?: number; offset?: number; fromEnd?: number; chunk?: number; outputPath?: string | null; errorPath?: string | null; stream?: 'out' | 'err' }): string {
  const live = liveLogPath(p, jobId)
  const liveQ = live.startsWith('$HOME') ? `"$HOME"${shq(live.slice(5))}` : shq(live)
  const pbsFile = opts.stream === 'err' ? pbsOutputFile(opts.errorPath, jobId, 'ER') : pbsOutputFile(opts.outputPath, jobId, 'OU')
  const n = Math.max(1, Math.min(opts.lines ?? 200, 5000))
  const chunk = Math.max(1, Math.floor(opts.chunk ?? LOG_CHUNK))
  const body = (f: string) => {
    if (opts.offset !== undefined) {
      const off = Math.max(0, Math.floor(opts.offset))
      return `if [ "$s" -gt ${off} ]; then m=$(( s - ${off} )); [ "$m" -gt ${chunk} ] && m=${chunk}; tail -c +${off + 1} -- ${f} | head -c "$m" | base64 | tr -d '\\n'; fi`
    }
    if (opts.fromEnd !== undefined) {
      const want = Math.max(1, Math.floor(opts.fromEnd))
      return `st=0; [ "$s" -gt ${want} ] && st=$(( s - ${want} )); tail -c +$(( st + 1 )) -- ${f} | head -c $(( s - st )) | base64 | tr -d '\\n'`
    }
    return `tail -n ${n} -- ${f}`
  }
  // The live log merges stdout and stderr; --stderr asks for PBS's .ER copy specifically.
  const useLive = opts.stream !== 'err'
  return [
    `f=${useLive ? liveQ : "''"}`,
    'if [ -n "$f" ] && [ -f "$f" ]; then',
    '  s=$(wc -c < "$f" | tr -d " ")',
    '  printf "@@LOG live %s %s\\n" "$s" "$f"',
    `  ${body('"$f"')}`,
    ...(pbsFile
      ? [`elif [ -f ${shq(pbsFile)} ]; then`, `  s=$(wc -c < ${shq(pbsFile)} | tr -d " ")`, `  printf "@@LOG pbs %s %s\\n" "$s" ${shq(pbsFile)}`, `  ${body(shq(pbsFile))}`]
      : []),
    'else',
    '  printf "@@LOG none 0 -\\n"',
    'fi'
  ].join('\n')
}

export function parseLogRead(stdout: string, offsetMode = false): LogRead {
  const nl = stdout.indexOf('\n')
  const head = nl >= 0 ? stdout.slice(0, nl) : stdout
  const m = /^@@LOG (live|pbs|none) (\d+) (.*)$/.exec(head)
  if (!m) return { source: 'none', path: null, size: 0, text: stdout }
  const rest = nl >= 0 ? stdout.slice(nl + 1) : ''
  const base = { source: m[1] as LogRead['source'], size: Number(m[2]), path: m[3] === '-' ? null : m[3]! }
  if (!offsetMode) return { ...base, text: rest }
  const data = rest.replace(/\s+/g, '')
  return { ...base, text: '', data, bytes: Buffer.from(data, 'base64').length }
}
