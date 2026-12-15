import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describeRoute, parseJumpList, resolveRoute, type SshConfigLookup } from '../src/core/route.ts'
import { exitFromLiveLog, lateNote } from '../src/core/events.ts'
import type { Profile } from '../src/core/types.ts'

const dir = mkdtempSync(join(tmpdir(), 'opbs-route-'))
const key = join(dir, 'id_lab')
writeFileSync(key, 'not really a key')

// A fake `ssh -G`: what OpenSSH would print for each name under this ~/.ssh/config:
//   Host vega          HostName vega.lab.example  User alice  IdentityFile <key>  ProxyJump bastion
//   Host bastion       HostName bastion.example   Port 2222   User ops
//   Host hpc           HostName login.hpc.example.org  ProxyJump vega
//   Host weird         ProxyCommand nc %h %p
const config: Record<string, Record<string, string[]>> = {
  vega: { hostname: ['vega.lab.example'], user: ['alice'], port: ['22'], identityfile: [key], proxyjump: ['bastion'] },
  bastion: { hostname: ['bastion.example'], user: ['ops'], port: ['2222'], identityfile: [join(dir, 'missing')] },
  hpc: { hostname: ['login.hpc.example.org'], user: ['local'], port: ['22'], proxyjump: ['vega'] },
  'login.hpc.example.org': { hostname: ['login.hpc.example.org'], user: ['local'], port: ['22'] },
  weird: { hostname: ['weird'], proxycommand: ['nc %h %p'] }
}
const lookup: SshConfigLookup = async (h) => config[h] ?? { hostname: [h], user: ['local'], port: ['22'] }

const base: Profile = { name: 'p', host: 'login.hpc.example.org', user: 'hpcuser', pbsServers: ['pbs101'], projects: [], enabled: true }

test('no jump configured anywhere: direct', async () => {
  const r = await resolveRoute(base, lookup, 'me')
  assert.equal(r.hops.length, 0)
  assert.equal(describeRoute(r), 'direct to login.hpc.example.org')
})

test('explicit jump alias pulls its own ProxyJump chain from ssh config, in order', async () => {
  const r = await resolveRoute({ ...base, jumps: parseJumpList('vega') }, lookup, 'me')
  assert.deepEqual(
    r.hops.map((h) => [h.user, h.host, h.port]),
    [
      ['ops', 'bastion.example', 2222],
      ['alice', 'vega.lab.example', 22]
    ]
  )
  assert.deepEqual(r.hops[1]!.identityFiles, [key], 'IdentityFile from config, existing files only')
  assert.deepEqual(r.hops[0]!.identityFiles, [], 'missing key files are dropped')
  assert.equal(describeRoute(r), 'ops@bastion.example:2222 → alice@vega.lab.example → login.hpc.example.org')
})

test('a host alias with ProxyJump in ssh config is honoured without any profile setting', async () => {
  const r = await resolveRoute({ ...base, host: 'hpc' }, lookup, 'me')
  assert.equal(r.target.host, 'login.hpc.example.org')
  assert.deepEqual(r.hops.map((h) => h.host), ['bastion.example', 'vega.lab.example'])
  assert.ok(r.notes.some((n) => /ProxyJump vega/.test(n)))
})

test('explicit user@host:port and a key file override ssh config; sshConfig=false ignores it', async () => {
  const r = await resolveRoute({ ...base, jumps: [{ user: 'bob', host: 'vega', port: 2200, keyPath: key }] }, lookup, 'me')
  assert.deepEqual(r.hops.at(-1), { host: 'vega.lab.example', port: 2200, user: 'bob', identityFiles: [key], label: 'bob@vega:2200' })
  const literal = await resolveRoute({ ...base, host: 'hpc', sshConfig: false, jumps: [{ host: 'vega' }] }, lookup, 'me')
  assert.deepEqual(literal.hops.map((h) => [h.user, h.host]), [['me', 'vega']], 'literal host, local user, no nested chain')
  assert.equal(literal.target.host, 'hpc')
})

test('a comma list is a chain; ProxyCommand is refused for jump hosts', async () => {
  assert.deepEqual(parseJumpList('a@h1:2201, h2'), [
    { user: 'a', host: 'h1', port: 2201 },
    { user: undefined, host: 'h2', port: undefined }
  ])
  assert.deepEqual(parseJumpList('none'), [])
  await assert.rejects(resolveRoute({ ...base, jumps: [{ host: 'weird' }] }, lookup, 'me'), /ProxyCommand/)
})

test('offline helpers: exit status from the live log, late-event note', () => {
  const run = (n: number, status?: number) => `[opbs] job 1.pbs101 started on gpu001 at 2026-12-15 0${n}:00:00\nstep\n` + (status === undefined ? '' : `[opbs] job 1.pbs101 exited with status ${status} at 2026-12-15 0${n}:30:00\n`)
  assert.deepEqual(exitFromLiveLog(run(1, 0), '1.pbs101'), { status: 0, at: '2026-12-15 01:30:00' })
  // A rerun that was killed hard must not report the first run's success.
  assert.equal(exitFromLiveLog(run(1, 0) + run(2), '1.pbs101'), null)
  assert.equal(exitFromLiveLog(run(1, 0) + run(2, 137), '1.pbs101')?.status, 137)
  // Program output that imitates the line, for another job id, is ignored.
  assert.equal(exitFromLiveLog(run(1) + '[opbs] job 9.pbs101 exited with status 0 at x\n', '1.pbs101'), null)
  assert.equal(exitFromLiveLog('no trailer', '1.pbs101'), null)
  assert.equal(lateNote(Date.now() - 60_000), '')
  assert.match(lateNote(Date.now() - 5 * 3600_000), /5 h ago.*asleep/)
})
