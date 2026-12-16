// Which Orca project a job came from: resolving the caller, keeping the answer by job id, and the
// dashboard's project filter.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'opbs-origins-'))
process.env.OPENPBS_TOOLKIT_HOME = join(root, 'home')
const { resolveOrigin, recordOrigin, originsFor, attachOrigins, applyOrigins, renameOrigins, canonicalPath, workspaceById } = await import('../src/core/origins.ts')
const { projectSnapshot } = await import('../src/core/store.ts')
const { launchEnv } = await import('../src/worker/launch.ts')
const { orcaProjects, inOrcaProject, ALL_PROJECTS, NO_PROJECT, matches, initialProjectFilter, filterStorageKey, projectKey } = await import('../src/dashboard/util.ts')
import type { Job } from '../src/core/types.ts'
import type { WorkspaceRow } from '../src/core/origins.ts'

const repo = join(root, 'repo')
const tree = join(root, 'repo', '.worktrees', 'feat')
mkdirSync(join(tree, 'sub'), { recursive: true })
const ws: WorkspaceRow[] = [
  { id: 'w-main', name: 'main', project: 'md-sim', projectId: 'p1', path: repo, branch: 'main', hostId: 'local' },
  { id: 'w-feat', name: 'feat', project: 'md-sim', projectId: 'p1', path: tree, branch: 'feat', hostId: 'local' },
  { id: 'w-other', name: 'other', project: 'analysis', projectId: 'p2', path: join(root, 'other'), branch: null, hostId: 'local' },
  { id: 'w-remote', name: 'remote', project: 'far', projectId: 'p3', path: root, branch: null, hostId: 'ssh:box' }
]
const api = {
  workspaces: async () => ws,
  agentTerminals: async (id: string) => (id === 'w-other' ? ['t-9'] : []),
  isLocal: (w: WorkspaceRow) => w.hostId === 'local'
}

test('the workspace Orca launched the agent in wins', async () => {
  const o = await resolveOrigin({ workspaceId: 'w-other', terminalId: 'x', cwd: tree }, api, 5)
  assert.deepEqual(o, { projectId: 'p2', project: 'analysis', workspaceId: 'w-other', workspace: 'other', branch: null, at: 5 })
})

test('else the workspace whose agent owns the terminal', async () => {
  assert.equal((await resolveOrigin({ terminalId: 't-9', cwd: tree }, api))?.workspaceId, 'w-other')
})

test('else the innermost local workspace holding the working directory', async () => {
  assert.equal((await resolveOrigin({ cwd: join(tree, 'sub') }, api))?.workspaceId, 'w-feat')
  assert.equal((await resolveOrigin({ cwd: repo }, api))?.workspaceId, 'w-main')
  // A remote workspace's path is not on this computer, even if it looks like a parent.
  assert.equal(await resolveOrigin({ cwd: join(root, 'elsewhere') }, api), null)
  // A sibling with a common prefix is not inside.
  assert.equal(await resolveOrigin({ cwd: `${repo}-copy` }, api), null)
  assert.equal(await resolveOrigin({}, api), null)
})

test('a workspace without a project is named after itself', async () => {
  const o = await resolveOrigin({ workspaceId: 'f' }, { workspaces: async () => [{ id: 'f', name: 'scratch-folder', path: '/x', branch: null, hostId: null }] })
  assert.equal(o?.project, 'scratch-folder')
  assert.equal(o?.projectId, null)
})

const job = (id: string): Job => ({ id, name: id, owner: 'me', state: 'Q', queue: 'q', pbsServer: 'pbs101', requested: {}, used: {}, nodes: [], isArray: false, subjobs: [], gpuUsage: [], fromHistory: false })
/** The jobs, with origins attached. */
const attach = (jobs: Job[], o: Parameters<typeof attachOrigins>[1], account?: string) => (attachOrigins(jobs, o, account), jobs)

