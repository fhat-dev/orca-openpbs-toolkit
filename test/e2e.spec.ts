// End to end without a cluster: a real SSH server (ssh2's server side) that runs commands in a
// local shell, fake PBS commands that really run the submitted job, the real Toolkit (worker
// service) with a fake Orca host, and the real `opbs` CLI talking to it over the broker.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, mkdirSync, realpathSync, symlinkSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import ssh2 from 'ssh2'

/** ssh2 now and then generates an ed25519 key its own parser rejects; take one that parses. */
function genKey(): { private: string; public: string } {
  for (;;) {
    const k = ssh2.utils.generateKeyPairSync('ed25519')
    if (!(ssh2.utils.parseKey(k.private) instanceof Error) && !(ssh2.utils.parseKey(k.public) instanceof Error)) return k
  }
}

const root = mkdtempSync(join(tmpdir(), 'opbs-e2e-'))
process.env.OPENPBS_TOOLKIT_HOME = join(root, 'home')
const scratch = join(root, 'scratch')
const cliPath = fileURLToPath(new URL('../src/cli/opbs.ts', import.meta.url))
const { Toolkit } = await import('../src/worker/service.ts')
const { loadWatches, saveWatches } = await import('../src/core/events.ts')
const { loadProfiles, saveProfiles } = await import('../src/core/profiles.ts')
const { resolveOrigin } = await import('../src/core/origins.ts')
// Hermetic key tests: no agent of the person running them.
delete process.env.SSH_AUTH_SOCK

// The fake cluster's /etc/pbs.conf: PBS_EXEC/bin is the fake PBS commands, as on a real install.
mkdirSync(join(root, 'pbs-exec'))
// Through a link, since a profile's PBS folder may hold no spaces and this checkout's path may.
const fakeBin = join(root, 'pbs-exec', 'bin')
symlinkSync(fileURLToPath(new URL('./fake-pbs', import.meta.url)), fakeBin)
const pbsConf = join(root, 'pbs.conf')
writeFileSync(pbsConf, `PBS_SERVER=pbs101\nPBS_EXEC=${join(root, 'pbs-exec')}\nPBS_HOME=/var/spool/pbs\n`)

// ---------------------------------------------------------------- SSH server
let authAttempts = 0
let keyAttempts = 0
const PASSWORD = 'correct horse'
const hostKey = genKey().private
const userKey = genKey()
const allowedKey = ssh2.utils.parseKey(userKey.public) as ssh2.ParsedKey
const server = new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
  client.on('authentication', (ctx) => {
    if (ctx.method === 'none') return ctx.reject(['password', 'publickey'])
    if (ctx.method === 'publickey') {
      keyAttempts++
      const ok = ctx.key.algo === allowedKey.type && ctx.key.data.equals(allowedKey.getPublicSSH())
      if (!ok) return ctx.reject(['password', 'publickey'])
      // Without a signature the client is only asking whether this key would do.
      if (ctx.signature && allowedKey.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) !== true) return ctx.reject(['password', 'publickey'])
      return ctx.accept()
    }
    authAttempts++
    if (ctx.method === 'password' && ctx.password === PASSWORD) return ctx.accept()
    ctx.reject(['password', 'publickey'])
  })
  client.on('ready', () => {
    client.on('session', (accept) => {
      const session = accept()
      session.on('exec', (acceptExec, _reject, info) => {
        const stream = acceptExec()
        const child = spawn('bash', ['-c', info.command], { env: { ...process.env, FAKE_PBS_STATE: join(root, 'pbs'), PBS_CONF_FILE: pbsConf } })
        stream.pipe(child.stdin)
        child.stdout.pipe(stream, { end: false })
        child.stderr.pipe(stream.stderr, { end: false })
        child.on('close', (code) => {
          stream.exit(code ?? 1)
          stream.end()
        })
      })
    })
  })
})
await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
const port = (server.address() as { port: number }).port

// ---------------------------------------------------------------- fake Orca host
const secrets = new Map<string, string>()
const chats: { sessionId: string; text: string }[] = []
/** Holds every Orca-project lookup until it resolves (to rename a profile mid-submit). */
let originGate: Promise<void> = Promise.resolve()
/** Holds every secret deletion (to act while a rename is still finishing). */
let passwordGate: Promise<void> = Promise.resolve()
/** Holds every secret write (to act while a rename copies the password). */
let copyGate: Promise<void> = Promise.resolve()
/** The cancel signal of the latest Orca-project lookup. */
let lastOriginSignal: AbortSignal | undefined
const notifications: string[] = []
let locks: string[] = []
const tk = new Toolkit({
  getPassword: async (p) => secrets.get(p) ?? null,
  setPassword: async (p, pw) => (await copyGate, void secrets.set(p, pw)),
  deletePassword: async (p) => (await passwordGate, void secrets.delete(p)),
  getLocks: async () => locks,
  setLocks: async (l) => void (locks = l),
  settings: async () => ({ pollMinutes: 60, historyMode: 'summary' as const }),
  notify: (title) => void notifications.push(title),
  statusBar: () => {},
  changed: () => {},
  sendToChat: async (sessionId, text) => (chats.push({ sessionId, text }), { status: 'sent' as const }),
  chatStatus: () => ({ ok: true, message: 'test' }),
  // Two Orca workspaces: the CLI runs in `root` (project md-sim) unless an agent names another.
  orcaOrigin: async (caller, signal) =>
    ((lastOriginSignal = signal),
    await originGate,
    resolveOrigin(caller, {
      workspaces: async () => [
        { id: 'ws-1', name: 'main', project: 'md-sim', projectId: 'proj-1', path: root, branch: 'main', hostId: 'local' },
        { id: 'ws-2', name: 'plots', project: 'analysis', projectId: 'proj-2', path: join(root, 'nowhere'), branch: null, hostId: 'local' }
      ]
    })),
  log: () => {}
})
await tk.start()
after(() => {
  tk.stop()
  server.close()
})

