import { test } from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { encodeStart, startWebDash, webStorageKey, type WebDashHost } from '../src/worker/webdash.ts'
import { openDashboardTab, parseCliJson, tabSelector, type TabHost } from '../src/worker/webtab.ts'

function fakeHost() {
  const calls: [string, unknown][] = []
  const store = new Map<string, unknown>([['dashboard.profile', 'aspire'], ['web.server', { token: 'secret' }]])
  const host: WebDashHost = {
    request: async (m, a) => {
      calls.push([m, a])
      if (m === 'refresh') throw new Error('cluster unreachable')
      return { method: m }
    },
    storageGet: async (k) => store.get(k) ?? null,
    storageSet: async (k, v) => void store.set(k, v),
    asset: async (n) => `/* ${n} */`
  }
  return { host, calls, store }
}

type Res = { status: number; headers: Record<string, string | string[] | undefined>; body: string }
function call(port: number, path: string, opts: { method?: string; headers?: Record<string, string>; body?: string; readMs?: number } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: opts.method ?? 'GET', headers: { Host: `127.0.0.1:${port}`, ...opts.headers } }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (c) => (body += c))
      const done = () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body })
      res.on('end', done)
      if (opts.readMs) setTimeout(() => (req.destroy(), done()), opts.readMs)
    })
    req.on('error', (e) => (opts.readMs ? undefined : reject(e)))
    if (opts.body) req.write(opts.body)
    req.end()
  })
}

