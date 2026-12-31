// opbs run, target and lint: from a project folder to a finished job, without a job script.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { cluster } from './harness.ts'
import { commandFromWords, jobName, parseCommands, renderRun, selectFor, type RunSpec } from '../src/core/runner.ts'

const c = await cluster('run')
after(() => c.stop())
const proj = join(c.root, 'my proj')
mkdirSync(proj)
writeFileSync(join(proj, 'say.sh'), 'echo "said: $1 in $(basename "$PWD")"\n')
writeFileSync(join(proj, 'env.sif'), 'image')
const run = (args: string[], o: { cwd?: string; env?: Record<string, string> } = {}) => c.cli(['run', ...args], { cwd: proj, ...o })
const size = ['--ngpus', '1', '--walltime', '00:10:00']
const ended = async (id: string) => {
  const f = join(c.root, 'pbs', `${/^\d+/.exec(id)![0]}.json`)
  for (let i = 0; i < 80; i++) {
    const r = JSON.parse(readFileSync(f, 'utf8'))
    if (r.state === 'F') return r
    await new Promise((x) => setTimeout(x, 100))
  }
  throw new Error(`${id} did not end`)
}
const spec = (o: Partial<RunSpec> = {}): RunSpec => ({ name: 'x', commands: ['true'], select: '1:ncpus=1', walltime: '1:00:00', gpu: false, setup: [], passEnv: [], cacheDir: '/tmp/c', ...o })

test('commands: words are quoted, a single word is shell, files lose blank and comment lines', () => {
  assert.equal(commandFromWords(['python', 'a b.py', '--x=$HOME', "it's"]), `python 'a b.py' '--x=$HOME' 'it'\\''s'`)
  assert.equal(commandFromWords(['a && b']), 'a && b')
  assert.deepEqual(parseCommands('# sweep\n\n python a.py \r\n  # no\npython b.py # yes\n'), ['python a.py', 'python b.py # yes'])
  assert.equal(jobName('  My run (v2)!'), 'My-run-v2')
  assert.equal(selectFor({ ngpus: 2, ncpus: 8, mem: '64gb' }), '1:ngpus=2:ncpus=8:mem=64gb')
  assert.equal(selectFor({ ngpus: 0 }), '1:ncpus=1')
  assert.throws(() => selectFor({}), /say what the job needs/)
  assert.throws(() => renderRun(spec({ commands: ['src/train.py --lr 1'] })), /write the interpreter first/)
  assert.throws(() => renderRun(spec({ queue: 'a\n#PBS -P x' })), /no spaces/)
})

test('the script: failing commands and setup fail the job, and any quoting survives', () => {
  const sh = (o: Partial<RunSpec>, env = {}) => spawnSync('bash', ['-c', renderRun(spec(o))], { encoding: 'utf8', env: { ...process.env, PBS_O_WORKDIR: proj, ...env } })
  assert.equal(sh({ commands: ['exit 3'] }).status, 3)
  assert.equal(sh({ commands: ['false | cat'] }).status, 1)
  assert.match(sh({ commands: [`printf '%s|' "a  b" 'it'"'"'s' "$((1+1))"`] }).stdout, /a {2}b\|it's\|2\|/)
  const bad = sh({ setup: ['no_such_module_cmd x'], commands: ['echo ran'] })
  assert.equal(bad.status, 2)
  assert.doesNotMatch(bad.stdout, /^ran/m)
  assert.equal(sh({ commands: ['echo one', 'echo two'] }, { PBS_ARRAY_INDEX: '2' }).stdout.trim().split('\n').at(-1), 'two')
  assert.equal(sh({ commands: ['a', 'b'] }, { PBS_ARRAY_INDEX: '9' }).status, 2)
})

test('run: one command, in a snapshot, with a live log; a repeat is refused until --force', async () => {
  const args = ['--in', 'scratch/one', ...size, '--json', '--', 'bash', 'say.sh', 'hello  you']
  const r = await run(args)
  assert.equal(r.code, 0, r.stderr)
  const j = JSON.parse(r.stdout)
  assert.equal(j.project, 'P123')
  assert.ok(j.tee.injected)
  assert.equal((await ended(j.jobId)).exit, 0)
  assert.match(readFileSync(join(c.scratch, '.opbs/live', `${j.jobId}.log`), 'utf8'), /said: hello {2}you in \d{8}T/)
  const again = await run(args)
  assert.equal(again.code, 3)
  assert.match(again.stderr, new RegExp(`submitted 1 min ago as ${j.jobId.replace('.', '\\.')}`))
  assert.equal(readdirSync(join(c.scratch, 'one/.opbs/snapshots')).length, 1, 'refused before anything was sent')
  assert.equal((await run(['--force', ...args])).code, 0)
  writeFileSync(join(proj, 'new.txt'), 'x')
  assert.equal((await run(args)).code, 0, 'a changed project is a new request')
})

test('run: several commands are an array, one each', async () => {
  const r = await run(['--in', 'scratch/many', ...size, '--json', '--cmd', 'bash say.sh a', '--cmd', 'bash say.sh b && echo more'])
  assert.equal(r.code, 0, r.stderr)
  const j = JSON.parse(r.stdout)
  assert.match(j.jobId, /^\d+\[\]\.pbs101$/)
  await ended(j.jobId)
  const log = (i: number) => readFileSync(join(c.scratch, '.opbs/live', j.jobId.replace('[]', `[${i}]`) + '.log'), 'utf8')
  assert.match(log(1), /said: a/)
  assert.doesNotMatch(log(1), /more/)
  assert.match(log(2), /said: b[^\n]*\nmore/)
})

test('run in a container: the whole command inside, GPUs, cache off home, only variables that are set', async () => {
  const bin = join(c.root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'singularity'), '#!/bin/bash\necho "ARGS $*"\necho "KEY=${SINGULARITYENV_KEY-unset} NONE=${SINGULARITYENV_NONE-unset} CACHE=$SINGULARITY_CACHEDIR"\nexec "${@: -3}"\n')
  chmodSync(join(bin, 'singularity'), 0o755)
  c.ctl.env = { PATH: `${bin}:${process.env.PATH}`, KEY: 'k 1' }
  const r = await run(['--in', 'scratch/box', ...size, '--image', 'env.sif', '--pass-env', 'KEY', '--pass-env', 'NONE', '--json', '--', 'echo in && echo "still in"'])
  assert.equal(r.code, 0, r.stderr)
  const j = JSON.parse(r.stdout)
  assert.equal((await ended(j.jobId)).exit, 0)
  const log = readFileSync(join(c.scratch, '.opbs/live', `${j.jobId}.log`), 'utf8')
  assert.match(log, /ARGS exec --nv --bind \S.*:\/workspace --pwd \/workspace env\.sif \/bin\/sh -c echo in && echo "still in"/)
  assert.match(log, new RegExp(`KEY=k 1 NONE=unset CACHE=${c.scratch}/\\.opbs/container/cache`))
  assert.match(log, /NONE is not set on the cluster/)
  c.ctl.env = {}
})

