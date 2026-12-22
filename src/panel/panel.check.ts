// Scenarios for `orca plugin check` and `orca plugin shot . --scenario <name>`: the panel on the
// made-up cluster in demo.ts, one per view. The README screenshots come from these.
import { defineCheck } from 'orca/testing'
import { demoState } from './demo.ts'

const state = demoState()
// The link tip counts as seen, so the pictures show the views rather than the one-time note.
const on = (tab: string, extra: Record<string, unknown> = {}) => ({
  requests: { 'state.get': () => state },
  persisted: { plugin: { tab, linkTipSeen: true, ...extra } }
})

export default defineCheck({
  jobs: on('jobs'),
  cluster: on('cluster'),
  facts: on('facts'),
  events: on('events'),
  profiles: on('profiles', { openCards: ['hpc'] }),
  empty: { requests: { 'state.get': () => ({ ...state, profiles: [], defaultProfile: null, snapshots: {} }) } }
})
