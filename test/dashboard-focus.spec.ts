import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dashboardProject, focusedWorkspace, readFocus, type DashboardHost } from '../src/worker/dashboard.ts'

test('the focused workspace is found when Orca names it differently in readContext and the list', () => {
  const rows = [
    { id: 'c8fc::/Users/me/proj', name: 'proj', path: '/Users/me/proj', hostId: 'local', branch: 'main' },
    { id: 'aaaa::/Users/me/other', name: 'other', path: '/Users/me/other/', hostId: 'local', branch: null }
  ]
  assert.equal(focusedWorkspace({ workspaceId: 'c8fc::/Users/me/proj' }, rows)?.name, 'proj', 'exact id')
  assert.equal(focusedWorkspace({ workspaceId: 'zzzz::/Users/me/other' }, rows)?.name, 'other', 'by the path inside the id, trailing slash ignored')
  assert.equal(focusedWorkspace({ workspaceId: 'folder-17', displayName: 'proj', branch: 'main' }, rows)?.name, 'proj', 'by name and branch')
  assert.equal(focusedWorkspace({ workspaceId: 'folder-17', displayName: 'proj', branch: 'dev' }, rows), undefined, 'never a guess')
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

test('a focus Orca names but does not list (a paired server\'s worktree): its project comes from the project list', async () => {
  const projects = [{ id: 'f15f', name: 'ab-initio', hostId: 'runtime:vega' }]
  const host: DashboardHost = {
    readContext: async () => ({ workspaceId: 'f15f::/home/me/ab', displayName: 'develop', branch: 'develop' }),
    listWorkspaces: async () => [{ id: 'L', name: 'l', path: '/Users/me/l', hostId: 'local' }],
    listProjects: async () => projects
  }
  const [ctx, rows, list] = await readFocus(host)
  assert.equal(dashboardProject(ctx, rows, list)?.project, 'ab-initio')
  assert.equal(dashboardProject({ workspaceId: 'zzz::/x', displayName: 'x', branch: 'x' }, [], projects), null)
})

test('a same-named workspace of another project never stands in for an unlisted focus', () => {
  const rows = [{ id: 'L', name: 'develop', branch: 'develop', projectId: 'mine', path: '/Users/me/l', hostId: 'local' }]
  const p = dashboardProject({ workspaceId: 'remote::/remote/wt', displayName: 'develop', branch: 'develop' }, rows, [{ id: 'remote', name: 'server-project', hostId: 'runtime:vega' }])
  assert.equal(p?.project, 'server-project')
})

test('a matched focus never waits for the project list', async () => {
  const host: DashboardHost = {
    readContext: async () => ({ workspaceId: 'W' }),
    listWorkspaces: async () => [{ id: 'W', name: 'w', path: '/Users/me/w', hostId: 'local' }],
    listProjects: () => new Promise(() => {})
  }
  const t0 = Date.now()
  const [, , list] = await readFocus(host)
  assert.deepEqual(list, [])
  assert.ok(Date.now() - t0 < 1000)
})

test('a read Orca never answers fails, bounded', async () => {
  const host: DashboardHost = { readTimeoutMs: 30, readContext: () => new Promise(() => {}), listWorkspaces: async () => [] }
  await assert.rejects(readFocus(host), /did not say which workspace is focused/)
})
