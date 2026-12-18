// Opening the dashboard's web page (webdash.ts) in a tab of Orca's built-in browser, in the
// focused workspace. The plugin API has no call for Orca's browser, so this goes through Orca's
// CLI (`orca tab list|show|create`), as chat delivery does; the README says so. A dashboard tab
// already open in that workspace is shown again rather than opened twice.
import { projectKey } from '../core/orcakeys.ts'
import { dashboardProject, focusedWorkspace, readFocus, type DashboardHost, type DashboardProject } from './dashboard.ts'

export interface TabHost extends Pick<DashboardHost, 'readContext' | 'listWorkspaces' | 'listProjects' | 'readTimeoutMs' | 'log'> {
  /** Run Orca's CLI with these arguments: its parsed `--json` answer, or an error message;
   *  `uncertain` when it did not finish or did not clearly refuse (Orca may still have acted). */
  cli(args: string[]): Promise<{ ok: true; result: unknown } | { ok: false; error: string; uncertain?: boolean }>
  /** The page's address for a start project, and the prefix every address of this server has. */
  url(start: { key: string; name: string } | null): string
  base: string
}

export type TabOpened = { workspace: string; project: DashboardProject | null; reused: boolean; url: string }

/** Orca's CLI gave no clear answer: the tab may have opened, so nothing else is tried. */
export class TabUncertain extends Error {}

/**
 * The `--worktree` selector for a workspace id as the plugin API gives it: `identity:…` ids are
 * selectors already; `<repo id>::<path>` ids are `id:` selectors.
 */
export function tabSelector(workspaceId: string): string {
  return workspaceId.startsWith('identity:') ? workspaceId : `id:${workspaceId}`
}

type TabRow = { browserPageId?: unknown; url?: unknown }

/** `focus`: read at the click (so a queued open keeps its own); else read now. */
export async function openDashboardTab(host: TabHost, focus?: ReturnType<typeof readFocus>): Promise<TabOpened> {
  const [ctx, rows, projects] = await (focus ?? readFocus(host))
  const w = focusedWorkspace(ctx, rows)
  const id = w?.id ?? ctx?.workspaceId
  if (!id) throw new Error('open a project or folder in Orca first: the dashboard opens as a browser tab in the focused workspace')
  const project = dashboardProject(ctx, rows, projects)
  const workspace = w?.name ?? (ctx?.displayName || id)
  const url = host.url(project ? { key: projectKey(project), name: project.project } : null)
  const selector = tabSelector(id)

  // One dashboard tab per workspace: show the one there, if any (an older address is not ours any more).
  const listed = await host.cli(['tab', 'list', '--environment', 'local', '--worktree', selector, '--json'])
  if (listed.ok) {
    const tabs = ((listed.result as { tabs?: TabRow[] } | null)?.tabs ?? []).filter((t) => typeof t.url === 'string' && t.url.startsWith(host.base) && typeof t.browserPageId === 'string')
    const tab = tabs[0]
    if (tab) {
      const shown = await host.cli(['tab', 'show', '--environment', 'local', '--page', tab.browserPageId as string, '--worktree', selector, '--json'])
      if (shown.ok) return { workspace, project, reused: true, url: tab.url as string }
      if (shown.uncertain) throw new TabUncertain(`Orca did not answer in time while showing the dashboard's tab in ${workspace}; it may show in a moment`)
      host.log?.(`dashboard: could not show its open tab in ${workspace} (${shown.error}); opening another`)
    }
  }
  const made = await host.cli(['tab', 'create', '--environment', 'local', '--url', url, '--worktree', selector, '--focus', '--json'])
  if (!made.ok && made.uncertain) throw new TabUncertain(`Orca did not answer in time while opening the dashboard in ${workspace}; it may still appear, so wait a moment before opening it again`)
  if (!made.ok) throw new Error(`Orca's browser could not open it in ${workspace}: ${made.error}`)
  return { workspace, project, reused: false, url }
}

/** Error codes Orca's CLI gives when the request may have reached Orca and been acted on. */
const MAYBE_DONE = new Set(['runtime_timeout', 'runtime_unavailable', 'operation_unknown'])

/**
 * Read the CLI's `--json` answer: `{ ok, result }` or `{ ok: false, error: { message, code } }`.
 * `uncertain` when Orca may have acted anyway: a timeout code, or a command that exited
 * successfully without a readable answer (the confirmation was lost). A failed exit without
 * one (an unknown command, a bad flag) is a plain failure. `clean` runs before the message is
 * shortened, so nothing it removes can survive cut in half.
 */
export function parseCliJson(stdout: string, fallback: string, clean: (t: string) => string = (t) => t, exitOk = false): { ok: true; result: unknown } | { ok: false; error: string; uncertain: boolean } {
  type Answer = { ok?: boolean; result?: unknown; error?: { message?: string; code?: string } | string } | null
  const r = ((): Answer => {
    try {
      return JSON.parse(stdout) as Answer
    } catch {
      return null // not JSON
    }
  })()
  if (r && typeof r === 'object' && r.ok === true) return { ok: true, result: r.result ?? null }
  if (!r || typeof r !== 'object' || r.ok !== false) return { ok: false, error: clean(stdout.trim() || fallback).slice(0, 300), uncertain: exitOk }
  const code = typeof r.error === 'object' ? r.error?.code : undefined
  const e = typeof r.error === 'string' ? r.error : (r.error?.message ?? code)
  return { ok: false, error: clean(String(e ?? fallback)).slice(0, 300), uncertain: !!code && MAYBE_DONE.has(code) }
}
