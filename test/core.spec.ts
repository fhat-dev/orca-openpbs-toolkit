import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { batchScript, parseSections } from '../src/core/collect.ts'
import { injectTee, parseLogRead, pbsOutputFile } from '../src/core/livelog.ts'
import { detectEvents, sameJob, type WatchesFile } from '../src/core/events.ts'
import type { Job } from '../src/core/types.ts'
import { execFileSync } from 'node:child_process'

process.env.OPENPBS_TOOLKIT_HOME = mkdtempSync(join(tmpdir(), 'opbs-test-'))

test('batch script sections survive odd output, run in real sh', () => {
  const script = batchScript([
    { name: 'a', argv: ['sh', '-c', 'echo "{\\"x\\":1}"; echo warn >&2; exit 3'] },
    { name: 'b', argv: ['printf', '%s', "it's @@OPBS fine"] }
  ])
  const out = execFileSync('bash', ['-s'], { input: 'echo login banner noise\n' + script }).toString()
  const s = parseSections(out)
  assert.equal(s.get('a')?.rc, 3)
  assert.equal(s.get('a')?.stdout.trim(), '{"x":1}')
  assert.equal(s.get('a')?.stderr.trim(), 'warn')
  assert.equal(s.get('b')?.stdout, "it's @@OPBS fine")
})

test('tee preamble goes after the #PBS block and refuses non-bash', () => {
  const r = injectTee('#!/bin/bash\n#PBS -N x\n\n# note\n#PBS -l walltime=1:00:00\npython train.py\n', '/scratch/u/.opbs/live')
  assert.ok(r.injected)
  const lines = r.script.split('\n')
  assert.ok(lines.indexOf('#PBS -l walltime=1:00:00') < lines.findIndex((l) => l.includes('exec > >(tee')))
  assert.ok(lines.findIndex((l) => l.includes('exec > >(tee')) < lines.indexOf('python train.py'))
  assert.equal(injectTee(r.script, '/x').injected, false, 'idempotent')
  const sh = injectTee('#!/bin/sh\necho hi\n', '/x')
  assert.equal(sh.injected, false)
  assert.equal(pbsOutputFile('hpc-login:/scratch/u/logs/', '1.pbs101', 'OU'), '/scratch/u/logs/1.pbs101.OU')
  assert.deepEqual(parseLogRead('@@LOG live 12 /a/b.log\nhello\n'), { source: 'live', size: 12, path: '/a/b.log', text: 'hello\n' })
})

const job = (state: string, extra: Partial<Job> = {}): Job => ({
  id: '100.pbs101',
  name: 'train',
  owner: 'u',
  state,
  queue: 'aiq1',
  pbsServer: 'pbs102',
  requested: { walltimeS: 1000, ngpus: 1, ncpus: 16 },
  used: { walltimeS: 10 },
  nodes: ['gpu001'],
  isArray: false,
  subjobs: [],
  gpuUsage: [],
  fromHistory: true,
  ...extra
})

test('watch lifecycle: queued -> started -> walltime warning -> finished', () => {
  const f: WatchesFile = { version: 1, watches: [{ jobId: '100', profile: 'p', createdAt: Date.now(), terminalId: 't1' }] }
  assert.deepEqual(detectEvents(f, 'p', [job('Q')]), [])
  assert.equal(f.watches[0]!.jobId, '100.pbs101', 'bare id resolved to the full id')
  const started = detectEvents(f, 'p', [job('R')])
  assert.deepEqual(started.map((e) => e.kind), ['started'])
  const warn = detectEvents(f, 'p', [job('R', { used: { walltimeS: 950 } })])
  assert.deepEqual(warn.map((e) => e.kind), ['walltime-warning'])
  assert.deepEqual(detectEvents(f, 'p', [job('R', { used: { walltimeS: 960 } })]), [], 'warning fires once')
  const fin = detectEvents(f, 'p', [job('F', { exitStatus: 137, comment: 'killed' })])
  assert.equal(fin[0]!.kind, 'finished')
  assert.match(fin[0]!.text, /exit 137 .*out of memory/)
  assert.match(fin[0]!.text, /opbs log 100\.pbs101/)
  assert.equal(f.watches[0]!.done, true)
  assert.deepEqual(detectEvents(f, 'p', [job('F')]), [], 'done watches stay quiet')
})

test('job id matching', () => {
  assert.ok(sameJob('123.pbs101', '123'))
  assert.ok(sameJob('123[].pbs101@pbs102', '123[].pbs101'))
  assert.ok(!sameJob('123.pbs101', '124.pbs101'))
})
