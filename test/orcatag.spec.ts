// The Orca project a job carries in its own environment (OPBS_ORCA).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const root = mkdtempSync(join(tmpdir(), 'opbs-tag-'))
process.env.OPENPBS_TOOLKIT_HOME = join(root, 'home')
after(() => rmSync(root, { recursive: true, force: true }))
const { encodeOrcaTag, decodeOrcaTag, addOrcaTag } = await import('../src/core/orcatag.ts')
const { Toolkit } = await import('../src/worker/service.ts')
import type { Job } from '../src/core/types.ts'

const origin = { projectId: 'f15f9620-1550-4308-8054-8e8d802be790', project: 'ab-initio-phase-field-models', workspaceId: 'f15f9620::/home/u/Workspace/ab', workspace: 'develop', branch: 'develop', at: 1797486627492 }

test('tag: round trip, safe characters, no workspace path when the project names the job', () => {
  const v = encodeOrcaTag(origin)!
  assert.match(v, /^[A-Za-z0-9_-]+$/)
  assert.equal(Buffer.from(v, 'base64url').toString().includes('/home/u'), false)
  assert.deepEqual(decodeOrcaTag(v), { ...origin, workspaceId: `tag:${origin.projectId}` })
  const folder = { ...origin, projectId: null, project: 'scratch', branch: null }
  assert.deepEqual(decodeOrcaTag(encodeOrcaTag(folder)!), folder)
  const uni = { ...origin, project: 'phase-field 相场' }
  assert.equal(decodeOrcaTag(encodeOrcaTag(uni)!)?.project, 'phase-field 相场')
  // Long names are cut so the tag always decodes; an id too long for a tag gives none.
  const long = { ...origin, project: '相'.repeat(300), workspace: 'ω'.repeat(300), branch: 'b'.repeat(300) }
  assert.equal(decodeOrcaTag(encodeOrcaTag(long)!)?.project, '相'.repeat(80))
  assert.equal(decodeOrcaTag(encodeOrcaTag(long)!)?.nameCut, true, 'marked as cut: never matched by name')
  assert.equal(decodeOrcaTag(encodeOrcaTag(origin)!)?.nameCut, undefined)
  assert.equal(encodeOrcaTag({ ...origin, projectId: 'x'.repeat(301) }), null)
})

test('tag: anything else is not an origin', () => {
  for (const bad of [undefined, '', 'short', 'not base64!', Buffer.from('{"v":2}').toString('base64url'), Buffer.from('nope').toString('base64url'), Buffer.from(JSON.stringify({ v: 1, p: null, n: 'x', s: 'y', t: 1 })).toString('base64url'), Buffer.from(JSON.stringify({ v: 1, p: 'a', n: 'x\u0007', s: 'y', t: 1 })).toString('base64url')]) {
    assert.equal(decodeOrcaTag(bad), null, String(bad))
  }
})

