import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { bytes, chunkDecoder, duration, matches, queueLimits, sortBy, startProjectOf, wallFraction } from '../src/dashboard/util.ts'
import type { Job, Queue, Snapshot } from '../src/core/types.ts'

process.env.OPENPBS_TOOLKIT_HOME = mkdtempSync(join(tmpdir(), 'opbs-dash-'))
const { logReadScript, parseLogRead } = await import('../src/core/livelog.ts')
const { fitSnapshot } = await import('../src/core/store.ts')
const { chargeCode } = await import('../src/worker/service.ts')

const job = (extra: Partial<Job>): Job => ({ id: '1.pbs1', name: 'train', owner: 'a', state: 'R', queue: 'gpu', pbsServer: 'pbs1', requested: {}, used: {}, nodes: ['n1'], isArray: false, subjobs: [], gpuUsage: [], fromHistory: false, ...extra })

test('dashboard formatting helpers', () => {
  assert.equal(bytes(1536), '1.5K')
  assert.equal(bytes(77 * 1024 ** 4), '77T')
  assert.equal(bytes(null), '-')
  assert.equal(duration(7500), '2h05')
  assert.equal(duration(65), '1m05')
  assert.equal(wallFraction(job({ used: { walltimeS: 1800 }, requested: { walltimeS: 3600 } })), 0.5)
  assert.equal(wallFraction(job({ used: { walltimeS: 9000 }, requested: { walltimeS: 3600 } })), 1, 'capped')
  assert.equal(wallFraction(job({})), null)
  assert.ok(matches(job({ name: 'Train-ResNet' }), 'resnet'))
  assert.ok(matches(job({}), 'running'), 'by state label')
  assert.ok(matches(job({ nodes: ['gpu007'] }), 'gpu007'))
  assert.ok(!matches(job({}), 'nope'))
  assert.deepEqual(sortBy([{ v: 2 }, { v: null }, { v: 1 }], (r) => r.v, 1).map((r) => r.v), [1, 2, null], 'missing values last')
  assert.equal(queueLimits({ minNgpus: 1, maxNgpus: 4, maxMemKb: 440 * 1024 ** 2 } as Queue), '1–4 GPU · ≤440G')
})

test('log chunks decode across a split UTF-8 character', () => {
  const all = Buffer.from('tick é done', 'utf8')
  const cut = all.indexOf(0xa9) // inside é
  const d = chunkDecoder()
  const text = d(all.subarray(0, cut).toString('base64')) + d(all.subarray(cut).toString('base64'))
  assert.equal(text, 'tick é done')
})

test('the dashboard bundle is browser-only: no Node modules', () => {
  const js = readFileSync(new URL('../dist/dashboard.js', import.meta.url), 'utf8')
  assert.ok(js.length > 1000)
  assert.doesNotMatch(js, /from\s*["']node:|require\(["']node:/)
  const entry = readFileSync(new URL('../editor/main.ts', import.meta.url), 'utf8')
  assert.match(entry, /import '\.\.\/dist\/dashboard\.js'/, 'Orca loads the bundle through the TypeScript entry')
})

test('log reads: one measured size, and exactly the bytes up to it', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'opbs-log-'))
  mkdirSync(join(scratch, '.opbs', 'live'), { recursive: true })
  const file = join(scratch, '.opbs', 'live', '7.pbs1.log')
  const p = { name: 'p', host: 'h', user: 'u', pbsServers: [], projects: [], enabled: true, scratch }
  const read = (o: Parameters<typeof logReadScript>[2]) => parseLogRead(spawnSync('bash', ['-s'], { input: logReadScript(p, '7.pbs1', o), encoding: 'utf8' }).stdout, true)
  writeFileSync(file, 'line one\nline two é\nline three\n')
  const size = readFileSync(file).length
  const all = read({ fromEnd: 4096 })
  assert.equal(all.size, size)
  assert.equal(all.bytes, size, 'small file: all of it')
  assert.equal(Buffer.from(all.data!, 'base64').toString(), 'line one\nline two é\nline three\n')
  const end = read({ fromEnd: 11 })
  assert.equal(end.bytes, 11)
  assert.equal(Buffer.from(end.data!, 'base64').toString(), 'line three\n', 'the last bytes, ending at the measured size')
  writeFileSync(file, 'more\n', { flag: 'a' })
  const next = read({ offset: size })
  assert.equal(Buffer.from(next.data!, 'base64').toString(), 'more\n', 'the cursor continues exactly where the last read ended')
  const capped = read({ offset: 0, chunk: 5 })
  assert.equal(capped.bytes, 5, 'a chunk cap bounds a reply')
  truncateSync(file, 3)
  const cut = read({ offset: size + 5 })
  assert.equal(cut.size, 3)
  assert.equal(cut.bytes, 0, 'past the end of a truncated file: nothing, and the smaller size tells the reader to restart')
})

