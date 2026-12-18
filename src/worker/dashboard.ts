// Opening the full-page dashboard. Orca shows plugin pages only as editors for a file, so the
// dashboard opens on an empty placeholder, `.openpbs/dashboard.opbs`, in the focused local
// workspace. The `.openpbs/` folder is added to the checkout's own `.git/info/exclude` (local to
// this machine, unlike .gitignore), so it never shows in `git status` or reaches a commit.
import { execFile } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { createHash } from 'node:crypto'
import { DASHBOARD_DIR, DASHBOARD_FILE } from '../core/projectfile.ts'
import { originOf, workspaceById, type WorkspaceRow as OriginRow } from '../core/origins.ts'
import { ALL_PROJECTS, projectKey } from '../core/orcakeys.ts'

export type FocusContext = { workspaceId?: string; displayName?: string; branch?: string } | null
export type WorkspaceRow = { id: string; name: string; path: string; hostId: string | null; branch?: string | null; projectId?: string | null; project?: string | null; status?: { lastActivityAt: number | null } }

export interface DashboardHost {
  readContext(): Promise<FocusContext>
  listWorkspaces(): Promise<WorkspaceRow[]>
  /** For tests: how long the two reads above may take (default 5 s). */
  readTimeoutMs?: number
  /** Orca's `project.list` (every host): names the project of a focus `workspace.list` lacks. */
  listProjects?(): Promise<ProjectRow[]>
  /** Orca's `editor.open`: `path` is relative to the workspace root. */
  openEditor(workspaceId: string, path: string): Promise<void>
  log?(message: string): void
}

export type DashboardProject = { projectId: string | null; project: string; workspaceId: string; workspace: string }
export type ProjectRow = { id: string; name: string; hostId: string | null }

/**
 * The focused workspace when Orca's workspace list does not have it (seen with a workspace on a
 * paired Orca server): Orca names it `<project id>::<path>`, so its project is the one of that id
 * in Orca's project list. Null when the id names no project Orca lists.
 */
export function unlistedProject(ctx: FocusContext, projects: readonly ProjectRow[]): DashboardProject | null {
  const id = ctx?.workspaceId
  const cut = id ? id.indexOf('::') : -1
  if (!id || cut <= 0) return null
  const p = projects.find((x) => x.id === id.slice(0, cut))
  return p ? { projectId: p.id, project: p.name, workspaceId: id, workspace: ctx.displayName || p.name } : null
}

export type DashboardOpened = {
  path: string
  created: boolean
  /** The workspace whose tab holds it. */
  workspace: string
  /** The project to start on: the focused workspace's, wherever the tab opened (null: unknown). */
  project: DashboardProject | null
  /** Said to the person when the tab opened somewhere other than the focused workspace. */
  note?: string
}

/** A workspace whose folder is on this computer's own disk (not SSH, not inside WSL). */
export function isLocalWorkspace(w: { hostId: string | null; path: string }): boolean {
  return (w.hostId === 'local' || w.hostId === null) && !/^(\\\\wsl(\.localhost|\$)\\|\/\/wsl\.localhost\/)/i.test(w.path)
}

/** Exactly the toolkit's placeholders: anything else a person keeps in that folder stays visible to Git. */
const EXCLUDE_LINES = [`/${DASHBOARD_FILE}`, `/${DASHBOARD_DIR}/start-*/${basename(DASHBOARD_FILE)}`]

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
  // A `<project id>::<path>` focus is only ever a row of that project: a same-named workspace of
  // another project (say a laptop checkout named like a server's worktree) is never it.
  const cut = ctx.workspaceId ? ctx.workspaceId.indexOf('::') : -1
  const ofProject = cut > 0 ? ctx.workspaceId!.slice(0, cut) : null
  const byName = rows.filter((r) => r.name === ctx.displayName && (r.branch ?? '') === (ctx.branch ?? '') && (ofProject === null || r.projectId === ofProject))
  return byName.length === 1 ? byName[0] : undefined
}

