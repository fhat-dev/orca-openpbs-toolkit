// The `orca` global for the dashboard when it runs as a web page (see src/worker/webdash.ts):
// requests and storage go to the plugin's worker over same-origin fetch, its events arrive as
// server-sent events. Bundled to dist/webshim.js and loaded before dist/dashboard.js.

type Listener = (payload: unknown) => void
type Sub = { dispose(): void }

const base = location.pathname.replace(/[^/]*$/, '')

/** Longer than the worker's own limits (75 s, a refresh 240 s), so its answer comes first. */
const DEADLINE_MS = 250_000

async function post(path: string, body: unknown): Promise<unknown> {
  let r: Response
  try {
    r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store', signal: AbortSignal.timeout(DEADLINE_MS) })
  } catch (err) {
    if ((err as Error).name === 'TimeoutError') throw new Error('the OpenPBS plugin did not answer; try again')
    throw new Error('the OpenPBS plugin is not reachable (Orca closed, or the plugin restarted on another address): open the dashboard again from Orca')
  }
  const j = (await r.json().catch(() => null)) as { ok?: boolean; result?: unknown; error?: string } | null
  if (!j?.ok) throw new Error(j?.error ?? (r.status === 404 ? 'this dashboard address is no longer valid: open the dashboard again from Orca' : `the plugin answered ${r.status}`))
  return j.result
}

const pluginListeners = new Map<string, Set<Listener>>()
const storageListeners = new Set<Listener>()
const on = <T>(set: Set<T>, fn: T): Sub => (set.add(fn), { dispose: () => void set.delete(fn) })

// A banner while the worker cannot be reached; when it comes back, everything reloads.
const banner = document.createElement('div')
banner.textContent = 'Lost the connection to the OpenPBS plugin; retrying…'
banner.setAttribute('role', 'status')
banner.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:99;padding:6px 12px;font:12px system-ui,sans-serif;background:#ca8a04;color:#fff;display:none'
// On <html>, not <body>: the dashboard renders into <body> and owns what is there.
document.documentElement.append(banner)

let lost = false
const events = new EventSource(base + 'events')
events.addEventListener('open', () => {
  banner.style.display = 'none'
  if (lost) {
    // Anything missed while away: any remembered choice may have changed (`*`: reread every
    // key), and the jobs did.
    lost = false
    for (const fn of storageListeners) fn({ key: '*' })
    for (const fn of pluginListeners.get('state.changed') ?? []) fn({ profile: null })
  }
})
events.addEventListener('error', () => {
  lost = true
  banner.style.display = 'block'
})
events.addEventListener('plugin', (e) => {
  try {
    const { event, payload } = JSON.parse((e as MessageEvent<string>).data) as { event: string; payload: unknown }
    for (const fn of pluginListeners.get(event) ?? []) fn(payload)
  } catch {
    /* malformed: ignore */
  }
})
events.addEventListener('storage', (e) => {
  try {
    const change = JSON.parse((e as MessageEvent<string>).data) as unknown
    for (const fn of storageListeners) fn(change)
  } catch {
    /* malformed: ignore */
  }
})

// The project to start on, when the tab was opened for one (as the editor's placeholder says).
function startDocument(): { get(): Promise<{ content: { kind: 'text'; text: string } }> } | undefined {
  const s = new URLSearchParams(location.search).get('start')
  if (!s) return undefined
  try {
    const raw = atob(s.replace(/-/g, '+').replace(/_/g, '/'))
    const text = new TextDecoder().decode(Uint8Array.from(raw, (c) => c.charCodeAt(0)))
    const sp = JSON.parse(text) as { key?: unknown; name?: unknown }
    if (typeof sp.key !== 'string' || typeof sp.name !== 'string') return undefined
    const doc = JSON.stringify({ startProject: { key: sp.key, name: sp.name } })
    return { get: async () => ({ content: { kind: 'text', text: doc } }) }
  } catch {
    return undefined
  }
}

// Orca's theme does not reach a web page: follow the system's light or dark.
const dark = matchMedia('(prefers-color-scheme: dark)')
const theme = () => document.documentElement.classList.toggle('dark', dark.matches)
theme()
dark.addEventListener('change', theme)

;(globalThis as unknown as { orca: unknown }).orca = {
  plugin: {
    request: (method: string, args?: unknown) => post('rpc', { method, args: args ?? null }),
    on: (event: string, fn: Listener): Sub => {
      let set = pluginListeners.get(event)
      if (!set) pluginListeners.set(event, (set = new Set()))
      return on(set, fn)
    }
  },
  storage: {
    get: (key: string) => post('storage/get', { key }),
    set: (key: string, value: unknown) => post('storage/set', { key, value }).then(() => undefined),
    onDidChange: (fn: Listener): Sub => on(storageListeners, fn)
  },
  document: startDocument()
}
