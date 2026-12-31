// opbs push end to end: a real SSH connection, the real commands on the "cluster" side.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { cluster } from './harness.ts'
import { LARGE } from '../src/core/transfer.ts'

const c = await cluster('push')
after(() => c.stop())
const old = new Date('2026-01-02T03:04:05Z')
const put = (dir: string, path: string, data: string | Buffer, when: Date | null = old) => {
  mkdirSync(join(dir, path, '..'), { recursive: true })
  writeFileSync(join(dir, path), data)
  if (when) utimesSync(join(dir, path), when, when)
}
const push = async (...args: string[]) => {
  const r = await c.cli(['push', ...args, '--json'])
  assert.equal(r.code, 0, r.stderr)
  return { ...JSON.parse(r.stdout), stderr: r.stderr }
}
const leftovers = (dir: string) => readdirSync(join(dir, '.opbs')).filter((n) => n.startsWith('staging'))

const proj = join(c.root, 'my proj')
const long = `deep/${'n'.repeat(90)}/${'m'.repeat(90)}.txt`
const binary = randomBytes(300_000)
put(proj, 'train.py', 'print(1)\n')
put(proj, 'run.sh', '#!/bin/sh\n')
chmodSync(join(proj, 'run.sh'), 0o755)
put(proj, 'data/b.bin', binary)
put(proj, long, 'long')
put(proj, "odd/ü 'q\" $x\n.txt", 'odd')
put(proj, '-dash', 'd')
put(proj, 'empty', '')
put(proj, '__pycache__/x.pyc', 'no')
put(proj, '.git/HEAD', 'no')
put(proj, '.env', 'A=1')
mkdirSync(join(proj, 'outputs'))
symlinkSync('train.py', join(proj, 'link'))
symlinkSync('/etc/hosts', join(proj, 'outside'))

test('push: everything arrives as it was, with modes, times, links and odd names', async () => {
  const r = await push(proj, '--in', 'scratch')
  const d = join(c.scratch, 'my-proj')
  assert.equal(r.dir, d, 'a bare alias gets a folder of the project\'s name')
  assert.deepEqual(readFileSync(join(d, 'data/b.bin')), binary)
  assert.equal(readFileSync(join(d, long), 'utf8'), 'long')
  assert.equal(readFileSync(join(d, "odd/ü 'q\" $x\n.txt"), 'utf8'), 'odd')
  assert.equal(readFileSync(join(d, '-dash'), 'utf8'), 'd')
  assert.equal(statSync(join(d, 'empty')).size, 0)
  assert.equal(statSync(join(d, 'run.sh')).mode & 0o777, 0o755)
  assert.equal(statSync(join(d, 'train.py')).mtimeMs, old.getTime())
  assert.equal(readlinkSync(join(d, 'link')), 'train.py')
  assert.ok(statSync(join(d, 'outputs')).isDirectory())
  assert.ok(!existsSync(join(d, '__pycache__')) && !existsSync(join(d, '.git')))
  assert.match(r.stderr, /may hold credentials.*\.env/)
  assert.match(r.stderr, /outside links outside the project/)
  assert.deepEqual(leftovers(d), [])
})

test('push again: only what changed goes, and nothing on the cluster is deleted', async () => {
  const d = join(c.scratch, 'my-proj')
  writeFileSync(join(d, 'result.txt'), 'made by a job')
  put(proj, 'train.py', 'print(2)\n', new Date('2026-01-03T00:00:00Z')) // same size
  const r = await push(proj, '--in', 'scratch/my-proj')
  assert.equal(r.sentFiles, 3, 'train.py and the two links')
  assert.equal(r.reused, 7)
  assert.equal(readFileSync(join(d, 'train.py'), 'utf8'), 'print(2)\n')
  assert.ok(existsSync(join(d, 'result.txt')))
  // Changed on the cluster behind our back: put right again.
  appendFileSync(join(d, 'run.sh'), 'junk')
  await push(proj, '--in', 'scratch/my-proj')
  assert.equal(readFileSync(join(d, 'run.sh'), 'utf8'), '#!/bin/sh\n')
})

test('push: a large file written moments ago is sent once, not again by the next push', async () => {
  const p = join(c.root, 'fresh')
  put(p, 'new.sif', randomBytes(LARGE + 1000), null)
  assert.equal((await push(p, '--in', 'scratch/fresh')).sentFiles, 1)
  const again = await push(p, '--in', 'scratch/fresh')
  assert.deepEqual([again.sentFiles, again.reused], [0, 1])
})

test('push: an edit in the same second as the last push is still sent', async () => {
  const p = join(c.root, 'quick')
  put(p, 'a.py', 'x=1', null)
  const t = statSync(join(p, 'a.py')).mtime
  await push(p, '--in', 'scratch/quick')
  writeFileSync(join(p, 'a.py'), 'x=2')
  utimesSync(join(p, 'a.py'), t, t)
  await push(p, '--in', 'scratch/quick')
  assert.equal(readFileSync(join(c.scratch, 'quick/a.py'), 'utf8'), 'x=2')
})

