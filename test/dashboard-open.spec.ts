import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dashboardProject, focusedWorkspace, openDashboard, withExcludeLine, type DashboardHost } from '../src/worker/dashboard.ts'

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
  assert.match(readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8'), /^\/\.openpbs\/$/m)
  assert.equal(execFileSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8' }), '', 'nothing shows in git status')
  const again = await openDashboard(host)
  assert.equal(again.created, false, 'a second open just opens')
  assert.equal(readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8').match(/\.openpbs/g)!.length, 1, 'the exclude line is not repeated')
})

test('outside a git checkout it still opens, and touches no git file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'opbs-dash-plain-'))
  const { host, opened } = fakeHost(dir)
  await openDashboard(host)
  assert.equal(opened.length, 1)
  assert.equal(existsSync(join(dir, '.git')), false)
})

test('refuses without writing: no focused workspace, another host, WSL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'opbs-dash-refuse-'))
  await assert.rejects(openDashboard(fakeHost(dir, { focused: null }).host), /open a project or folder/)
  await assert.rejects(openDashboard(fakeHost(dir, { focused: 'other' }).host), /could not tell which workspace/)
  await assert.rejects(openDashboard(fakeHost(dir, { hostId: 'ssh:box' }).host), /not a folder on this computer/)
  await assert.rejects(openDashboard(fakeHost('\\\\wsl.localhost\\Ubuntu\\home\\me', { hostId: 'local' }).host), /not a folder on this computer/)
  await assert.rejects(openDashboard(fakeHost(join(dir, 'renamed-away')).host), /no longer exists/)
  assert.equal(existsSync(join(dir, '.openpbs')), false, 'nothing written')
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
  assert.equal(withExcludeLine('*.log'), '*.log\n# OpenPBS Toolkit (Orca plugin): the dashboard\'s placeholder file\n/.openpbs/\n')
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

test('the dashboard starts on the focused project only when that workspace is on this computer', () => {
  const rows = [
    { id: 'L', name: 'local', project: 'toolkit', projectId: 'repoL', path: '/Users/me/toolkit', branch: 'main', hostId: 'local' },
    { id: 'S', name: 'wt1', project: 'sim', projectId: 'repoS', path: '/home/me/sim/wt1', branch: 'wt1', hostId: 'ssh:gpu-box' },
    { id: 'W', name: 'wsl', project: 'w', projectId: 'repoW', path: '\\\\wsl.localhost\\Ubuntu\\home\\me', branch: null, hostId: 'local' }
  ]
  assert.deepEqual(dashboardProject({ workspaceId: 'L' }, rows), { projectId: 'repoL', project: 'toolkit', workspaceId: 'L', workspace: 'local' })
  assert.equal(dashboardProject({ workspaceId: 'S' }, rows), null, 'an SSH worktree cannot hold the dashboard tab')
  assert.equal(dashboardProject({ workspaceId: 'repoS::/home/me/sim/wt1' }, rows), null)
  assert.equal(dashboardProject({ workspaceId: 'W' }, rows), null, 'nor a WSL folder')
  assert.equal(dashboardProject(null, rows), null)
})