// The CLI reads who is calling from Orca's variables; the test's own (an Orca chat or terminal
// running the tests) must not leak in.
const hostEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ORCA_AGENT_SESSION_ID|ORCA_STRUCTURED_SESSION|ORCA_TERMINAL_ID|OPENPBS_ORCA_TERMINAL)$/.test(k)))
const cli = (args: string[], env: Record<string, string> = {}, cwd?: string) =>
  promisify(execFile)(process.execPath, [cliPath, ...args], { env: { ...hostEnv, ...env }, timeout: 60_000, cwd: cwd ?? root }).then(
    (r) => ({ code: 0, ...r }),
    (e) => ({ code: e.code as number, stdout: e.stdout as string, stderr: e.stderr as string })
  )

const profile = { name: 'fake', host: '127.0.0.1', port, user: userInfo().username, pbsServers: ['pbs101'], projects: [{ code: 'P123' }], scratch, pbsBin: fakeBin, timezone: 'UTC' }

test('a wrong password is tried once, then nothing retries until it is set again', async () => {
  await tk.saveProfile(profile, 'wrong')
  const first = await tk.test('fake')
  assert.equal(first.ok, false)
  assert.equal(authAttempts, 1, 'exactly one attempt for one connect')
  const second = await tk.test('fake')
  assert.equal(second.ok, false)
  assert.match(second.message, /rejected|Re-enter/i)
  assert.equal(authAttempts, 1, 'locked: no second attempt')
  assert.deepEqual(locks, [`${userInfo().username}@127.0.0.1:${port}`], 'the account is locked, not just the profile')
  assert.ok(notifications.some((n) => /password rejected/i.test(n)))
  await tk.setPassword('fake', PASSWORD)
  assert.deepEqual(locks, [])
  const ok = await tk.test('fake')
  assert.equal(ok.ok, true, ok.message)
})

test('CLI: profile list and doctor go through the broker', async () => {
  const r = await cli(['profile', 'list', '--json'])
  assert.equal(r.code, 0, r.stderr)
  const doc = JSON.parse(r.stdout)
  assert.equal(doc.profiles[0].name, 'fake')
  assert.equal(doc.profiles[0].hasPassword, true)
  assert.ok(!JSON.stringify(doc).includes(PASSWORD), 'password never leaves the worker')
  const d = await cli(['doctor'])
  assert.match(d.stdout, /✓ fake: connected as/)
})

test('submit -> live log -> watch event posted to the chat agent -> wait', async () => {
  const local = join(root, 'train.pbs')
  writeFileSync(local, '#!/bin/bash\n#PBS -N train\n#PBS -l walltime=00:10:00\nfor i in 1 2 3; do echo "step $i"; sleep 0.4; done\necho "boom" >&2\nexit 0\n')
  // An agent in Orca's chat view (no `orca agent show` here: the CLI's chat hint decides).
  const sub = await cli(['submit', local, '--json'], { ORCA_AGENT_SESSION_ID: 'chat-1', ORCA_STRUCTURED_SESSION: '1' })
  assert.equal(sub.code, 0, sub.stderr)
  const r = JSON.parse(sub.stdout)
  assert.equal(r.ok, true, r.stderr)
  assert.equal(r.jobId, '1000.pbs101')
  assert.equal(r.project, 'P123', 'default charge code applied')
  assert.equal(r.tee.injected, true)
  assert.equal(r.watch.route, 'chat')
  assert.match(r.watch.delivery, /posted to this chat/)
  assert.equal(r.orca?.project, 'md-sim', 'found from the working directory')

  // Poll as the worker would until the fake job ends.
  for (let i = 0; i < 40; i++) {
    const s = await tk.refresh('fake', { cluster: i === 0 })
    if (s.jobs.find((j) => j.id === '1000.pbs101')?.state === 'F') break
    await new Promise((res) => setTimeout(res, 300))
  }
  await tk.flushPushes()

  const live = join(scratch, '.opbs/live/1000.pbs101.log')
  assert.ok(existsSync(live), 'live log written by the tee preamble')
  assert.match(readFileSync(live, 'utf8'), /step 3[\s\S]*boom|boom[\s\S]*step 3/)

  const log = await cli(['log', '1000.pbs101'])
  assert.equal(log.code, 0, log.stderr)
  assert.match(log.stdout, /step 1/)
  assert.match(log.stderr, /live log/)

  const events = chats.filter((t) => t.sessionId === 'chat-1').map((t) => t.text)
  assert.ok(events.some((t) => /finished: exit 0/.test(t)), `posted: ${JSON.stringify(chats)}`)
  assert.ok(notifications.some((n) => /done/.test(n)))

  const w = await cli(['wait', '1000', '--timeout', '20s'])
  assert.equal(w.code, 0, w.stderr)
  assert.match(w.stdout, /exit 0 \(success\)/)

  const st = await cli(['status', '--json'])
  assert.equal(JSON.parse(st.stdout).jobs[0].id, '1000.pbs101')
  assert.equal(JSON.parse(st.stdout).jobs[0].orca?.projectId, 'proj-1', 'the snapshot carries the Orca project')
  const q = await cli(['queues'])
  assert.equal(q.code, 0, q.stderr)
  assert.match(q.stdout, /gdev .*2:00:00/)
  assert.match(q.stdout, /GPU free/)
})

test('a terminal agent is told to use opbs wait; nothing is posted or typed for it', async () => {
  const local = join(root, 'term.pbs')
  writeFileSync(local, '#!/bin/bash\n#PBS -N term\necho hi\n')
  const before = chats.length
  const r = JSON.parse((await cli(['submit', local, '--json'], { OPENPBS_ORCA_TERMINAL: 'term-1', ORCA_AGENT_SESSION_ID: 'term-session' })).stdout)
  assert.equal(r.ok, true)
  assert.equal(r.watch.route, 'terminal')
  assert.match(r.watch.delivery, new RegExp(`nothing is typed into terminals, so run \\\`opbs wait ${r.jobId.replace(/[.[\]]/g, '\\$&')}\\\``))
  for (let i = 0; i < 40; i++) {
    const s = await tk.refresh('fake')
    if (s.jobs.find((j) => j.id === r.jobId)?.state === 'F') break
    await new Promise((res) => setTimeout(res, 300))
  }
  await tk.flushPushes()
  assert.deepEqual(chats.slice(before).filter((c) => c.sessionId === 'term-session'), [])
})