test('push: a folder on the cluster that is a link to elsewhere stays one', async () => {
  const p = join(c.root, 'linked')
  put(p, 'data/in.txt', 'in')
  const big = join(c.root, 'elsewhere')
  mkdirSync(big)
  mkdirSync(join(c.scratch, 'linked'))
  symlinkSync(big, join(c.scratch, 'linked/data'))
  await push(p, '--in', 'scratch/linked')
  assert.ok(lstatSync(join(c.scratch, 'linked/data')).isSymbolicLink())
  assert.equal(readFileSync(join(big, 'in.txt'), 'utf8'), 'in')
})

test('a large file cut off half way: nothing half-written in place, and the next push continues', async () => {
  const p = join(c.root, 'image')
  const data = randomBytes(LARGE + 8_000_000)
  put(p, 'env.sif', data)
  c.ctl.onInput = (cmd, n) => {
    if (/^cat >/.test(cmd) && n > 12_000_000) (delete c.ctl.onInput, c.dropClients())
  }
  const bad = await c.cli(['push', p, '--in', 'scratch/image'])
  assert.equal(bad.code, 1)
  assert.match(bad.stderr, /run the same command again to continue|connection|closed/i)
  assert.ok(!existsSync(join(c.scratch, 'image/env.sif')))
  const part = join(c.scratch, 'image/.opbs/partial')
  const have = statSync(join(part, readdirSync(part)[0]!)).size
  assert.ok(have > 0 && have < data.length, `partial ${have}`)
  let sent = 0
  c.ctl.onInput = (cmd, n) => void (/^cat >/.test(cmd) && (sent = n))
  await push(p, '--in', 'scratch/image')
  delete c.ctl.onInput
  assert.equal(sent, data.length - have, 'only the rest was sent')
  assert.deepEqual(readFileSync(join(c.scratch, 'image/env.sif')), data)
  assert.equal(readdirSync(part).length, 0)
  assert.equal((await push(p, '--in', 'scratch/image')).sentFiles, 0)
})

test('a damaged partial copy is noticed and sent again from the start', async () => {
  const p = join(c.root, 'image2')
  const data = randomBytes(LARGE + 1000)
  put(p, 'env.sif', data)
  const { partialName, scanProject } = await import('../src/core/transfer.ts')
  const e = (await scanProject(p)).entries[0]!
  const part = join(c.scratch, 'image2/.opbs/partial')
  mkdirSync(part, { recursive: true })
  writeFileSync(join(part, partialName(e)), 'not the same bytes')
  await push(p, '--in', 'scratch/image2')
  assert.deepEqual(readFileSync(join(c.scratch, 'image2/env.sif')), data)
})

test('push refuses: outside the work folders, no destination, a missing folder; dry run touches nothing', async () => {
  const before = c.commands.length
  const out = await c.cli(['push', proj, '--in', '/tmp/elsewhere'])
  assert.equal(out.code, 1)
  assert.match(out.stderr, /not inside a work folder/)
  assert.match((await c.cli(['push', proj, '--in', 'scratch/../../x'])).stderr, /must not contain/)
  assert.equal((await c.cli(['push', proj])).code, 64)
  assert.match((await c.cli(['push', join(c.root, 'nope'), '--in', 'scratch'])).stderr, /not a folder/)
  const dry = await c.cli(['push', proj, '--in', 'scratch/dry', '--dry-run'])
  assert.equal(dry.code, 0)
  assert.match(dry.stdout, /train\.py[\s\S]*Nothing was sent/)
  assert.equal(c.commands.length, before, 'no command ran on the cluster')
})

test('a transfer nobody follows is cancelled; a file that changes while sent fails the push', async () => {
  const { Pushes } = await import('../src/worker/push.ts')
  const p = join(c.root, 'orphan')
  put(p, 'big.bin', randomBytes(LARGE + 1))
  const prof = c.tk.pool.peek('fake')!
  const lonely = new Pushes(50)
  const orig = prof.execStream.bind(prof)
  prof.execStream = (cmd, src, o) => orig(cmd, (async function* () { for await (const x of src) { yield x; await new Promise((r) => setTimeout(r, 40)) } })(), o)
  const s = lonely.start(prof, 'x', { localDir: p, dest: join(c.scratch, 'orphan') })
  assert.throws(() => lonely.start(prof, 'x', { localDir: p, dest: join(c.scratch, 'orphan') }), /still running/)
  for (let i = 0; i < 100 && s.phase !== 'cancelled'; i++) await new Promise((r) => setTimeout(r, 50))
  assert.equal(s.phase, 'cancelled')
  lonely.stop()
  prof.execStream = (cmd, src, o) => orig(cmd, (async function* () { let first = true; for await (const x of src) { yield x; if (first) (first = false, truncateSync(join(p, 'big.bin'), LARGE)) } })(), o)
  const bad = await c.cli(['push', p, '--in', 'scratch/orphan'])
  prof.execStream = orig
  assert.equal(bad.code, 1)
  assert.match(bad.stderr, /changed while it was being sent/)
  assert.ok(!existsSync(join(c.scratch, 'orphan/big.bin')))
})
