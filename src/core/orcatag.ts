// Which Orca project a job came from, carried by the job itself: `opbs submit` adds it to the
// job's environment as OPBS_ORCA (qsub -v), so any computer polling the same account (a laptop
// whose agents never submitted it) can file it under its project. Pure, no Node APIs.
import type { OrcaOrigin } from './types.ts'

export const ORCA_TAG_VAR = 'OPBS_ORCA'
const MAX_TEXT = 300
/** Names are cut to this many characters in a tag, so it always decodes (and stays small). */
const TAG_TEXT = 80

type Wire = { v: 1; p: string | null; n: string; w?: string; s: string; b?: string | null; t: number; /** The project name was cut. */ c?: 1 }

function toBase64Url(s: string): string {
  const bytes = new TextEncoder().encode(s)
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(s: string): string {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'))
  return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))
}

/**
 * The value for OPBS_ORCA: letters, digits, `-` and `_` only, so qsub's comma-separated -v list
 * and any shell read it as it is. The workspace id (a path on the submitting host) is left out
 * when the project names the job; it is needed only for a workspace in no project.
 */
export function encodeOrcaTag(o: OrcaOrigin): string | null {
  const cut = (t: string) => Array.from(t).slice(0, TAG_TEXT).join('')
  if (o.projectId && o.projectId.length > MAX_TEXT) return null
  if (!o.projectId && o.workspaceId.length > MAX_TEXT) return null
  const wire: Wire = { v: 1, p: o.projectId, n: cut(o.project), s: cut(o.workspace), t: o.at, ...(o.projectId ? {} : { w: o.workspaceId }), ...(o.branch ? { b: cut(o.branch) } : {}), ...(cut(o.project) !== o.project ? { c: 1 as const } : {}) }
  const v = toBase64Url(JSON.stringify(wire))
  return v.length <= 2000 && decodeOrcaTag(v) ? v : null
}

const text = (v: unknown, max = MAX_TEXT): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v)

/** The origin in an OPBS_ORCA value, or null when it is missing or not one this toolkit wrote. */
export function decodeOrcaTag(value: unknown): OrcaOrigin | null {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{8,2000}$/.test(value)) return null
  let w: Partial<Wire>
  try {
    w = JSON.parse(fromBase64Url(value)) as Partial<Wire>
  } catch {
    return null
  }
  if (!w || w.v !== 1 || !text(w.n) || !text(w.s) || typeof w.t !== 'number' || !Number.isFinite(w.t)) return null
  if (!(w.p === null || text(w.p))) return null
  if (w.p === null && !text(w.w)) return null
  if (w.b !== undefined && w.b !== null && !text(w.b)) return null
  return { projectId: w.p, project: w.n, workspaceId: w.p ? `tag:${w.p}` : w.w!, workspace: w.s, branch: w.b ?? null, at: w.t, ...(w.c === 1 ? { nameCut: true } : {}) }
}

/** OpenPBS qsub's options (its getopt string): these take a value ... */
const QSUB_VALUE = new Set('aAcCejJklmMNopPqrRSuvW')
/** ... and these do not. */
const QSUB_FLAG = new Set('fhIVXz')

/**
 * Read qsub options the way qsub (getopt) does and say whether any sets a variable list (-v) or
 * a directive prefix (-C). A value (`-Nvideo`, `-l vmem=2gb`) is never read as options. Returns
 * null when neither is set, else the reason; an option qsub does not know counts as one, since
 * what follows it cannot be read safely.
 */
export function qsubSetsVars(args: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') return null // the rest is the job's command
    if (!a.startsWith('-') || a === '-') continue // an operand: getopt moves on past it
    if (a.startsWith('--')) continue // --version and the like
    for (let j = 1; j < a.length; j++) {
      const c = a[j]
      if (QSUB_FLAG.has(c)) continue
      if (!QSUB_VALUE.has(c)) return `qsub option -${c} is not one this toolkit knows`
      if (c === 'v' || c === 'C') return `qsub ${c === 'v' ? 'arguments carry their own -v' : 'arguments set a directive prefix (-C)'}`
      if (j === a.length - 1) i++ // the value is the next argument
      break // else the rest of this argument is the value
    }
  }
  return null
}

/** Split one #PBS line into words as a shell would (quotes kept together, then dropped); null when a quote is left open. */
function directiveWords(line: string): string[] | null {
  const words: string[] = []
  let cur: string | null = null
  let quote: string | null = null
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = null
      else cur += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      cur ??= ''
    } else if (/\s/.test(ch)) {
      if (cur !== null) words.push(cur)
      cur = null
    } else cur = (cur ?? '') + ch
  }
  if (quote) return null
  if (cur !== null) words.push(cur)
  return words
}

/**
 * qsub arguments with `-v OPBS_ORCA=...` added in front, only when that cannot change anything
 * the person asked for. qsub keeps one variable list (the command line's replaces the script's,
 * the last -v wins), so it is never merged into theirs: nothing is added when the qsub arguments
 * set a -v or a custom directive prefix (-C), when a #PBS line sets a -v, or when OPBS_ORCA is
 * named anywhere. Options are read as qsub reads them, so a value such as `-Nvideo` is not a -v;
 * anything that cannot be read safely (an unknown option, an open quote, a backslash) leaves the tag out.
 * Returns true when added, false when there is no origin, else why it was left out.
 */
export function addOrcaTag(args: string[], script: string, o: OrcaOrigin | null): true | false | string {
  if (!o) return false
  const own = qsubSetsVars(args)
  if (own) return own
  if (args.some((a) => a.includes(ORCA_TAG_VAR)) || script.includes(ORCA_TAG_VAR)) return `${ORCA_TAG_VAR} is named already`
  // PBS reads a directive after leading spaces or tabs too.
  for (const m of script.matchAll(/^[ \t]*#PBS\b(.*)$/gm)) {
    // qsub joins a line ending in a backslash with the next and drops escapes before reading
    // options (`\-v` is a -v): rather than copy that, a backslash anywhere leaves the tag out.
    if (m[1].includes('\\')) return 'a #PBS line has a backslash (a continuation or an escape), which this toolkit does not read'
    const words = directiveWords(m[1])
    const why = words ? qsubSetsVars(words) : 'a #PBS line has an open quote'
    if (why) return words && /-v/.test(why) ? 'the script sets its own -v' : `the script: ${why}`
  }
  const v = encodeOrcaTag(o)
  if (!v) return 'the project does not fit in a tag'
  args.unshift('-v', `${ORCA_TAG_VAR}=${v}`)
  return true
}