test('a failing job exits wait with 1, and qsub errors are reported', async () => {
  const local = join(root, 'fail.pbs')
  writeFileSync(local, '#!/bin/bash\n#PBS -N fail\necho dying\nexit 7\n')
  // The workspace Orca launched the agent in wins over the working directory.
  const sub = JSON.parse((await cli(['submit', local, '--json', '--no-push'], { OPENPBS_ORCA_WORKSPACE: 'ws-2' })).stdout)
  assert.equal(sub.ok, true)
  assert.equal(sub.orca?.project, 'analysis')
  for (let i = 0; i < 40; i++) {
    const s = await tk.refresh('fake')
    if (s.jobs.find((j) => j.id === sub.jobId)?.state === 'F') break
    await new Promise((res) => setTimeout(res, 300))
  }
  const w = await cli(['wait', sub.jobId, '--timeout', '10s'])
  assert.equal(w.code, 1)
  assert.match(w.stdout, /exit 7/)

  const noProject = await cli(['submit', local, '--project', '', '--json'])
  assert.notEqual(noProject.code, 0)
})

test('laptop closed past PBS history: the exit status is recovered from the live log', async () => {
  const local = join(root, 'overnight.pbs')
  writeFileSync(local, '#!/bin/bash\n#PBS -N overnight\necho working\nexit 3\n')
  const sub = JSON.parse((await cli(['submit', local, '--json'], { ORCA_AGENT_SESSION_ID: 'chat-2', ORCA_STRUCTURED_SESSION: '1' })).stdout)
  assert.equal(sub.ok, true)
  const seq = sub.jobId.split('.')[0]
  const stateFile = join(root, 'pbs', `${seq}.json`)
  // The worker is "asleep": no polls while the job runs and finishes.
  for (let i = 0; i < 40 && JSON.parse(readFileSync(stateFile, 'utf8')).state !== 'F'; i++) await new Promise((r) => setTimeout(r, 250))
  // Then PBS forgets it (history window passed) and the watch is old.
  rmSync(stateFile)
  const wf = loadWatches()
  wf.watches.find((w) => w.jobId === sub.jobId)!.createdAt = Date.now() - 13 * 3600_000
  saveWatches(wf)
  tk.onWake(13 * 3600_000)
  for (let i = 0; i < 3; i++) await tk.refresh('fake')
  await tk.flushPushes()
  const msg = chats.find((t) => t.sessionId === 'chat-2')?.text ?? ''
  assert.match(msg, /finished at .*exit 3 .*read from its live log because PBS no longer has the record/, msg || JSON.stringify(chats))
})

test('wait: an outcome recorded before the wait started is reported, even with the plugin stopped', async () => {
  // A copy of the toolkit's home with no running worker (no broker), as after Orca quit.
  const home = join(root, 'offline-home')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'profiles.json'), readFileSync(join(process.env.OPENPBS_TOOLKIT_HOME!, 'profiles.json')))
  const now = Date.now()
  writeFileSync(join(home, 'watches.json'), JSON.stringify({ watches: [{ jobId: '4242.pbs101', profile: 'fake', createdAt: now - 3 * 3600_000, done: true }] }))
  writeFileSync(join(home, 'events.jsonl'), JSON.stringify({ id: 'e1', at: now - 2 * 3600_000, kind: 'finished', jobId: '4242.pbs101', profile: 'fake', state: 'F', exitStatus: 0, text: '[opbs] 4242.pbs101 on fake finished: exit 0 (success)' }) + '\n')
  const ok = await cli(['wait', '4242', '--profile', 'fake', '--timeout', '5s'], { OPENPBS_TOOLKIT_HOME: home })
  assert.equal(ok.code, 0, ok.stderr)
  assert.match(ok.stdout, /finished: exit 0/)
  // Nothing recorded and no worker: a setup problem (5), not a job failure.
  const none = await cli(['wait', '4343', '--profile', 'fake', '--timeout', '5s'], { OPENPBS_TOOLKIT_HOME: home })
  assert.equal(none.code, 5, none.stderr)
})

test('wait: a job gone with no outcome exits 3 and its --json document is complete', async () => {
  const home = join(root, 'vanished-home')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'profiles.json'), readFileSync(join(process.env.OPENPBS_TOOLKIT_HOME!, 'profiles.json')))
  writeFileSync(join(home, 'events.jsonl'), JSON.stringify({ id: 'v1', at: Date.now() - 3600_000, profile: 'fake', state: '?', kind: 'vanished', jobId: '7777.pbs101', text: '[opbs] 7777 vanished ' + 'x'.repeat(200_000) }) + '\n')
  const gone = await cli(['wait', '7777', '--profile', 'fake', '--json', '--timeout', '5s'], { OPENPBS_TOOLKIT_HOME: home })
  assert.equal(gone.code, 3)
  assert.equal(JSON.parse(gone.stdout).kind, 'vanished', 'the whole JSON document was written')
})

test('wait: ensuring a watch keeps an existing one exactly as it is', async () => {
  const handlers = (tk as unknown as { brokerHandlers(): Record<string, (b: Record<string, unknown>) => Promise<Record<string, unknown>>> }).brokerHandlers()
  await handlers.watch!({ profile: 'fake', jobId: '8888.pbs101', sessionId: 'chat-9', chat: true })
  const w = await handlers['watch.ensure']!({ profile: 'fake', jobId: '8888.pbs101', note: 'opbs wait' })
  assert.equal(w.created, false)
  assert.equal(w.route, 'chat')
  assert.equal(w.sessionId, 'chat-9')
  assert.equal(w.push, undefined, 'its delivery setting is untouched')
  const fresh = await handlers['watch.ensure']!({ profile: 'fake', jobId: '8889.pbs101' })
  assert.equal(fresh.created, true)
  assert.equal(fresh.push, false, 'a watch made for a wait sends no chat messages')
})