/** The exclude file with our line added, or null when it already covers the folder. */
export function withExcludeLine(current: string): string | null {
  const lines = current.split(/\r?\n/).map((l) => l.trim())
  // The whole folder, as earlier versions wrote it, covers both.
  if (lines.some((l) => l === `/${DASHBOARD_DIR}/` || l === `${DASHBOARD_DIR}/` || l === DASHBOARD_DIR || l === `/${DASHBOARD_DIR}`)) return null
  const missing = EXCLUDE_LINES.filter((x) => !lines.includes(x))
  if (!missing.length) return null
  const head = current && !current.endsWith('\n') ? `${current}\n` : current
  return `${head}# OpenPBS Toolkit (Orca plugin): the dashboard's placeholder files\n${missing.join('\n')}\n`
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
  } catch (err) {
    // Only a missing file is empty: one that cannot be read is never replaced.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false
  }
  const next = withExcludeLine(current)
  if (next === null) return true
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, next)
  return true
}

function projectOf(w: WorkspaceRow): DashboardProject {
  const o = originOf(w as OriginRow)
  return { projectId: o.projectId, project: o.project, workspaceId: o.workspaceId, workspace: o.workspace }
}

/**
 * Open the dashboard for the focused workspace. Orca shows plugin pages only as editors for a
 * file, which this computer's plugin can create only on this computer's disk. So: a focused local
 * workspace gets the placeholder in its folder (as before); a focused workspace on another host
 * (an SSH or remote Orca server) is tried as it is, in case its placeholder exists already; else
 * the tab opens in the local workspace used most recently, starting on the focused project. When
 * Orca names a focus this computer cannot find, the log says what it named.
 */
/** How long the reads of the focus and the workspace list may take. */
const READ_TIMEOUT_MS = 5_000