test('targets: made only with a profile and charge code, used only when named, flags win', async () => {
  const t = (...a: string[]) => c.cli(['target', ...a], { cwd: proj })
  assert.equal((await t('init', 'train', '--profile', 'fake')).code, 64)
  assert.match((await t('init', 'train', '--profile', 'nope', '--project', 'P9')).stderr, /no profile "nope"/)
  assert.equal((await t('init', 'train', '--profile', 'fake', '--project', 'P9', '--in', 'scratch/tr', '--ngpus', '2', '--walltime', '02:00:00', '--image', 'env.sif', '--setup', 'module load singularity/4.1.5', '--setup', 'true')).code, 0)
  assert.match((await t('init', 'train', '--profile', 'fake', '--project', 'P1')).stderr, /already has a target/)
  assert.match((await t('list')).stdout, /train +fake +P9 +scratch\/tr +2g/)
  mkdirSync(join(proj, 'sub'))
  const before = c.commands.length
  const dry = await c.cli(['run', '--target', 'train', '--ngpus', '1', '--dry-run', '--json', '--', 'python train.py'], { cwd: join(proj, 'sub') })
  assert.equal(dry.code, 0, dry.stderr)
  const d = JSON.parse(dry.stdout)
  assert.equal(d.project, 'P9')
  assert.equal(d.push.dir.endsWith('my proj'), true, 'the project, not the folder inside it')
  assert.match(d.script, /select=1:ngpus=1\n#PBS -l walltime=02:00:00[\s\S]*module load singularity\/4\.1\.5 \|\|/)
  assert.ok(!c.commands.slice(before).some((x) => /mkdir|qsub|tar/.test(x)), 'nothing written on the cluster')
  assert.match((await run(['--target', 'train', '--profile', 'other', '--dry-run', '--', 'x'])).stderr, /runs on profile fake, but --profile says other/)
  assert.match((await run(['--target', 'none', '--', 'x'])).stderr, /no target "none"/)
  assert.equal((await run(['--', 'x'])).code, 64, 'not used unless named')
  writeFileSync(join(proj, '.openpbs/targets.json'), '{"targets":{"train":{"profile":"fake","gpus":1}}}')
  assert.match((await run(['--target', 'train', '--', 'x'])).stderr, /unknown field "gpus"/)
})

test('run refuses what cannot work, before sending anything; lint reports by file and line', async () => {
  const n = c.commands.length
  assert.match((await run([...size, '--image', 'gone.sif', '--', 'x'])).stderr, /no image gone\.sif/)
  assert.match((await run([...size, '--', 'src/train.py'])).stderr, /write the interpreter first/)
  assert.equal((await run(['--ngpus', '1', '--', 'x'])).code, 64)
  assert.equal((await run([...size, 'python', 'x.py'])).code, 64)
  assert.match((await run([...size, '--', `HF_TOKEN=hf_${'a1B2'.repeat(6)} python x.py`])).stderr, /looks like a Hugging Face token[\s\S]*not submitted/)
  assert.equal(c.commands.length, n)
  const f = join(c.root, 'bad.pbs')
  writeFileSync(f, '#!/bin/bash\n#PBS -N x\n#PBS -o out_%j.log\ntrue\n')
  const l = await c.cli(['lint', f])
  assert.equal(l.code, 1)
  assert.match(l.stdout, /bad\.pbs:3: error slurm-filename/)
  const s = await c.cli(['submit', f, '--in', 'scratch/bad'])
  assert.equal(s.code, 0, 'submit only warns')
  assert.match(s.stderr, /bad\.pbs:3: error slurm-filename/)
  assert.ok(existsSync(join(c.scratch, 'bad')))
})
