import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dashboardProject, ensureDashboardFile, focusedWorkspace, openDashboard, withExcludeLine, type DashboardHost } from '../src/worker/dashboard.ts'

function fakeHost(path: string, extra: Partial<{ hostId: string | null; focused: string | null; failOpen: boolean }> = {}) {
  const opened: [string, string][] = []
  const host: DashboardHost = {
    readContext: async () => (extra.focused === null ? null : { workspaceId: extra.focused ?? 'w1' }),
    listWorkspaces: async () => [{ id: 'w1', name: 'proj', path, hostId: extra.hostId === undefined ? 'local' : extra.hostId }],
    openEditor: async (id, p) => {
      if (extra.failOpen) throw new Error('capability_denied')
      opened.push([id, p])
    }
  }
  return { host, opened }
}

const repo = () => {
  const dir = mkdtempSync(join(tmpdir(), 'opbs-dash-open-'))
  execFileSync('git', ['init', '-q', dir])
  return dir
}

test('opens the placeholder by its workspace-relative path, kept out of git status', async () => {
  const dir = repo()
  const { host, opened } = fakeHost(dir)
  const r = await openDashboard(host)
  assert.equal(r.created, true)
  assert.equal(r.path, join(dir, '.openpbs', 'dashboard.opbs'))
  assert.deepEqual(opened, [['w1', '.openpbs/dashboard.opbs']], 'Orca takes a path relative to the workspace')
  assert.equal(readFileSync(r.path, 'utf8'), '', 'an empty placeholder')
  assert.match(readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8'), /^\/\.openpbs\/dashboard\.opbs$/m)
  assert.equal(execFileSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8' }), '', 'nothing shows in git status')
  const again = await openDashboard(host)
  assert.equal(again.created, false, 'a second open just opens')
  assert.equal(readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8').match(/\.openpbs/g)!.length, 2, 'the exclude lines are not repeated')
})

test('outside a git checkout it still opens, and touches no git file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'opbs-dash-plain-'))
  const { host, opened } = fakeHost(dir)
  await openDashboard(host)
  assert.equal(opened.length, 1)
  assert.equal(existsSync(join(dir, '.git')), false)
})

test('refuses without writing when nothing on this computer can hold the tab', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'opbs-dash-refuse-'))
  await assert.rejects(openDashboard(fakeHost(dir, { focused: null, hostId: 'ssh:box' }).host), /open a project or folder/)
  await assert.rejects(openDashboard(fakeHost(dir, { hostId: 'ssh:box', failOpen: true }).host), /on this computer; add one to Orca/)
  await assert.rejects(openDashboard(fakeHost('\\\\wsl.localhost\\Ubuntu\\home\\me', { hostId: 'local', failOpen: true }).host), /on this computer; add one to Orca/)
  await assert.rejects(openDashboard(fakeHost(join(dir, 'renamed-away')).host), /no longer exists/)
  assert.equal(existsSync(join(dir, '.openpbs')), false, 'nothing written')
})

