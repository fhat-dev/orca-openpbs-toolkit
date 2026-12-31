// A small cluster for end-to-end specs: a real SSH server running commands in a local shell, the
// fake PBS commands, a Toolkit with a fake Orca, and the real CLI. Each spec file has its own.
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, execFile } from 'node:child_process'
import ssh2 from 'ssh2'

function genKey(): string {
  for (;;) {
    const k = ssh2.utils.generateKeyPairSync('ed25519')
    if (!(ssh2.utils.parseKey(k.private) instanceof Error)) return k.private
  }
}

export async function cluster(name: string) {
  const root = mkdtempSync(join(tmpdir(), `opbs-${name}-`))
  process.env.OPENPBS_TOOLKIT_HOME = join(root, 'home')
  delete process.env.SSH_AUTH_SOCK
  const { Toolkit } = await import('../src/worker/service.ts')
  const scratch = join(root, 'scratch')
  mkdirSync(scratch)
  mkdirSync(join(root, 'pbs-exec'))
  const bin = join(root, 'pbs-exec', 'bin')
  symlinkSync(fileURLToPath(new URL('./fake-pbs', import.meta.url)), bin)
  writeFileSync(join(root, 'pbs.conf'), `PBS_SERVER=pbs101\nPBS_EXEC=${join(root, 'pbs-exec')}\n`)
  const clients = new Set<ssh2.Connection>()
  /** Every command the cluster was asked to run. */
  const commands: string[] = []
  /** Extra environment for the commands (fake PBS switches), and a hook on each one's input. */
  const ctl: { env: Record<string, string>; onInput?: (command: string, bytes: number) => void } = { env: {} }
  const server = new ssh2.Server({ hostKeys: [genKey()] }, (client) => {
    clients.add(client)
    client.on('error', () => {})
    client.on('close', () => clients.delete(client))
    client.on('authentication', (ctx) => (ctx.method === 'password' && ctx.password === 'pw' ? ctx.accept() : ctx.reject(['password'])))
    client.on('ready', () =>
      client.on('session', (accept) =>
        accept().on('exec', (ok, _no, info) => {
          commands.push(info.command)
          const stream = ok()
          const child = spawn('bash', ['-c', info.command], { env: { ...process.env, FAKE_PBS_STATE: join(root, 'pbs'), PBS_CONF_FILE: join(root, 'pbs.conf'), ...ctl.env } })
          child.stdin.on('error', () => {})
          let n = 0
          stream.on('data', (d: Buffer) => ((n += d.length), ctl.onInput?.(info.command, n)))
          stream.pipe(child.stdin)
          stream.on('close', () => child.stdin.destroy())
          child.stdout.pipe(stream, { end: false })
          child.stderr.pipe(stream.stderr, { end: false })
          child.on('close', (code) => (stream.exit(code ?? 1), stream.end()))
        })
      )
    )
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const secrets = new Map<string, string>()
  const tk = new Toolkit({
    getPassword: async (p) => secrets.get(p) ?? null,
    setPassword: async (p, pw) => void secrets.set(p, pw),
    deletePassword: async (p) => void secrets.delete(p),
    getLocks: async () => [],
    setLocks: async () => {},
    settings: async () => ({ pollMinutes: 60, historyMode: 'off' as const }),
    notify: () => {},
    statusBar: () => {},
    changed: () => {},
    sendToChat: async () => ({ status: 'sent' as const }),
    chatStatus: () => ({ ok: true, message: 'test' }),
    orcaOrigin: async () => null,
    log: () => {}
  })
  await tk.start()
  await tk.saveProfile({ name: 'fake', host: '127.0.0.1', port: (server.address() as { port: number }).port, user: userInfo().username, pbsServers: ['pbs101'], projects: [{ code: 'P123' }], defaultProject: 'P123', folders: [{ alias: 'scratch', path: scratch }], defaultFolder: 'scratch', pbsBin: bin, timezone: 'UTC' }, 'pw')
  const cliPath = fileURLToPath(new URL('../src/cli/opbs.ts', import.meta.url))
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ORCA_AGENT_SESSION_ID|ORCA_STRUCTURED_SESSION|ORCA_TERMINAL_ID|OPENPBS_ORCA_TERMINAL|OPBS_.*)$/.test(k)))
  const cli = (args: string[], o: { cwd?: string; env?: Record<string, string> } = {}) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((done) => {
      execFile(process.execPath, [cliPath, ...args], { env: { ...env, ...o.env }, timeout: 60_000, cwd: o.cwd ?? root, maxBuffer: 1 << 26 }, (e, stdout, stderr) => done({ code: e ? ((e.code as unknown as number) ?? 1) : 0, stdout, stderr }))
    })
  return { root, scratch, tk, cli, ctl, commands, dropClients: () => clients.forEach((c) => c.end()), stop: () => (tk.stop(), server.close(), clients.forEach((c) => c.end())) }
}