const jsonPost = (port: number, path: string, body: unknown, origin = `http://127.0.0.1:${port}`) =>
  call(port, path, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

test('serves the page, its two scripts and nothing else, only under its key and on its own host name', async (t) => {
  const { host } = fakeHost()
  const web = await startWebDash(host)
  t.after(() => web.stop())
  const p = `/${web.token}/`
  const page = await call(web.port, p)
  assert.equal(page.status, 200)
  assert.match(page.body, /<script type="module" src="shim.js"><\/script>\s*<script type="module" src="dashboard.js">/)
  assert.match(String(page.headers['content-security-policy']), /default-src 'none'.*frame-ancestors 'none'/)
  assert.equal(page.headers['referrer-policy'], 'no-referrer')
  assert.equal(page.headers['cache-control'], 'no-store')
  assert.equal((await call(web.port, `${p}shim.js`)).body, '/* shim.js */')
  assert.equal((await call(web.port, `${p}dashboard.js`)).body, '/* dashboard.js */')
  assert.equal((await call(web.port, `${p}../worker.mjs`)).status, 404)
  assert.equal((await call(web.port, `/${web.token.slice(0, -1)}x/`)).status, 404)
  assert.equal((await call(web.port, '/')).status, 404)
  // DNS rebinding: another name for this address is refused.
  assert.equal((await call(web.port, p, { headers: { Host: `localhost:${web.port}` } })).status, 421)
  assert.equal((await call(web.port, p, { headers: { Host: `evil.example:${web.port}` } })).status, 421)
  assert.equal(web.url(null), `http://127.0.0.1:${web.port}${p}`)
  assert.ok(web.url({ key: 'k', name: 'n' }).startsWith(web.base))
})

test('answers only same-origin JSON requests, and only the dashboard\'s read requests', async (t) => {
  const { host, calls } = fakeHost()
  const web = await startWebDash(host)
  t.after(() => web.stop())
  const rpc = `/${web.token}/rpc`
  const ok = await jsonPost(web.port, rpc, { method: 'state.get' })
  assert.deepEqual(JSON.parse(ok.body), { ok: true, result: { method: 'state.get' } })
  // No Origin (a non-browser client without the page) and another site's Origin are refused.
  assert.equal((await call(web.port, rpc, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"method":"state.get"}' })).status, 403)
  assert.equal((await jsonPost(web.port, rpc, { method: 'state.get' }, 'http://evil.example')).status, 403)
  // A form post (no preflight) is not JSON.
  assert.equal((await call(web.port, rpc, { method: 'POST', headers: { Origin: `http://127.0.0.1:${web.port}`, 'Content-Type': 'text/plain' }, body: '{"method":"state.get"}' })).status, 415)
  assert.equal((await call(web.port, rpc, { method: 'OPTIONS' })).status, 405)
  for (const m of ['profile.save', 'profile.remove', 'profile.password', 'dashboard.open', 'toString', '__proto__']) {
    assert.equal((await jsonPost(web.port, rpc, { method: m, args: {} })).status, 404, m)
  }
  // A handler's failure is its message, not a crash.
  assert.deepEqual(JSON.parse((await jsonPost(web.port, rpc, { method: 'refresh', args: { name: 'a' } })).body), { ok: false, error: 'cluster unreachable' })
  assert.deepEqual(calls.map((c) => c[0]), ['state.get', 'refresh'])
  assert.equal((await call(web.port, rpc, { method: 'POST', headers: { Origin: `http://127.0.0.1:${web.port}`, 'Content-Type': 'application/json' }, body: 'x'.repeat(70 * 1024) }).catch(() => ({ status: 413 }))).status >= 400, true)
})

test('reads and writes only the dashboard\'s own storage keys', async (t) => {
  const { host, store } = fakeHost()
  const web = await startWebDash(host)
  t.after(() => web.stop())
  const base = `/${web.token}/storage`
  assert.deepEqual(JSON.parse((await jsonPost(web.port, `${base}/get`, { key: 'dashboard.profile' })).body), { ok: true, result: 'aspire' })
  assert.equal((await jsonPost(web.port, `${base}/get`, { key: 'web.server' })).status, 403)
  assert.equal((await jsonPost(web.port, `${base}/set`, { key: 'lockedProfiles', value: 'x' })).status, 403)
  assert.equal((await jsonPost(web.port, `${base}/set`, { key: 'dashboard.profile', value: { not: 'a string' } })).status, 403)
  assert.equal((await jsonPost(web.port, `${base}/set`, { key: 'dashboard.orcaProject:abc', value: '__all__' })).status, 200)
  assert.equal(store.get('dashboard.orcaProject:abc'), '__all__')
  assert.equal(webStorageKey('dashboard.orcaProject'), true)
  assert.equal(webStorageKey('dashboard.orcaProjectX'), false)
})

test('passes worker events and storage changes to open pages', async (t) => {
  const { host } = fakeHost()
  const web = await startWebDash(host)
  t.after(() => web.stop())
  const got = call(web.port, `/${web.token}/events`, { readMs: 300 })
  await new Promise((r) => setTimeout(r, 100))
  web.post('state.changed', { profile: 'aspire' })
  web.storageChanged('dashboard.profile')
  web.storageChanged('lockedProfiles') // not the page's: not told
  const r = await got
  assert.match(r.body, /event: plugin\ndata: {"event":"state.changed","payload":{"profile":"aspire"}}/)
  assert.match(r.body, /event: storage\ndata: {"key":"dashboard.profile"}/)
  assert.doesNotMatch(r.body, /lockedProfiles/)
  // Another site's page cannot listen.
  assert.equal((await call(web.port, `/${web.token}/events`, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403)
})

test('keeps its address across restarts, and moves when that port is taken', async (t) => {
  const { host } = fakeHost()
  const a = await startWebDash(host)
  const { port, token } = a
  a.stop()
  const b = await startWebDash(host, { port, token })
  t.after(() => b.stop())
  assert.equal(b.port, port)
  assert.equal(b.token, token)
  const c = await startWebDash(host, { port, token: 'not a key' })
  t.after(() => c.stop())
  assert.notEqual(c.port, port)
  assert.notEqual(c.token, 'not a key')
  assert.match(c.token, /^[A-Za-z0-9_-]{43}$/)
})

test('the start project survives the trip through the address', () => {
  const s = encodeStart({ key: 'proj:ä/π', name: 'Ünïcode & co' })
  assert.match(s, /^[A-Za-z0-9_-]+$/)
  assert.deepEqual(JSON.parse(Buffer.from(s, 'base64url').toString('utf8')), { key: 'proj:ä/π', name: 'Ünïcode & co' })
})

// ---------------------------------------------------------------- opening in Orca's browser

function tabHost(over: Partial<TabHost> & { tabs?: { browserPageId: string; url: string }[]; fail?: Record<string, string> } = {}) {
  const ran: string[][] = []
  const host: TabHost = {
    readContext: async () => ({ workspaceId: 'repo1::/home/me/proj', displayName: 'develop', branch: 'develop' }),
    listWorkspaces: async () => [],
    listProjects: async () => [{ id: 'repo1', name: 'proj', hostId: 'runtime:vega' }],
    cli: async (args) => {
      ran.push(args)
      const fail = over.fail?.[args[1]!]
      if (fail) return { ok: false, error: fail }
      if (args[1] === 'list') return { ok: true, result: { tabs: over.tabs ?? [] } }
      return { ok: true, result: { browserPageId: 'new' } }
    },
    url: (start) => `http://127.0.0.1:1234/key/${start ? `?start=${start.name}` : ''}`,
    base: 'http://127.0.0.1:1234/key/',
    ...over
  }
  return { host, ran }
}

test('opens a tab in the focused workspace, a paired server\'s included, starting on its project', async () => {
  const { host, ran } = tabHost()
  const r = await openDashboardTab(host)
  assert.equal(r.reused, false)
  assert.equal(r.workspace, 'develop')
  assert.equal(r.project?.project, 'proj')
  assert.deepEqual(ran.at(-1), ['tab', 'create', '--environment', 'local', '--url', 'http://127.0.0.1:1234/key/?start=proj', '--worktree', 'id:repo1::/home/me/proj', '--focus', '--json'])
})

test('shows the dashboard tab already open there instead of opening another', async () => {
  const { host, ran } = tabHost({ tabs: [{ browserPageId: 'other', url: 'https://example.com/' }, { browserPageId: 'old', url: 'http://127.0.0.1:999/oldkey/' }, { browserPageId: 'mine', url: 'http://127.0.0.1:1234/key/?start=x' }] })
  const r = await openDashboardTab(host)
  assert.equal(r.reused, true)
  assert.deepEqual(ran.map((a) => a[1]), ['list', 'show'])
  assert.deepEqual(ran[1], ['tab', 'show', '--environment', 'local', '--page', 'mine', '--worktree', 'id:repo1::/home/me/proj', '--json'])
})

test('opens a new tab when the open one cannot be shown or the list fails, and says why when Orca refuses', async () => {
  let { host, ran } = tabHost({ tabs: [{ browserPageId: 'mine', url: 'http://127.0.0.1:1234/key/' }], fail: { show: 'gone' } })
  await openDashboardTab(host)
  assert.deepEqual(ran.map((a) => a[1]), ['list', 'show', 'create'])
  ;({ host, ran } = tabHost({ fail: { list: 'selector_not_found' } }))
  await openDashboardTab(host)
  assert.deepEqual(ran.map((a) => a[1]), ['list', 'create'])
  ;({ host } = tabHost({ fail: { create: 'no desktop shows that host' } }))
  await assert.rejects(openDashboardTab(host), /Orca's browser could not open it in develop: no desktop shows that host/)
  ;({ host } = tabHost({ readContext: async () => null }))
  await assert.rejects(openDashboardTab(host), /open a project or folder in Orca first/)
})

test('a listed workspace is named by its list id; identity ids are selectors already', async () => {
  const { host, ran } = tabHost({
    readContext: async () => ({ workspaceId: 'identity:wt2:local:abc', displayName: 'main', branch: 'main' }),
    listWorkspaces: async () => [{ id: 'identity:wt2:local:abc', name: 'main', path: '/Users/me/p', hostId: 'local', projectId: 'repo2', project: 'p' }]
  })
  const r = await openDashboardTab(host)
  assert.equal(r.workspace, 'main')
  assert.equal(ran.at(-1)![7], 'identity:wt2:local:abc')
  assert.equal(tabSelector('repo::/x'), 'id:repo::/x')
})

test('reads the CLI\'s JSON answers; a lost or timed-out answer is uncertain', () => {
  assert.deepEqual(parseCliJson('{"ok":true,"result":{"tabs":[]}}', 'x'), { ok: true, result: { tabs: [] } })
  assert.deepEqual(parseCliJson('{"ok":false,"error":{"code":"selector_not_found","message":"No such worktree"}}', 'x'), { ok: false, error: 'No such worktree', uncertain: false })
  // Orca was asked and did not confirm in time: it may have opened the tab.
  for (const code of ['runtime_timeout', 'runtime_unavailable', 'operation_unknown'])
    assert.deepEqual(parseCliJson(`{"ok":false,"error":{"code":"${code}","message":"m"}}`, 'x', undefined, false), { ok: false, error: 'm', uncertain: true })
  // A failed exit with no answer (an unknown command, a bad flag) is a plain failure...
  assert.deepEqual(parseCliJson('', 'exit 1'), { ok: false, error: 'exit 1', uncertain: false })
  assert.deepEqual(parseCliJson('garbage', 'x'), { ok: false, error: 'garbage', uncertain: false })
  // ...but a successful exit without one lost the confirmation.
  assert.deepEqual(parseCliJson('', 'no answer', undefined, true), { ok: false, error: 'no answer', uncertain: true })
  assert.deepEqual(parseCliJson('{"tabs":[]}', 'x', undefined, true).ok, false)
})

test('the key is removed from a CLI message before it is shortened', () => {
  const key = 'K'.repeat(43)
  const msg = `${'x'.repeat(280)} http://127.0.0.1:1/${key}/ more`
  const clean = (t: string) => t.split(key).join('<key>')
  for (const out of [JSON.stringify({ ok: false, error: { message: msg } }), msg]) {
    const r = parseCliJson(out, 'x', clean)
    assert.ok(!r.ok && !r.error.includes('KKKK'), r.ok ? '' : r.error)
  }
})

test('a host call past its deadline ends as an error, and keeps its slot until it settles', async (t) => {
  const { host } = fakeHost()
  const hung: (() => void)[] = []
  host.request = () => new Promise((resolve) => hung.push(() => resolve({ late: true })))
  host.storageGet = () => new Promise(() => {})
  const web = await startWebDash(host, {}, { answerMs: 50, refreshMs: 50, storageMs: 50 })
  t.after(() => web.stop())
  const rpc = () => jsonPost(web.port, `/${web.token}/rpc`, { method: 'state.get' })
  const first = await rpc()
  assert.equal(first.status, 200)
  assert.match(first.body, /no answer within/)
  // Retries against a stuck host: 16 calls outstanding, then the page is told to wait.
  for (let i = 1; i < 16; i++) await rpc()
  assert.equal(hung.length, 16)
  assert.equal((await rpc()).status, 503)
  assert.equal(hung.length, 16)
  // A stuck storage has its own lane: it fills up without starving requests...
  for (let i = 0; i < 8; i++) assert.match((await jsonPost(web.port, `/${web.token}/storage/get`, { key: 'dashboard.profile' })).body, /no answer within/)
  assert.equal((await jsonPost(web.port, `/${web.token}/storage/get`, { key: 'dashboard.profile' })).status, 503)
  // ...and when the host settles its late calls, their slots come back.
  for (const done of hung.splice(0)) done()
  await new Promise((r) => setTimeout(r, 10))
  host.request = async () => 'ok'
  assert.match((await rpc()).body, /"ok":true/)
})

test('PBS job ids are recognised, paths are not', async () => {
  const { PBS_JOB_ID } = await import('../src/worker/service.ts')
  for (const ok of ['123', '123.pbs101', '123[].pbs101', '123[4].pbs101.example.org', '9.a_b-c']) assert.ok(PBS_JOB_ID.test(ok), ok)
  for (const bad of ['../x', '123/..', '123..x', '123./x', '123.pbs/../../x', '.123', '123[a]', '123 x', '']) assert.ok(!PBS_JOB_ID.test(bad), bad)
})

test('a port that was taken gets a new key, never the one a restored tab may have sent there', async (t) => {
  const { host } = fakeHost()
  const first = await startWebDash(host)
  t.after(() => first.stop())
  // `first` holds the port; a second start wanting it, with its valid key, moves and rekeys.
  const second = await startWebDash(host, { port: first.port, token: first.token })
  t.after(() => second.stop())
  assert.notEqual(second.port, first.port)
  assert.notEqual(second.token, first.token)
  assert.equal((await call(second.port, `/${first.token}/`)).status, 404)
})

test('event streams are GET only; a request that never gets an answer ends with an error', async (t) => {
  const { host } = fakeHost()
  host.request = () => new Promise(() => {})
  const web = await startWebDash(host)
  t.after(() => web.stop())
  assert.equal((await call(web.port, `/${web.token}/events`, { method: 'HEAD' })).status, 404)
  // (Here only that the request is in flight and the server still answers others; deadlines are tested above.)
  const pending = jsonPost(web.port, `/${web.token}/rpc`, { method: 'state.get' })
  assert.equal((await call(web.port, `/${web.token}/`)).status, 200)
  web.stop()
  await pending.catch(() => {})
})

test('a timed-out open is not followed by another: Orca may have opened it', async () => {
  const { TabUncertain } = await import('../src/worker/webtab.ts')
  const { host, ran } = tabHost({
    cli: async (args) => {
      ran.push(args)
      return args[1] === 'list' ? { ok: true, result: { tabs: [] } } : { ok: false, error: 'killed', uncertain: true }
    }
  })
  await assert.rejects(openDashboardTab(host), (e: Error) => e instanceof TabUncertain && /may still appear/.test(e.message))
  assert.deepEqual(ran.map((a) => a[1]), ['list', 'create'])
})

test('an open uses the focus read at its click, even when it runs later', async () => {
  const { host, ran } = tabHost({ readContext: async () => ({ workspaceId: 'repo1::/later', displayName: 'later', branch: '' }) })
  const atClick = Promise.resolve([{ workspaceId: 'repo1::/home/me/proj', displayName: 'develop', branch: 'develop' }, [], [{ id: 'repo1', name: 'proj', hostId: 'runtime:vega' }]] as const)
  const r = await openDashboardTab(host, atClick as never)
  assert.equal(r.workspace, 'develop')
  assert.equal(ran.at(-1)![7], 'id:repo1::/home/me/proj')
})