test('a focused workspace on another host: opened there if Orca can, else in the local workspace used last, starting on the focused project', async () => {
  const local = mkdtempSync(join(tmpdir(), 'opbs-dash-local-'))
  const older = mkdtempSync(join(tmpdir(), 'opbs-dash-older-'))
  const logs: string[] = []
  const rows = [
    { id: 'repoV::/home/me/ab', name: 'develop', project: 'ab-initio', projectId: 'repoV', path: '/home/me/ab', branch: 'develop', hostId: 'runtime:vega' },
    { id: 'L1', name: 'toolkit', path: local, hostId: 'local', status: { lastActivityAt: 200 } },
    { id: 'L0', name: 'old', path: older, hostId: 'local', status: { lastActivityAt: 100 } }
  ]
  const opened: [string, string][] = []
  let remoteWorks = true
  const host: DashboardHost = {
    readContext: async () => ({ workspaceId: 'repoV::/home/me/ab', displayName: 'develop', branch: 'develop' }),
    listWorkspaces: async () => rows,
    openEditor: async (id, p) => {
      if (id.startsWith('repoV') && !remoteWorks) throw new Error('no such file')
      opened.push([id, p])
    },
    log: (m) => logs.push(m)
  }
  // Its placeholder exists over there (or Orca opens it anyway): the tab stays in that worktree.
  let r = await openDashboard(host)
  assert.deepEqual(opened, [['repoV::/home/me/ab', '.openpbs/dashboard.opbs']])
  assert.equal(r.project?.project, 'ab-initio')
  assert.equal(r.note, undefined)
  // It cannot be opened there: the local workspace used last holds the tab, on the focused project.
  remoteWorks = false
  opened.length = 0
  r = await openDashboard(host)
  assert.equal(opened.length, 1)
  assert.equal(opened[0]![0], 'L1')
  assert.match(opened[0]![1], /^\.openpbs\/start-[0-9a-f]{12}\/dashboard\.opbs$/, 'a placeholder of its own for that project')
  const vegaFile = join(local, opened[0]![1])
  assert.equal(r.workspace, 'toolkit')
  assert.deepEqual(r.project, { projectId: 'repoV', project: 'ab-initio', workspaceId: 'repoV::/home/me/ab', workspace: 'develop' })
  assert.match(r.note ?? '', /Opened the dashboard in toolkit \(on this computer\), showing ab-initio: develop is not on this computer/)
  // The tab is not the focused workspace's: its placeholder says which project to start on.
  assert.deepEqual(JSON.parse(readFileSync(vegaFile, 'utf8')), { startProject: { key: 'repoV', name: 'ab-initio' } })
  assert.equal(existsSync(join(older, '.openpbs')), false)
  // The same project again: the same file, as it is.
  opened.length = 0
  await openDashboard(host)
  assert.equal(join(local, opened[0]![1]), vegaFile)
  // A focus Orca names but this computer cannot find: logged with what it named, and still opened.
  logs.length = 0
  host.readContext = async () => ({ displayName: 'main', branch: 'main' })
  r = await openDashboard(host)
  assert.equal(r.project, null)
  assert.match(logs.join('\n'), /"displayName":"main".*matches none of the 3 it lists \(hosts: runtime:vega, local; 0 named like it; project not found/)
  assert.match(r.note ?? '', /showing All projects: Orca did not say which workspace is focused/)
  assert.deepEqual(JSON.parse(readFileSync(r.path, 'utf8')), { startProject: { key: '*', name: 'All projects' } })
  assert.notEqual(r.path, vegaFile, 'another file than the Vega project\'s')
  assert.deepEqual(JSON.parse(readFileSync(vegaFile, 'utf8')).startProject.key, 'repoV', 'which is left as it was')
  // Opened for that workspace itself: its own empty placeholder; an existing file is never rewritten.
  host.readContext = async () => ({ workspaceId: 'L1' })
  writeFileSync(join(local, '.openpbs', 'dashboard.opbs'), 'kept')
  r = await openDashboard(host)
  assert.equal(r.path, join(local, '.openpbs', 'dashboard.opbs'))
  assert.equal(readFileSync(r.path, 'utf8'), 'kept')
})

test('a link or folder in the placeholder\'s place is refused; a failed open cleans up', async () => {
  const dir = repo()
  mkdirSync(join(dir, '.openpbs'))
  writeFileSync(join(dir, 'secret.txt'), 'x')
  symlinkSync(join(dir, 'secret.txt'), join(dir, '.openpbs', 'dashboard.opbs'))
  await assert.rejects(openDashboard(fakeHost(dir).host), /not a regular file/)
  const other = repo()
  await assert.rejects(openDashboard(fakeHost(other, { failOpen: true }).host), /capability_denied/)
  assert.equal(existsSync(join(other, '.openpbs')), false, 'what this call created is removed again')
})

test('exclude lines: added once, after existing content, recognised in any common form', () => {
  assert.equal(withExcludeLine('*.log'), '*.log\n# OpenPBS Toolkit (Orca plugin): the dashboard\'s placeholder files\n/.openpbs/dashboard.opbs\n/.openpbs/start-*/dashboard.opbs\n')
  assert.equal(withExcludeLine('/.openpbs/dashboard.opbs\n'), '/.openpbs/dashboard.opbs\n# OpenPBS Toolkit (Orca plugin): the dashboard\'s placeholder files\n/.openpbs/start-*/dashboard.opbs\n')
  assert.equal(withExcludeLine('/.openpbs/dashboard.opbs\n/.openpbs/start-*/dashboard.opbs\n'), null)
  // The whole folder, as earlier versions wrote it.
  assert.equal(withExcludeLine('/.openpbs/\n'), null)
  assert.equal(withExcludeLine('.openpbs/\n'), null)
  assert.equal(withExcludeLine('/.openpbs\n'), null)
})

test('the focused workspace is found when Orca names it differently in readContext and the list', async () => {
  const rows = [
    { id: 'c8fc::/Users/me/proj', name: 'proj', path: '/Users/me/proj', hostId: 'local', branch: 'main' },
    { id: 'aaaa::/Users/me/other', name: 'other', path: '/Users/me/other/', hostId: 'local', branch: null }
  ]
  assert.equal(focusedWorkspace({ workspaceId: 'c8fc::/Users/me/proj' }, rows)?.name, 'proj', 'exact id')
  assert.equal(focusedWorkspace({ workspaceId: 'zzzz::/Users/me/other' }, rows)?.name, 'other', 'by the path inside the id, trailing slash ignored')
  assert.equal(focusedWorkspace({ workspaceId: 'folder-17', displayName: 'proj', branch: 'main' }, rows)?.name, 'proj', 'by name and branch')
  assert.equal(focusedWorkspace({ workspaceId: 'folder-17', displayName: 'proj', branch: 'dev' }, rows), undefined, 'never a guess')
  // End to end: a readContext id the list does not use still opens, under the list's id.
  const dir = mkdtempSync(join(tmpdir(), 'opbs-dash-ids-'))
  const opened: [string, string][] = []
  await openDashboard({
    readContext: async () => ({ workspaceId: `repo-1::${dir}`, displayName: 'x', branch: '' }),
    listWorkspaces: async () => [{ id: 'list-9', name: 'x', path: dir, hostId: null, branch: null }],
    openEditor: async (id, p) => void opened.push([id, p])
  })
  assert.deepEqual(opened, [['list-9', '.openpbs/dashboard.opbs']])
})

test('the dashboard starts on the focused project, on whatever host it is', () => {
  const rows = [
    { id: 'L', name: 'local', project: 'toolkit', projectId: 'repoL', path: '/Users/me/toolkit', branch: 'main', hostId: 'local' },
    { id: 'S', name: 'wt1', project: 'sim', projectId: 'repoS', path: '/home/me/sim/wt1', branch: 'wt1', hostId: 'ssh:gpu-box' }
  ]
  assert.deepEqual(dashboardProject({ workspaceId: 'L' }, rows), { projectId: 'repoL', project: 'toolkit', workspaceId: 'L', workspace: 'local' })
  assert.equal(dashboardProject({ workspaceId: 'S' }, rows)?.project, 'sim', 'a worktree on another host: its project (this window shows it)')
  assert.equal(dashboardProject({ workspaceId: 'repoS::/home/me/sim/wt1' }, rows)?.project, 'sim')
  assert.equal(dashboardProject(null, rows), null)
})

test('two opens at once never remove what the other made', async () => {
  const local = mkdtempSync(join(tmpdir(), 'opbs-dash-race-'))
  const rows = [
    { id: 'A::/a', name: 'a', project: 'pa', projectId: 'pa', path: '/a', hostId: 'runtime:x' },
    { id: 'B::/b', name: 'b', project: 'pb', projectId: 'pb', path: '/b', hostId: 'runtime:x' },
    { id: 'L', name: 'l', path: local, hostId: 'local' }
  ]
  let focus = 'A::/a'
  const calls: string[] = []
  const host: DashboardHost = {
    readContext: async () => ({ workspaceId: focus }),
    listWorkspaces: async () => rows,
    openEditor: async (id, p) => {
      if (id !== 'L') throw new Error('no placeholder there')
      calls.push(p)
      if (calls.length === 1) {
        await new Promise((r) => setTimeout(r, 30))
        throw new Error('editor refused')
      }
    }
  }
  const first = openDashboard(host)
  await new Promise((r) => setTimeout(r, 5)) // the first is now inside its editor call
  focus = 'B::/b'
  const second = openDashboard(host) // clicked with B focused ...
  await new Promise((r) => setTimeout(r, 0))
  focus = 'C::/c' // ... and then the focus moves on while it waits
  await assert.rejects(first, /editor refused/)
  const r = await second
  assert.ok(existsSync(r.path), 'the second placeholder survives the first one failing')
  assert.equal(r.project?.project, 'pb', 'the second opens what was focused at its click')
  assert.match(readFileSync(r.path, 'utf8'), /"name":"pb"/)
  assert.notEqual(calls[0], calls[1], 'each open used its own project\'s placeholder')
})

test('a read Orca never answers fails that open only; the next open runs', async () => {
  const local = mkdtempSync(join(tmpdir(), 'opbs-dash-hang-'))
  const rows = [{ id: 'L', name: 'l', path: local, hostId: 'local' }]
  let hang = true
  const host: DashboardHost = {
    readTimeoutMs: 30,
    readContext: () => (hang ? new Promise(() => {}) : Promise.resolve({ workspaceId: 'L' })),
    listWorkspaces: async () => rows,
    openEditor: async () => {}
  }
  const first = openDashboard(host)
  hang = false
  const second = openDashboard(host)
  await assert.rejects(first, /did not say which workspace is focused/)
  const r = await second
  assert.equal(r.workspace, 'l')
})

test('a read that times out behind a slow open is told at once, and the slow open still finishes', async () => {
  const local = mkdtempSync(join(tmpdir(), 'opbs-dash-late-'))
  const rows = [{ id: 'L', name: 'l', path: local, hostId: 'local' }]
  let hang = false
  let finish!: () => void
  const host: DashboardHost = {
    readTimeoutMs: 30,
    readContext: () => (hang ? new Promise(() => {}) : Promise.resolve({ workspaceId: 'L' })),
    listWorkspaces: async () => rows,
    openEditor: () => new Promise<void>((r) => (finish = r))
  }
  const first = openDashboard(host)
  await new Promise((r) => setTimeout(r, 5))
  hang = true
  const t0 = Date.now()
  await assert.rejects(openDashboard(host), /did not say which workspace is focused/)
  assert.ok(Date.now() - t0 < 1000, 'not held until the first open ends')
  finish()
  assert.equal((await first).workspace, 'l')
})

test('a workspace where PBS work happens is given the dashboard file once, kept out of git; never on another host', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'opbs-dash-ensure-'))
  execFileSync('git', ['init', '-q', dir])
  const w = { id: 'W', name: 'w', path: dir, hostId: 'local' }
  assert.deepEqual(await ensureDashboardFile(w), { excluded: true })
  const file = join(dir, '.openpbs', 'dashboard.opbs')
  assert.equal(readFileSync(file, 'utf8'), '')
  assert.equal(execFileSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8' }), '', 'kept out of git')
  writeFileSync(file, '{"startProject":{"key":"*","name":"All projects"}}')
  assert.equal(await ensureDashboardFile(w), null, 'already there: left as it is')
  assert.match(readFileSync(file, 'utf8'), /startProject/)
  assert.equal(await ensureDashboardFile({ id: 'R', name: 'r', path: dir, hostId: 'runtime:vega' }), null, 'not on this computer')
  assert.equal(await ensureDashboardFile({ id: 'G', name: 'g', path: join(dir, 'gone'), hostId: 'local' }), null, 'a folder that is gone')
})