test('a snapshot too large for one frame reply keeps active jobs and recent finished ones', () => {
  const job = (i: number, state: string) => ({ id: `${i}.pbs1`, name: 'x'.repeat(200), owner: 'a', state, queue: 'q', pbsServer: 'pbs1', requested: {}, used: {}, nodes: [], isArray: false, subjobs: [], gpuUsage: [], fromHistory: true })
  const big: Snapshot = { profile: 'p', host: 'h', collectedAt: 1, durationMs: 1, ok: true, errors: [], jobs: [job(0, 'R'), ...Array.from({ length: 3000 }, (_, i) => job(i + 1, 'F'))], info: { servers: [], pools: [], queues: [], reservations: [] } }
  const fit = fitSnapshot(big, 200 * 1024)!
  assert.ok(Buffer.byteLength(JSON.stringify(fit)) <= 200 * 1024)
  assert.equal(fit.jobs[0]!.state, 'R', 'active jobs kept')
  assert.ok(fit.jobs.length < big.jobs.length)
  assert.match(fit.errors.at(-1)!, /most recent finished jobs/)
  assert.equal(fitSnapshot(null, 1), null)
  const small = { ...big, jobs: big.jobs.slice(0, 3) }
  assert.deepEqual(fitSnapshot(small, 200 * 1024), small, 'fits: unchanged')
})

test('charge code: -P passed through, then --project, then the script, then the profile default', () => {
  const p = { name: 'p', defaultProject: 'DEF' }
  const run = (args: string[], explicit: string | undefined, script: string) => {
    const a = [...args]
    return { code: chargeCode(a, explicit, script, p), args: a }
  }
  assert.deepEqual(run(['-P', 'PASS'], undefined, '#PBS -P SCRIPT\n'), { code: 'PASS', args: ['-P', 'PASS'] })
  assert.deepEqual(run([], 'CLI', '#PBS -P SCRIPT\n'), { code: 'CLI', args: ['-P', 'CLI'] }, 'qsub -P beats the script directive')
  assert.deepEqual(run([], undefined, '#PBS -P SCRIPT\n'), { code: 'SCRIPT', args: [] }, 'reported as what PBS will use')
  assert.deepEqual(run([], undefined, 'echo\n'), { code: 'DEF', args: ['-P', 'DEF'] })
  assert.throws(() => run(['-P', 'A'], 'B', ''), /two charge codes/)
  assert.throws(() => run([], '', 'echo\n'), /no charge code/, "--project '' turns the default off")
  assert.equal(run([], '', '#PBS -P S\n').code, 'S')
})

test('a placeholder that names a start project is read; anything else is the usual start', () => {
  assert.deepEqual(startProjectOf({ kind: 'text', text: '{"startProject":{"key":"repoV","name":"ab-initio"}}\n' }), { key: 'repoV', name: 'ab-initio' })
  for (const c of [{ kind: 'text', text: '' }, { kind: 'text', text: 'not json' }, { kind: 'text', text: '{"startProject":{"key":""}}' }, { kind: 'bytes', bytes: new ArrayBuffer(0) }, null, undefined]) assert.equal(startProjectOf(c), null)
})
