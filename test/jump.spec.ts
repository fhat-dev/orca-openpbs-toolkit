// ProxyJump over real SSH: two key-auth jump servers in a chain, then a password-only target,
// all ssh2 servers on 127.0.0.1. The jump hosts forward TCP the way sshd does for ProxyJump.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect } from 'node:net'
import { spawn } from 'node:child_process'
import ssh2 from 'ssh2'

/** ssh2 now and then generates an ed25519 key its own parser rejects; take one that parses. */
function genKey(): { private: string; public: string } {
  for (;;) {
    const k = ssh2.utils.generateKeyPairSync('ed25519')
    if (!(ssh2.utils.parseKey(k.private) instanceof Error) && !(ssh2.utils.parseKey(k.public) instanceof Error)) return k
  }
}

const root = mkdtempSync(join(tmpdir(), 'opbs-jump-'))
process.env.OPENPBS_TOOLKIT_HOME = join(root, 'home')
// A stale agent socket (common after a reboot) must not stop key files from being tried.
process.env.SSH_AUTH_SOCK = join(root, 'no-such-agent.sock')
const { Toolkit } = await import('../src/worker/service.ts')

const listen = (s: ssh2.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as { port: number }).port)))
const hostKey = () => genKey().private

// A key pair the "user" has, and one nobody trusts.
const userKey = genKey()
const keyFile = join(root, 'id_ed25519')
writeFileSync(keyFile, userKey.private, { mode: 0o600 })
const wrongKeyFile = join(root, 'id_wrong')
writeFileSync(wrongKeyFile, genKey().private, { mode: 0o600 })
const allowed = ssh2.utils.parseKey(userKey.public) as ssh2.ParsedKey

const log: string[] = []
const passwordAttempts = { n: 0 }

function jumpServer(name: string): ssh2.Server {
  return new ssh2.Server({ hostKeys: [hostKey()] }, (client) => {
    client.on('authentication', (ctx) => {
      if (ctx.method !== 'publickey') return ctx.reject(['publickey'])
      const ok = ctx.key.algo === allowed.type && ctx.key.data.equals(allowed.getPublicSSH())
      if (!ok) return ctx.reject(['publickey'])
      if (!ctx.signature) return ctx.accept() // a "would you accept this key?" query
      return allowed.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) ? ctx.accept() : ctx.reject(['publickey'])
    })
    client.on('ready', () => {
      client.on('tcpip', (accept, _reject, info) => {
        log.push(`${name} forwards to ${info.destIP}:${info.destPort}`)
        const ch = accept()
        const sock = connect(info.destPort, info.destIP)
        ch.pipe(sock).pipe(ch)
        // Test infrastructure: a reset on either side must not crash the test process.
        sock.on('error', () => ch.close())
        ch.on('error', () => sock.destroy())
      })
    })
    client.on('error', () => {})
  })
}

const target = new ssh2.Server({ hostKeys: [hostKey()] }, (client) => {
  client.on('authentication', (ctx) => {
    if (ctx.method === 'none') return ctx.reject(['password'])
    passwordAttempts.n++
    return ctx.method === 'password' && ctx.password === 'pw' ? ctx.accept() : ctx.reject(['password'])
  })
  client.on('ready', () =>
    client.on('session', (accept) =>
      accept().on('exec', (acc, _r, info) => {
        const stream = acc()
        const child = spawn('bash', ['-c', info.command])
        stream.pipe(child.stdin)
        child.stdout.pipe(stream, { end: false })
        child.stderr.pipe(stream.stderr, { end: false })
        child.on('close', (code) => (stream.exit(code ?? 1), stream.end()))
      })
    )
  )
  client.on('error', () => {})
})

const j1 = jumpServer('jump1')
const j2 = jumpServer('jump2')
const [p1, p2, pt] = [await listen(j1), await listen(j2), await listen(target)]

const secrets = new Map<string, string>()
let locks: string[] = []
const tk = new Toolkit({
  getPassword: async (p) => secrets.get(p) ?? null,
  setPassword: async (p, pw) => void secrets.set(p, pw),
  deletePassword: async () => {},
  getLocks: async () => locks,
  setLocks: async (l) => void (locks = l),
  settings: async () => ({ pollMinutes: 60 }),
  notify: () => {},
  statusBar: () => {},
  changed: () => {},
  sendToTerminal: async () => true,
  agentInfo: async () => ({ state: 'done' as const }),
  log: () => {}
})
await tk.start()
after(() => {
  tk.stop()
  for (const s of [j1, j2, target]) s.close()
})

const profile = (keyPath: string) => ({
  name: 'jumpy',
  host: '127.0.0.1',
  port: pt,
  user: 'hpcuser',
  pbsServers: ['pbs101'],
  projects: [],
  sshConfig: false,
  jumps: [
    { host: '127.0.0.1', port: p1, user: 'alice', keyPath },
    { host: '127.0.0.1', port: p2, user: 'alice', keyPath }
  ]
})

test('two-hop ProxyJump chain with key auth reaches a password-only target', async () => {
  await tk.saveProfile(profile(keyFile), 'pw')
  const r = await tk.test('jumpy')
  assert.equal(r.ok, true, r.message)
  assert.deepEqual(log, [`jump1 forwards to 127.0.0.1:${p2}`, `jump2 forwards to 127.0.0.1:${pt}`])
  assert.equal(passwordAttempts.n, 1, 'password only offered to the target, once')
  const conn = tk.pool.peek('jumpy')!
  assert.match(conn.status.message ?? '', /via alice@127\.0\.0\.1.*→ alice@127\.0\.0\.1.*→ 127\.0\.0\.1/)
})

test('waking from sleep drops the chain and rebuilds it on the next command', async () => {
  log.length = 0
  tk.onWake(10 * 60_000)
  assert.equal(tk.pool.peek('jumpy')!.status.state, 'idle')
  const r = await tk.test('jumpy')
  assert.equal(r.ok, true, r.message)
  assert.equal(log.length, 2, 'both hops reconnected')
})

test('a jump host refusing the key is a jump error, never a password lockout', async () => {
  const before = passwordAttempts.n
  await tk.saveProfile(profile(wrongKeyFile))
  const r = await tk.test('jumpy')
  assert.equal(r.ok, false)
  assert.match(r.message, /jump host .*no key was accepted.*tried:.*id_wrong/)
  assert.equal(passwordAttempts.n, before, 'the cluster password was never sent')
  assert.deepEqual(locks, [], 'profile not locked')
})
