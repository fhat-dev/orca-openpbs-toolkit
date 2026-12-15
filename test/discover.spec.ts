import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { binFromPbsConf, discover, peerServers, pickZone, serverName } from '../src/core/discover.ts'

const fx = (f: string) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8')

test('the default server and the peers its routing queues send jobs to', () => {
  assert.equal(serverName(fx('qstat_B_pbs101.json')), 'pbs101')
  assert.deepEqual(peerServers(fx('qstat_Q_pbs101.json'), 'pbs101'), ['pbs102'])
  assert.deepEqual(peerServers(fx('qstat_Q_pbs102.json'), 'pbs102'), [], 'local routing only')
  const q = JSON.stringify({ Queue: { a: { route_destinations: 'x@pbs1.example.org,y@self,z' }, b: { route_destinations: 'w@pbs2' } } })
  assert.deepEqual(peerServers(q, 'self'), ['pbs1.example.org', 'pbs2'])
})

test('PBS_EXEC from pbs.conf', () => {
  assert.equal(binFromPbsConf('PBS_SERVER=pbs1\nPBS_EXEC=/opt/pbs/\nPBS_HOME=/var/spool/pbs\n'), '/opt/pbs/bin')
  assert.equal(binFromPbsConf('# PBS_EXEC=/nope\n'), null)
})

test('time zone: TZ, timedatectl, /etc/timezone, /etc/localtime, then a whole-hour offset', () => {
  assert.equal(pickZone({ env: ':/usr/share/zoneinfo/Europe/Berlin' }), 'Europe/Berlin')
  assert.equal(pickZone({ ctl: 'America/Chicago\n', file: 'Asia/Tokyo' }), 'America/Chicago')
  assert.equal(pickZone({ file: 'Asia/Tokyo\n' }), 'Asia/Tokyo')
  assert.equal(pickZone({ link: '../usr/share/zoneinfo/Australia/Sydney' }), 'Australia/Sydney')
  assert.equal(pickZone({ ctl: 'Not/AZone', offset: '+0800' }), 'Etc/GMT-8', 'POSIX sign: UTC+8 is Etc/GMT-8')
  assert.equal(pickZone({ offset: '-0500' }), 'Etc/GMT+5')
  assert.equal(pickZone({ offset: '+0000' }), 'UTC')
  assert.equal(pickZone({ offset: '+0530' }), null, 'no whole-hour zone: caller falls back to UTC with a note')
})

/** Runs the discovery scripts in a local shell with a fake qstat on a fake pbs.conf. */
function fakeCluster(qstatB: string, extraEnv: Record<string, string> = {}) {
  const dir = spawnSync('mktemp', ['-d'], { encoding: 'utf8' }).stdout.trim()
  spawnSync('mkdir', ['-p', `${dir}/exec/bin`])
  const qstat = `${dir}/exec/bin/qstat`
  spawnSync('sh', ['-c', `cat > ${qstat} <<'EOF'\n#!/bin/sh\ncase "$*" in *-B*) ${qstatB} ;; *-Q*) echo '{"Queue":{}}' ;; esac\nEOF\nchmod +x ${qstat}`])
  spawnSync('sh', ['-c', `printf 'PBS_EXEC=${dir}/exec\\n' > ${dir}/pbs.conf`])
  return async (script: string) => {
    const r = spawnSync('bash', ['-s'], { input: script, encoding: 'utf8', env: { ...process.env, PATH: '/usr/bin:/bin', PBS_CONF_FILE: `${dir}/pbs.conf`, TZ: 'Europe/Berlin', ...extraEnv } })
    return { code: r.status, stdout: r.stdout, stderr: r.stderr }
  }
}

test('discover: qstat via pbs.conf, the server name, the zone and the shell', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'opbs-scratch-'))
  const d = await discover(fakeCluster(`echo '{"Server":{"pbs1.cluster.example.org":{}}}'`, { SHELL: '/bin/bash', SCRATCH: scratch }), 42)
  assert.deepEqual(d.folderSuggestions, [realpathSync(scratch)], '$SCRATCH is offered as a work folder')
  assert.deepEqual(d.pbsServers, ['pbs1'], 'short server names, as in job ids')
  assert.equal(d.defaultPbsServer, 'pbs1')
  assert.match(d.pbsBin!, /\/exec\/bin$/)
  assert.equal(d.timezone, 'Europe/Berlin')
  assert.equal(d.loginShell, '/bin/bash')
  assert.equal(d.home, process.env.HOME)
  assert.equal(d.at, 42)
})

test('discover: a qstat without JSON output (not PBS Pro / OpenPBS) is a clear error', async () => {
  await assert.rejects(discover(fakeCluster(`echo 'qstat: invalid option -- F' >&2; exit 2`)), /PBS Pro 18\+ or OpenPBS/)
})