test('origins are kept by job id and put on snapshot jobs', () => {
  const o = { projectId: 'p1', project: 'md-sim', workspaceId: 'w-feat', workspace: 'feat', branch: 'feat', at: Date.now() }
  recordOrigin('hpc', '1000.pbs101', o)
  const jobs = attach([job('1000.pbs101'), { ...job('1001.pbs101'), orca: o }], originsFor('hpc'))
  assert.equal(jobs[0]!.orca?.project, 'md-sim')
  assert.equal(jobs[1]!.orca, undefined, 'a stale origin carried over from an old snapshot is dropped')
  assert.deepEqual(originsFor('other'), {})
  renameOrigins('hpc', 'hpc2')
  assert.deepEqual(originsFor('hpc'), {})
  assert.equal(originsFor('hpc2')['1000.pbs101']?.project, 'md-sim')
})

test('old origins are dropped when new ones are written', () => {
  const old = { projectId: 'p1', project: 'md-sim', workspaceId: 'w', workspace: 'w', at: Date.now() - 500 * 86400_000 }
  recordOrigin('prune', '1.pbs101', old)
  recordOrigin('prune', '2.pbs101', { ...old, at: Date.now() })
  assert.deepEqual(Object.keys(originsFor('prune')), ['2.pbs101'])
})

test('dashboard: project list and filter', () => {
  const a = { projectId: 'p1', project: 'md-sim', workspaceId: 'w1', workspace: 'w1', at: 1 }
  const b = { projectId: null, project: 'loose', workspaceId: 'w2', workspace: 'loose', at: 1 }
  const jobs = [{ ...job('1'), orca: a }, { ...job('2'), orca: { ...a, workspaceId: 'w9' } }, { ...job('3'), orca: b }, job('4')]
  const list = orcaProjects(jobs)
  assert.deepEqual(list.map((p) => [p.name, p.count]), [['loose', 1], ['md-sim', 2]])
  assert.equal(jobs.filter((j) => inOrcaProject(j, 'p1')).length, 2, 'all workspaces of a project')
  assert.equal(jobs.filter((j) => inOrcaProject(j, list[0]!.key)).length, 1)
  assert.deepEqual(jobs.filter((j) => inOrcaProject(j, NO_PROJECT)).map((j) => j.id), ['4'])
  assert.equal(jobs.filter((j) => inOrcaProject(j, ALL_PROJECTS)).length, 4)
  assert.ok(matches(jobs[0]!, 'md-s'), 'the text filter finds the project name too')
})

test('dashboard: starts on the current project, then on the last choice made there', () => {
  const cur = projectKey({ projectId: 'p1', workspaceId: 'w1' })
  assert.equal(cur, 'p1')
  assert.equal(projectKey({ projectId: null, workspaceId: 'w2' }), 'ws:w2')
  assert.equal(initialProjectFilter(undefined, cur), 'p1', 'first open: this project')
  assert.equal(initialProjectFilter(ALL_PROJECTS, cur), ALL_PROJECTS, 'remembered choice wins')
  assert.equal(initialProjectFilter('p2', cur), 'p2')
  assert.equal(initialProjectFilter(42, cur), 'p1', 'junk in storage is ignored')
  assert.equal(initialProjectFilter(undefined, null), ALL_PROJECTS, 'no focused project: every job')
  assert.notEqual(filterStorageKey('p1'), filterStorageKey('p2'), 'each project remembers its own choice')
  assert.equal(filterStorageKey(null), 'dashboard.orcaProject')
})

test('two project-less folders with one name stay apart', () => {
  const a = { projectId: null, project: 'scratch', workspaceId: 'f1', workspace: 'scratch', at: 1 }
  const jobs = [{ ...job('1'), orca: a }, { ...job('2'), orca: { ...a, workspaceId: 'f2' } }]
  const list = orcaProjects(jobs)
  assert.equal(list.length, 2)
  assert.deepEqual(list.map((p) => p.count), [1, 1])
})

