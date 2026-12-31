// Profile export and import: the file, the clash choices, and what never leaves the machine.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'opbs-io-'))
process.env.OPENPBS_TOOLKIT_HOME = join(root, 'home')
after(() => rmSync(root, { recursive: true, force: true }))
const { exportProfiles, parseProfileExport, describeImport, EXPORT_KIND } = await import('../src/core/profileio.ts')
const { loadProfiles } = await import('../src/core/profiles.ts')
const { startBroker } = await import('../src/core/broker.ts')
const { Toolkit } = await import('../src/worker/service.ts')
import type { Profile } from '../src/core/types.ts'

function toolkit() {
  const secrets = new Map<string, string>()
  const tk = new Toolkit({
    getPassword: async (p) => secrets.get(p) ?? null,
    setPassword: async (p, pw) => void secrets.set(p, pw),
    deletePassword: async (p) => void secrets.delete(p),
    getLocks: async () => [],
    setLocks: async () => {},
    settings: async () => ({ pollMinutes: 60 }),
    notify: () => {},
    statusBar: () => {},
    changed: () => {},
    log: () => {}
  })
  return { tk, secrets }
}

const base: Profile = {
  name: 'hpc',
  host: 'login.hpc.example.org',
  user: 'alice',
  auth: 'key',
  keyPath: '/Users/alice/.ssh/id_hpc',
  pbsServers: [],
  projects: [{ code: '1001', label: 'lab' }],
  defaultProject: '1001',
  folders: [{ alias: 'scratch', path: '/scratch/{user}' }],
  defaultFolder: 'scratch',
  jumps: [{ host: 'bastion', user: 'alice', keyPath: '/home/alice/.ssh/jump' }],
  enabled: true,
  discovered: { at: 1, pbsServers: ['pbs1'], timezone: 'Asia/Singapore', home: '/home/alice' }
}

test('export: account and cluster settings only; no key file, jump hosts, ssh-config switch or discovered details', () => {
  const out = exportProfiles([{ ...base, sshConfig: false }, { ...base, name: 'pw', auth: 'password', keyPath: undefined }], undefined, new Date('2026-12-17T00:00:00Z'))
  assert.equal(out.kind, EXPORT_KIND)
  assert.equal(out.version, 1)
  assert.equal(out.profiles.length, 2)
  const p = out.profiles[0]!
  for (const k of ['keyPath', 'jumps', 'sshConfig', 'discovered']) assert.equal(k in p, false, k)
  assert.equal(p.auth, 'key')
  assert.deepEqual(p.folders, base.folders)
  assert.deepEqual(p.projects, base.projects)
})

test('export: only the named profiles, and an unknown name is an error', () => {
  const two = [base, { ...base, name: 'other' }]
  assert.deepEqual(exportProfiles(two, ['other']).profiles.map((p) => p.name), ['other'])
  assert.throws(() => exportProfiles(two, ['nope']), /no profile named "nope"/)
})

test('parse: round trip, a copied profiles.json, and extra fields left behind', () => {
  const text = JSON.stringify(exportProfiles([base]))
  assert.equal(parseProfileExport(text)[0]!.host, base.host)
  const raw = parseProfileExport(JSON.stringify({ version: 1, profiles: [{ ...base, password: 'secret', discovered: { home: '/x' } }] }))
  assert.equal(JSON.stringify(raw).includes('secret'), false)
  assert.equal('discovered' in raw[0]!, false)
  for (const k of ['keyPath', 'jumps']) assert.equal(k in raw[0]!, false, `${k} from a copied profiles.json is not imported`)
})

test('parse: refuses what is not a profile export', () => {
  assert.throws(() => parseProfileExport('nope'), /not JSON/)
  assert.throws(() => parseProfileExport('{}'), /no "profiles"/)
  assert.throws(() => parseProfileExport(JSON.stringify({ kind: 'other', profiles: [] })), /not a profile export/)
  assert.throws(() => parseProfileExport(JSON.stringify({ version: 2, profiles: [] })), /newer/)
  assert.throws(() => parseProfileExport(JSON.stringify({ profiles: [] })), /no profiles/)
  assert.throws(() => parseProfileExport(JSON.stringify({ profiles: [{ name: 'Bad Name', host: 'h', user: 'u' }] })), /not valid/)
  assert.throws(() => parseProfileExport(JSON.stringify({ profiles: [{ name: 'a', host: 'h', user: 'u' }, { name: 'a', host: 'h', user: 'u' }] })), /twice/)
  assert.throws(() => parseProfileExport(JSON.stringify({ profiles: [{ name: 'a', user: 'u' }] })), /no host/)
  assert.throws(() => parseProfileExport(JSON.stringify({ profiles: [{ name: 'a', host: 'h', user: 'u', folders: [{ alias: 'x' }] }] })), /alias and a path/)
})