function bounded<T>(p: Promise<T>, what: string, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Orca did not say ${what} within ${ms / 1000} s; try again`)), ms)
  })
  return Promise.race([p, late]).finally(() => clearTimeout(timer))
}

/** One open at a time: two opens never share (or clean up) each other's half-made placeholder. */
let opening: Promise<unknown> = Promise.resolve()

/**
 * Per workspace folder: an open's placeholder work (create, editor, rollback) and a background
 * ensure in the same folder take turns, so neither removes what the other made; work in other
 * folders does not wait for them.
 */
const folderLocks = new Map<string, Promise<unknown>>()
function inFolder<T>(folder: string, work: () => Promise<T>): Promise<T> {
  // One lock per physical folder, whatever path (a link, another spelling) names it.
  let root = folder
  try {
    root = realpathSync(folder)
  } catch {
    /* gone: the work itself reports it */
  }
  const run = (folderLocks.get(root) ?? Promise.resolve()).then(work)
  const tail = run.catch(() => {})
  folderLocks.set(root, tail)
  void tail.then(() => {
    if (folderLocks.get(root) === tail) folderLocks.delete(root)
  })
  return run
}

/**
 * The focus, the workspace list and (only when the focus is missing from that list) the project
 * list, each bounded: a request Orca never answers fails instead of holding the caller.
 */
export function readFocus(host: Pick<DashboardHost, 'readContext' | 'listWorkspaces' | 'listProjects' | 'readTimeoutMs'>): Promise<readonly [FocusContext, WorkspaceRow[], ProjectRow[]]> {
  const ms = host.readTimeoutMs ?? READ_TIMEOUT_MS
  const seen = Promise.all([bounded(host.readContext(), 'which workspace is focused', ms), bounded(host.listWorkspaces(), 'the workspace list', ms)])
  return seen.then(async ([ctx, rows]) => {
    const need = host.listProjects && !focusedWorkspace(ctx, rows) && (ctx?.workspaceId ?? '').indexOf('::') > 0
    const list = need ? await bounded(host.listProjects!(), 'the project list', ms).catch(() => [] as ProjectRow[]) : []
    return [ctx, rows, list] as const
  })
}

export function openDashboard(host: DashboardHost, focus?: ReturnType<typeof readFocus>): Promise<DashboardOpened> {
  // What is focused is read now, at the click: a request waiting behind another open must not
  // pick up a focus that changed meanwhile (by a later click, or by the earlier open itself).
  // Bounded: a request Orca never answers must not hold every later open behind it. (Only these
  // reads are; the editor call is not, since timing out on it while it may still act would let
  // the next open run alongside it.)
  const withProjects = focus ?? readFocus(host)
  withProjects.catch(() => {})
  const run = opening.then(() => withProjects).then(([ctx, rows, list]) => openNow(host, ctx, rows, list))
  opening = run.catch(() => {})
  // A failed read is told at once, not when the opens ahead finish (in the queue it is a no-op).
  return withProjects.then(() => run)
}

async function openNow(host: DashboardHost, ctx: Awaited<ReturnType<DashboardHost['readContext']>>, rows: WorkspaceRow[], projects: readonly ProjectRow[]): Promise<DashboardOpened> {
  const w = focusedWorkspace(ctx, rows)
  const project = w ? projectOf(w) : unlistedProject(ctx, projects)
  if (w && isLocalWorkspace(w) && isAbsolute(w.path)) {
    if (!existsSync(w.path)) throw new Error(`${w.name}'s folder ${w.path} no longer exists (moved or renamed?); open the project from its new place`)
    // Empty: the dashboard starts on its own workspace's project (or what was picked there).
    return { ...(await openIn(host, w, DASHBOARD_FILE, '')), workspace: w.name, project }
  }
  if (w) {
    try {
      await host.openEditor(w.id, DASHBOARD_FILE)
      return { path: `${w.path.replace(/\/+$/, '')}/${DASHBOARD_FILE}`, created: false, workspace: w.name, project }
    } catch (err) {
      host.log?.(`dashboard: ${w.name} is on another host and has no placeholder there (${(err as Error).message}); opening it in a workspace on this computer`)
    }
  } else if (ctx?.workspaceId || ctx?.displayName) {
    // To learn how Orca names a focus its list lacks (kept in this computer's own plugin log).
    const hosts = [...new Set(rows.map((r) => r.hostId ?? 'none'))].join(', ')
    const named = rows.filter((r) => r.name === ctx.displayName).length
    host.log?.(`dashboard: Orca's focused workspace ${JSON.stringify({ workspaceId: ctx.workspaceId ?? null, displayName: ctx.displayName ?? null, branch: ctx.branch ?? null })} matches none of the ${rows.length} it lists (hosts: ${hosts}; ${named} named like it; project ${project ? 'found' : 'not found'} in Orca's project list)`)
    // Orca named it, so Orca may open its file by that id even though its list lacks it (the
    // placeholder exists there when that host's toolkit made it).
    if (ctx.workspaceId) {
      try {
        await host.openEditor(ctx.workspaceId, DASHBOARD_FILE)
        return { path: DASHBOARD_FILE, created: false, workspace: ctx.displayName || ctx.workspaceId, project }
      } catch (err) {
        host.log?.(`dashboard: could not open it there by that id (${(err as Error).message}); opening in a workspace on this computer`)
      }
    }
  }
  const local = rows
    .filter((r) => isLocalWorkspace(r) && isAbsolute(r.path) && existsSync(r.path))
    .sort((a, b) => (b.status?.lastActivityAt ?? 0) - (a.status?.lastActivityAt ?? 0))[0]
  if (!local) throw new Error(ctx ? 'the dashboard opens as a tab in a project or folder on this computer; add one to Orca (any folder will do)' : 'open a project or folder in Orca first: the dashboard opens as a tab in it')
  // The tab is not the focused workspace's: it gets a placeholder of its own for that project,
  // saying which project to start on (all projects when Orca named a focus this computer could
  // not find). One file per project: written once, never changed under an open or restored tab.
  const start = project ? { key: projectKey(project), name: project.project } : { key: ALL_PROJECTS, name: 'All projects' }
  const rel = `${DASHBOARD_DIR}/start-${createHash('sha256').update(start.key).digest('hex').slice(0, 12)}/${basename(DASHBOARD_FILE)}`
  const opened = await openIn(host, local, rel, JSON.stringify({ startProject: start }) + '\n')
  const why = w ? `${w.name} is not on this computer` : 'Orca did not say which workspace is focused in a way this computer could find'
  return { ...opened, workspace: local.name, project, note: `Opened the dashboard in ${local.name} (on this computer), showing ${start.name}: ${why}, and its tab needs a file here.` }
}

