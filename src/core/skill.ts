// The agent skill (skills/openpbs in the plugin) installed into the agents' own skill folders:
// ~/.claude/skills/openpbs (Claude Code) and ~/.codex/skills/openpbs (Codex). Orca cannot load
// skills from plugins yet, so the toolkit copies them, records what it wrote, and later
// updates only copies it wrote and nobody changed.
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, sep } from 'node:path'

export const SKILL_NAME = 'openpbs'
const MANIFEST = '.opbs-skill.json'

export type SkillAgent = 'claude' | 'codex'

export interface SkillTarget {
  agent: SkillAgent
  label: string
  /** The agent's own config folder; its presence means the agent is used on this machine. */
  root: string
  dir: string
}

export function skillTargets(env: NodeJS.ProcessEnv = process.env, home = homedir()): SkillTarget[] {
  const claude = env.CLAUDE_CONFIG_DIR || join(home, '.claude')
  const codex = env.CODEX_HOME || join(home, '.codex')
  return [
    { agent: 'claude', label: 'Claude Code', root: claude, dir: join(claude, 'skills', SKILL_NAME) },
    { agent: 'codex', label: 'Codex', root: codex, dir: join(codex, 'skills', SKILL_NAME) }
  ]
}

/** The skill shipped with the plugin, from the plugin's root folder. */
export const bundledSkillDir = (pluginRoot: string) => join(pluginRoot, 'skills', SKILL_NAME)

function files(dir: string): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === MANIFEST || e.name.startsWith('.')) continue
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.isFile()) out.push(relative(dir, p).split(sep).join('/'))
    }
  }
  walk(dir)
  return out.sort()
}

const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
const hashes = (dir: string) => Object.fromEntries(files(dir).map((f) => [f, sha(join(dir, f))]))

export function skillVersion(dir: string): string | null {
  try {
    return /^version:\s*(\S+)/m.exec(readFileSync(join(dir, 'SKILL.md'), 'utf8'))?.[1] ?? null
  } catch {
    return null
  }
}

interface Manifest {
  version: string | null
  files: Record<string, string>
  installedAt: number
}

export type SkillState =
  /** Nothing there. */
  | 'not-installed'
  /** Same files as the plugin ships. */
  | 'current'
  /** Written by the toolkit, unchanged since, and the plugin ships a newer one. */
  | 'outdated'
  /** Written by the toolkit, then edited: left alone unless forced. */
  | 'modified'
  /** A folder of that name the toolkit did not write: never touched unless forced. */
  | 'foreign'

export interface SkillStatus {
  agent: SkillAgent
  label: string
  dir: string
  /** The agent's config folder exists. */
  agentPresent: boolean
  state: SkillState
  installed: string | null
  bundled: string | null
}

export function skillStatus(bundled: string, t: SkillTarget): SkillStatus {
  const base = { agent: t.agent, label: t.label, dir: t.dir, agentPresent: existsSync(t.root), bundled: skillVersion(bundled) }
  if (!existsSync(t.dir)) return { ...base, state: 'not-installed', installed: null }
  let m: Manifest | null = null
  try {
    m = JSON.parse(readFileSync(join(t.dir, MANIFEST), 'utf8')) as Manifest
  } catch {
    return { ...base, state: 'foreign', installed: skillVersion(t.dir) }
  }
  const now = hashes(t.dir)
  const same = (a: Record<string, string>, b: Record<string, string>) => {
    const ka = Object.keys(a)
    return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k])
  }
  if (!same(now, m.files)) return { ...base, state: 'modified', installed: m.version }
  return { ...base, state: same(now, hashes(bundled)) ? 'current' : 'outdated', installed: m.version }
}

export class SkillError extends Error {}

/**
 * Copy the bundled skill into the agent's folder, replacing a copy the toolkit wrote. A copy
 * someone edited, or a folder the toolkit did not write, is only replaced with `force` (the
 * old one is kept next to it as `openpbs.bak-<time>`).
 */
