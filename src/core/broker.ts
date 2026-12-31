// A tiny local RPC between the Orca worker (which holds the SSH connections and the
// password) and the `opbs` CLI / MCP server that agents run. HTTP on 127.0.0.1 with a
// random bearer token in ~/.openpbs-toolkit/broker.json (0600). Works the same on Windows.
//
// Hardening: loopback only, constant-time token check, Host must be the loopback address
// (DNS rebinding), and any request with an Origin header is refused (browsers).
import { createServer, request, type IncomingMessage, type Server } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { rmSync } from 'node:fs'
import { ensurePrivateDir, paths, readJson, writeJsonAtomic } from './paths.ts'

export const BROKER_VERSION = 1

export interface BrokerInfo {
  version: number
  port: number
  token: string
  pid: number
  startedAt: number
}

export type Handler = (body: any) => Promise<unknown>

export class RpcError extends Error {
  readonly code: string
  readonly status: number
  constructor(code: string, message: string, status = 400) {
    super(message)
    this.code = code
    this.status = status
  }
}

/** Input `opbs exec --stdin` takes. It travels as base64 (a third larger) inside a JSON body. */
export const MAX_STDIN = 16 * 1024 * 1024
const MAX_BODY = Math.ceil(MAX_STDIN / 3) * 4 + 1024 * 1024

function readBody(req: IncomingMessage, limit = MAX_BODY): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size <= limit) return void chunks.push(c)
      // Read the rest and drop it: closing the socket here would lose the answer, and the CLI
      // would take the reset connection for a plugin that is not running.
      chunks.length = 0
      reject(new RpcError('too_large', `request too large (at most ${Math.floor(limit / 1048576)} MB)`, 413))
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export async function startBroker(handlers: Record<string, Handler>, log: (m: string) => void = () => {}): Promise<{ server: Server; info: BrokerInfo; stop: () => void }> {
  const token = randomBytes(32).toString('hex')
  const tokenBuf = Buffer.from(`Bearer ${token}`)
  let port = 0
  const server = createServer(async (req, res) => {
    const send = (status: number, value: unknown) => {
      const body = JSON.stringify(value)
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(body)
    }
    try {
      if (req.headers.origin) throw new RpcError('forbidden', 'browser requests are refused', 403)
      const host = String(req.headers.host ?? '')
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) throw new RpcError('forbidden', 'bad host', 403)
      const auth = Buffer.from(String(req.headers.authorization ?? ''))
      if (auth.length !== tokenBuf.length || !timingSafeEqual(auth, tokenBuf)) throw new RpcError('unauthorized', 'bad token', 401)
      const m = /^\/v1\/([a-z][a-z0-9.]*)$/.exec(req.url ?? '')
      const handler = m ? handlers[m[1]!] : undefined
      if (!handler || req.method !== 'POST') throw new RpcError('unknown_method', `no such method: ${req.method} ${req.url}`, 404)
      const raw = await readBody(req)
      const body = raw ? JSON.parse(raw) : {}
      send(200, { ok: true, result: (await handler(body)) ?? null })
    } catch (err) {
      const e = err as Error & { code?: string; status?: number; category?: string }
      const code = e instanceof RpcError ? e.code : (e.category ?? e.code ?? 'error')
      if (!(e instanceof RpcError)) log(`broker: ${req.url}: ${e.message}`)
      send(e instanceof RpcError ? e.status : 500, { ok: false, error: { code, message: e.message } })
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  port = (server.address() as { port: number }).port
  const info: BrokerInfo = { version: BROKER_VERSION, port, token, pid: process.pid, startedAt: Date.now() }
  try {
    ensurePrivateDir(paths.home())
  } catch (err) {
    server.close()
    throw err
  }
  writeJsonAtomic(paths.broker(), info)
  const stop = () => {
    server.close()
    const cur = readJson<BrokerInfo | null>(paths.broker(), null)
    if (cur?.token === token) rmSync(paths.broker(), { force: true })
  }
  return { server, info, stop }
}

export class BrokerUnavailable extends Error {}

export function brokerInfo(): BrokerInfo | null {
  return readJson<BrokerInfo | null>(paths.broker(), null)
}

/** Call the worker. Throws BrokerUnavailable when Orca (or the plugin) is not running. */
export function call<T = unknown>(method: string, body: unknown = {}, timeoutMs = 180_000): Promise<T> {
  const info = brokerInfo()
  if (!info) return Promise.reject(new BrokerUnavailable('the OpenPBS Toolkit plugin is not running (no broker.json). Open Orca and enable the plugin.'))
  const payload = JSON.stringify(body)
  return new Promise<T>((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: info.port,
        method: 'POST',
        path: `/v1/${method}`,
        headers: { authorization: `Bearer ${info.token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
        timeout: timeoutMs
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          try {
            const doc = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            if (doc.ok) resolve(doc.result as T)
            else reject(new RpcError(doc.error?.code ?? 'error', doc.error?.message ?? 'request failed', res.statusCode ?? 500))
          } catch (err) {
            reject(err)
          }
        })
      }
    )
    req.on('timeout', () => req.destroy(new Error(`broker call ${method} timed out`)))
    req.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET') reject(new BrokerUnavailable('the OpenPBS Toolkit plugin is not running (broker refused the connection). Open Orca and enable the plugin.'))
      else reject(err)
    })
    req.end(payload)
  })
}
