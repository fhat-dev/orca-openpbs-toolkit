// Which files of a project are not sent to the cluster. `.opbsignore` uses gitignore's rules; an
// `.aspireignore` (the older NSCC skill's file) is read with rsync's, which differ in two ways:
// a pattern with a slash inside may match at any depth, and the first match decides. Pure.

export interface IgnoreRules {
  /** True when `path` (relative, `/`-separated) is left out. A folder left out is not entered. */
  ignores(path: string, isDir: boolean): boolean
}

interface Rule {
  re: RegExp
  keep: boolean
  dirOnly: boolean
}

/** Always left out, whatever the ignore file says: history, and the toolkit's own folder. */
const ALWAYS = new Set(['.git', '.opbs'])

/** Used when the project has no ignore file. */
export const DEFAULT_IGNORE = ['.DS_Store', '.venv/', 'venv/', 'env/', '.conda/', '__pycache__/', '*.pyc', '*.pyo', '.mypy_cache/', '.pytest_cache/', '.ruff_cache/', '.ipynb_checkpoints/', '*.egg-info/', 'node_modules/', '.idea/', 'logs/', 'results/', 'wandb/', '.apptainer-cache/', '.rsync-partial/'].join('\n')

/** One glob as a regular expression over the whole relative path. */
function globRe(glob: string, anchored: boolean): RegExp {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!
    if (c === '*') {
      if (glob[i + 1] !== '*') re += '[^/]*'
      else {
        while (glob[i + 1] === '*') i++
        // `**/` is any number of folders, none included; `**` elsewhere is anything.
        if (glob[i + 1] === '/' && (re === '' || re.endsWith('/'))) (i++, (re += '(?:[^/]+/)*'))
        else re += '.*'
      }
    } else if (c === '?') re += '[^/]'
    else if (c === '[') {
      const end = glob.indexOf(']', i + (/[!^]/.test(glob[i + 1] ?? '') ? 3 : 2))
      if (end < 0) re += '\\['
      else {
        const body = glob.slice(i + 1, end).replace(/^[!^]/, '^').replace(/\\(?!.)|\[/g, '\\$&')
        re += `(?!/)[${body}]`
        i = end
      }
    } else if (c === '\\' && i + 1 < glob.length) re += glob[++i]!.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
    else re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${anchored ? '' : '(?:.*/)?'}${re}$`)
}

function parseLine(raw: string, rsync: boolean): Rule | null {
  let s = raw.replace(/\r$/, '').replace(/(?<!\\)\s+$/, '')
  if (!s || s.startsWith('#') || (rsync && s.startsWith(';'))) return null
  let keep = false
  if (rsync) {
    const m = /^([+-]) (.*)$/.exec(s)
    if (m) (keep = m[1] === '+'), (s = m[2]!)
  } else if (s.startsWith('!')) (keep = true), (s = s.slice(1))
  const dirOnly = s.endsWith('/')
  if (dirOnly) s = s.replace(/\/+$/, '')
  const lead = s.startsWith('/')
  if (lead) s = s.slice(1)
  if (!s) return null
  try {
    return { re: globRe(s, lead || (!rsync && s.includes('/'))), keep, dirOnly }
  } catch {
    throw new Error(`cannot read the ignore pattern "${raw.trim()}"`)
  }
}

export function parseIgnore(text: string, syntax: 'gitignore' | 'rsync' = 'gitignore'): IgnoreRules {
  const rsync = syntax === 'rsync'
  const rules = text.split('\n').map((l) => parseLine(l, rsync)).filter((r) => r !== null)
  // Last match decides in gitignore, first in rsync.
  if (!rsync) rules.reverse()
  return {
    ignores(path, isDir) {
      if (ALWAYS.has(path.slice(path.lastIndexOf('/') + 1))) return true
      const hit = rules.find((r) => (isDir || !r.dirOnly) && r.re.test(path))
      return !!hit && !hit.keep
    }
  }
}
