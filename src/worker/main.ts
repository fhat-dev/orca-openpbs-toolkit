// Orca worker entry. Bundled to dist/worker.mjs (ssh2 is an npm dependency), so the manifest's
// `main` points there; run `npm run build` after editing anything under src/.
import type { OrcaWorkerApi } from 'orca/worker'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Toolkit, type AgentState, type HostAdapter, type ToolkitSettings } from './service.ts'
import { ensureDir, toolkitHome } from '../core/paths.ts'
import { readLatest } from '../core/store.ts'
import { isLocalWorkspace, openDashboard as openDashboardIn } from './dashboard.ts'
import { fitSnapshot } from '../core/store.ts'
import type { ProfileInput } from '../core/profiles.ts'
import '../panel/protocol.ts'
import { bundledSkillDir, findPluginRoot, updateInstalledSkills } from '../core/skill.ts'

const LOCKS_KEY = 'lockedProfiles'
/** Orca refuses a frame request's reply above 1 MiB; base64 adds a third, so 512 KiB of log is safe. */
const FRAME_BYTES = 512 * 1024
const secretKey = (profile: string) => `password:${profile}`

let toolkit: Toolkit | null = null

/** Put `opbs` on a stable path agents can call: ~/.openpbs-toolkit/bin/opbs(.cmd). */
function installShims(log: (m: string) => void): string | null {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const cli = join(here, 'opbs.mjs')
    if (!existsSync(cli)) return null
    const bin = join(toolkitHome(), 'bin')
    ensureDir(bin)
    // The worker's own runtime is a guaranteed Node; fall back to `node` on PATH if it moves.
    const runtime = process.execPath
    const sh = `#!/bin/sh
# Written by the OpenPBS Toolkit Orca plugin; rewritten each time it starts.
CLI=${JSON.stringify(cli)}
RUNTIME=${JSON.stringify(runtime)}
if [ -x "$RUNTIME" ]; then ELECTRON_RUN_AS_NODE=1 exec "$RUNTIME" "$CLI" "$@"; fi
exec node "$CLI" "$@"
`
    const cmd = `@echo off\r\nrem Written by the OpenPBS Toolkit Orca plugin.\r\nset ELECTRON_RUN_AS_NODE=1\r\nif exist "${runtime}" ( "${runtime}" "${cli}" %* ) else ( node "${cli}" %* )\r\n`
    const write = (file: string, text: string, mode: number) => {
      if (existsSync(file) && readFileSync(file, 'utf8') === text) return
      writeFileSync(file, text)
      try {
        chmodSync(file, mode)
      } catch {
        /* Windows */
      }
    }
    write(join(bin, 'opbs'), sh, 0o755)
    write(join(bin, 'opbs.cmd'), cmd, 0o644)
    return bin
  } catch (err) {
    log(`could not install the opbs CLI shim: ${(err as Error).message}`)
    return null
  }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const host = orca.host
  const binDir = installShims((m) => orca.log(m))

  /** The agent in a terminal right now, asked fresh from Orca (state and session). */
  async function agentInfo(terminalId: string): Promise<{ state: AgentState; sessionId?: string | null } | null> {
    const { workspaces } = await host.call('workspace.list', {})
    for (const w of workspaces) {
      try {
        const { agents } = await host.call('agents.list', { workspaceId: w.id })
        const a = agents.find((x) => x.terminalId === terminalId)
        if (a) return { state: a.state, sessionId: a.sessionId ?? null }
      } catch {
        /* workspace on a host that is gone */
      }
    }
    return null
  }

  const adapter: HostAdapter = {
    getPassword: async (p) => (await orca.secrets.get(secretKey(p))) ?? null,
    setPassword: async (p, pw) => {
      const { status } = await host.call('secrets.protection', {})
      if (status !== 'os-keyring') throw new Error('this machine has no OS key store Orca can use, so the password cannot be stored safely')
      await orca.secrets.set(secretKey(p), pw)
    },
    deletePassword: async (p) => orca.secrets.delete(secretKey(p)),
    getLocks: async () => {
      const v = await orca.storage.get(LOCKS_KEY)
      return Array.isArray(v) ? v.map(String) : []
    },
    setLocks: async (l) => orca.storage.set(LOCKS_KEY, l),
    settings: async () => (await orca.settings.get()) as Partial<ToolkitSettings>,
    notify: (title, body) => void host.call('notifications.show', { title, body: body.slice(0, 500) }).catch(() => {}),
    statusBar: (text, tone, tooltip) => void host.call('statusBar.update', { id: 'pbs', text, tone, tooltip: tooltip.slice(0, 500) }).catch(() => {}),
    changed: (profile) => orca.panels.post('state.changed', { profile }),
    sendToTerminal: async (terminalId, text) => {
      const r = await host.call('terminal.sendText', { terminalId, text: text.replace(/[\r\n]+/g, ' '), enter: true })
      return r.accepted
    },
    agentInfo,
    log: (m) => orca.log(m)
  }

  toolkit = new Toolkit(adapter)
  const tk = toolkit
  // The agent skill ships in the plugin; copies the toolkit installed earlier follow the plugin's version.
  const pluginRoot = findPluginRoot(dirname(fileURLToPath(import.meta.url)))
  if (pluginRoot) {
    tk.skillBundle = bundledSkillDir(pluginRoot)
    try {
      for (const s of updateInstalledSkills(tk.skillBundle)) orca.log(`agent skill updated for ${s.label} (${s.installed})`)
    } catch (err) {
      orca.log(`agent skill update: ${(err as Error).message}`)
    }
  }
  await tk.start()
  orca.log(`openpbs toolkit: broker on 127.0.0.1:${tk.brokerPort}; CLI shim in ${binDir ?? '(not installed)'}`)

  orca.settings.onDidChange(() => void tk.reloadSettings())

  orca.events.on('agent.status.changed', (e) => {
    tk.onAgentStatus({ terminalId: e.terminalId, sessionId: e.sessionId, state: e.state })
  })

  // Tell agents Orca launches on this machine where the CLI is and which terminal they are in,
  // so a watch they register can wake them. SSH/WSL launches are left alone (Orca's guidance).
  orca.hooks.on('agent.launch.before', async (event, next) => {
    if (!event.workspaceId) return next(event)
    try {
      const { workspaces } = await host.call('workspace.list', {})
      const w = workspaces.find((x) => x.id === event.workspaceId)
      if (!w || !isLocalWorkspace(w)) return next(event)
    } catch {
      return next(event)
    }
    const env: Record<string, string> = { ...event.env, OPENPBS_TOOLKIT_HOME: toolkitHome() }
    if (binDir) env.OPENPBS_TOOLKIT_BIN = binDir
    if (event.terminalId) env.OPENPBS_ORCA_TERMINAL = event.terminalId
    return next({ ...event, env })
  })

  const openDashboard = () =>
    openDashboardIn({
      readContext: () => host.call('workspace.readContext', {}),
      listWorkspaces: async () => (await host.call('workspace.list', {})).workspaces,
      openEditor: async (workspaceId, path) => void (await host.call('editor.open', { workspaceId, path }))
    })

  orca.commands.register('openpbs.installSkill', async () => {
    const r = tk.installSkillForAgents()
    const done = r.installed.length ? `Agent skill installed for ${r.installed.join(' and ')}; new agent sessions use it.` : 'Agent skill not installed.'
    return [done, ...r.skipped].join(' ')
  })

  orca.commands.register('openpbs.dashboard', async () => {
    const r = await openDashboard()
    return r.created ? `Created ${r.path}` : `Opened ${r.path}`
  })

  orca.commands.register('openpbs.refresh', async () => {
    const names = (await tk.panelState()).profiles.map((p) => p.name)
    const results = await Promise.allSettled(names.map((n) => tk.refresh(n, { cluster: true })))
    return results.map((r, i) => `${names[i]}: ${r.status === 'fulfilled' ? `${r.value.jobs.length} jobs` : (r.reason as Error).message}`).join('\n') || 'No profiles yet.'
  })

  // ---------------------------------------------------------------- panel requests
  orca.panels.handle('state.get', async () => tk.panelState())
  orca.panels.handle('profile.save', async ({ profile, password }) => {
    await tk.saveProfile(profile as ProfileInput, password || undefined)
    return tk.panelState()
  })
  orca.panels.handle('profile.remove', async ({ name }) => {
    await tk.deleteProfile(name)
    return tk.panelState()
  })
  orca.panels.handle('profile.rename', async ({ from, to }) => {
    await tk.renameProfile(from, to)
    return tk.panelState()
  })
  orca.panels.handle('profile.default', async ({ name }) => {
    await tk.setDefaultProfile(name)
    return tk.panelState()
  })
  orca.panels.handle('profile.password', async ({ name, password }) => {
    await tk.setPassword(name, password)
    return tk.panelState()
  })
  orca.panels.handle('profile.test', async ({ name }) => tk.test(name))
  orca.panels.handle('refresh', async ({ name }) => {
    await tk.refresh(name, { cluster: true })
    return tk.panelState()
  })
  orca.panels.handle('log.tail', async ({ profile, jobId, lines, offset, fromEnd, stream }) => {
    const r = await tk.tailLog(profile, jobId, lines ?? 200, offset, stream ?? 'out', { fromEnd: fromEnd === undefined ? undefined : Math.min(fromEnd, FRAME_BYTES), chunk: FRAME_BYTES })
    // Text mode: long lines could still pass the limit; keep the end, which is what matters.
    return r.text.length > FRAME_BYTES ? { ...r, text: r.text.slice(-FRAME_BYTES) } : r
  })
  orca.panels.handle('snapshot.get', async ({ profile }) => fitSnapshot(readLatest(profile), 900 * 1024))
  orca.panels.handle('dashboard.open', async () => openDashboard())
  orca.panels.handle('watch.remove', async ({ profile, jobId }) => {
    await tk.brokerHandlers().unwatch!({ profile, jobId })
    return tk.panelState()
  })
  orca.panels.handle('skill.install', async () => {
    const r = tk.installSkillForAgents()
    return { ...(await tk.panelState()), skillResult: r }
  })
  orca.panels.handle('facts.ack', async ({ profile }) => {
    tk.acknowledgeFacts(profile)
    return tk.panelState()
  })
}

export function deactivate(): void {
  toolkit?.stop()
  toolkit = null
}
