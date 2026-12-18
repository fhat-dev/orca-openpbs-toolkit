// Which workspace (and Orca project) is focused, read from Orca for the dashboard: its tab
// opens in that workspace (webtab.ts) and starts on that project.
import { originOf, workspaceById, type WorkspaceRow as OriginRow } from '../core/origins.ts'

export type FocusContext = { workspaceId?: string; displayName?: string; branch?: string } | null
export type WorkspaceRow = { id: string; name: string; path: string; hostId: string | null; branch?: string | null; projectId?: string | null; project?: string | null; status?: { lastActivityAt: number | null } }

export interface DashboardHost {
  readContext(): Promise<FocusContext>
  listWorkspaces(): Promise<WorkspaceRow[]>
  /** For tests: how long the two reads above may take (default 5 s). */
  readTimeoutMs?: number
  /** Orca's `project.list` (every host): names the project of a focus `workspace.list` lacks. */
  listProjects?(): Promise<ProjectRow[]>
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

/** A workspace whose folder is on this computer's own disk (not SSH, not inside WSL). */
export function isLocalWorkspace(w: { hostId: string | null; path: string }): boolean {
  return (w.hostId === 'local' || w.hostId === null) && !/^(\\\\wsl(\.localhost|\$)\\|\/\/wsl\.localhost\/)/i.test(w.path)
}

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

function projectOf(w: WorkspaceRow): DashboardProject {
  const o = originOf(w as OriginRow)
  return { projectId: o.projectId, project: o.project, workspaceId: o.workspaceId, workspace: o.workspace }
}

/** How long the reads of the focus and the workspace list may take. */
const READ_TIMEOUT_MS = 5_000

function bounded<T>(p: Promise<T>, what: string, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Orca did not say ${what} within ${ms / 1000} s; try again`)), ms)
  })
  return Promise.race([p, late]).finally(() => clearTimeout(timer))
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

/**
 * The Orca project the dashboard starts on: the focused workspace's, on whatever host it is (the
 * dashboard runs in this computer's window, and its focus is the person's). Null when Orca names
 * no workspace this computer can find.
 */
export function dashboardProject(ctx: FocusContext, rows: readonly OriginRow[], projects: readonly ProjectRow[] = []): DashboardProject | null {
  const w = focusedWorkspace(ctx, rows)
  return w ? projectOf(w) : unlistedProject(ctx, projects)
}
