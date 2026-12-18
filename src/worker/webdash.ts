// The dashboard as a web page, served by this worker on 127.0.0.1, for Orca's built-in browser
// (a tab that keeps running in its workspace) or the person's own browser. Orca shows plugin
// pages only as editors for a file; a page needs no file in any workspace, so it opens the same
// way whichever host the focused workspace is on.
//
// The page is the editor's own bundle (dist/dashboard.js) behind a small stand-in for the
// `orca` global (dist/webshim.js): its requests come here and reach the same handlers the panel
// uses, but only the read-only ones the dashboard needs, plus its own two storage keys.
//
// Hardening (anything on this computer, web pages included, can reach 127.0.0.1):
// - loopback only; every path starts with a random 256-bit key, compared in constant time;
// - the Host header must be this server's own address (a DNS-rebinding page has another);
// - a request that changes or asks for anything must be a same-origin JSON POST: a page on
//   another site cannot send one (it would need CORS, which this server never grants);
// - no caching, no referrer (the key never leaves in a Referer), no framing, a strict CSP.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'

/** The requests the page may make: what the dashboard reads, and Refresh. Nothing that edits profiles. */
export const WEB_METHODS: ReadonlySet<string> = new Set(['state.get', 'snapshot.get', 'refresh', 'log.tail', 'orca.current'])

/** The storage keys the page may read and write: the dashboard's profile choice and its project filters. */
export function webStorageKey(key: unknown): key is string {
  return typeof key === 'string' && key.length <= 600 && (key === 'dashboard.profile' || key === 'dashboard.orcaProject' || key.startsWith('dashboard.orcaProject:'))
}

export interface WebDashHost {
  /** Run a panel request handler (only names in WEB_METHODS are passed). */
  request(method: string, args: unknown): Promise<unknown>
  storageGet(key: string): Promise<unknown>
  storageSet(key: string, value: unknown): Promise<void>
  /** The browser bundles: the dashboard and the stand-in for `orca`. */
  asset(name: 'dashboard.js' | 'shim.js'): Promise<string>
  log?(message: string): void
}

export interface WebDash {
  readonly port: number
  readonly token: string
  /** The page's address; `start` is the Orca project it starts on (else it asks for the focused one). */
  url(start?: { key: string; name: string } | null): string
  /** Every address of this server's pages starts with this. */
  readonly base: string
  /** Pass a worker event (`state.changed`) to every open page. */
  post(event: string, payload: unknown): void
  /** A storage key changed (in a page, the panel or an editor): pages reread it. */
  storageChanged(key: string): void
  stop(): void
}

const MAX_BODY = 64 * 1024
const MAX_PAGES = 32
const HEARTBEAT_MS = 25_000
/**
 * Host calls not yet settled, per lane; past it, the page is told to try again. Counted until
 * the call itself settles, not until the page got its answer: a call that outlives its deadline
 * keeps its slot, so a stuck host cannot be handed more and more work by retries. Storage has
 * its own lane, so a stuck storage cannot starve job requests (nor the other way round).
 */
const LANES = { rpc: 16, storage: 8 } as const
/** How long an answer may take: a log read over SSH has 60 s of its own; a refresh collects the whole cluster. */
const LIMITS = { answerMs: 75_000, refreshMs: 240_000, storageMs: 15_000 }
export type WebDashLimits = typeof LIMITS
/** An event stream whose reader stopped reading is closed past this much unsent data. */
const MAX_QUEUED = 1 << 20

function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${Math.round(ms / 1000)} s; try again`)), ms)
  })
  return Promise.race([p, late]).finally(() => clearTimeout(timer))
}

class Busy extends Error {}

const HEADERS = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin'
}
const CSP = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OpenPBS dashboard</title>
<script type="module" src="shim.js"></script>
<script type="module" src="dashboard.js"></script>
</head>
<body></body>
</html>
`

/** base64url of the start project's JSON, as the page reads it from `?start=`. */
export function encodeStart(start: { key: string; name: string }): string {
  return Buffer.from(JSON.stringify({ key: start.key, name: start.name }), 'utf8').toString('base64url')
}

