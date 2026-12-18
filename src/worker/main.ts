// Orca worker entry. Bundled to dist/worker.mjs (ssh2 is an npm dependency), so the manifest's
// `main` points there; run `npm run build` after editing anything under src/.
import type { OrcaWorkerApi } from 'orca/worker'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Toolkit, type HostAdapter, type ToolkitSettings } from './service.ts'
import { ensureDir, toolkitHome } from '../core/paths.ts'
import { readLatest } from '../core/store.ts'
import { findJob } from '../core/events.ts'
import { dashboardProject, ensureDashboardFile, isLocalWorkspace, openDashboard as openDashboardIn, readFocus } from './dashboard.ts'
import { projectSnapshot } from '../core/store.ts'
import { connectionPin, loadProfiles, type ProfileInput } from '../core/profiles.ts'
import { liveLogDir } from '../core/livelog.ts'
import '../panel/protocol.ts'
import { bundledSkillDir, findPluginRoot, updateInstalledSkills } from '../core/skill.ts'
import { checkChatCli, describeSession, findOrcaCli, runOrca, sendToChat } from './chat.ts'
import { startWebDash, type WebDash } from './webdash.ts'
import { openDashboardTab, parseCliJson, TabUncertain } from './webtab.ts'
import { passwordFileWarning, passwordStore } from './passwords.ts'
import { resolveOrigin, workspaceById, type WorkspaceRow } from '../core/origins.ts'
import { launchEnv } from './launch.ts'

const LOCKS_KEY = 'lockedProfiles'
/** Orca refuses a frame request's reply above 1 MiB; base64 adds a third, so 512 KiB of log is safe. */
const FRAME_BYTES = 512 * 1024

let toolkit: Toolkit | null = null
let webDash: WebDash | null = null
const WEB_KEY = 'web.server'

