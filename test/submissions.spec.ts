// Snapshots per run, and never running a request twice when qsub's answer is lost.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cluster } from './harness.ts'

const c = await cluster('subs')
after(() => c.stop())
c.tk.lookupDelays = [0, 300]
const proj = join(c.root, 'proj')
mkdirSync(proj)
writeFileSync(join(proj, 'value.txt'), 'first')
writeFileSync(join(proj, 'big.txt'), 'same in both')
const script = join(proj, 'job.pbs')
writeFileSync(script, '#!/bin/bash\n#PBS -N snap\ncat value.txt\n')
const jobs = () => (existsSync(join(c.root, 'pbs')) ? readdirSync(join(c.root, 'pbs')).filter((f) => f.endsWith('.json')).length : 0)
const ended = async (id: string) => {
  for (let i = 0; i < 60; i++) {
    const r = JSON.parse(readFileSync(join(c.root, 'pbs', `${/^\d+/.exec(id)![0]}.json`), 'utf8'))
    if (r.state === 'F') return r
    await new Promise((x) => setTimeout(x, 100))
  }
  throw new Error(`${id} did not end`)
}

test('submit --push: a queued job runs the project as it was submitted', async () => {
  const args = ['submit', script, '--push', '--in', 'scratch/exp', '--json']
  const a = await c.cli(args, { cwd: proj })
  assert.equal(a.code, 0, a.stderr)
  const first = JSON.parse(a.stdout)
  // Edited, and submitted again, while the first is still queued.
  writeFileSync(join(proj, 'value.txt'), 'second')
  const b = await c.cli(args, { cwd: proj })
  assert.equal(b.code, 0, b.stderr)
  const second = JSON.parse(b.stdout)
  assert.notEqual(first.workdir, second.workdir)
  assert.match(first.workdir, /\/exp\/.opbs\/snapshots\/\d{8}T\d{6}Z-[0-9a-f]{8}$/)
  for (const [r, want] of [[first, 'first'], [second, 'second']] as const) {
    assert.equal((await ended(r.jobId)).exit, 0)
    assert.match(readFileSync(join(r.workdir, `${r.jobId}.OU`), 'utf8'), new RegExp(`^${want}`, "m"))
  }
  assert.deepEqual(readdirSync(join(first.workdir, '..')).filter((n) => n.endsWith('.partial')), [])
})

test('snapshots share unchanged files, unless --copy', async () => {
  const old = new Date('2026-01-01T00:00:00Z')
  const { utimesSync } = await import('node:fs')
  utimesSync(join(proj, 'big.txt'), old, old)
  const go = async (...extra: string[]) => JSON.parse((await c.cli(['submit', script, `--push=${proj}`, '--in', 'scratch/links', '--json', '--force', ...extra])).stdout).workdir as string
  const [a, b, copy] = [await go(), await go(), await go('--copy')]
  const ino = (d: string) => statSync(join(d, 'big.txt')).ino
  assert.equal(ino(a), ino(b))
  assert.notEqual(ino(b), ino(copy))
  assert.equal(statSync(join(copy, 'big.txt')).mtimeMs, old.getTime())
})

test('qsub times out after making the job: the job is found, reported once and never made twice', async () => {
  c.tk.qsubTimeoutMs = 1200
  c.ctl.env = { FAKE_QSUB_MUTE_MS: '4000' }
  const before = jobs()
  const r = await c.cli(['submit', script, '--in', 'scratch/slow', '--json'])
  assert.equal(r.code, 0, r.stderr)
  assert.match(JSON.parse(r.stdout).jobId, /^\d+\.pbs101$/)
  assert.ok(JSON.parse(r.stdout).watch, 'and it is watched like any other')
  assert.equal(jobs(), before + 1)
  c.ctl.env = {}
  c.tk.qsubTimeoutMs = 120_000
})

test('the connection drops while qsub runs: the same', async () => {
  c.ctl.env = { FAKE_QSUB_MUTE_MS: '3000' }
  const before = jobs()
  const run = c.cli(['submit', script, '--in', 'scratch/drop', '--json'])
  for (let i = 0; i < 100 && jobs() === before; i++) await new Promise((r) => setTimeout(r, 50))
  await new Promise((r) => setTimeout(r, 100))
  c.dropClients()
  const r = await run
  c.ctl.env = {}
  assert.equal(r.code, 0, r.stderr)
  assert.equal(jobs(), before + 1)
})

test('no answer and no job found: "unknown", exit 3; the same request is refused until --force', async () => {
  c.tk.qsubTimeoutMs = 300
  c.ctl.env = { FAKE_QSUB_MUTE_MS: '2500', FAKE_QSTAT_HIDE: '1' }
  const args = ['submit', script, '--in', 'scratch/unknown']
  const before = jobs()
  const a = await c.cli(args)
  assert.equal(a.code, 3)
  assert.match(a.stderr, /may still have been submitted/)
  c.tk.qsubTimeoutMs = 120_000
  c.ctl.env = { FAKE_QSTAT_HIDE: '1' }
  const b = await c.cli(args)
  assert.equal(b.code, 3)
  assert.match(b.stderr, /got no answer; no job from it was found/)
  assert.equal((await c.cli(['submit', script, '--in', 'scratch/other'])).code, 0, 'a different request is not held up')
  // PBS lists it after all.
  c.ctl.env = {}
  const d = await c.cli(args)
  assert.equal(d.code, 3)
  assert.match(d.stderr, /did become a job: \d+\.pbs101/)
  assert.equal(jobs(), before + 2)
  assert.equal((await c.cli([...args, '--force'])).code, 0)
  assert.equal(jobs(), before + 3)
  assert.equal((await c.cli(args)).code, 0, 'plain submit may repeat a request that was answered')
})

test('a refused qsub is a plain failure and may be tried again', async () => {
  const bad = ['submit', script, '--in', 'scratch/refused', '--project', '']
  for (let i = 0; i < 2; i++) assert.equal((await c.cli(bad)).code, 1)
})

test('records follow a renamed profile and go with a removed one', async () => {
  const s = await import('../src/core/submissions.ts')
  const x = s.beginSubmission({ profile: 'a', hash: 'h', script: '/s' })
  const look = (p: string, recent = false, now?: number) => s.earlierSubmission(p, 'h', { recent, running: new Set(), now })
  assert.equal(look('a')?.id, x.id)
  s.renameSubmissions('a', 'b')
  assert.equal(look('a'), null)
  s.settleSubmission(x.id, 'submitted', '1.s')
  assert.equal(look('b'), null)
  assert.equal(look('b', true)?.jobId, '1.s')
  assert.equal(look('b', true, Date.now() + s.REPEAT_MS), null)
  s.forgetSubmissions('b')
  assert.equal(look('b', true), null)
})