test('tag: added as its own -v only when nothing the person asked for can change; else why not', () => {
  let args: string[] = ['-q', 'normal']
  assert.equal(addOrcaTag(args, '#PBS -N x\n', origin), true)
  assert.equal(args[0], '-v')
  assert.match(args[1]!, /^OPBS_ORCA=[A-Za-z0-9_-]+$/)
  for (const given of [['-v', 'A=1'], ['-vA=1'], ['-N', 'x', '-v', 'A=1'], ['-v', 'A=1', '-vB=2'], ['-Y'], ['-Ix'], ['-v', 'OPBS_ORCA'], ['-C', '#X'], ['-C#X'], ['-VC#SITE'], ['-Vv', 'A=1']]) {
    args = [...given]
    assert.equal(typeof addOrcaTag(args, '', origin), 'string', given.join(' '))
    assert.deepEqual(args, given)
  }
  for (const script of ['#PBS -v FOO=1\n', '#PBS -vFOO=1\n', '#PBS -VvFOO=1\n', '#PBS "-v" FOO=1\n', "#PBS '-v' FOO=1\n", '#!/bin/bash\n#PBS -l walltime=1:00:00 -v FOO=1\n', 'echo $OPBS_ORCA\n']) {
    args = []
    assert.equal(typeof addOrcaTag(args, script, origin), 'string', script)
    assert.deepEqual(args, [])
  }
  assert.match(String(addOrcaTag([], '#PBS -vFOO=1\n', origin)), /own -v/)
  assert.equal(addOrcaTag([], '', null), false)
  // -V (export the whole environment) is not -v; a name like dev-v1 is not an option.
  args = ['-V']
  assert.equal(addOrcaTag(args, '#PBS -V\n#PBS -N dev-v1\n', origin), true)
  // Values are read as qsub (getopt) reads them: never as options, joined or not.
  for (const given of [['-Nvideo'], ['-lvmem=2gb'], ['-l', 'vmem=2gb'], ['-o', '-v-output'], ['-Ilselect=1:vnode=a'], ['-W', 'depend=afterok:1', '--', '-v']]) {
    args = [...given]
    assert.equal(addOrcaTag(args, '', origin), true, given.join(' '))
  }
  for (const script of ['#PBS -Nvideo\n', '#PBS -l vmem=2gb -N "a -v b"\n', "#PBS -lvmem=2gb\n#PBS -o '-v'\n"]) {
    assert.equal(addOrcaTag([], script, origin), true, script)
  }
  assert.match(String(addOrcaTag([], '#PBS -N "open\n', origin)), /open quote/)
  // Indented directives count too.
  assert.match(String(addOrcaTag([], '#!/bin/bash\n  #PBS -v MODE=analysis\n', origin)), /own -v/)
  assert.match(String(addOrcaTag([], '\t#PBS -Ntest \\\n-v FOO=1\n', origin)), /backslash/)
  // A continuation or an escape: qsub would read a -v here, so the tag stays out.
  for (const script of ['#PBS -Ntest \\\n#PBS -v FOO=1\n', '#PBS -Ntest \\\n-v FOO=1\n', '#PBS \\-v FOO=1\n']) {
    args = []
    assert.match(String(addOrcaTag(args, script, origin)), /backslash/, script)
    assert.deepEqual(args, [])
  }
})

test('a carried project id this computer does not know: only a unique same-named project on another host is taken', async () => {
  const projects = [
    { id: 'laptop-analysis', name: 'analysis', hostId: 'local' },
    { id: 'vega-ab', name: 'ab-initio', hostId: 'runtime:vega' },
    { id: 'box-sim', name: 'sim', hostId: 'ssh:box' },
    { id: 'vega-sim', name: 'sim', hostId: 'runtime:vega' }
  ]
  const tk = new Toolkit({ getPassword: async () => null, setPassword: async () => {}, deletePassword: async () => {}, getLocks: async () => [], setLocks: async () => {}, settings: async () => ({ pollMinutes: 60 }), notify: () => {}, statusBar: () => {}, changed: () => {}, log: () => {}, projects: async () => projects })
  const job = (projectId: string, project: string): Job => {
    const tag = { projectId, project, workspaceId: `tag:${projectId}`, workspace: 'w', branch: null, at: 1 }
    return { id: '1.pbs', orca: tag, orcaTag: tag } as unknown as Job
  }
  const jobs = [job('their-ab', 'ab-initio'), job('their-analysis', 'analysis'), job('their-sim', 'sim'), job('vega-ab', 'ab-initio'), job('their-cut', 'ab-initio')]
  jobs[4]!.orca!.nameCut = true
  await (tk as unknown as { alignTags(j: Job[]): Promise<void> }).alignTags(jobs)
  assert.equal(jobs[0]!.orca?.projectId, 'vega-ab', 'the one remote project of that name')
  assert.equal(jobs[1]!.orca?.projectId, 'their-analysis', 'never a project on this computer')
  assert.equal(jobs[2]!.orca?.projectId, 'their-sim', 'two remote candidates: left as carried')
  assert.equal(jobs[3]!.orca?.projectId, 'vega-ab', 'a known id stays')
  assert.equal(jobs[4]!.orca?.projectId, 'their-cut', 'a cut name is not a name to match by')
  tk.stop()
})