test('the background file: other files in .openpbs stay visible to git, and an exclude file it cannot read is left alone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'opbs-dash-vis-'))
  execFileSync('git', ['init', '-q', dir])
  mkdirSync(join(dir, '.openpbs'))
  writeFileSync(join(dir, '.openpbs', 'notes.txt'), 'mine')
  assert.ok(await ensureDashboardFile({ id: 'W', name: 'w', path: dir, hostId: 'local' }))
  assert.match(execFileSync('git', ['-C', dir, 'status', '--porcelain', '-uall'], { encoding: 'utf8' }), /\.openpbs\/notes\.txt/)
  assert.doesNotMatch(execFileSync('git', ['-C', dir, 'status', '--porcelain', '-uall'], { encoding: 'utf8' }), /dashboard\.opbs/)
  if (process.getuid?.() !== 0) {
    const other = mkdtempSync(join(tmpdir(), 'opbs-dash-unread-'))
    execFileSync('git', ['init', '-q', other])
    const ex = join(other, '.git', 'info', 'exclude')
    writeFileSync(ex, 'keep-me\n')
    chmodSync(ex, 0o200) // write-only
    try {
      assert.deepEqual(await ensureDashboardFile({ id: 'O', name: 'o', path: other, hostId: 'local' }), { excluded: false }, 'not claimed as kept out of git')
    } finally {
      chmodSync(ex, 0o600)
    }
    assert.equal(readFileSync(ex, 'utf8'), 'keep-me\n', 'never replaced')
  }
})

