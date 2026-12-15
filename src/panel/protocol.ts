// The panel <-> worker contract, declared once. Type-only: the panel never imports runtime code.
import type { PanelState } from '../worker/service.ts'
import type { LogRead } from '../core/livelog.ts'
import type { ProfileInput } from '../core/profiles.ts'

export type { PanelState }

declare module 'orca' {
  interface PluginRequests {
    'state.get': { output: PanelState }
    'profile.save': { input: { profile: ProfileInput; password?: string }; output: PanelState }
    'profile.remove': { input: { name: string }; output: PanelState }
    'profile.rename': { input: { from: string; to: string }; output: PanelState }
    'profile.default': { input: { name: string }; output: PanelState }
    'profile.password': { input: { name: string; password: string }; output: PanelState }
    'profile.test': { input: { name: string }; output: { ok: boolean; message: string } }
    refresh: { input: { name: string }; output: PanelState }
    'log.tail': { input: { profile: string; jobId: string; lines?: number }; output: LogRead & { jobId: string; state: string | null } }
    'watch.remove': { input: { profile: string; jobId: string }; output: PanelState }
  }
  interface PluginPanelEvents {
    /** Something changed for this profile (null: profiles list); re-request state.get. */
    'state.changed': { profile: string | null }
  }
}