test('concurrent submits of the same script get separate uploads; qsub path is quoted', async () => {
  const local = join(root, 'same.pbs')
  writeFileSync(local, '#!/bin/bash\n#PBS -N same\necho same\n')
  const [a, b] = await Promise.all([cli(['submit', local, '--json', '--no-watch']), cli(['submit', local, '--json', '--no-watch'])])
  const ra = JSON.parse(a.stdout)
  const rb = JSON.parse(b.stdout)
  assert.equal(ra.orca?.project, 'md-sim', '--no-watch still records the Orca project')
  assert.equal(ra.ok && rb.ok, true, JSON.stringify({ a: [ra.ok, ra.stderr, ra.stdout], b: [rb.ok, rb.stderr, rb.stdout] }))
  assert.notEqual(ra.remoteScript, rb.remoteScript)
  assert.notEqual(ra.jobId, rb.jobId)
  assert.ok(ra.command.includes(`'${fakeBin}/qsub'`), ra.command)
})

test('opbs log -f streams a running job and drains to its last line after it ends', async () => {
  const local = join(root, 'stream.pbs')
  writeFileSync(local, '#!/bin/bash\n#PBS -N stream\nfor i in 1 2 3 4; do echo "tick $i é"; sleep 0.5; done\necho "last line"\n')
  const sub = JSON.parse((await cli(['submit', local, '--json', '--no-push'])).stdout)
  assert.equal(sub.ok, true)
  const follow = cli(['log', sub.jobId, '-f', '--interval', '1s'])
  for (let i = 0; i < 60; i++) {
    const s = await tk.refresh('fake')
    if (s.jobs.find((j) => j.id === sub.jobId)?.state === 'F') break
    await new Promise((res) => setTimeout(res, 300))
  }
  const r = await follow
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /tick 1 é[\s\S]*tick 4 é[\s\S]*last line/)
  assert.ok(!r.stdout.includes('\ufffd'), 'no broken UTF-8')
  assert.match(r.stderr, /stopped following/)
})

test('a log read names a PBS job, never a path: nothing is run for one', async () => {
  const before = authAttempts
  for (const bad of ['../../etc/passwd', '123/../../x', '123.pbs101/../../x', '..', 'a b', '']) {
    await assert.rejects(tk.tailLog('fake', bad, 10), /not a PBS job id/, bad)
  }
  assert.equal(authAttempts, before)
  const r = await cli(['log', '../secret'])
  assert.notEqual(r.code, 0)
  assert.match(r.stderr + r.stdout, /not a PBS job id/)
})

test('key login: nothing stored, no password sent, and the PBS setup is discovered', async () => {
  const keyFile = join(root, 'id_test')
  writeFileSync(keyFile, userKey.private, { mode: 0o600 })
  await tk.saveProfile({ name: 'bykey', host: '127.0.0.1', port, user: userInfo().username, auth: 'key', keyPath: keyFile, sshConfig: false, scratch, enabled: false })
  const passwords = authAttempts
  const t = await tk.test('bykey')
  assert.equal(t.ok, true, t.message)
  assert.match(t.message, /connected as .*PBS servers pbs101, pbs102/, 'the routing queue ai@pbs102 names the peer server')
  assert.equal(authAttempts, passwords, 'no password was sent')
  assert.equal(secrets.has('bykey'), false, 'nothing secret stored for a key profile')
  const d = loadProfiles().profiles.find((p) => p.name === 'bykey')!.discovered!
  assert.deepEqual(d.pbsServers, ['pbs101', 'pbs102'])
  assert.equal(d.defaultPbsServer, 'pbs101')
  assert.equal(d.pbsBin, join(root, 'pbs-exec', 'bin'), 'found through /etc/pbs.conf')
  assert.ok(d.timezone, 'a time zone was found')

  // The discovered servers are what a poll asks.
  const snap = await tk.refresh('bykey')
  assert.ok(snap.jobs.some((j) => j.id === '1000.pbs101'), snap.errors.join('; '))

  const wrong = join(root, 'id_wrong')
  writeFileSync(wrong, genKey().private, { mode: 0o600 })
  await tk.saveProfile({ name: 'badkey', host: '127.0.0.1', port, user: userInfo().username, auth: 'key', keyPath: wrong, sshConfig: false, enabled: false })
  const keysBefore = keyAttempts
  const bad = await tk.test('badkey')
  assert.equal(bad.ok, false)
  assert.match(bad.message, /no key was accepted .*tried: .*id_wrong/)
  assert.ok(keyAttempts > keysBefore)
  assert.equal(authAttempts, passwords, 'a rejected key never falls back to a password')
  assert.deepEqual(locks, [], 'a rejected key locks nothing')

  await tk.saveProfile({ name: 'nokey', host: '127.0.0.1', port, user: userInfo().username, auth: 'key', keyPath: join(root, 'missing'), sshConfig: false, enabled: false })
  assert.match((await tk.test('nokey')).message, /key file .*missing not found/)
})

