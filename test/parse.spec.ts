import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  fillSubjobs,
  mergeJobs,
  parseIndexRanges,
  parseJobs,
  parseNodes,
  parseProjects,
  parseQueues,
  parseQuota,
  parseReservations,
  parseServer,
  parseSubjobs,
  summarizePools
} from '../src/core/pbs/parse.ts'
import { describeExit, parseMemKb, parsePbsDate, parseWalltime, pbsGenericLimit } from '../src/core/pbs/units.ts'

const fx = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')

test('units', () => {
  assert.equal(parseWalltime('120:00:00'), 432000)
  assert.equal(parseWalltime('05:30'), 330)
  assert.equal(parseMemKb('64gb'), 64 * 1024 * 1024)
  assert.equal(parseMemKb('1990524kb'), 1990524)
  assert.equal(pbsGenericLimit(['[u:PBS_GENERIC=5]', '[u:someone=1]']), 5)
  // The fixtures come from a UTC+8 cluster (Etc/GMT-8: POSIX inverts the sign); no zone means UTC.
  assert.equal(parsePbsDate('Tue Aug  4 19:12:25 2026', 'Etc/GMT-8'), Date.UTC(2026, 7, 4, 11, 12, 25))
  assert.equal(parsePbsDate('Tue Aug  4 19:12:25 2026'), Date.UTC(2026, 7, 4, 19, 12, 25))
  assert.match(describeExit(143), /qdel or walltime/)
  assert.match(describeExit(137), /out of memory/)
  assert.match(describeExit(271), /SIGTERM: qdel or walltime/)
  assert.match(describeExit(265), /SIGKILL/)
})

test('a routed ai job: the pbs102 record wins over the pbs101 M stub', () => {
  const stub = parseJobs(fx('qstat_x_moved_stub_pbs101.json'), 'pbs101', 'Etc/GMT-8', true)
  const real = parseJobs(fx('qstat_x_finished_pbs102.json'), 'pbs102', 'Etc/GMT-8', true)
  assert.ok(stub.some((j) => j.state === 'M'))
  const merged = mergeJobs([...stub, ...real])
  for (const j of merged) assert.notEqual(j.state, 'M')
  const finished = merged.find((j) => j.state === 'F')
  assert.ok(finished, 'finished job present')
  assert.equal(finished!.pbsServer, 'pbs102')
  assert.ok(finished!.movedTo, 'keeps where it was routed')
  assert.equal(typeof finished!.exitStatus, 'number')
})

test('qstat -x on both servers parses and merges', () => {
  const jobs = mergeJobs([...parseJobs(fx('qstat_x_pbs101.json'), 'pbs101'), ...parseJobs(fx('qstat_x_pbs102.json'), 'pbs102')])
  assert.ok(jobs.length > 0)
  for (const j of jobs) {
    assert.ok(j.id && j.state && j.queue !== undefined)
    assert.ok(Array.isArray(j.nodes))
  }
})

test('array subjobs fill in placeholders', () => {
  const doc = fx('qstat_t_25774335_pbs101.json')
  const parent = parseJobs(doc, 'pbs101').find((j) => j.isArray)
  assert.ok(parent, 'array parent present')
  parent!.subjobs = parseSubjobs(doc, parent!.id)
  assert.ok(parent!.subjobs.length > 0)
  fillSubjobs(parent!)
  const submitted = parseIndexRanges(parent!.array!.indicesSubmitted)
  assert.equal(parent!.subjobs.length, submitted.length)
  assert.deepEqual(parseIndexRanges('0-6:2,9'), [0, 2, 4, 6, 9])
})

test('nodes and pools', () => {
  const nodes = [...parseNodes(fx('pbsnodes_pbs101.json'), 'pbs101'), ...parseNodes(fx('pbsnodes_pbs102.json'), 'pbs102')]
  assert.ok(nodes.length > 100)
  const pools = summarizePools(nodes)
  assert.ok(pools.length > 1)
  const gpu = pools.find((p) => p.ngpusUsable > 0)
  assert.ok(gpu, 'a GPU pool')
  assert.ok(gpu!.ngpusPerNode! >= 1)
  for (const p of pools) assert.equal(p.nodesTotal, p.free + p.busy + p.exclusive + p.down + p.offline + p.other)
})

test('queues: routing and per-user caps', () => {
  const qs = [...parseQueues(fx('qstat_Q_pbs101.json'), 'pbs101'), ...parseQueues(fx('qstat_Q_pbs102.json'), 'pbs102')]
  const ai = qs.find((q) => q.name === 'ai' && q.pbsServer === 'pbs101')
  assert.ok(ai && ai.type.toLowerCase().startsWith('route'))
  assert.ok(ai!.routeDestinations.length > 0)
  assert.ok(qs.some((q) => typeof q.maxRunPerUser === 'number'), 'some queue has a PBS_GENERIC cap')
  const srv = parseServer(fx('qstat_B_pbs101.json'), 'pbs101')
  assert.equal(srv?.name, 'pbs101')
})

test('reservations, projects, quota', () => {
  const r = parseReservations(fx('pbs_rstat_f.txt'))
  assert.ok(r.length > 0 && r[0]!.id)
  const p = parseProjects(fx('myprojects.txt'))
  assert.ok(p.length > 0)
  assert.ok(p.some((x) => typeof x.balance === 'number'))
  const q = parseQuota(fx('quota_home.txt') + '\n' + fx('quota_scratch.txt'))
  assert.deepEqual(q.map((x) => x.name).sort(), ['home', 'scratch'])
  assert.ok(q.every((x) => (x.usedBytes ?? 0) > 0))
})