test('an editor open waiting in one workspace does not hold up the background file in another', async () => {
  const a = mkdtempSync(join(tmpdir(), 'opbs-dash-a-'))
  const b = mkdtempSync(join(tmpdir(), 'opbs-dash-b-'))
  let finish!: () => void
  const host: DashboardHost = {
    readContext: async () => ({ workspaceId: 'A' }),
    listWorkspaces: async () => [{ id: 'A', name: 'a', path: a, hostId: 'local' }],
    openEditor: () => new Promise<void>((r) => (finish = r))
  }
  const pending = openDashboard(host)
  await new Promise((r) => setTimeout(r, 10))
  assert.ok(await ensureDashboardFile({ id: 'B', name: 'b', path: b, hostId: 'local' }), 'not held up')
  finish()
  await pending
})

test('an open and the background file take turns in one folder even when it is named through a link', async () => {
  const real = mkdtempSync(join(tmpdir(), 'opbs-dash-real-'))
  const link = join(mkdtempSync(join(tmpdir(), 'opbs-dash-link-')), 'ws')
  symlinkSync(real, link)
  let fail!: (e: Error) => void
  const host: DashboardHost = {
    readContext: async () => ({ workspaceId: 'R' }),
    listWorkspaces: async () => [{ id: 'R', name: 'r', path: real, hostId: 'local' }],
    openEditor: () => new Promise<void>((_, reject) => (fail = reject))
  }
  const pending = openDashboard(host)
  await new Promise((r) => setTimeout(r, 10))
  const ensured = ensureDashboardFile({ id: 'L', name: 'l', path: link, hostId: 'local' })
  fail(new Error('editor refused'))
  await assert.rejects(pending, /editor refused/)
  assert.ok(await ensured, 'made after the failed open cleaned up')
  assert.ok(existsSync(join(real, '.openpbs', 'dashboard.opbs')), 'and it is still there')
})