test('paths: links resolve, and a backslash is part of a name on POSIX', { skip: process.platform === 'win32' }, async () => {
  const link = join(root, 'link-to-feat')
  symlinkSync(tree, link)
  assert.equal(canonicalPath(join(link, 'sub')), canonicalPath(join(tree, 'sub')))
  assert.equal((await resolveOrigin({ cwd: join(link, 'sub') }, api))?.workspaceId, 'w-feat', 'a cwd through a link finds the workspace')
  const odd = join(root, 'repo\\x')
  mkdirSync(join(odd, 'sub'), { recursive: true })
  const rows = [{ id: 'r', name: 'r', project: 'r', projectId: 'r', path: join(root, 'repo', 'x'), branch: null, hostId: 'local' }]
  assert.equal(await resolveOrigin({ cwd: join(odd, 'sub') }, { workspaces: async () => rows }), null, '/repo\\x is not /repo/x')
})

test('a hanging host does not stop the working-directory fallback', async () => {
  const t0 = Date.now()
  const slow = { ...api, agentTerminals: (id: string) => (id === 'w-remote' ? new Promise<string[]>(() => {}) : Promise.resolve([])) }
  assert.equal((await resolveOrigin({ terminalId: 'nobody', cwd: tree }, slow))?.workspaceId, 'w-feat')
  assert.ok(Date.now() - t0 < 6_000)
})

test('Orca naming a worktree <repo>::<path> finds the listed workspace', async () => {
  assert.equal(workspaceById(`p1::${tree}`, ws)?.id, 'w-feat')
  assert.equal((await resolveOrigin({ workspaceId: `p1::${tree}` }, api))?.workspaceId, 'w-feat')
  const env = launchEnv({ workspaceId: `p1::${tree}`, terminalId: 't1' }, ws, { home: '/h', binDir: '/b' })
  assert.deepEqual(env, { OPENPBS_TOOLKIT_HOME: '/h', OPENPBS_TOOLKIT_BIN: '/b', OPENPBS_ORCA_TERMINAL: 't1', OPENPBS_ORCA_WORKSPACE: 'w-feat' })
  assert.equal(launchEnv({ workspaceId: 'w-remote' }, ws, { home: '/h', binDir: null }), null, 'not on this computer')
  assert.equal(launchEnv({ workspaceId: 'unknown' }, ws, { home: '/h', binDir: null }), null)
})

test('an origin goes only to the job it was recorded for', () => {
  const at = Date.UTC(2026, 0, 10)
  recordOrigin('acct', '42.pbs', { projectId: 'p1', project: 'md-sim', workspaceId: 'w', workspace: 'w', at, account: 'me@a:22' })
  const o = originsFor('acct')
  assert.equal(attach([{ ...job('42.pbs'), ctime: at + 5_000 }], o, 'me@a:22')[0]!.orca?.project, 'md-sim')
  assert.equal(attach([{ ...job('42.pbs'), ctime: at + 5_000 }], o, 'me@b:22')[0]!.orca, undefined, 'profile now points at another cluster')
  assert.equal(attach([{ ...job('42.pbs'), ctime: at + 3600_000 + 7 * 60_000 }], o, 'me@a:22')[0]!.orca, undefined, 'an id reused 67 min later')
  assert.equal(attach([{ ...job('42.pbs'), ctime: at - 20 * 60_000 }], o, 'me@a:22')[0]!.orca?.project, 'md-sim', 'cluster clock 20 min off')
  const shown = attach([job('42.pbs')], o, 'me@a:22')[0]!.orca ?? {}
  assert.ok(!('account' in shown) && !('ctime' in shown), 'bookkeeping stays in the store')
})

