// Regression tests for the high-severity login findings of the 1eb8a60 audit: the password
// must reach only the account it was entered for, at most once per connect, and a lock must
// mean "the password was refused" and nothing else.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type Server as NetServer } from 'node:net'
import ssh2 from 'ssh2'

/** ssh2 now and then generates an ed25519 key its own parser rejects; take one that parses. */
function genKey(): { private: string; public: string } {
  for (;;) {
    const k = ssh2.utils.generateKeyPairSync('ed25519')
    if (!(ssh2.utils.parseKey(k.private) instanceof Error) && !(ssh2.utils.parseKey(k.public) instanceof Error)) return k
  }
}

const root = mkdtempSync(join(tmpdir(), 'opbs-audit-'))
process.env.OPENPBS_TOOLKIT_HOME = join(root, 'home')
process.env.SSH_AUTH_SOCK = '' // no agent in these tests
const { Toolkit } = await import('../src/worker/service.ts')

type Mode = 'password' | 'ki-repeat' | 'ki-otp' | 'pubkey-only' | 'partial' | 'slow-reject'
interface Fake {
  server: ssh2.Server
  port: number
  /** Every time the password reached the server, by any method. */
  passwordsSeen: string[]
}

async function fakeServer(mode: Mode, good = 'right'): Promise<Fake> {
  const passwordsSeen: string[] = []
  const server = new ssh2.Server({ hostKeys: [genKey().private] }, (client) => {
    client.on('authentication', (ctx) => {
      if (ctx.method === 'none') {
        if (mode === 'pubkey-only') return ctx.reject(['publickey'])
        if (mode.startsWith('ki')) return ctx.reject(['keyboard-interactive'])
        return ctx.reject(['password'])
      }
      if (ctx.method === 'password') {
        passwordsSeen.push(ctx.password)
        if (mode === 'partial' && ctx.password === good) return ctx.reject(['keyboard-interactive'], true)
        if (mode === 'slow-reject') return void setTimeout(() => ctx.reject(['password']), 400)
        return ctx.password === good ? ctx.accept() : ctx.reject(['password'])
      }
      if (ctx.method === 'keyboard-interactive') {
        const ask = (n: number) =>
          ctx.prompt([{ prompt: mode === 'ki-otp' || mode === 'partial' ? 'Verification code: ' : 'Password: ', echo: false }], (answers) => {
            if (mode === 'ki-repeat') {
              passwordsSeen.push(answers[0] ?? '')
              return n < 3 ? ask(n + 1) : ctx.reject()
            }
            passwordsSeen.push(answers[0] ?? '')
            ctx.reject()
          })
        return ask(1)
      }
      ctx.reject()
    })
    client.on('ready', () =>
      client.on('session', (accept) =>
        accept().on('exec', (acc) => {
          const s = acc()
          s.write('alice@login\n')
          s.exit(0)
          s.end()
        })
      )
    )
    client.on('error', () => {})
  })
  const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as { port: number }).port)))
  return { server, port, passwordsSeen }
}

const servers: { close(): void }[] = []
after(() => servers.forEach((s) => s.close()))

function makeToolkit() {
  const secrets = new Map<string, string>()
  let locks: string[] = []
  const notes: string[] = []
  const tk = new Toolkit({
    getPassword: async (p) => secrets.get(p) ?? null,
    setPassword: async (p, pw) => void secrets.set(p, pw),
    deletePassword: async (p) => void secrets.delete(p),
    getLocks: async () => locks,
    setLocks: async (l) => void (locks = l),
    settings: async () => ({ pollMinutes: 60 }),
    notify: (t) => void notes.push(t),
    statusBar: () => {},
    changed: () => {},
    sendToTerminal: async () => true,
    agentInfo: async () => ({ state: 'done' as const }),
    log: () => {}
  })
  return { tk, secrets, locks: () => locks, notes }
}

const prof = (name: string, port: number, extra: Record<string, unknown> = {}) => ({ name, host: '127.0.0.1', port, user: 'alice', pbsServers: ['pbs101'], projects: [], sshConfig: false, enabled: false, ...extra })

test('H1: editing a profile to a new server never sends the old password there', async () => {
  const a = await fakeServer('password', 'old-pw')
  const b = await fakeServer('password', 'new-pw')
  servers.push(a.server, b.server)
  const { tk } = makeToolkit()
  await tk.saveProfile(prof('p1', a.port), 'old-pw')
  assert.equal((await tk.test('p1')).ok, true)
  // Edit: same profile name, different port (another server). No password given.
  await tk.saveProfile(prof('p1', b.port))
  const r = await tk.test('p1')
  assert.equal(r.ok, false)
  assert.match(r.message, /no password stored for alice@127\.0\.0\.1:\d+/)
  assert.deepEqual(b.passwordsSeen, [], 'the new server never saw the old password')
  await tk.setPassword('p1', 'new-pw')
  assert.equal((await tk.test('p1')).ok, true)
  assert.deepEqual(b.passwordsSeen, ['new-pw'])
  tk.stop()
})

