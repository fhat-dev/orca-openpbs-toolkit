// The panel <-> worker contract, declared once. Type-only: the panel never imports runtime code.
import type { PanelState } from '../worker/service.ts'
import type { LogRead } from '../core/livelog.ts'
import type { ProfileInput } from '../core/profiles.ts'
import type { ExportedProfile, ImportResult } from '../core/profileio.ts'
import type { Snapshot } from '../core/types.ts'
import type { ProjectSummary } from '../core/orcakeys.ts'

export type { PanelState }

declare module 'orca' {
  interface PluginRequests {
    // `uid` on a profile request: the profile the panel showed (null: one made before uids). If it
    // was removed and the name reused since, the worker refuses.
    'state.get': { output: PanelState }
    'profile.save': { input: { profile: ProfileInput; password?: string; /** The profile the form edits (null: a new one, the name must be free). */ expectUid?: string | null }; output: PanelState }
    'profile.remove': { input: { name: string; uid?: string | null }; output: PanelState }
    'profile.rename': { input: { from: string; to: string; uid?: string | null }; output: PanelState }
    'profile.default': { input: { name: string; uid?: string | null }; output: PanelState }
    'profile.password': { input: { name: string; uid?: string | null; password: string }; output: PanelState }
    'profile.test': { input: { name: string; uid?: string | null }; output: { ok: boolean; message: string } }
    /** Add the profiles from an export, all or none; a name already used here refuses the import. */
    'profile.import': { input: { profiles: ExportedProfile[] }; output: PanelState & { results: ImportResult[] } }
    refresh: { input: { name: string }; output: PanelState }
    /**
     * `offset`: the bytes after it; `fromEnd`: the last bytes (both base64 in `data`, at most
     * 512 KiB so a reply stays under Orca's 1 MiB limit); else the last `lines` as text.
     */
    'log.tail': { input: { profile: string; jobId: string; lines?: number; offset?: number; fromEnd?: number; stream?: 'out' | 'err' }; output: LogRead & { jobId: string; state: string | null } }
    /** The full latest snapshot (all finished jobs, cluster info), for the dashboard. */
    /** `orcaProject`: only that Orca project's jobs (a key, or ALL_PROJECTS / NO_PROJECT); `orcaSummary` counts the whole snapshot. */
    /** `currentProject`: the dashboard's own project, kept in the dropdown list like the chosen one. */
    'snapshot.get': { input: { profile: string; orcaProject?: string; currentProject?: string }; output: (Snapshot & { orcaSummary?: ProjectSummary }) | null }
    /** Open (creating if missing) the focused workspace's .cluster.opbs in the dashboard. */
    /** Open the dashboard: in Orca's browser (the default; `path` is then its address), else as an editor tab. */
    'dashboard.open': { input: Record<string, never> | null; output: { path: string; created: boolean; workspace: string; note?: string; inBrowser?: boolean } }
    /** The dashboard page's address, for "Open in your browser"; null when the page is not served. */
    'dashboard.url': { input: Record<string, never> | null; output: { url: string } | null }
    /** The Orca project of the focused workspace, or null when Orca names none. */
    'orca.current': { input: Record<string, never> | null; output: { projectId: string | null; project: string; workspaceId: string; workspace: string } | null }
    'watch.remove': { input: { profile: string; jobId: string }; output: PanelState }
    /** Install or update the agent skill for the agents used on this machine. */
    'skill.install': { input: Record<string, never> | null; output: PanelState & { skillResult: { installed: string[]; skipped: string[] } } }
    /** Mark this profile's cluster-rule changes as seen (clears the amber status bar). */
    'facts.ack': { input: { profile: string }; output: PanelState }
  }
  interface PluginPanelEvents {
    /** Something changed for this profile (null: profiles list); re-request state.get. */
    'state.changed': { profile: string | null }
  }
}
