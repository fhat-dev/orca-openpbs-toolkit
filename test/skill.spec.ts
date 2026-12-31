// The agent skill: its format, and installing it into Claude Code's / Codex's skill folders
// without ever overwriting what someone else wrote or edited.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { SkillError, bundledSkillDir, chooseTargets, findPluginRoot, installSkill, skillStatus, skillTargets, uninstallSkill, updateInstalledSkills } from '../src/core/skill.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const BUNDLED = bundledSkillDir(ROOT)

test('the shipped skill: frontmatter agents accept, and every file it points to exists', () => {
  const md = readFileSync(join(BUNDLED, 'SKILL.md'), 'utf8')
  const fm = /^---\n([\s\S]*?)\n---\n/.exec(md)?.[1]
  assert.ok(fm, 'YAML frontmatter')
  const field = (k: string) => new RegExp(`^${k}:\\s*(.+)$`, 'm').exec(fm!)?.[1]
  assert.equal(field('name'), 'openpbs')
  const desc = field('description')!
  assert.ok(desc.length > 100 && desc.length <= 1024, `description length ${desc.length}`)
  assert.ok(!/[<>]/.test(desc), 'no angle brackets in the description')
  assert.match(field('version')!, /^\d+\.\d+\.\d+$/)
  for (const ref of md.matchAll(/`(references\/[a-z-]+\.md)`/g)) assert.ok(existsSync(join(BUNDLED, ref[1]!)), `${ref[1]} exists`)
  // Commands the skill tells agents to run must exist in the CLI.
  const cli = readFileSync(join(ROOT, 'src/cli/opbs.ts'), 'utf8')
  const table = /const table: Record<string, \(a: Args\) => Promise<void>> = \{([\s\S]*?)\n  \}/.exec(cli)![1]!
  const known = new Set([...table.matchAll(/^\s+([a-z]+):/gm)].map((m) => m[1]))
  const docs = [md, ...readdirSync(join(BUNDLED, 'references')).map((f) => readFileSync(join(BUNDLED, 'references', f), 'utf8'))].join('\n')
  for (const m of docs.matchAll(/`opbs ([a-z]+)/g)) assert.ok(known.has(m[1]!), `opbs ${m[1]} is a real command`)
})

function sandbox() {
  const home = mkdtempSync(join(tmpdir(), 'opbs-skill-'))
  const env = { CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, '.codex') }
  return { home, env, targets: skillTargets(env, home) }
}

test('install, update only untouched copies, never overwrite an edited or foreign one', () => {
  const { home, targets } = sandbox()
  const [claude, codex] = targets as [ReturnType<typeof skillTargets>[number], ReturnType<typeof skillTargets>[number]]
  assert.throws(() => chooseTargets(undefined, targets), SkillError, 'no agent on this machine: refuse to guess')
  mkdirSync(claude.root)
  assert.deepEqual(chooseTargets(undefined, targets).map((t) => t.agent), ['claude'], 'only the agent that is used here')

  assert.equal(skillStatus(BUNDLED, claude).state, 'not-installed')
  const st = installSkill(BUNDLED, claude)
  assert.equal(st.state, 'current')
  assert.ok(existsSync(join(claude.dir, 'SKILL.md')) && existsSync(join(claude.dir, 'references', 'commands.md')))
  assert.equal(installSkill(BUNDLED, claude).state, 'current', 'idempotent')

  // A newer plugin ships a changed skill: the untouched copy follows it.
  const newer = join(home, 'bundle-v2')
  cpSync(BUNDLED, newer, { recursive: true })
  writeFileSync(join(newer, 'SKILL.md'), readFileSync(join(newer, 'SKILL.md'), 'utf8').replace(/^version: .*$/m, 'version: 9.9.9'))
  assert.equal(skillStatus(newer, claude).state, 'outdated')
  assert.deepEqual(updateInstalledSkills(newer, targets).map((s) => [s.agent, s.state, s.installed]), [['claude', 'current', '9.9.9']])
  assert.ok(!readdirSync(join(claude.root, 'skills')).some((f) => f.includes('.old-') || f.includes('.tmp-')), 'no leftovers')

  // The user edits the installed skill: updates leave it alone.
  writeFileSync(join(claude.dir, 'SKILL.md'), readFileSync(join(claude.dir, 'SKILL.md'), 'utf8') + '\nMy own note.\n')
  assert.equal(skillStatus(BUNDLED, claude).state, 'modified')
  assert.deepEqual(updateInstalledSkills(BUNDLED, targets), [])
  assert.throws(() => installSkill(BUNDLED, claude), /edited after it was installed/)
  assert.throws(() => uninstallSkill(BUNDLED, claude), /edited/)
  // Forced: replaced, the edited copy kept as a backup.
  assert.equal(installSkill(BUNDLED, claude, { force: true }).state, 'current')
  const backups = readdirSync(join(claude.root, 'skills')).filter((f) => f.startsWith('openpbs.bak-'))
  assert.equal(backups.length, 1)
  assert.match(readFileSync(join(claude.root, 'skills', backups[0]!, 'SKILL.md'), 'utf8'), /My own note/)

  // Someone else's skill with the same name is never touched.
  mkdirSync(codex.dir, { recursive: true })
  writeFileSync(join(codex.dir, 'SKILL.md'), '---\nname: openpbs\ndescription: mine\n---\n')
  assert.equal(skillStatus(BUNDLED, codex).state, 'foreign')
  assert.deepEqual(updateInstalledSkills(BUNDLED, targets), [])
  assert.throws(() => installSkill(BUNDLED, codex), /not installed by the OpenPBS Toolkit/)
  assert.equal(readFileSync(join(codex.dir, 'SKILL.md'), 'utf8'), '---\nname: openpbs\ndescription: mine\n---\n')

  assert.equal(uninstallSkill(BUNDLED, claude).state, 'not-installed')
  assert.ok(!existsSync(claude.dir))
})

test('opbs skill status/install from the CLI', async () => {
  const { home, env } = sandbox()
  mkdirSync(env.CODEX_HOME)
  const run = (args: string[]) =>
    promisify(execFile)(process.execPath, [join(ROOT, 'src/cli/opbs.ts'), ...args], { env: { ...process.env, ...env, HOME: home, OPENPBS_TOOLKIT_HOME: join(home, 'tk') } }).then(
      (r) => ({ code: 0, ...r }),
      (e) => ({ code: e.code as number, stdout: e.stdout as string, stderr: e.stderr as string })
    )
  assert.equal(findPluginRoot(join(ROOT, 'src', 'cli')), ROOT.replace(/\/$/, ''))
  const before = JSON.parse((await run(['skill', '--json'])).stdout)
  assert.deepEqual(before.map((s: { agent: string; state: string; agentPresent: boolean }) => [s.agent, s.state, s.agentPresent]), [['claude', 'not-installed', false], ['codex', 'not-installed', true]])
  const inst = await run(['skill', 'install'])
  assert.equal(inst.code, 0, inst.stderr)
  assert.match(inst.stdout, /Codex +installed, current/)
  assert.ok(!existsSync(join(env.CLAUDE_CONFIG_DIR, 'skills')), 'Claude Code is not used here: nothing written for it')
  const forced = await run(['skill', 'install', '--agent', 'claude'])
  assert.equal(forced.code, 0)
  assert.ok(existsSync(join(env.CLAUDE_CONFIG_DIR, 'skills', 'openpbs', 'SKILL.md')))
  assert.equal((await run(['skill', 'bogus'])).code, 64)
})