test('the first poll binds the creation time; later only that exact job matches', () => {
  const at = Date.UTC(2026, 1, 1)
  recordOrigin('bind', '7.pbs', { projectId: 'p1', project: 'md-sim', workspaceId: 'w', workspace: 'w', at })
  const poll = (startedAt: number, more: Partial<{ zone: string; staleServers: string[] }> = {}) => ({ zone: 'UTC', startedAt, ...more })
  // A copy kept from a poll before the submit (its server did not answer) is shown but not bound.
  const copy = [{ ...job('7.pbs'), ctime: at - 60_000 }]
  applyOrigins('bind', copy, undefined, poll(at + 30_000, { staleServers: ['pbs101'] }), at + 30_000)
  assert.equal(originsFor('bind')['7.pbs']?.ctime, undefined, 'not bound to a carried-over row')
  const early = [{ ...job('7.pbs'), ctime: at + 2_000 }]
  applyOrigins('bind', early, undefined, poll(at - 1_000), at + 30_000)
  assert.equal(originsFor('bind')['7.pbs']?.ctime, undefined, 'not bound by a poll that began before the submit')
  const first = [{ ...job('7.pbs'), ctime: at + 2_000 }]
  applyOrigins('bind', first, undefined, poll(at + 50_000), at + 60_000)
  assert.equal(first[0]!.orca?.project, 'md-sim')
  assert.equal(originsFor('bind')['7.pbs']?.ctime, at + 2_000, 'stored')
  assert.equal(originsFor('bind')['7.pbs']?.ctimeZone, 'UTC')
  const reused = [{ ...job('7.pbs'), ctime: at + 600_000 }] // within the skew, but another job
  applyOrigins('bind', reused, undefined, poll(at + 700_000), at + 700_000)
  assert.equal(reused[0]!.orca, undefined)
  const again = [{ ...job('7.pbs'), ctime: at + 2_000 }]
  applyOrigins('bind', again, undefined, poll(at + 800_000), at + 800_000)
  assert.equal(again[0]!.orca?.project, 'md-sim')
  // The profile's zone is corrected: the same PBS time reads differently, and binds again.
  const rezoned = [{ ...job('7.pbs'), ctime: at + 2_000 + 15 * 60_000 }]
  applyOrigins('bind', rezoned, undefined, poll(at + 900_000, { zone: 'Asia/Kolkata' }), at + 900_000)
  assert.equal(rezoned[0]!.orca?.project, 'md-sim', 'kept across a zone change')
  assert.equal(originsFor('bind')['7.pbs']?.ctimeZone, 'Asia/Kolkata')
})

test('the record limit never drops a job PBS shows or one no poll has seen yet', () => {
  const base = { projectId: 'p1', project: 'md-sim', workspaceId: 'w', workspace: 'w' }
  const now = Date.UTC(2026, 2, 1)
  // Two seen, finished, no longer shown; one seen and still running; then two fresh submits at a limit of 1.
  recordOrigin('cap', '1.pbs', { ...base, at: now - 3000, ctime: now - 3000 }, [], now, 1)
  recordOrigin('cap', '2.pbs', { ...base, at: now - 2000, ctime: now - 2000 }, [], now, 1)
  recordOrigin('cap', '3.pbs', { ...base, at: now - 1000, ctime: now - 1000 }, ['3.pbs'], now, 1)
  recordOrigin('cap', '4.pbs', { ...base, at: now }, ['3.pbs'], now, 1)
  recordOrigin('cap', '5.pbs', { ...base, at: now }, ['3.pbs'], now, 1)
  assert.deepEqual(Object.keys(originsFor('cap')).sort(), ['2.pbs', '3.pbs', '4.pbs', '5.pbs'], 'only the oldest gone, seen job 1 goes')
})

test('a raw <repo>::<path> id compares paths as the file system does', { skip: process.platform === 'win32' }, () => {
  const a = join(root, 'pa', 'x')
  const b = join(root, 'pa\\x')
  mkdirSync(a, { recursive: true })
  mkdirSync(b, { recursive: true })
  const rows = [
    { id: 'A', name: 'a', projectId: 'pa', path: a, branch: null, hostId: 'local' },
    { id: 'B', name: 'b', projectId: 'pb', path: b, branch: null, hostId: 'local' }
  ]
  assert.equal(workspaceById(`pb::${b}`, rows)?.id, 'B')
  assert.equal(workspaceById(`pa::${a}`, rows)?.id, 'A')
  // Two rows on one path: the selector's repository decides.
  const twin = [...rows, { id: 'C', name: 'c', projectId: 'pc', path: a, branch: null, hostId: 'local' }]
  assert.equal(workspaceById(`pc::${a}`, twin)?.id, 'C')
  assert.equal(workspaceById(`zz::${a}`, twin), undefined, 'ambiguous')
  // The only row on that path is the one, whatever project id Orca's list gives it.
  assert.equal(workspaceById(`pz::${b}`, rows)?.id, 'B')
  const loose = [{ id: 'L', name: 'l', path: b, branch: null, hostId: 'local' }]
  assert.equal(workspaceById(`pz::${b}`, loose)?.id, 'L', 'a row with no project may be it')
})

