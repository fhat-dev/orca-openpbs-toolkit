// What the `agent.launch.before` hook adds to an agent's environment. Pure, so it can be tested
// without Orca: given the launch event and Orca's workspace list, the variables to set, or null
// to leave the launch alone (SSH/WSL workspaces, or one Orca does not list).
import { isLocalWorkspace } from './dashboard.ts'
import { workspaceById, type WorkspaceRow } from '../core/origins.ts'

export interface LaunchEvent {
  workspaceId: string | null
  terminalId?: string
}

export function launchEnv(event: LaunchEvent, rows: readonly WorkspaceRow[], o: { home: string; binDir: string | null }): Record<string, string> | null {
  // The hook may name a worktree `<repo-id>::<path>` where workspace.list has another id.
  const w = event.workspaceId ? workspaceById(event.workspaceId, rows, isLocalWorkspace) : undefined
  if (!w || !isLocalWorkspace(w)) return null
  const env: Record<string, string> = { OPENPBS_TOOLKIT_HOME: o.home }
  if (o.binDir) env.OPENPBS_TOOLKIT_BIN = o.binDir
  if (event.terminalId) env.OPENPBS_ORCA_TERMINAL = event.terminalId
  // The list's id, which is what `opbs submit` is resolved against, so the job lands in this
  // workspace's project without a lookup by terminal or directory.
  env.OPENPBS_ORCA_WORKSPACE = w.id
  return env
}
