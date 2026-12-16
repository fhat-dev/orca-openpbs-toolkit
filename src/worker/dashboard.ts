// Opening the full-page dashboard. Orca shows plugin pages only as editors for a file, so the
// dashboard opens on an empty placeholder, `.openpbs/dashboard.opbs`, in the focused local
// workspace. The `.openpbs/` folder is added to the checkout's own `.git/info/exclude` (local to
// this machine, unlike .gitignore), so it never shows in `git status` or reaches a commit.
import { execFile } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { DASHBOARD_DIR, DASHBOARD_FILE } from '../core/projectfile.ts'
import { originOf, workspaceById, type WorkspaceRow as OriginRow } from '../core/origins.ts'

export type FocusContext = { workspaceId?: string; displayName?: string; branch?: string } | null
export type WorkspaceRow = { id: string; name: string; path: string; hostId: string | null; branch?: string | null }

export interface DashboardHost {
  readContext(): Promise<FocusContext>
  listWorkspaces(): Promise<WorkspaceRow[]>
  /** Orca's `editor.open`: `path` is relative to the workspace root. */
  openEditor(workspaceId: string, path: string): Promise<void>
}

/** A workspace whose folder is on this computer's own disk (not SSH, not inside WSL). */
export function isLocalWorkspace(w: { hostId: string | null; path: string }): boolean {
  return (w.hostId === 'local' || w.hostId === null) && !/^(\\\\wsl(\.localhost|\$)\\|\/\/wsl\.localhost\/)/i.test(w.path)
}

const EXCLUDE_LINE = `/${DASHBOARD_DIR}/`

/**
 * The `workspace.list` row of the focused workspace. Orca names a workspace in more than one way:
 * `readContext` may give `<repo-id>::<path>` where the list has another id, so match the exact
 * id, then the path inside it, then the display name and branch, and only when it is unambiguous.
 */
export function focusedWorkspace<W extends WorkspaceRow>(ctx: FocusContext, rows: readonly W[]): W | undefined {
  if (!ctx) return undefined
  const byId = workspaceById(ctx.workspaceId, rows, isLocalWorkspace)
  if (byId) return byId
  if (!ctx.displayName) return undefined
  const byName = rows.filter((r) => r.name === ctx.displayName && (r.branch ?? '') === (ctx.branch ?? ''))
  return byName.length === 1 ? byName[0] : undefined
}

/** The exclude file with our line added, or null when it already covers the folder. */
export function withExcludeLine(current: string): string | null {
  const lines = current.split(/\r?\n/).map((l) => l.trim())
  if (lines.some((l) => l === EXCLUDE_LINE || l === `${DASHBOARD_DIR}/` || l === DASHBOARD_DIR || l === `/${DASHBOARD_DIR}`)) return null
  const head = current && !current.endsWith('\n') ? `${current}\n` : current
  return `${head}# OpenPBS Toolkit (Orca plugin): the dashboard's placeholder file\n${EXCLUDE_LINE}\n`
}

function gitPath(root: string, name: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['-C', root, 'rev-parse', '--git-path', name], { timeout: 10_000, windowsHide: true }, (err, stdout) => resolve(err ? null : stdout.trim() || null))
  })
}

/** Add `.openpbs/` to the checkout's info/exclude; quietly nothing outside a Git checkout. */
export async function excludeFromGit(root: string): Promise<boolean> {
  try {
    lstatSync(join(root, '.git')) // file (worktree) or folder: this folder is a checkout's root
  } catch {
    return false
  }
  const reported = await gitPath(root, 'info/exclude')
  if (!reported) return false
  const file = isAbsolute(reported) ? reported : join(root, reported)
  let current = ''
  try {
    current = readFileSync(file, 'utf8')
  } catch {
    /* none yet */
  }
  const next = withExcludeLine(current)
  if (next === null) return true
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, next)
  return true
}

/**
 * Create the placeholder when missing and open it in the focused local workspace. Everything is
 * checked before anything is written; a second open (or a race) just opens; a link or folder in
 * the file's place is refused; a file this call created is removed again if Orca cannot open it.
 */
export async function openDashboard(host: DashboardHost): Promise<{ path: string; created: boolean }> {
  const ctx = await host.readContext()
  if (!ctx?.workspaceId && !ctx?.displayName) throw new Error('open a project or folder in Orca first: the dashboard opens as a tab in it')
  const w = focusedWorkspace(ctx, await host.listWorkspaces())
  if (!w) throw new Error(`could not tell which workspace is focused (${ctx.displayName ?? ctx.workspaceId}); click into the project and try again`)
  if (!isLocalWorkspace(w) || !isAbsolute(w.path)) throw new Error(`${w.name} is not a folder on this computer; the dashboard needs a local one`)
  if (!existsSync(w.path)) throw new Error(`${w.name}'s folder ${w.path} no longer exists (moved or renamed?); open the project from its new place`)
  const dir = join(w.path, DASHBOARD_DIR)
  const path = join(w.path, DASHBOARD_FILE)
  let created = false
  let madeDir = false
  try {
    if (!lstatSync(dir).isDirectory()) throw new Error(`${dir} exists but is not a folder; remove it and try again`)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    mkdirSync(dir)
    madeDir = true
  }
  try {
    writeFileSync(path, '', { flag: 'wx' })
    created = true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    if (!lstatSync(path).isFile()) throw new Error(`${path} exists but is not a regular file (a link or folder?); remove it and try again`)
  }
  try {
    await excludeFromGit(w.path)
  } catch {
    /* not fatal: the file is empty and holds nothing */
  }
  try {
    await host.openEditor(w.id, DASHBOARD_FILE)
  } catch (err) {
    if (created) rmSync(path, { force: true })
    if (madeDir) rmSync(dir, { recursive: true, force: true })
    throw err
  }
  return { path, created }
}

/**
 * The Orca project the dashboard starts on: the focused workspace's. The dashboard opens only in
 * a workspace on this computer, so a focused SSH, WSL or remote-runtime workspace cannot be the
 * tab's own (it was restored or opened while that one had focus): then none, and it shows all.
 */
export function dashboardProject(ctx: FocusContext, rows: readonly OriginRow[]): { projectId: string | null; project: string; workspaceId: string; workspace: string } | null {
  const w = focusedWorkspace(ctx, rows)
  if (!w || !isLocalWorkspace(w)) return null
  const o = originOf(w)
  return { projectId: o.projectId, project: o.project, workspaceId: o.workspaceId, workspace: o.workspace }
}