test('H2: a keyboard-interactive server that re-prompts gets the password once, and locks', async () => {
  const s = await fakeServer('ki-repeat')
  servers.push(s.server)
  const { tk, locks } = makeToolkit()
  await tk.saveProfile(prof('k1', s.port), 'wrong')
  const r = await tk.test('k1')
  assert.equal(r.ok, false)
  assert.deepEqual(s.passwordsSeen, ['wrong'], 'answered once, then hung up')
  assert.match(r.message, /rejected/)
  assert.equal(locks().length, 1)
  tk.stop()
})

test('H2: one-time code, keys only, or a second factor: nothing locks', async () => {
  for (const [mode, expect] of [
    ['ki-otp', /something other than a password/],
    ['pubkey-only', /offered no password login/],
    ['partial', /second factor/]
  ] as const) {
    const s = await fakeServer(mode)
    servers.push(s.server)
    const { tk, locks } = makeToolkit()
    await tk.saveProfile(prof('m1', s.port), 'right')
    const r = await tk.test('m1')
    assert.equal(r.ok, false, mode)
    assert.match(r.message, expect, mode)
    assert.deepEqual(locks(), [], `${mode}: not locked`)
    assert.ok(s.passwordsSeen.length <= 1, `${mode}: at most one password`)
    if (mode !== 'partial') assert.ok(!s.passwordsSeen.includes('right'), `${mode}: password never sent`)
    // And it does not hammer the server: an immediate retry is held back.
    const again = await tk.test('m1')
    assert.match(again.message, /next attempt after|second factor|one-time|no password login/)
    assert.ok(s.passwordsSeen.length <= 1, `${mode}: still at most one`)
    tk.stop()
  }
})

test('H3: two profiles for one account, racing, spend one attempt between them', async () => {
  const s = await fakeServer('slow-reject')
  servers.push(s.server)
  const { tk, locks } = makeToolkit()
  await tk.saveProfile(prof('twin-a', s.port), 'wrong')
  await tk.saveProfile(prof('twin-b', s.port), 'wrong')
  const [r1, r2] = await Promise.all([tk.test('twin-a'), tk.test('twin-b')])
  assert.equal(r1.ok || r2.ok, false)
  assert.equal(s.passwordsSeen.length, 1, 'the second waited and saw the lock')
  assert.equal(locks().length, 1, 'one account lock')
  assert.match((await tk.test('twin-b')).message, /rejected/)
  assert.equal(s.passwordsSeen.length, 1)
  tk.stop()
})

test('H3: saving a profile while its login is in flight does not start a second attempt', async () => {
  const s = await fakeServer('slow-reject')
  servers.push(s.server)
  const { tk } = makeToolkit()
  await tk.saveProfile(prof('edit', s.port), 'wrong')
  const first = tk.test('edit')
  await new Promise((r) => setTimeout(r, 100))
  await tk.saveProfile(prof('edit', s.port, { projects: [{ code: 'P1' }] })) // unrelated edit
  const second = await tk.test('edit')
  await first
  assert.equal(second.ok, false)
  assert.equal(s.passwordsSeen.length, 1)
  tk.stop()
})

test('a server that hangs up before the SSH handshake fails fast and does not lock', async () => {
  const raw: NetServer = createServer((sock) => sock.destroy())
  servers.push(raw)
  const port = await new Promise<number>((r) => raw.listen(0, '127.0.0.1', () => r((raw.address() as { port: number }).port)))
  const { tk, locks } = makeToolkit()
  await tk.saveProfile(prof('hangup', port), 'pw')
  const t0 = Date.now()
  const r = await tk.test('hangup')
  assert.equal(r.ok, false)
  assert.ok(Date.now() - t0 < 10_000, 'no hang')
  assert.deepEqual(locks(), [])
  // The profile is not stuck on a dead promise: after a wake it tries again (and fails again).
  tk.onWake(120_000)
  assert.equal((await tk.test('hangup')).ok, false)
  tk.stop()
})

test('Test retries now instead of waiting out the reconnect backoff', async () => {
  const { tk } = makeToolkit()
  // Nothing listens on this port: the first connect fails and starts a backoff.
  const dead = await new Promise<number>((r) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port
      s.close(() => r(port))
    })
  })
  await tk.saveProfile(prof('down', dead), 'pw')
  const first = await tk.test('down')
  assert.equal(first.ok, false)
  const again = await tk.test('down')
  assert.doesNotMatch(again.message, /next attempt after/, 'a second Test really tries again')
})