test('renaming a profile moves its password, snapshot, watches and default with it', async () => {
  const { readLatest } = await import('../src/core/store.ts')
  const { addWatch } = await import('../src/core/events.ts')
  await tk.refresh('fake')
  addWatch({ jobId: '1000.pbs101', profile: 'fake' })
  assert.equal(loadProfiles().defaultProfile, 'fake')
  await assert.rejects(tk.renameProfile('fake', 'bykey'), /already exists/)
  await assert.rejects(tk.renameProfile('fake', 'Bad Name'), /lowercase/)
  await tk.renameProfile('fake', 'main')
  const f = loadProfiles()
  assert.deepEqual(f.profiles.map((p) => p.name).sort(), ['badkey', 'bykey', 'main', 'nokey'])
  assert.equal(f.defaultProfile, 'main')
  assert.equal(secrets.has('fake'), false)
  assert.ok(secrets.has('main'), 'password moved')
  assert.equal(readLatest('main')?.profile, 'main', 'snapshot moved')
  assert.equal(readLatest('fake'), null)
  assert.ok(loadWatches().watches.some((w) => w.profile === 'main' && w.jobId === '1000.pbs101'), 'watch moved')
  const t = await tk.test('main')
  assert.equal(t.ok, true, t.message)
  const r = await cli(['profile', 'rename', 'main', 'fake'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(loadProfiles().defaultProfile, 'fake')
})

test('a job carries its Orca project: a computer with no record of it (the laptop) files it the same', async () => {
  const { forgetOrigins } = await import('../src/core/origins.ts')
  originGate = Promise.resolve()
  await tk.saveProfile({ ...profile, name: 'tagged' }, PASSWORD)
  const r = await tk.submit({ profile: 'tagged', script: '#!/bin/bash\n#PBS -N tagged\necho hi\n', watch: false, caller: { workspaceId: 'ws-2' } })
  assert.equal(r.ok, true, r.stderr)
  assert.match(r.command, /'-v' 'OPBS_ORCA=[A-Za-z0-9_-]+'/)
  forgetOrigins('tagged') // as on another computer: no record of this submit
  const snap = await tk.refresh('tagged')
  const j = snap.jobs.find((x) => x.id === r.jobId)!
  assert.equal(j.orca?.project, 'analysis', 'from the job itself')
  // A script that sets its own -v gets no tag (a command-line -v would replace it).
  const own = await tk.submit({ profile: 'tagged', script: '#!/bin/bash\n#PBS -N own\n#PBS -v FOO=1\necho hi\n', watch: false, caller: { workspaceId: 'ws-2' } })
  assert.equal(own.ok, true, own.stderr)
  assert.doesNotMatch(own.command, /OPBS_ORCA/)
  await tk.deleteProfile('tagged')
})

test('a rename while a submit waits for its Orca project stops it before qsub (its connection is retired)', async () => {
  const { readdirSync, existsSync } = await import('node:fs')
  await tk.saveProfile({ ...profile, name: 'slow' }, PASSWORD)
  const scripts = join(root, 'scratch', '.opbs', 'scripts')
  const before = existsSync(scripts) ? readdirSync(scripts).length : 0
  let release!: () => void
  originGate = new Promise((r) => (release = r))
  const pending = tk.submit({ profile: 'slow', script: '#!/bin/bash\n#PBS -N slow\necho hi\n', watch: false, caller: { workspaceId: 'ws-2' } })
  // Uploaded, now waiting for the lookup: rename (which retires the old connection).
  for (let i = 0; i < 100 && (!existsSync(scripts) || readdirSync(scripts).length === before); i++) await new Promise((r) => setTimeout(r, 30))
  const jobsBefore = readdirSync(join(root, 'pbs')).length
  await tk.renameProfile('slow', 'slow2')
  release()
  await assert.rejects(pending, /was renamed to slow2 while submitting; nothing was submitted/)
  originGate = Promise.resolve()
  assert.equal(readdirSync(join(root, 'pbs')).length, jobsBefore, 'no job was made')
  await tk.deleteProfile('slow2')
})

test('an edit of the profile while a submit waits for its Orca project stops it before qsub', async () => {
  const { readdirSync, existsSync } = await import('node:fs')
  await tk.saveProfile({ ...profile, name: 'edited' }, PASSWORD)
  const scripts = join(root, 'scratch', '.opbs', 'scripts')
  const before = existsSync(scripts) ? readdirSync(scripts).length : 0
  const jobsBefore = readdirSync(join(root, 'pbs')).length
  let release!: () => void
  originGate = new Promise((r) => (release = r))
  const pending = tk.submit({ profile: 'edited', script: '#!/bin/bash\n#PBS -N edited\necho hi\n', watch: false, caller: { workspaceId: 'ws-2' } })
  for (let i = 0; i < 100 && (!existsSync(scripts) || readdirSync(scripts).length === before); i++) await new Promise((r) => setTimeout(r, 30))
  await tk.saveProfile({ name: 'edited', pbsBin: '/elsewhere/pbs/bin' })
  release()
  await assert.rejects(pending, /was changed \(login, host, port, route or PBS path\) while submitting; nothing was submitted/)
  originGate = Promise.resolve()
  assert.equal(readdirSync(join(root, 'pbs')).length, jobsBefore, 'no job was made')
  await tk.deleteProfile('edited')
})

test('a connection that drops while a submit waits for its Orca project is not replaced for qsub', async () => {
  const { readdirSync, existsSync } = await import('node:fs')
  await tk.saveProfile({ ...profile, name: 'dropped' }, PASSWORD)
  const scripts = join(root, 'scratch', '.opbs', 'scripts')
  const before = existsSync(scripts) ? readdirSync(scripts).length : 0
  const jobsBefore = readdirSync(join(root, 'pbs')).length
  let release!: () => void
  originGate = new Promise((r) => (release = r))
  const pending = tk.submit({ profile: 'dropped', script: '#!/bin/bash\n#PBS -N dropped\necho hi\n', watch: false, caller: { workspaceId: 'ws-2' } })
  for (let i = 0; i < 100 && (!existsSync(scripts) || readdirSync(scripts).length === before); i++) await new Promise((r) => setTimeout(r, 30))
  tk.pool.peek('dropped')!.close() // the transport that wrote the script is gone
  release()
  await assert.rejects(pending, /connection to .* dropped while submitting; nothing was submitted/)
  originGate = Promise.resolve()
  assert.equal(readdirSync(join(root, 'pbs')).length, jobsBefore, 'no job was made')
  // The next submit simply logs in again.
  const r = await tk.submit({ profile: 'dropped', script: '#!/bin/bash\n#PBS -N dropped\necho hi\n', watch: false })
  assert.ok(r.ok, 'a fresh submit works')
  await tk.deleteProfile('dropped')
})

test('a rename during a submit moves its Orca project with it; a new profile taking the old name keeps its own', async () => {
  const { originsFor } = await import('../src/core/origins.ts')
  await tk.saveProfile({ ...profile, name: 'ren' }, PASSWORD)
  const script = '#!/bin/bash\n#PBS -N ren\necho hi\n'
  let release!: () => void
  originGate = new Promise((r) => (release = r))
  const { readdirSync } = await import('node:fs')
  const jobsBefore = readdirSync(join(root, 'pbs')).length
  // qsub stays running after it has made the job, so the rename lands mid-qsub: the connection
  // must not be closed under it.
  process.env.FAKE_QSUB_LINGER_MS = '400'
  let first
  try {
    const pending = tk.submit({ profile: 'ren', script, watch: false, caller: { workspaceId: 'ws-2' } })
    // The Orca project is looked up before qsub (it rides along in the job): let it answer.
    release()
    // Rename once qsub has made the job, while qsub and the submit are still running.
    for (let i = 0; i < 100 && readdirSync(join(root, 'pbs')).length === jobsBefore; i++) await new Promise((r) => setTimeout(r, 50))
    assert.notEqual(readdirSync(join(root, 'pbs')).length, jobsBefore, 'qsub ran')
    await tk.renameProfile('ren', 'ren2')
    first = await pending
  } finally {
    delete process.env.FAKE_QSUB_LINGER_MS
  }
  assert.equal(first.ok, true, first.stderr)
  assert.equal(originsFor('ren2')[first.jobId!]?.project, 'analysis', 'recorded under the new name')
  assert.equal(originsFor('ren')[first.jobId!], undefined)
  originGate = Promise.resolve()
  await tk.saveProfile({ ...profile, name: 'ren' }, PASSWORD)
  const second = await tk.submit({ profile: 'ren', script, watch: false, caller: { workspaceId: 'ws-1' } })
  assert.equal(second.ok, true, second.stderr)
  assert.equal(originsFor('ren')[second.jobId!]?.project, 'md-sim', 'the new profile records under its own name')
  // A rename commits the list and everything keyed by the name at once; the old name stays
  // reserved until its stored password is deleted, and then a new profile under it starts clean.
  let releaseSecret!: () => void
  passwordGate = new Promise((r) => (releaseSecret = r))
  const renaming = tk.renameProfile('ren', 'ren3')
  for (let i = 0; i < 100 && !loadProfiles().profiles.some((x) => x.name === 'ren3'); i++) await new Promise((r) => setTimeout(r, 20))
  // Committed together: the list, and the origins with it.
  assert.ok(loadProfiles().profiles.some((x) => x.name === 'ren3') && !loadProfiles().profiles.some((x) => x.name === 'ren'))
  assert.equal(originsFor('ren3')[second.jobId!]?.project, 'md-sim')
  // The old name's secret is still being deleted: the name is not free yet.
  await assert.rejects(tk.saveProfile({ ...profile, name: 'ren', host: 'localhost' }, PASSWORD), /being renamed/)
  releaseSecret()
  passwordGate = Promise.resolve()
  await renaming
  assert.equal(originsFor('ren3')[second.jobId!]?.project, 'md-sim', "the renamed profile's origins moved with it")
  await tk.saveProfile({ ...profile, name: 'ren', host: 'localhost' }, PASSWORD)
  const third = await tk.submit({ profile: 'ren', script, watch: false, caller: { workspaceId: 'ws-2' } })
  assert.equal(third.ok, true, third.stderr)
  assert.equal(originsFor('ren')[third.jobId!]?.project, 'analysis')
  assert.deepEqual(Object.keys(originsFor('ren')), [third.jobId], 'the new profile inherits nothing')
  assert.ok(secrets.has('ren') && secrets.has('ren3'), 'each keeps its own password')

  // The toolkit's folder cannot be written: the submit still succeeds, says the project was not
  // saved, and reports no project as recorded.
  const { chmodSync } = await import('node:fs')
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const home = process.env.OPENPBS_TOOLKIT_HOME!
    chmodSync(home, 0o500)
    try {
      const r = await tk.submit({ profile: 'ren', script, watch: false, caller: { workspaceId: 'ws-1' } })
      assert.equal(r.ok, true, r.stderr)
      assert.equal(r.orca, null)
      assert.match(r.orcaWarning ?? '', /could not save .*md-sim/)
      // A rename whose profile list cannot be written changes nothing, the password included.
      await assert.rejects(tk.renameProfile('ren3', 'ren4'))
    } finally {
      chmodSync(home, 0o700)
    }
    assert.ok(loadProfiles().profiles.some((x) => x.name === 'ren3'))
    assert.ok(secrets.has('ren3') && !secrets.has('ren4'), 'password kept, copy removed')
  }
  for (const n of ['ren', 'ren2', 'ren3']) await tk.deleteProfile(n)
})

test('a submit that fails cancels its Orca-project lookup', async () => {
  let release!: () => void
  originGate = new Promise((r) => (release = r))
  try {
    await assert.rejects(tk.submit({ profile: 'fake', script: '#!/bin/bash\necho x\n', watch: false, in: 'no-such-folder' }), /no-such-folder|work folder|alias/)
    assert.equal(lastOriginSignal?.aborted, true, 'nobody will read the answer: cancelled')
  } finally {
    originGate = Promise.resolve()
    release()
  }
})

test('rename: the new name is reserved from the start, and a rename that fails late undoes its copy', async () => {
  const priv = tk as unknown as { timers: Map<string, unknown> }
  await tk.saveProfile({ ...profile, name: 'rx' }, PASSWORD)
  const hold = () => {
    let release!: () => void
    copyGate = new Promise((r) => (release = r))
    return () => ((copyGate = Promise.resolve()), release())
  }
  // While the password is being copied: the new name cannot be taken by another profile.
  let release = hold()
  let renaming = tk.renameProfile('rx', 'ry')
  await new Promise((r) => setTimeout(r, 20))
  await assert.rejects(tk.saveProfile({ ...profile, name: 'ry' }, 'other'), /being renamed/)
  // Removing it meanwhile is refused (the old name is held too) ...
  await assert.rejects(tk.deleteProfile('rx'), /being renamed/)
  // ... but another process may still drop it from the list: the rename fails, and its copy
  // under the new name goes.
  const f0 = loadProfiles()
  saveProfiles({ ...f0, profiles: f0.profiles.filter((x) => x.name !== 'rx') })
  release()
  await assert.rejects(renaming, /removed while it was being renamed/)
  assert.ok(!secrets.has('ry'), 'no copy of the password left under the new name')
  assert.ok(!loadProfiles().profiles.some((x) => x.name === 'ry'))
  // The new name appears another way meanwhile (another process wrote the list): the rename
  // fails, its copy goes, and the old profile is polled again.
  await tk.saveProfile({ ...profile, name: 'rx' }, PASSWORD)
  release = hold()
  renaming = tk.renameProfile('rx', 'rz')
  await new Promise((r) => setTimeout(r, 20))
  const f = loadProfiles()
  saveProfiles({ ...f, profiles: [...f.profiles, { ...f.profiles.find((x) => x.name === 'rx')!, name: 'rz' }] })
  release()
  await assert.rejects(renaming, /already exists/)
  assert.ok(!secrets.has('rz'))
  assert.ok(priv.timers.has('rx'), 'the old name is polled again')
  for (const n of ['rx', 'rz']) await tk.deleteProfile(n)
})

test('work folders: --in runs the job there, other directories are refused, space is collected', async () => {
  const other = join(root, 'proj')
  mkdirSync(other)
  await tk.saveProfile({ name: 'fake', folders: [{ alias: 'work', path: scratch }, { alias: 'proj', path: other }], defaultFolder: 'work' })
  const local = join(root, 'where.pbs')
  writeFileSync(local, '#!/bin/bash\n#PBS -N where\ncd "$PBS_O_WORKDIR" && pwd > here.txt\n')

  const sub = await cli(['submit', local, '--in', 'proj/run1', '--json', '--no-watch'])
  assert.equal(sub.code, 0, sub.stderr)
  const r = JSON.parse(sub.stdout)
  assert.equal(r.ok, true, r.stderr)
  assert.equal(r.workdir, join(other, 'run1'))
  assert.equal(r.folder, 'proj')
  assert.ok(r.remoteScript.startsWith(`${scratch}/.opbs/scripts/`), 'the toolkit files stay in the default folder')
  for (let i = 0; i < 40 && !existsSync(join(other, 'run1', 'here.txt')); i++) await new Promise((res) => setTimeout(res, 250))
  assert.equal(realpathSync(readFileSync(join(other, 'run1', 'here.txt'), 'utf8').trim()), realpathSync(join(other, 'run1')), 'PBS_O_WORKDIR is the folder, created on demand')

  const refused = await cli(['submit', local, '--cwd', root, '--json', '--no-watch'])
  assert.notEqual(refused.code, 0)
  assert.match(refused.stderr, /not inside a work folder.*--in <alias>.*work .*proj /s)
  const unknown = await cli(['submit', local, '--in', 'nope', '--no-watch'])
  assert.match(unknown.stderr, /no work folder "nope".*have: work, proj/)

  const ex = await cli(['exec', '--in', 'proj', '--', 'pwd'])
  assert.equal(realpathSync(ex.stdout.trim()), realpathSync(other))

  await tk.refresh('fake', { account: true })
  const f = JSON.parse((await cli(['folders', '--json'])).stdout)
  assert.equal(f.restricted, true)
  assert.deepEqual(f.folders.map((x: { alias: string; default: boolean }) => [x.alias, x.default]), [['work', true], ['proj', false]])
  assert.ok(f.folders[0].usage.exists && f.folders[0].usage.fsFreeBytes > 0, JSON.stringify(f.folders[0]))
  const human = await cli(['folders'])
  assert.match(human.stdout, /\* +work +.*\n +proj /)

  await tk.saveProfile({ name: 'fake', restrictFolders: false })
  const free = JSON.parse((await cli(['submit', local, '--cwd', root, '--json', '--no-watch'])).stdout)
  assert.equal(free.ok, true, 'restriction off: anywhere goes')
  assert.equal(free.folder, null)
})

test('facts: FACTS.md and advise from the CLI; a rule change notifies until acknowledged', async () => {
  await tk.refresh('fake', { cluster: true })
  const md = await cli(['facts'])
  assert.equal(md.code, 0, md.stderr)
  assert.match(md.stdout, /# Cluster facts: fake \(127\.0\.0\.1\)/)
  assert.match(md.stdout, /\| gdev@pbs101 \| ≤ 02:00:00 \|/)

  const adv = await cli(['advise', '--ngpus', '1', '--walltime', '01:00:00'])
  assert.equal(adv.code, 0, adv.stderr)
  assert.match(adv.stdout, /Lands in: gdev@pbs101 {2}\(via normal@pbs101\)/)
  const script = join(root, 'advise.pbs')
  writeFileSync(script, '#!/bin/bash\n#PBS -l select=1:ncpus=16:ngpus=2\n#PBS -l walltime=10:00:00\n#PBS -J 1-8\npython train.py\n')
  const fromScript = JSON.parse((await cli(['advise', script, '--json'])).stdout)
  assert.equal(fromScript.queue.name, 'g2')
  assert.ok(fromScript.warnings.some((w: string) => /array of 8 runs at most 1/.test(w)))
  const none = await cli(['advise', '--queue', 'ai', '--ngpus', '0', '--walltime', '01:00:00'])
  assert.equal(none.code, 1, 'nothing accepts it: exit 1')

  // The site lowers gdev's per-user cap.
  const changed = join(root, 'qstat_Q_changed.json')
  writeFileSync(changed, readFileSync(new URL('./fixtures/qstat_Q_pbs101.json', import.meta.url), 'utf8').replace('"max_run": "[u:PBS_GENERIC=10]"', '"max_run": "[u:PBS_GENERIC=3]"'))
  process.env.FAKE_QSTAT_Q = changed
  try {
    notifications.length = 0
    await tk.refresh('fake', { cluster: true })
  } finally {
    delete process.env.FAKE_QSTAT_Q
  }
  // A job from an earlier test may finish during this refresh; only the cluster notice matters here.
  assert.deepEqual(notifications.filter((n) => !/PBS job/.test(n)), ['Cluster rules changed on fake'])
  const view = JSON.parse((await cli(['facts', '--json'])).stdout)
  assert.deepEqual(view.unacked.map((c: { text: string }) => c.text), ['queue gdev@pbs101: running jobs per user 10 → 3'])
  const changes = await cli(['facts', '--changes'])
  assert.match(changes.stdout, /! queue gdev@pbs101: running jobs per user 10 → 3/)
  assert.equal((await cli(['facts', '--ack'])).code, 0)
  assert.deepEqual(JSON.parse((await cli(['facts', '--json'])).stdout).unacked, [])
  assert.match((await cli(['facts'])).stdout, /## Changed recently\n\n- .*running jobs per user 10 → 3/)
})

test('cancel: qdel reaches the job, the watch goes, PBS reports 271; exec --stdin writes a file', async () => {
  const local = join(root, 'long.pbs')
  writeFileSync(local, '#!/bin/bash\n#PBS -N long\nsleep 60\n')
  const sub = JSON.parse((await cli(['submit', local, '--json', '--cwd', root])).stdout)
  assert.equal(sub.ok, true, sub.stderr)
  for (let i = 0; i < 40; i++) {
    const s = await tk.refresh('fake')
    if (s.jobs.find((j) => j.id === sub.jobId)?.state === 'R') break
    await new Promise((res) => setTimeout(res, 250))
  }
  assert.equal((await cli(['cancel', 'not-a-job'])).code, 1)
  const c = await cli(['cancel', sub.jobId])
  assert.equal(c.code, 0, c.stderr)
  assert.match(c.stdout, new RegExp(`cancelled ${sub.jobId.replace('.', '\\.')}`))
  assert.ok(!loadWatches().watches.some((w) => w.jobId === sub.jobId), 'no event for a job the agent cancelled itself')
  const s = await tk.refresh('fake')
  const j = s.jobs.find((x) => x.id === sub.jobId)!
  assert.equal(j.state, 'F')
  assert.equal(j.exitStatus, 271)
  const again = await cli(['cancel', sub.jobId])
  assert.equal(again.code, 1)
  assert.match(again.stderr, /already ended/)

  const note = join(root, 'note.txt')
  writeFileSync(note, 'lr: 0.001\nüñí\n')
  const put = await promisify(execFile)('sh', ['-c', `"${process.execPath}" "${cliPath}" exec --in work --stdin -- 'cat > note.txt' < "${note}"`], { env: process.env })
  assert.equal(put.stderr, '')
  const back = await cli(['exec', '--in', 'work', '--', 'cat note.txt'])
  assert.equal(back.stdout, 'lr: 0.001\nüñí\n')
})

test('exec --stdin: 12 MB of binary arrives intact; more than the limit is a clear answer, not "not running"', async () => {
  const { createHash, randomBytes } = await import('node:crypto')
  const { MAX_STDIN, call } = await import('../src/core/broker.ts')
  const data = randomBytes(12 * 1024 * 1024)
  const blob = join(root, 'blob.bin')
  writeFileSync(blob, data)
  const put = await promisify(execFile)('sh', ['-c', `"${process.execPath}" "${cliPath}" exec --in work --stdin -- 'cat > blob.bin' < "${blob}"`], { env: process.env })
  assert.equal(put.stderr, '')
  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
  assert.equal(sha(readFileSync(join(scratch, 'blob.bin'))), sha(data))
  await assert.rejects(call('exec', { profile: 'fake', command: 'cat > never', stdinB64: 'A'.repeat(MAX_STDIN * 2) }), (e: Error & { code?: string }) => e.code === 'too_large' && /at most 22 MB/.test(e.message))
})

test('a snapshot of another login never lists the profile\'s jobs: not for logs, not carried into a poll', async () => {
  const { ownSnapshot } = await import('../src/worker/service.ts')
  const { loadProfiles } = await import('../src/core/profiles.ts')
  const { readLatest, writeLatest } = await import('../src/core/store.ts')
  await tk.saveProfile({ ...profile, name: 'moving' }, PASSWORD)
  const snap = await tk.refresh('moving')
  assert.ok(snap.jobs.length, 'the fake cluster lists jobs')
  const cur = () => loadProfiles().profiles.find((p) => p.name === 'moving')!
  assert.ok(ownSnapshot(cur()), 'collected by this login')
  // A snapshot from before the field existed says nothing about whose jobs it holds.
  const { account, ...legacy } = readLatest('moving')!
  writeLatest(legacy)
  assert.equal(ownSnapshot(cur()), null)
  writeLatest({ ...legacy, account })
  // The login is pointed at another host: the old rows stay on disk until a poll replaces them,
  // but grant nothing.
  await tk.saveProfile({ ...profile, name: 'moving', host: 'localhost' }, PASSWORD)
  assert.ok(readLatest('moving')?.jobs.length)
  assert.equal(ownSnapshot(cur()), null)
  await tk.deleteProfile('moving')
})