test('hosts that ignore cancellation cannot keep the cwd fallback from answering in time', async () => {
  const many = [...ws, ...Array.from({ length: 13 }, (_, i) => ({ id: `s${i}`, name: `s${i}`, projectId: `ps${i}`, path: `/nowhere/${i}`, branch: null, hostId: 'ssh:x' }))]
  const t0 = Date.now()
  const o = await resolveOrigin({ terminalId: 'nobody', cwd: tree }, { workspaces: async () => many, agentTerminals: () => new Promise<string[]>(() => {}), isLocal: api.isLocal })
  assert.equal(o?.workspaceId, 'w-feat')
  assert.ok(Date.now() - t0 < 6_000, `took ${Date.now() - t0} ms`)
})

test('terminal search: known terminals need no call; a hit or the deadline cancels the rest', async () => {
  let calls = 0
  const known = await resolveOrigin({ terminalId: 't-x' }, { ...api, knownTerminal: (t: string) => (t === 't-x' ? 'w-other' : undefined), agentTerminals: async () => (calls++, []) })
  assert.equal(known?.workspaceId, 'w-other')
  assert.equal(calls, 0)
  const aborted: string[] = []
  const hang = (id: string, signal: AbortSignal) =>
    new Promise<string[]>((res) => {
      if (id === 'w-feat') return res(['t-9'])
      signal.addEventListener('abort', () => (aborted.push(id), res([])))
    })
  const o = await resolveOrigin({ terminalId: 't-9' }, { ...api, agentTerminals: hang })
  assert.equal(o?.workspaceId, 'w-feat')
  await new Promise((r) => setTimeout(r, 10))
  assert.ok(aborted.length >= 1, 'the calls still open when the terminal was found were cancelled')
})

test('dashboard snapshot: filtered by project before it is cut to size', () => {
  const a = { projectId: 'pa', project: 'A', workspaceId: 'wa', workspace: 'wa', at: 1 }
  const b = { ...a, projectId: 'pb', project: 'B', workspaceId: 'wb' }
  const big = 'x'.repeat(2000)
  const jobs = [
    ...Array.from({ length: 200 }, (_, i) => ({ ...job(`${1000 + i}.pbs`), state: 'F', comment: big, orca: b })),
    { ...job('1.pbs'), state: 'F', orca: a }
  ]
  const s = { profile: 'p', host: 'h', collectedAt: 1, durationMs: 1, ok: true, errors: [], jobs, info: { servers: [], pools: [], queues: [], reservations: [] } }
  const onlyA = projectSnapshot(s, 'pa', 100 * 1024)!
  assert.deepEqual(onlyA.jobs.map((j) => j.id), ['1.pbs'], "A's old job survives B's many newer ones")
  assert.deepEqual(onlyA.orcaSummary.projects.map((p) => [p.name, p.count]), [['A', 1], ['B', 200]])
  assert.equal(onlyA.orcaSummary.all, 201)
  const every = projectSnapshot(s, undefined, 100 * 1024)!
  assert.ok(every.jobs.length < 201 && every.errors.some((e) => /most recent finished/.test(e)), 'cut, and says so')
  for (const r of [onlyA, every]) assert.ok(Buffer.byteLength(JSON.stringify(r)) <= 100 * 1024, 'the whole reply fits, summary included')
  // Many projects and thousands of live jobs: still within the limit.
  const crowd = Array.from({ length: 3000 }, (_, i) => ({ ...job(`${5000 + i}.pbs`), comment: big.slice(0, 300), orca: { ...a, projectId: `p${i}`, project: `project-${i}` } }))
  const huge = projectSnapshot({ ...s, jobs: crowd }, undefined, 100 * 1024)!
  assert.ok(Buffer.byteLength(JSON.stringify(huge)) <= 100 * 1024)
  assert.ok(huge.errors.some((e) => /showing \d+ of 3000 jobs/.test(e)))
})