function sameToken(given: string, token: string): boolean {
  const a = Buffer.from(given)
  const b = Buffer.from(token)
  return a.length === b.length && timingSafeEqual(a, b)
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY) {
        reject(new Error('request too large'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function send(res: ServerResponse, status: number, type: string, body: string, extra: Record<string, string> = {}): void {
  res.writeHead(status, { ...HEADERS, 'Content-Type': type, ...extra })
  res.end(body)
}

const json = (res: ServerResponse, status: number, v: unknown) => send(res, status, 'application/json; charset=utf-8', JSON.stringify(v))

/**
 * Start the server. `prefer` is the port and key used before (kept in the plugin's storage), so
 * a tab Orca restores after a restart still reaches it; a taken port gets a new one.
 */
export async function startWebDash(host: WebDashHost, prefer: { port?: number; token?: string } = {}, limits: Partial<WebDashLimits> = {}): Promise<WebDash> {
  const lim = { ...LIMITS, ...limits }
  // The key is kept only with its port: if that port is taken (maybe by whoever took it to hear
  // a restored tab ask with the old key), the new port gets a new key.
  let token = randomBytes(32).toString('base64url')
  const pages = new Set<ServerResponse>()
  let port = 0
  const pending = { rpc: 0, storage: 0 }
  /** Run a host call in a lane, bounded in time; its slot is freed when the call itself settles. */
  const run = <T>(lane: keyof typeof LANES, ms: number, call: () => Promise<T>): Promise<T> => {
    if (pending[lane] >= LANES[lane]) return Promise.reject(new Busy())
    pending[lane]++
    let p: Promise<T>
    try {
      p = Promise.resolve(call())
    } catch (err) {
      p = Promise.reject(err)
    }
    p.then(
      () => pending[lane]--,
      () => pending[lane]--
    )
    return within(p, ms)
  }

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // DNS rebinding: a page that renamed itself to 127.0.0.1 still sends its own name.
    if (req.headers.host !== `127.0.0.1:${port}`) return send(res, 421, 'text/plain', 'wrong host')
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)
    const parts = url.pathname.split('/')
    // ['', token, rest...]
    if (parts.length < 3 || !sameToken(parts[1] ?? '', token)) return send(res, 404, 'text/plain', 'not found')
    const rest = parts.slice(2).join('/')
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (rest === '') return send(res, 200, 'text/html; charset=utf-8', PAGE, { 'Content-Security-Policy': CSP })
      if (rest === 'dashboard.js' || rest === 'shim.js') return send(res, 200, 'text/javascript; charset=utf-8', await host.asset(rest))
      if (rest === 'events' && req.method === 'GET') return openEvents(req, res)
      return send(res, 404, 'text/plain', 'not found')
    }
    if (req.method !== 'POST') return send(res, 405, 'text/plain', 'method not allowed', { Allow: 'GET, POST' })
    // Same-origin JSON only: a cross-site form or fetch either cannot send JSON without a CORS
    // preflight (refused here: no OPTIONS) or carries its own Origin.
    if (req.headers.origin !== `http://127.0.0.1:${port}`) return send(res, 403, 'text/plain', 'cross-origin request refused')
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return send(res, 415, 'text/plain', 'JSON only')
    let body: { method?: unknown; args?: unknown; key?: unknown; value?: unknown }
    try {
      body = JSON.parse(await readBody(req)) as typeof body
      if (!body || typeof body !== 'object') throw new Error('not an object')
    } catch (err) {
      return json(res, 400, { ok: false, error: `bad request: ${(err as Error).message}` })
    }
    // Bounded: a host call that never answers ends as an error, not a request held open forever.
    try {
      if (rest === 'rpc') {
        if (typeof body.method !== 'string' || !WEB_METHODS.has(body.method)) return json(res, 404, { ok: false, error: 'unknown request' })
        const method = body.method
        const result = await run('rpc', method === 'refresh' ? lim.refreshMs : lim.answerMs, () => host.request(method, body.args ?? null))
        return json(res, 200, { ok: true, result: result ?? null })
      }
      if (rest === 'storage/get') {
        const key = body.key
        if (!webStorageKey(key)) return json(res, 403, { ok: false, error: 'not a dashboard key' })
        return json(res, 200, { ok: true, result: (await run('storage', lim.storageMs, () => host.storageGet(key))) ?? null })
      }
      if (rest === 'storage/set') {
        const { key, value } = body
        if (!webStorageKey(key) || typeof value !== 'string' || value.length > 600) return json(res, 403, { ok: false, error: 'not a dashboard setting' })
        await run('storage', lim.storageMs, () => host.storageSet(key, value))
        return json(res, 200, { ok: true, result: null })
      }
      return json(res, 404, { ok: false, error: 'not found' })
    } catch (err) {
      if (err instanceof Busy) return json(res, 503, { ok: false, error: 'the plugin is still busy with earlier dashboard requests; try again shortly' })
      return json(res, 200, { ok: false, error: (err as Error).message })
    }
  }

  // Server-sent events: the worker's `state.changed` and storage changes. Bounded in number.
  const openEvents = (req: IncomingMessage, res: ServerResponse): void => {
    // Only the page itself (fetch metadata, where the browser sends it).
    const site = req.headers['sec-fetch-site']
    if (site && site !== 'same-origin') return send(res, 403, 'text/plain', 'cross-origin request refused')
    if (pages.size >= MAX_PAGES) return send(res, 503, 'text/plain', 'too many dashboard pages open')
    res.writeHead(200, { ...HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive' })
    res.write('retry: 3000\n\n')
    pages.add(res)
    res.on('close', () => pages.delete(res))
  }

  /** Write to one page; a reader that stopped reading is dropped rather than buffered for. */
  const write = (p: ServerResponse, text: string) => {
    if (p.writableLength > MAX_QUEUED) {
      pages.delete(p)
      p.destroy()
      return
    }
    p.write(text)
  }

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((err: Error) => {
      host.log?.(`dashboard page: ${err.message}`)
      if (!res.headersSent) send(res, 500, 'text/plain', 'internal error')
      else res.end()
    })
  })
  // A stalled client never holds a socket for long (the events stream is exempt: it is kept alive).
  server.requestTimeout = 30_000
  server.headersTimeout = 15_000

  const listen = (p: number) =>
    new Promise<number>((resolve, reject) => {
      const onError = (err: Error) => reject(err)
      server.once('error', onError)
      server.listen(p, '127.0.0.1', () => {
        server.off('error', onError)
        const a = server.address()
        resolve(typeof a === 'object' && a ? a.port : p)
      })
    })
  const wanted = prefer.port && Number.isInteger(prefer.port) && prefer.port > 1024 && prefer.port < 65536 ? prefer.port : 0
  try {
    port = await listen(wanted)
    if (wanted && prefer.token && /^[A-Za-z0-9_-]{43}$/.test(prefer.token)) token = prefer.token
  } catch (err) {
    if (!wanted) throw err
    port = await listen(0)
  }

  const beat = setInterval(() => {
    for (const p of [...pages]) write(p, ': keep-alive\n\n')
  }, HEARTBEAT_MS)
  beat.unref?.()

  const broadcast = (event: string, data: unknown) => {
    const line = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    for (const p of [...pages]) write(p, line)
  }
  const base = `http://127.0.0.1:${port}/${token}/`
  return {
    port,
    token,
    base,
    url: (start) => (start ? `${base}?start=${encodeStart(start)}` : base),
    post: (event, payload) => broadcast('plugin', { event, payload }),
    storageChanged: (key) => {
      if (webStorageKey(key)) broadcast('storage', { key })
    },
    stop: () => {
      clearInterval(beat)
      for (const p of pages) p.end()
      pages.clear()
      server.close()
      server.closeAllConnections?.()
    }
  }
}