test('a focus Orca names but does not list (a paired server\'s worktree): opened by that id, on its project from the project list', async () => {
  const local = mkdtempSync(join(tmpdir(), 'opbs-dash-unlisted-'))
  const opened: [string, string][] = []
  let works = true
  const logs: string[] = []
  const host: DashboardHost = {
    readContext: async () => ({ workspaceId: 'f15f::/home/me/ab', displayName: 'develop', branch: 'develop' }),
    listWorkspaces: async () => [{ id: 'L', name: 'l', path: local, hostId: 'local' }],
    listProjects: async () => [{ id: 'f15f', name: 'ab-initio', hostId: 'runtime:vega' }],
    openEditor: async (id, p) => {
      if (id !== 'L' && !works) throw new Error('not found')
      opened.push([id, p])
    },
    log: (m) => logs.push(m)
  }
  let r = await openDashboard(host)
  assert.deepEqual(opened, [['f15f::/home/me/ab', '.openpbs/dashboard.opbs']])
  assert.equal(r.project?.project, 'ab-initio')
  assert.equal(r.note, undefined)
  works = false
  opened.length = 0
  r = await openDashboard(host)
  assert.equal(opened.at(-1)![0], 'L')
  assert.match(r.note ?? '', /showing ab-initio/)
  assert.match(logs.join('\n'), /could not open it there by that id/)
  // The dashboard's own start: the same project.
  assert.equal(dashboardProject({ workspaceId: 'f15f::/home/me/ab', displayName: 'develop', branch: 'develop' }, [], [{ id: 'f15f', name: 'ab-initio', hostId: 'runtime:vega' }])?.project, 'ab-initio')
  assert.equal(dashboardProject({ workspaceId: 'zzz::/x', displayName: 'x', branch: 'x' }, [], [{ id: 'f15f', name: 'ab-initio', hostId: 'runtime:vega' }]), null)
})

test('a same-named workspace of another project never stands in for an unlisted focus', async () => {
  const local = mkdtempSync(join(tmpdir(), 'opbs-dash-same-'))
  const opened: string[] = []
  const host: DashboardHost = {
    readContext: async () => ({ workspaceId: 'remote::/remote/wt', displayName: 'develop', branch: 'develop' }),
    listWorkspaces: async () => [{ id: 'L', name: 'develop', branch: 'develop', projectId: 'mine', path: local, hostId: 'local' }],
    listProjects: async () => [{ id: 'remote', name: 'server-project', hostId: 'runtime:vega' }],
    openEditor: async (id) => void opened.push(id)
  }
  const r = await openDashboard(host)
  assert.deepEqual(opened, ['remote::/remote/wt'])
  assert.equal(r.project?.project, 'server-project')
})

test('a matched focus never waits for the project list', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'opbs-dash-nolist-'))
  const host: DashboardHost = {
    readContext: async () => ({ workspaceId: 'W' }),
    listWorkspaces: async () => [{ id: 'W', name: 'w', path: dir, hostId: 'local' }],
    listProjects: () => new Promise(() => {}),
    openEditor: async () => {}
  }
  const t0 = Date.now()
  await openDashboard(host)
  assert.ok(Date.now() - t0 < 1000)
})