test('a poll with no output marks every job a copy, so none binds', async () => {
  const { collect } = await import('../src/core/collect.ts')
  const prev = { profile: 'p', host: 'h', collectedAt: 1, durationMs: 1, ok: true, errors: [], jobs: [{ ...job('9.pbs101') }, { ...job('9.pbs102'), pbsServer: 'pbs102' }], info: { servers: [], pools: [], queues: [], reservations: [] } }
  const p = { name: 'p', host: 'h', user: 'me', pbsServers: ['pbs101', 'pbs102'], projects: [], enabled: true }
  const snap = await collect(p, async () => ({ code: 255, stdout: '', stderr: 'connection lost' }), { jobs: true, cluster: false, account: false }, prev)
  assert.equal(snap.jobsComplete, false)
  assert.deepEqual(snap.staleServers?.sort(), ['pbs101', 'pbs102'])
})

test('the reply fits even when the cluster part alone is too large', () => {
  const resv = Array.from({ length: 4000 }, (_, i) => ({ id: `R${i}.pbs`, name: 'x'.repeat(200), nodes: ['n'.repeat(100)] }))
  const s = { profile: 'p', host: 'h', collectedAt: 1, durationMs: 1, ok: true, errors: [], jobs: [job('1.pbs')], info: { servers: [], pools: [], queues: [], reservations: resv } }
  const r = projectSnapshot(s, undefined, 100 * 1024)!
  assert.ok(Buffer.byteLength(JSON.stringify(r)) <= 100 * 1024)
  assert.ok(r.info.reservations.length > 0 && r.info.reservations.length < 4000)
  assert.ok(r.errors.some((e) => /part of the cluster/.test(e)))
})

test('a wrong profile time zone still binds: PBS times off by whole quarter hours', () => {
  const at = Date.UTC(2026, 2, 1)
  recordOrigin('zone', '8.pbs', { projectId: 'p1', project: 'md-sim', workspaceId: 'w', workspace: 'w', at })
  const o = originsFor('zone')
  // The cluster is in Asia/Tokyo but the profile says UTC: PBS times read 9 h late (2 min skew).
  assert.equal(attach([{ ...job('8.pbs'), ctime: at + 9 * 3600_000 + 2 * 60_000 }], o)[0]!.orca?.project, 'md-sim')
  // India's +5:30, read as UTC.
  assert.equal(attach([{ ...job('8.pbs'), ctime: at - 5.5 * 3600_000 - 60_000 }], o)[0]!.orca?.project, 'md-sim')
  // Not a zone difference: 3 h 7 min off, or more than 14 h.
  assert.equal(attach([{ ...job('8.pbs'), ctime: at + 3 * 3600_000 + 7 * 60_000 }], o)[0]!.orca, undefined)
  assert.equal(attach([{ ...job('8.pbs'), ctime: at + 20 * 3600_000 }], o)[0]!.orca, undefined)
})