/** A web page's request arguments: an object, else none (a handler then refuses what it lacks). */
function objectArgs(a: unknown): any {
  return a && typeof a === 'object' && !Array.isArray(a) ? a : {}
}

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
    changed: (profile) => {
      orca.panels.post('state.changed', { profile })
      webDash?.post('state.changed', { profile })
    },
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

  // The reads both ways of opening share (the focus is read once, at the click).
  // A read Orca has not answered yet is shared, not asked again: a caller gives up on it after
  // a few seconds (readFocus), but the call itself stays open, and retries must not pile up more.
  const shared = <T>(call: () => Promise<T>) => {
    let open: Promise<T> | null = null
    return (): Promise<T> => {
      if (!open) {
        const p = call()
        open = p
        const done = () => void (open === p && (open = null))
        p.then(done, done)
      }
      return open
    }
  }
  const focusHost = {
    readContext: shared(() => host.call('workspace.readContext', {})),
    listWorkspaces: shared(async () => (await host.call('workspace.list', { includeStatus: true })).workspaces),
    listProjects: shared(async () => (await host.call('project.list', {})).projects),
    log: (m: string) => orca.log(m)
  }
  const openDashboard = (focus?: ReturnType<typeof readFocus>) =>
    openDashboardIn({ ...focusHost, openEditor: async (workspaceId, path) => void (await host.call('editor.open', { workspaceId, path })) }, focus)

  orca.commands.register('openpbs.installSkill', async () => {
    const r = tk.installSkillForAgents()
    const done = r.installed.length ? `Agent skill installed for ${r.installed.join(' and ')}; new agent sessions use it.` : 'Agent skill not installed.'
    return [done, ...r.skipped].join(' ')
  })

  // The dashboard as a web page (webdash.ts), at the same address across restarts when that port is free.
  const here = dirname(fileURLToPath(import.meta.url))
  const assets = new Map<string, Promise<string>>()
  const asset = (name: 'dashboard.js' | 'shim.js') => {
    let a = assets.get(name)
    if (!a) {
      a = readFile(join(here, name === 'shim.js' ? 'webshim.js' : 'dashboard.js'), 'utf8')
      a.catch(() => assets.delete(name))
      assets.set(name, a)
    }
    return a
  }
  /** In Orca's browser (the default), else (or when that fails) as an editor tab on a placeholder file. */
  let tabOpening: Promise<unknown> = Promise.resolve()
  const openAnyDashboard = async (): Promise<{ path: string; created: boolean; workspace: string; note?: string; inBrowser?: boolean }> => {
    // Read now, at the click (before anything else is awaited): an open queued behind another,
    // or behind a slow settings read, keeps the workspace it was asked for.
    const focus = readFocus(focusHost)
    focus.catch(() => {})
    const mode = (await orca.settings.get().catch(() => ({}) as Record<string, unknown>)).dashboardOpensIn
    const web = webDash
    if (mode === 'editor' || !web) return openDashboard(focus)
    const cli = chatCli()
    // The page's key never goes into a message or the log.
    const redact = (t: string) => t.split(web.token).join('<key>')
    try {
      if (!cli) throw new Error("Orca's CLI was not found")
      const run = tabOpening.then(() =>
        openDashboardTab(
          {
            ...focusHost,
            cli: async (args) => {
              const r = await runOrca(cli, args, 30_000)
              if (r.launchFailed) return { ok: false, error: redact(r.error ?? 'could not start the Orca CLI') }
              const a = parseCliJson(r.stdout, r.stderr.trim() || r.error || 'no answer', redact, r.exitOk)
              return a.ok ? a : { ok: false, error: a.error, uncertain: a.uncertain || !r.ran }
            },
            url: (start) => web.url(start),
            base: web.base
          },
          focus
        )
      )
      tabOpening = run.catch(() => {})
      const t = await run
      return { path: t.url, created: false, workspace: t.workspace, inBrowser: true }
    } catch (err) {
      const why = redact((err as Error).message)
      if (err instanceof TabUncertain) throw new Error(why)
      orca.log(`dashboard: not opened in Orca's browser (${why}); opening it as an editor tab`)
      const r = await openDashboard(focus)
      return { ...r, note: [`Orca's browser could not open the dashboard (${why}), so it opened as an editor tab.`, r.note].filter(Boolean).join(' ') }
    }
  }

  orca.commands.register('openpbs.dashboard', async () => {
    const r = await openAnyDashboard()
    return r.note ?? (r.inBrowser ? `Opened the dashboard in Orca's browser, in ${r.workspace}` : r.created ? `Created ${r.path}` : `Opened ${r.path}`)
  })

  orca.commands.register('openpbs.refresh', async () => {
    const names = (await tk.panelState()).profiles.map((p) => p.name)
    const results = await Promise.allSettled(names.map((n) => tk.refresh(n, { cluster: true })))
    return results.map((r, i) => `${names[i]}: ${r.status === 'fulfilled' ? `${r.value.jobs.length} jobs` : (r.reason as Error).message}`).join('\n') || 'No profiles yet.'
  })

  // ---------------------------------------------------------------- panel requests
  // What the dashboard asks for, as editor and as web page (the page may ask for nothing else).
  // Bounded (readFocus): a host call that never answers fails here instead of holding the page.
  const orcaCurrent = async () => {
    const [ctx, rows, projects] = await readFocus(focusHost)
    return dashboardProject(ctx, rows, projects)
  }
  const refreshOne = async ({ name }: { name: string }) => {
    await tk.refresh(name, { cluster: true })
    return tk.panelState()
  }
  // `seen`: the job's output paths as listed, for a job no longer in the snapshot (web page only).
  const logTail = async ({ profile, jobId, lines, offset, fromEnd, stream }: { profile: string; jobId: string; lines?: number; offset?: number; fromEnd?: number; stream?: 'out' | 'err' }, seen?: { outputPath?: string | null; errorPath?: string | null }) => {
    const r = await tk.tailLog(profile, jobId, lines ?? 200, offset, stream ?? 'out', { fromEnd: fromEnd === undefined ? undefined : Math.min(fromEnd, FRAME_BYTES), chunk: FRAME_BYTES }, seen)
    // Text mode: long lines could still pass the limit; keep the end, which is what matters.
    return r.text.length > FRAME_BYTES ? { ...r, text: r.text.slice(-FRAME_BYTES) } : r
  }
  // One Orca project's jobs (all of them when none is named), cut to fit the bridge only after
  // filtering, with the project list and counts from the whole snapshot.
  const snapshotGet = async ({ profile, orcaProject, currentProject }: { profile: string; orcaProject?: string; currentProject?: string }) =>
    projectSnapshot(readLatest(profile), orcaProject, 880 * 1024, currentProject ? [currentProject] : [])
  // A web page names only profiles that exist (never a path), with plain-typed arguments.
  const known = async (a: unknown, key: 'profile' | 'name') => {
    const o = objectArgs(a)
    const name = o[key]
    if (typeof name !== 'string' || !(await tk.panelState()).profiles.some((p) => p.name === name)) throw new Error(`no profile named ${JSON.stringify(String(name)).slice(0, 80)}`)
    for (const k of ['jobId', 'orcaProject', 'currentProject']) if (o[k] !== undefined && typeof o[k] !== 'string') throw new Error(`bad ${k}`)
    if (o.stream !== undefined && o.stream !== 'out' && o.stream !== 'err') throw new Error('bad stream')
    for (const k of ['lines', 'offset', 'fromEnd']) if (o[k] !== undefined && !(Number.isSafeInteger(o[k]) && o[k] >= 0)) throw new Error(`bad ${k}`)
    return o
  }
  /**
   * Logs a page has read, newest last, so an open log outlives its job's listing: the job's own
   * id and output paths, for this profile as it was (uid, connection and live-log folder) when
   * the read was allowed.
   */
  type Grant = { pin: string; jobId: string; outputPath?: string | null; errorPath?: string | null }
  const tailing = new Map<string, Grant>()
  const webHandlers: Record<string, (args: any) => Promise<unknown>> = {
    'state.get': async () => tk.panelState(),
    'snapshot.get': async (a) => snapshotGet(await known(a, 'profile')),
    refresh: async (a) => refreshOne(await known(a, 'name')),
    // Only a job the dashboard lists (the profile's latest snapshot, array subjobs included), by
    // its own id; a log already open keeps reading after its job leaves the snapshot.
    'log.tail': async (a) => {
      const o = await known(a, 'profile')
      if (typeof o.jobId !== 'string') throw new Error('bad jobId')
      // The profile as saved now (read at once, not through the slower panel state), and where
      // its logs go: a login or work-folder change since makes an earlier grant void.
      const prof = loadProfiles().profiles.find((p) => p.name === o.profile)
      if (!prof) throw new Error(`no profile named ${JSON.stringify(String(o.profile)).slice(0, 80)}`)
      const pin = JSON.stringify([connectionPin(prof), liveLogDir(prof)])
      const pass = `${o.profile}\n${o.jobId}`
      const job = findJob(readLatest(o.profile)?.jobs ?? [], o.jobId)
      let grant: Grant | undefined = job ? { pin, jobId: job.id, outputPath: job.outputPath, errorPath: job.errorPath } : tailing.get(pass)
      // Removed, replaced, or pointed elsewhere since: what was allowed then is not allowed now.
      if (grant && grant.pin !== pin) grant = undefined
      if (!grant) {
        tailing.delete(pass)
        throw new Error("no such job in this profile's jobs; refresh and pick it again")
      }
      const r = await logTail({ ...o, jobId: grant.jobId }, grant)
      tailing.delete(pass)
      tailing.set(pass, grant)
      if (tailing.size > 200) tailing.delete(tailing.keys().next().value!)
      return r
    },
    'orca.current': async () => orcaCurrent()
  }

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
  orca.panels.handle('refresh', refreshOne)
  orca.panels.handle('log.tail', (a) => logTail(a))
  orca.panels.handle('snapshot.get', snapshotGet)
  orca.panels.handle('dashboard.open', async () => openAnyDashboard())
  // The page's address, for the panel's "Open in your browser" (null: the page is not served).
  orca.panels.handle('dashboard.url', async () => (webDash ? { url: webDash.url(null) } : null))
  // The Orca project of the focused workspace: the dashboard's tab lives there, so it filters to it by default.
  orca.panels.handle('orca.current', orcaCurrent)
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
  // Last: a page Orca restores may ask at once, and every handler it may ask exists now.
  const before = (await orca.storage.get(WEB_KEY).catch(() => null)) as { port?: number; token?: string } | null
  try {
    webDash = await startWebDash(
      {
        request: (method, args) => webHandlers[method]!(args),
        storageGet: (k) => orca.storage.get(k),
        storageSet: (k, v) => orca.storage.set(k, v as string),
        asset,
        log: (m) => orca.log(m)
      },
      before && typeof before === 'object' ? before : {}
    )
  } catch (err) {
    orca.log(`dashboard: could not start its web page (${(err as Error).message}); it opens as an editor tab`)
  }
  if (webDash) {
    const web = webDash
    orca.storage.onDidChange((c) => webDash?.storageChanged(c.key))
    // The panel asks for the page's address on each load: tell it there is one (maybe a new one) now.
    orca.panels.post('state.changed', { profile: null })
    if (before?.port !== web.port || before?.token !== web.token)
      await orca.storage.set(WEB_KEY, { port: web.port, token: web.token }).catch((err: Error) => orca.log(`dashboard: could not save the page's address (${err.message}); after a restart, open tabs need opening again`))
  }

}

export function deactivate(): void {
  webDash?.stop()
  webDash = null
  toolkit?.stop()
  toolkit = null
}