export function installSkill(bundled: string, t: SkillTarget, o: { force?: boolean; now?: number } = {}): SkillStatus {
  if (!existsSync(join(bundled, 'SKILL.md'))) throw new SkillError(`the plugin's skill is missing (${bundled})`)
  const st = skillStatus(bundled, t)
  if (st.state === 'current') return st
  if ((st.state === 'modified' || st.state === 'foreign') && !o.force) {
    throw new SkillError(
      st.state === 'modified'
        ? `${t.dir} was edited after it was installed; not replacing it (use --force to replace it; the edited copy is kept as a backup)`
        : `${t.dir} exists and was not installed by the OpenPBS Toolkit; not touching it (use --force to replace it; it is kept as a backup)`
    )
  }
  const now = o.now ?? Date.now()
  mkdirSync(dirname(t.dir), { recursive: true })
  const tmp = `${t.dir}.tmp-${process.pid}-${now}`
  rmSync(tmp, { recursive: true, force: true })
  // Skip dotfiles (editor droppings, a stray manifest): only the skill's own files go out.
  cpSync(bundled, tmp, { recursive: true, filter: (src) => src === bundled || !basename(src).startsWith('.') })
  const manifest: Manifest = { version: skillVersion(tmp), files: hashes(tmp), installedAt: now }
  writeFileSync(join(tmp, MANIFEST), JSON.stringify(manifest, null, 2) + '\n')
  if (existsSync(t.dir)) {
    const aside = st.state === 'outdated' ? `${t.dir}.old-${process.pid}-${now}` : `${t.dir}.bak-${new Date(now).toISOString().replace(/[:.]/g, '-')}`
    renameSync(t.dir, aside)
    renameSync(tmp, t.dir)
    if (st.state === 'outdated') rmSync(aside, { recursive: true, force: true })
  } else renameSync(tmp, t.dir)
  return skillStatus(bundled, t)
}

/** Remove a copy the toolkit installed and nobody changed. */
export function uninstallSkill(bundled: string, t: SkillTarget, o: { force?: boolean } = {}): SkillStatus {
  const st = skillStatus(bundled, t)
  if (st.state === 'not-installed') return st
  if ((st.state === 'modified' || st.state === 'foreign') && !o.force) throw new SkillError(`${t.dir} was ${st.state === 'modified' ? 'edited after it was installed' : 'not installed by the OpenPBS Toolkit'}; not removing it (use --force)`)
  rmSync(t.dir, { recursive: true, force: true })
  return skillStatus(bundled, t)
}

/** Bring copies the toolkit installed up to date; leaves everything else alone. */
export function updateInstalledSkills(bundled: string, targets = skillTargets()): SkillStatus[] {
  return targets.filter((t) => skillStatus(bundled, t).state === 'outdated').map((t) => installSkill(bundled, t))
}

/** The plugin's root folder (the one holding orca-plugin.json), from a file inside it. */
export function findPluginRoot(fromDir: string): string | null {
  let d = fromDir
  for (let i = 0; i < 5; i++) {
    if (existsSync(join(d, 'orca-plugin.json'))) return d
    const up = dirname(d)
    if (up === d) break
    d = up
  }
  return null
}

/** Which agents a plain install covers: those used on this machine, else an error. */
export function chooseTargets(agent: string | undefined, targets = skillTargets()): SkillTarget[] {
  if (agent && agent !== 'all') {
    const t = targets.find((x) => x.agent === agent)
    if (!t) throw new SkillError(`unknown agent "${agent}" (claude, codex or all)`)
    return [t]
  }
  if (agent === 'all') return targets
  const present = targets.filter((t) => existsSync(t.root))
  if (!present.length) throw new SkillError(`neither ${targets.map((t) => t.root).join(' nor ')} exists; pass --agent claude|codex to install anyway`)
  return present
}