/** Create `rel` under `root` with `content` when missing (never rewritten), kept out of Git; what it made, for a rollback. */
async function makePlaceholder(root: string, rel: string, content: string): Promise<{ path: string; created: boolean; made: string[]; excluded: boolean }> {
  const path = join(root, rel)
  const made: string[] = []
  // Each folder on the way (inside the workspace) must be a real folder; missing ones are made.
  const dirs: string[] = []
  for (let d = dirname(rel); d && d !== '.' && d !== '/'; d = dirname(d)) dirs.unshift(join(root, d))
  for (const dir of dirs) {
    try {
      if (!lstatSync(dir).isDirectory()) throw new Error(`${dir} exists but is not a folder; remove it and try again`)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      mkdirSync(dir)
      made.push(dir)
    }
  }
  let created = false
  try {
    writeFileSync(path, content, { flag: 'wx' })
    created = true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    if (!lstatSync(path).isFile()) throw new Error(`${path} exists but is not a regular file (a link or folder?); remove it and try again`)
  }
  let excluded = false
  try {
    excluded = await excludeFromGit(root)
  } catch {
    /* not fatal: the file holds nothing secret */
  }
  return { path, created, made, excluded }
}

/**
 * Make sure a workspace on this computer has the dashboard's placeholder, so the dashboard can
 * open in it from any computer showing it (another computer's plugin cannot create files here).
 * Done where PBS work happens: when an agent starts in the workspace, or a job is submitted from
 * it. Whether it was kept out of Git when the file was created now; null when it existed or the
 * workspace is not local.
 * Takes turns with an open in the same folder, so it never races that open's rollback.
 */
export function ensureDashboardFile(w: WorkspaceRow): Promise<{ excluded: boolean } | null> {
  if (!isLocalWorkspace(w) || !isAbsolute(w.path) || !existsSync(w.path)) return Promise.resolve(null)
  return inFolder(w.path, async () => {
    const r = await makePlaceholder(w.path, DASHBOARD_FILE, '')
    return r.created ? { excluded: r.excluded } : null
  })
}

/**
 * Create the placeholder `rel` (with `content`) when missing and open it in a local workspace.
 * An existing file is opened as it is, never rewritten. Everything is checked before anything is
 * written; a link or folder in the file's place is refused; what this call created is removed
 * again if Orca cannot open it.
 */
function openIn(host: DashboardHost, w: WorkspaceRow, rel: string, content: string): Promise<{ path: string; created: boolean }> {
  return inFolder(w.path, () => openInNow(host, w, rel, content))
}

async function openInNow(host: DashboardHost, w: WorkspaceRow, rel: string, content: string): Promise<{ path: string; created: boolean }> {
  const { path, created, made } = await makePlaceholder(w.path, rel, content)
  try {
    await host.openEditor(w.id, rel)
  } catch (err) {
    if (created) rmSync(path, { force: true })
    // Folders only while empty: never anything another placeholder put there.
    for (const dir of made.reverse()) {
      try {
        rmdirSync(dir)
      } catch {
        /* not empty, or gone */
      }
    }
    throw err
  }
  return { path, created }
}

/**
 * The Orca project the dashboard starts on: the focused workspace's, on whatever host it is (the
 * dashboard runs in this computer's window, and its focus is the person's). Null when Orca names
 * no workspace this computer can find.
 */
export function dashboardProject(ctx: FocusContext, rows: readonly OriginRow[], projects: readonly ProjectRow[] = []): DashboardProject | null {
  const w = focusedWorkspace(ctx, rows)
  return w ? projectOf(w) : unlistedProject(ctx, projects)
}
