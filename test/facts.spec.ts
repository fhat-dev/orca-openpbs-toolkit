// Facts: rules from the cluster poll, change detection, FACTS.md, and routing advice, against
// scrubbed dumps from a real cluster (two PBS servers, a cross-server route, generic per-user limits).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const HOME = mkdtempSync(join(tmpdir(), 'opbs-facts-'))
process.env.OPENPBS_TOOLKIT_HOME = HOME

const { collect } = await import('../src/core/collect.ts')
const { buildProfile } = await import('../src/core/profiles.ts')
const { parseLimit, parseQueueRules } = await import('../src/core/pbs/rules.ts')
const facts = await import('../src/core/facts.ts')
import type { ClusterFacts, Snapshot } from '../src/core/types.ts'

const FX = join(import.meta.dirname, 'fixtures')
const H = 'login.example.org'
const ME = { user: 'alice', projects: ['10000006'] }

/** Answer the cluster part of a poll from the fixtures; `edit` rewrites a fixture's text first. */
function fixtureRunner(opts: { down?: string[]; edit?: (file: string, text: string) => string } = {}) {
  return async (script: string) => {
    const serve = (file: string) => {
      const text = readFileSync(join(FX, file), 'utf8')
      const out = join(HOME, `served-${file}`)
      writeFileSync(out, opts.edit ? opts.edit(file, text) : text)
      return `cat '${out}'`
    }
    let fake = script
    for (const s of ['pbs101', 'pbs102']) {
      const fail = `sh -c 'echo "Connection refused" >&2; exit 255'`
      const down = opts.down?.includes(s)
      fake = fake
        .replace(new RegExp(`run 'qstat_Q\\.${s}' .*`), `run 'qstat_Q.${s}' ${down ? fail : serve(`qstat_Q_${s}.json`)}`)
        .replace(new RegExp(`run 'qstat_B\\.${s}' .*`), `run 'qstat_B.${s}' ${down ? fail : serve('qstat_B_pbs101.json')}`)
        .replace(new RegExp(`run 'pbsnodes\\.${s}' .*`), `run 'pbsnodes.${s}' ${down ? fail : serve(`pbsnodes_${s}.json`)}`)
        .replace(new RegExp(`run 'qstat_x\\.${s}' .*`), `run 'qstat_x.${s}' printf '%s' '{"Jobs":{}}'`)
    }
    fake = fake.replace(/run 'pbs_rstat' .*/, `run 'pbs_rstat' ${serve('pbs_rstat_f.txt')}`)
    const r = spawnSync('bash', ['-s'], { input: fake, encoding: 'utf8' })
    return { code: r.status, stdout: r.stdout, stderr: r.stderr }
  }
}

const profile = (name = 'hpc') =>
  buildProfile({ name, host: H, user: 'alice', pbsServers: ['pbs101', 'pbs102'], projects: [{ code: '10000006' }], timezone: 'Asia/Singapore' })

async function poll(opts: Parameters<typeof fixtureRunner>[0] = {}, name = 'hpc'): Promise<Snapshot> {
  const p = { ...profile(name), defaultPbsServer: 'pbs101' }
  return collect(p, fixtureRunner(opts), { jobs: true, cluster: true, account: false }, null)
}

test('limits: generic, overall and own entries are kept; other people are dropped', () => {
  assert.deepEqual(parseLimit('max_run', '[u:PBS_GENERIC=10]', ME), [{ attr: 'max_run', scope: 'user', value: 10 }])
  assert.deepEqual(parseLimit('max_run', '[o:PBS_ALL=16] [u:bob=2] [u:alice=3]', ME), [
    { attr: 'max_run', scope: 'all', value: 16 },
    { attr: 'max_run', scope: 'me', value: 3 }
  ])
  assert.deepEqual(parseLimit('max_run_res.ncpus', '[p:10000006=65536],[p:10000099=1]', ME), [{ attr: 'max_run_res.ncpus', scope: 'my-project', who: '10000006', value: 65536 }])
  const raw = readFileSync(join(FX, 'qstat_Q_pbs101.json'), 'utf8')
  const qs = parseQueueRules(raw, 'pbs101', ME)
  assert.ok(!qs.some((q) => /^R\d+$/.test(q.name)), 'reservation queues are not queues')
  const json = JSON.stringify(qs)
  assert.ok(!/user\d+/.test(json), 'no other usernames survive into the rules')
  const gdev = qs.find((q) => q.name === 'gdev')!
  assert.equal(gdev.nodePool, 'gpu')
  assert.deepEqual([gdev.min.ngpus, gdev.max.ngpus, gdev.max.walltime], ['1', '4', '02:00:00'])
  assert.deepEqual(gdev.limits.map((l) => facts.limitLabel(l)), ['running jobs per user', 'GPUs in running jobs all users together'])
  assert.equal(qs.find((q) => q.name === 'workq')!.aclMe, false)
})