test('a zone change re-binds a bound record; a reused id with an unrelated time does not', () => {
  const at = Date.UTC(2026, 2, 2)
  recordOrigin('rezone', '9.pbs', { projectId: 'p1', project: 'md-sim', workspaceId: 'w', workspace: 'w', at })
  const poll = (startedAt: number, zone: string) => ({ zone, startedAt })
  applyOrigins('rezone', [{ ...job('9.pbs'), ctime: at + 1_000 }], undefined, poll(at + 60_000, 'UTC'), at + 60_000)
  assert.equal(originsFor('rezone')['9.pbs']?.ctime, at + 1_000)
  // Days later the profile's zone is set to Europe/Berlin: the same PBS time now reads 1 h earlier.
  const later = at + 3 * 86400_000
  const rezoned = [{ ...job('9.pbs'), ctime: at + 1_000 - 3600_000 }]
  applyOrigins('rezone', rezoned, undefined, poll(later, 'Europe/Berlin'), later)
  assert.equal(rezoned[0]!.orca?.project, 'md-sim', 'kept, though the job is days older than 30 min')
  assert.equal(originsFor('rezone')['9.pbs']?.ctimeZone, 'Europe/Berlin')
  assert.equal(originsFor('rezone')['9.pbs']?.ctime, at + 1_000 - 3600_000, 'bound again in the new zone')
  const reused = [{ ...job('9.pbs'), ctime: at + 1_000 - 3600_000 + 4_321_000 }]
  applyOrigins('rezone', reused, undefined, poll(later + 1, 'Europe/Berlin'), later + 1)
  assert.equal(reused[0]!.orca, undefined, 'bound: only the exact time matches')
})

test('a <repo>::<path> id with one listed row at that path takes it, whatever its project id', () => {
  const rows: WorkspaceRow[] = [{ id: 'w-x', name: 'x', project: 'md', projectId: 'proj-17', path: tree, branch: 'x', hostId: 'local' }]
  assert.equal(workspaceById(`repo-abc::${tree}`, rows)?.id, 'w-x')
  // Several rows there: the repository's own, else none.
  const two: WorkspaceRow[] = [...rows, { ...rows[0]!, id: 'w-y', projectId: 'repo-abc' }]
  assert.equal(workspaceById(`repo-abc::${tree}`, two)?.id, 'w-y')
  assert.equal(workspaceById(`other::${tree}`, two), undefined)
})

test('dashboard snapshot: the chosen and the current project stay in a trimmed project list', () => {
  const base = { projectId: 'p', project: 'P', workspaceId: 'w', workspace: 'w', at: 1 }
  const jobs = [
    ...Array.from({ length: 600 }, (_, i) => ({ ...job(`${i}.pbs`), orca: { ...base, projectId: `big${i}`, project: `big-${i}` } })),
    ...Array.from({ length: 600 }, (_, i) => ({ ...job(`${1000 + i}.pbs`), orca: { ...base, projectId: `big${i}`, project: `big-${i}` } })),
    { ...job('5000.pbs'), orca: { ...base, projectId: 'small', project: 'small' } },
    { ...job('5001.pbs'), orca: { ...base, projectId: 'mine', project: 'mine' } }
  ]
  const s = { profile: 'p', host: 'h', collectedAt: 1, durationMs: 1, ok: true, errors: [], jobs, info: { servers: [], pools: [], queues: [], reservations: [] } }
  const r = projectSnapshot(s, 'small', 880 * 1024, ['mine'])!
  const keys = r.orcaSummary.projects.map((p) => p.key)
  assert.ok(keys.length <= 500)
  assert.ok(keys.includes('small') && keys.includes('mine'), 'both listed')
  assert.equal(r.orcaSummary.projects.find((p) => p.key === 'small')?.count, 1)
})

test('a snapshot just over the limit loses only the jobs that do not fit', () => {
  const big = 'x'.repeat(400)
  const jobs = Array.from({ length: 1000 }, (_, i) => ({ ...job(`${i}.pbs`), comment: big }))
  const s = { profile: 'p', host: 'h', collectedAt: 1, durationMs: 1, ok: true, errors: [], jobs, info: { servers: [], pools: [], queues: [], reservations: [] } }
  const full = Buffer.byteLength(JSON.stringify({ ...s, orcaSummary: { projects: [], all: 1000, none: 1000 } }))
  const r = projectSnapshot(s, undefined, Math.floor(full * 0.97))!
  assert.ok(r.jobs.length >= 950 && r.jobs.length < 1000, `kept ${r.jobs.length} of 1000`)
  assert.ok(Buffer.byteLength(JSON.stringify(r)) <= Math.floor(full * 0.97))
})