test('import: every profile added in one go; passwords asked for, key files and jump hosts ignored', async () => {
  const { tk } = toolkit()
  try {
    await tk.saveProfile({ name: 'here', host: 'h.example.org', user: 'u', auth: 'key', pbsServers: [], projects: [], enabled: false })
    const file = JSON.parse(JSON.stringify({ profiles: [
      { name: 'pw', host: 'a.example.org', user: 'alice', auth: 'password', enabled: false, timezone: 'Asia/Singapore', projects: [{ code: 'p1' }] },
      { name: 'k', host: 'k.example.org', user: 'carol', auth: 'key', keyPath: '/tmp/fifo', jumps: [{ host: '-oProxyCommand=x' }], sshConfig: false, enabled: false }
    ] })).profiles
    const results = await tk.importProfiles(file)
    assert.deepEqual(results.map((r) => [r.name, !!r.needsPassword]), [['pw', true], ['k', false]])
    assert.match(results[1]!.warning ?? '', /SSH agent or your default keys/)
    assert.match(describeImport(results).join('\n'), /pw: added — needs its password/)
    const f = loadProfiles()
    assert.deepEqual(f.profiles.map((p) => p.name), ['here', 'pw', 'k'])
    assert.equal(f.defaultProfile, 'here', 'the default stays')
    assert.equal(f.profiles.find((p) => p.name === 'pw')?.timezone, 'Asia/Singapore')
    const k = f.profiles.find((p) => p.name === 'k')!
    assert.deepEqual([k.keyPath, k.jumps, k.sshConfig], [undefined, undefined, true], 'machine settings in the file are ignored')
  } finally {
    tk.stop()
  }
})

test('import: a name already used here, or one invalid profile, imports nothing', async () => {
  const { tk } = toolkit()
  try {
    await tk.saveProfile({ name: 'taken', host: 't.example.org', user: 'u', auth: 'password', pbsServers: [], projects: [], enabled: false }, 'keep-me')
    const before = JSON.stringify(loadProfiles())
    await assert.rejects(
      tk.importProfiles([{ name: 'fresh', host: 'f.example.org', user: 'u' }, { name: 'taken', host: 'other.example.org', user: 'x' }]),
      /nothing imported: a profile named "taken" already exists here\. Rename or remove it first/
    )
    await assert.rejects(tk.importProfiles([{ name: 'fresh', host: 'f.example.org', user: 'u' }, { name: 'bad', host: 'bad host', user: 'x' }]), /nothing imported: bad: host "bad host"/)
    await assert.rejects(tk.importProfiles([{ name: 'x' }]), /no host or user/)
    assert.equal(JSON.stringify(loadProfiles()), before, 'nothing changed')
    // A profile list that cannot be parsed is not taken for an empty one and overwritten.
    const pf = join(process.env.OPENPBS_TOOLKIT_HOME!, 'profiles.json')
    const good = readFileSync(pf, 'utf8')
    writeFileSync(pf, good.slice(0, -5))
    await assert.rejects(tk.importProfiles([{ name: 'fresh', host: 'f.example.org', user: 'u' }]), /not valid JSON.*fix or move it first/)
    assert.equal(readFileSync(pf, 'utf8'), good.slice(0, -5), 'left as it was')
    writeFileSync(pf, good)
    assert.equal(await tk.passwordFor(loadProfiles().profiles.find((p) => p.name === 'taken')!), 'keep-me')
  } finally {
    tk.stop()
  }
})

function runCli(args: string[], stdin?: string): Promise<{ code: number | null; out: string; err: string }> {
  const cli = fileURLToPath(new URL('../src/cli/opbs.ts', import.meta.url))
  const child = spawn(process.execPath, [cli, ...args], { env: { ...process.env } })
  let out = ''
  let err = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (err += d))
  child.stdin.end(stdin ?? '')
  return new Promise((r) => child.on('close', (code) => r({ code, out, err })))
}

test('CLI: export to a file (no overwrite without --force); import refuses a taken name, then adds', async () => {
  const { tk } = toolkit()
  const b = await startBroker(tk.brokerHandlers())
  try {
    await tk.saveProfile({ name: 'cli', host: 'cli.example.org', user: 'me', auth: 'password', pbsServers: [], projects: [], enabled: false }, 'pw')
    const file = join(root, 'export.json')
    let r = await runCli(['profile', 'export', 'cli', '-o', file])
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, /exported 1 profile\(s\).*not included .*passwords, key files, jump hosts/s)
    const text = readFileSync(file, 'utf8')
    assert.equal(text.includes('"pw"'), false)
    assert.equal(JSON.parse(text).profiles[0].name, 'cli')
    r = await runCli(['profile', 'export', '-o', file])
    assert.notEqual(r.code, 0)
    assert.match(r.err, /already exists; pass --force/)

    for (const bad of [['profile', 'import', file, file], ['profile', 'import', file, '--on-clash', 'replace']]) {
      r = await runCli(bad)
      assert.notEqual(r.code, 0, bad.join(' '))
      assert.match(r.err, /one file/)
    }
    r = await runCli(['profile', 'import', file])
    assert.equal(r.code, 1)
    assert.match(r.err, /nothing imported: a profile named "cli" already exists here/)
    const renamed = text.replace('"name": "cli"', '"name": "cli-copy"')
    r = await runCli(['profile', 'import', '-', '--json'], renamed)
    assert.equal(r.code, 0, r.err)
    assert.deepEqual(JSON.parse(r.out), [{ name: 'cli-copy', needsPassword: true }])
    assert.ok(existsSync(join(process.env.OPENPBS_TOOLKIT_HOME!, 'profiles.json')))
    assert.ok(loadProfiles().profiles.some((p) => p.name === 'cli-copy'))
  } finally {
    b.stop()
    tk.stop()
  }
})
