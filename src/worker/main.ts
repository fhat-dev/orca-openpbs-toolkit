// Orca worker entry. Bundled to dist/worker.mjs (ssh2 is an npm dependency), so the manifest's
// `main` points there; run `npm run build` after editing anything under src/.
import type { OrcaWorkerApi } from 'orca/worker'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Toolkit, type HostAdapter, type ToolkitSettings } from './service.ts'
import { ensureDir, toolkitHome } from '../core/paths.ts'
import { readLatest } from '../core/store.ts'
import { dashboardProject, ensureDashboardFile, isLocalWorkspace, openDashboard as openDashboardIn } from './dashboard.ts'
import { projectSnapshot } from '../core/store.ts'
import type { ProfileInput } from '../core/profiles.ts'
import '../panel/protocol.ts'
import { bundledSkillDir, findPluginRoot, updateInstalledSkills } from '../core/skill.ts'
import { checkChatCli, describeSession, findOrcaCli, sendToChat } from './chat.ts'
import { passwordFileWarning, passwordStore } from './passwords.ts'
import { resolveOrigin, workspaceById, type WorkspaceRow } from '../core/origins.ts'
import { launchEnv } from './launch.ts'

const LOCKS_KEY = 'lockedProfiles'
/** Orca refuses a frame request's reply above 1 MiB; base64 adds a third, so 512 KiB of log is safe. */
const FRAME_BYTES = 512 * 1024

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
  const passwords = passwordStore(
    {
      keyring: async () => (await host.call('secrets.protection', {})).status === 'os-keyring',
      get: async (k) => (await orca.secrets.get(k)) ?? null,
      set: async (k, v) => void (await orca.secrets.set(k, v)),
      delete: async (k) => void (await orca.secrets.delete(k))
    },
    (m) => orca.log(m)
  )
  const binDir = installShims((m) => orca.log(m))
  // Chat-view agents are reached through Orca's CLI (see chat.ts). Looked up again while
  // missing or after it failed to start; checked so `opbs doctor` tells the truth.
  let orcaCli = findOrcaCli()
  let chatCheck: { ok: boolean; message: string } = { ok: false, message: 'not checked yet' }
  /** The launcher last checked, and the one a real send proved works (it survives re-checks). */
  let checkedCli: string | null | undefined
  let verifiedCli: string | null = null
  let probing: Promise<void> | null = null
  const recheckCli = (): Promise<void> =>
    (probing ??= (async () => {
      try {
        const cli = findOrcaCli()
        orcaCli = cli
        checkedCli = cli
        if (verifiedCli !== cli) verifiedCli = null
        const r = await checkChatCli(cli)
        if (cli !== checkedCli) return // a newer check took over
        // A send Orca accepted beats a --help that failed for some passing reason.
        chatCheck = verifiedCli === cli && cli ? { ok: true, message: cli } : r
        if (!chatCheck.ok) orca.log(`chat delivery unavailable: ${chatCheck.message}`)
      } finally {
        probing = null
      }
    })())
  /** The launcher to use; a different one than last checked (it appeared, moved) is checked again. */
  const chatCli = () => {
    orcaCli ??= findOrcaCli()
    if (orcaCli !== checkedCli) void recheckCli()
    return orcaCli
  }

  const adapter: HostAdapter = {
    getPassword: (p) => passwords.get(p),
    setPassword: async (p, pw) => {
      if ((await passwords.set(p, pw)) === 'file') orca.log(`password for ${p}: ${passwordFileWarning()}`)
    },
    deletePassword: (p) => passwords.delete(p),
    passwordInFile: (p) => passwords.inFile(p),
    passwordKeyring: () => passwords.keyring(),
    getLocks: async () => {
      const v = await orca.storage.get(LOCKS_KEY)
      return Array.isArray(v) ? v.map(String) : []
    },
    setLocks: async (l) => orca.storage.set(LOCKS_KEY, l),
    settings: async () => (await orca.settings.get()) as Partial<ToolkitSettings>,
    notify: (title, body) => void host.call('notifications.show', { title, body: body.slice(0, 500) }).catch(() => {}),
    statusBar: (text, tone, tooltip) => void host.call('statusBar.update', { id: 'pbs', text, tone, tooltip: tooltip.slice(0, 500) }).catch(() => {}),
    changed: (profile) => orca.panels.post('state.changed', { profile }),
    sendToChat: async (sessionId, text) => {
      const cli = chatCli()
      if (!cli) return { status: 'failed', message: "Orca's CLI was not found: looked beside Orca, in its install folders and, on Linux, for orca-ide on PATH (set ORCA_CLI_BIN_DIR to its folder)" }
      const { launchFailed, ...r } = await sendToChat(cli, sessionId, text)
      if (cli !== orcaCli) return r // the launcher changed during the send: its result says nothing about the current one
      if (launchFailed) {
        if (verifiedCli === cli) verifiedCli = null
        void recheckCli()
      } else if (r.status === 'sent') {
        // A message Orca accepted shows the running Orca supports it, beyond the launcher's --help.
        verifiedCli = cli
        if (cli === checkedCli) chatCheck = { ok: true, message: cli }
      }
      return r
    },
    describeSession: async (sessionId) => {
      const cli = chatCli()
      return cli ? describeSession(cli, sessionId) : null
    },
    chatStatus: () => {
      chatCli() // re-checks in the background if the launcher changed
      return { ...chatCheck, verified: !!verifiedCli && verifiedCli === checkedCli, ...(probing ? { checking: true } : {}) }
    },
    // Which Orca workspace a submit came from: the launch hook's workspace, else the local
    // workspace containing its folder. (Not the agent that owns its terminal: that needs
    // agents.list, under the agent:read access this plugin no longer asks for.)
    orcaOrigin: (caller, signal) =>
      resolveOrigin(
        caller,
        {
          workspaces: async (s) => (await host.call('workspace.list', {}, { signal: s })).workspaces,
          isLocal: isLocalWorkspace
        },
        Date.now(),
        signal
      ),
    projects: async () => (await host.call('project.list', {})).projects,
    dashboardFile: (o) =>
      void (async () => {
        const rows = (await host.call('workspace.list', {})).workspaces
        await giveDashboardFile(workspaceById(o.workspaceId, rows, isLocalWorkspace))
      })().catch((err: Error) => orca.log(`dashboard: could not prepare its file for ${o.workspace}: ${err.message}`)),
    log: (m) => orca.log(m)
  }

  // The dashboard's placeholder in a workspace on this computer where PBS work happens, so the
  // dashboard can open there from another computer showing it (whose plugin cannot create it).
  async function giveDashboardFile(w: WorkspaceRow | undefined): Promise<void> {
    const made = w ? await ensureDashboardFile(w) : null
    if (w && made) orca.log(`dashboard: created .openpbs/dashboard.opbs in ${w.name}${made.excluded ? ' (kept out of Git)' : ''}, so the dashboard can open there from any computer`)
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
  await recheckCli()
  await tk.start()
  orca.log(`openpbs toolkit: broker on 127.0.0.1:${tk.brokerPort}; CLI shim in ${binDir ?? '(not installed)'}; chat delivery ${chatCheck.ok ? `via ${chatCheck.message}` : `unavailable (${chatCheck.message})`}`)

  orca.settings.onDidChange(() => void tk.reloadSettings())

  // Tell agents Orca launches on this machine where the CLI is and which terminal they are in,
  // so a watch they register can wake them. SSH/WSL launches are left alone (Orca's guidance).
  orca.hooks.on('agent.launch.before', async (event, next) => {
    if (!event.workspaceId) return next(event)
    let add: Record<string, string> | null
    try {
      const rows = (await host.call('workspace.list', {})).workspaces
      add = launchEnv(event, rows, { home: toolkitHome(), binDir })
      // In the background: the launch never waits for it.
      if (add) void giveDashboardFile(workspaceById(event.workspaceId, rows, isLocalWorkspace)).catch((err: Error) => orca.log(`dashboard: could not prepare its file: ${err.message}`))
    } catch {
      return next(event)
    }
    return add ? next({ ...event, env: { ...event.env, ...add } }) : next(event)
  })

  const openDashboard = () =>
    openDashboardIn({
      readContext: () => host.call('workspace.readContext', {}),
      listWorkspaces: async () => (await host.call('workspace.list', { includeStatus: true })).workspaces,
      listProjects: async () => (await host.call('project.list', {})).projects,
      openEditor: async (workspaceId, path) => void (await host.call('editor.open', { workspaceId, path })),
      log: (m) => orca.log(m)
    })

  orca.commands.register('openpbs.installSkill', async () => {
    const r = tk.installSkillForAgents()
    const done = r.installed.length ? `Agent skill installed for ${r.installed.join(' and ')}; new agent sessions use it.` : 'Agent skill not installed.'
    return [done, ...r.skipped].join(' ')
  })

  orca.commands.register('openpbs.dashboard', async () => {
    const r = await openDashboard()
    return r.note ?? (r.created ? `Created ${r.path}` : `Opened ${r.path}`)
  })

  orca.commands.register('openpbs.refresh', async () => {
    const names = (await tk.panelState()).profiles.map((p) => p.name)
    const results = await Promise.allSettled(names.map((n) => tk.refresh(n, { cluster: true })))
    return results.map((r, i) => `${names[i]}: ${r.status === 'fulfilled' ? `${r.value.jobs.length} jobs` : (r.reason as Error).message}`).join('\n') || 'No profiles yet.'
  })

  // ---------------------------------------------------------------- panel requests
  orca.panels.handle('state.get', async () => tk.panelState())
  orca.panels.handle('profile.save', async ({ profile, password, expectUid }) => {
    await tk.saveProfile(profile as ProfileInput, password || undefined, expectUid)
    return tk.panelState()
  })
  orca.panels.handle('profile.remove', async ({ name, uid }) => {
    if (uid !== undefined) tk.expectUid(name, uid)
    await tk.deleteProfile(name)
    return tk.panelState()
  })
  orca.panels.handle('profile.rename', async ({ from, to, uid }) => {
    if (uid !== undefined) tk.expectUid(from, uid)
    await tk.renameProfile(from, to)
    return tk.panelState()
  })
  orca.panels.handle('profile.default', async ({ name, uid }) => {
    if (uid !== undefined) tk.expectUid(name, uid)
    await tk.setDefaultProfile(name)
    return tk.panelState()
  })
  orca.panels.handle('profile.password', async ({ name, uid, password }) => {
    if (uid !== undefined) tk.expectUid(name, uid)
    await tk.setPassword(name, password)
    return tk.panelState()
  })
  orca.panels.handle('profile.test', async ({ name, uid }) => {
    if (uid !== undefined) tk.expectUid(name, uid)
    return tk.test(name)
  })
  orca.panels.handle('profile.import', async ({ profiles }) => {
    const results = await tk.importProfiles(profiles)
    return { ...(await tk.panelState()), results }
  })
  orca.panels.handle('refresh', async ({ name }) => {
    await tk.refresh(name, { cluster: true })
    return tk.panelState()
  })
  orca.panels.handle('log.tail', async ({ profile, jobId, lines, offset, fromEnd, stream }) => {
    const r = await tk.tailLog(profile, jobId, lines ?? 200, offset, stream ?? 'out', { fromEnd: fromEnd === undefined ? undefined : Math.min(fromEnd, FRAME_BYTES), chunk: FRAME_BYTES })
    // Text mode: long lines could still pass the limit; keep the end, which is what matters.
    return r.text.length > FRAME_BYTES ? { ...r, text: r.text.slice(-FRAME_BYTES) } : r
  })
  // One Orca project's jobs (all of them when none is named), cut to fit the bridge only after
  // filtering, with the project list and counts from the whole snapshot.
  orca.panels.handle('snapshot.get', async ({ profile, orcaProject, currentProject }) => projectSnapshot(readLatest(profile), orcaProject, 880 * 1024, currentProject ? [currentProject] : []))
  orca.panels.handle('dashboard.open', async () => openDashboard())
  // The Orca project of the focused workspace: the dashboard's tab lives there, so it filters to it by default.
  orca.panels.handle('orca.current', async () => {
    const ctx = await host.call('workspace.readContext', {})
    const rows = (await host.call('workspace.list', {})).workspaces
    // The project list only when the focus is not in the workspace list (see unlistedProject).
    const found = dashboardProject(ctx, rows)
    if (found || (ctx?.workspaceId ?? '').indexOf('::') <= 0) return found
    const projects = await Promise.race([
      host.call('project.list', {}).then((r) => r.projects, () => []),
      new Promise<[]>((r) => setTimeout(() => r([]), 5_000))
    ])
    return dashboardProject(ctx, rows, projects)
  })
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