test('facts from a complete poll: baseline, FACTS.md, notes kept; a rule change is reported once', async () => {
  const p = profile()
  const snap = await poll()
  assert.ok(snap.info.rules, 'collect attaches the rules')
  assert.deepEqual(snap.info.rules!.serversOk.sort(), ['pbs101', 'pbs102'])
  const first = facts.updateFacts(p, snap, Date.parse('2026-12-15T06:00:00Z'))!
  assert.equal(first.baseline, true)
  assert.deepEqual(first.changes, [])
  const files = facts.factsFiles('hpc')
  const md = readFileSync(files.md, 'utf8')
  assert.match(md, /# Cluster facts: hpc \(login\.example\.org\)/)
  assert.match(md, /a job without `-q` goes to \*\*normal\*\*/)
  assert.match(md, /\| gdev@pbs101 \| ≤ 02:00:00 \| - \| 1–4 \|/)
  assert.match(md, /finished jobs stay visible in `qstat -x` for 12:00:00/)
  assert.ok(existsSync(files.notes))
  writeFileSync(files.notes, '# Notes\n\nai jobs keep a .pbs101 id but run on pbs102.\n')

  // Same rules again: nothing to report.
  assert.deepEqual(facts.updateFacts(p, await poll(), Date.parse('2026-12-15T06:15:00Z'))!.changes, [])

  // The site lowers gdev's per-user cap and adds a queue.
  const tighter = await poll({
    edit: (f, t) => (f === 'qstat_Q_pbs101.json' ? t.replace('"max_run": "[u:PBS_GENERIC=10]"', '"max_run": "[u:PBS_GENERIC=5]"').replace('"gdev": {', '"gdev2": {"queue_type": "Execution", "enabled": "True", "started": "True"},\n        "gdev": {') : t)
  })
  const upd = facts.updateFacts(p, tighter, Date.parse('2026-12-15T06:30:00Z'))!
  assert.deepEqual(
    upd.changes.map((c) => c.text),
    ['new queue gdev2@pbs101', 'queue gdev@pbs101: running jobs per user 10 → 5']
  )
  assert.ok(upd.changes.every((c) => c.notify && c.kind === 'rule'))
  assert.equal(facts.unackedChanges('hpc').length, 2)
  facts.ackFacts('hpc', Date.parse('2026-12-15T06:31:00Z'))
  assert.equal(facts.unackedChanges('hpc').length, 0)
  const md2 = readFileSync(files.md, 'utf8')
  assert.match(md2, /## Changed recently[\s\S]*running jobs per user 10 → 5/)
  assert.match(md2, /ai jobs keep a \.pbs101 id but run on pbs102\./, 'curated notes are copied in')
  assert.match(readFileSync(files.notes, 'utf8'), /ai jobs keep/, 'and never overwritten')
})

test('a server that does not answer is not "all its queues removed"', async () => {
  const p = profile('partial')
  assert.equal(facts.updateFacts(p, await poll({ down: ['pbs102'] }, 'partial')), null, 'no baseline from an incomplete poll')
  facts.updateFacts(p, await poll({}, 'partial'))
  const upd = facts.updateFacts(p, await poll({ down: ['pbs102'] }, 'partial'))!
  assert.deepEqual(upd.changes, [])
  assert.ok(upd.facts.queues.some((q) => q.server === 'pbs102'), 'carried over')
  assert.ok(upd.facts.pools.some((x) => x.server === 'pbs102'))
})

test('reservations: a small booking is quiet, a maintenance-sized one notifies', () => {
  const base: ClusterFacts = {
    version: 1, profile: 'r', host: H, at: 0, servers: [], queues: [],
    pools: [{ server: 's', pool: 'gpu', nodes: 8, ngpusPerNode: 4 }],
    reservations: []
  }
  const now = Date.parse('2026-12-15T00:00:00Z')
  const resv = (id: string, n: number, inDays: number) => ({ id, name: id, start: now + inDays * 86400_000, end: now + (inDays + 1) * 86400_000, nodes: n, pools: { 'gpu@s': n }, mine: false })
  const small = facts.diffFacts(base, { ...base, reservations: [resv('R1', 1, 1)] }, 'UTC', now)
  assert.equal(small.length, 1)
  assert.equal(small[0]!.notify, false)
  const maint = facts.diffFacts(base, { ...base, reservations: [resv('M1', 8, 2)] }, 'UTC', now)
  assert.equal(maint[0]!.notify, true)
  assert.match(maint[0]!.text, /new reservation M1: "M1", 2026-12-17 00:00 → 2026-12-18 00:00, 8 \(8 in gpu@s\) nodes/)
  const far = facts.diffFacts(base, { ...base, reservations: [resv('M2', 8, 30)] }, 'UTC', now)
  assert.equal(far[0]!.notify, false, 'a month away: recorded, not announced')
  assert.deepEqual(facts.diffFacts({ ...base, reservations: [resv('R1', 1, 1)] }, base, 'UTC', now), [], 'one that ended is not news')
})

test('advise: routing through the default route queue, across servers, with limits and warnings', async () => {
  const snap = await poll({}, 'adv')
  const f = facts.buildFacts(profile('adv'), snap, null)!
  const go = (r: Parameters<typeof facts.advise>[2]) => facts.advise(f, snap, r, { defaultServer: 'pbs101', zone: 'Asia/Singapore' })

  const gpuShort = go({ ngpus: 1, walltime: '01:00:00' })
  assert.equal(gpuShort.queue?.name, 'gdev')
  assert.deepEqual(gpuShort.path, ['normal@pbs101', 'gdev@pbs101'])
  assert.ok(gpuShort.rejected.some((x) => x.queue === 'g1@pbs101' && /walltime 01:00:00 is below its minimum 02:00:01/.test(x.reason)))
  assert.equal(gpuShort.limits.runningPerUser, 10)

  const gpuLong = go({ ngpus: 2, walltime: '10:00:00' })
  assert.equal(gpuLong.queue?.name, 'g2')
  assert.equal(go({ ngpus: 1, walltime: '48:00:00', array: 4 }).queue?.name, 'glong')
  assert.ok(go({ ngpus: 1, walltime: '48:00:00', array: 4 }).warnings.some((w) => /array of 4 runs at most 1 subjobs at a time in glong/.test(w)))

  const cpu = go({ select: '1:ncpus=64', walltime: '10:00:00' })
  assert.equal(cpu.queue?.name, 'q2')

  // The ai route on pbs101 forwards to the ai route on pbs102, which picks by GPU count.
  const ai = go({ queue: 'ai', ngpus: 2, walltime: '10:00:00' })
  assert.deepEqual(ai.path, ['ai@pbs101', 'ai@pbs102', 'aiq2@pbs102'])
  assert.equal(ai.limits.runningPerUser, 5)

  const noWall = go({ ngpus: 1 })
  assert.ok(noWall.request.assumed.some((a) => a.startsWith('walltime 00:05:00')))
  assert.ok(noWall.warnings.some((w) => /no walltime given/.test(w)))

  const big = go({ select: '1:ncpus=8:ngpus=8', walltime: '10:00:00' })
  assert.ok(big.warnings.some((w) => /GPUs in one chunk: 8 asked, a gpu node has 4/.test(w)), big.warnings.join('\n'))

  const nothing = go({ queue: 'ai', ncpus: 4, ngpus: 0, walltime: '01:00:00' })
  assert.equal(nothing.queue, null)
  assert.match(facts.renderAdvice(nothing), /Lands in: nothing/)

  // qsub straight to a queue that only a routing queue may feed is refused by PBS.
  assert.ok(f.queues.find((q) => q.name === 'gdev' && q.server === 'pbs101')!.fromRouteOnly)
  const direct = go({ queue: 'gdev', ngpus: 1, walltime: '01:00:00' })
  assert.equal(direct.queue, null)
  assert.ok(direct.rejected.some((x) => /only from a routing queue/.test(x.reason)))
  assert.match(facts.renderAdvice(gpuShort), /Lands in: gdev@pbs101 {2}\(via normal@pbs101\)/)
})

test('advise reads a job script', () => {
  const r = facts.requestFromScript(['#!/bin/bash', '#PBS -N x', '#PBS -l select=2:ncpus=16:ngpus=1:mem=100gb', '#PBS -l walltime=12:00:00', '#PBS -q ai', '#PBS -J 1-100:2', 'echo hi', '#PBS -q ignored'].join('\n'))
  assert.deepEqual(r, { select: '2:ncpus=16:ngpus=1:mem=100gb', walltime: '12:00:00', queue: 'ai', array: 50 })
  assert.equal(facts.arraySize('0-9'), 10)
})
