import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lintDef, lintFile, lintScript, renderFinding } from '../src/core/lint.ts'

const codes = (t: string, o = {}) => lintScript(t, o).map((f) => `${f.line}:${f.severity[0]}:${f.code}`)

test('a sound script has nothing to report', () => {
  assert.deepEqual(codes('#!/bin/bash\n#PBS -N x\n#PBS -o logs/\n#PBS -l select=1:ngpus=1\ncd "$PBS_O_WORKDIR"\nexport HF_TOKEN="$HF_TOKEN"\nexport APPTAINER_CACHEDIR=/scratch/c\napptainer exec a.sif python task-runner-2-final-version.py\n'), [])
})

test('secrets are errors, in #PBS lines and comments too, and never repeated', () => {
  // Made up here, in pieces, so this file holds nothing that looks like a key.
  const key = ['sk', 'ant', 'api03', 'A1b2C3d4E5f6G7h8'].join('-')
  const hf = `hf_${'a1B2'.repeat(6)}`
  const text = `#PBS -v WANDB_API_KEY=${'0a1b2c3d'.repeat(4)}\n# old: ${key}\nexport HF_TOKEN=${hf}\nexport API_KEY=your_api_key_goes_here\nexport HF_TOKEN=/run/secrets/hf_token_file\n`
  const f = lintScript(text)
  assert.deepEqual(f.map((x) => [x.line, x.severity, x.code]), [[1, 'error', 'secret'], [2, 'error', 'secret'], [3, 'error', 'secret']])
  for (const x of f) for (const s of [key, hf, '0a1b2c3d']) assert.ok(!renderFinding('a', x).includes(s))
})

test('Slurm habits, output in home, container cache, bare PBS tools', () => {
  assert.deepEqual(codes('#!/bin/bash\n#SBATCH --gres=gpu:1\n#SBATCH -t 1\necho $SLURM_ARRAY_TASK_ID\n'), ['2:e:slurm-directive', '4:w:slurm-variable'])
  assert.deepEqual(codes('#PBS -o logs/job_%j.out\n#PBS -e pbs1:/home/me/err/\nqsub next.pbs\nsingularity exec a.sif x\n', { home: '/home/me' }), ['1:e:slurm-filename', '2:w:log-in-home', '3:w:pbs-not-on-path', '4:w:container-cache'])
  assert.deepEqual(codes('#PBS -o $HOME/logs/\napptainer run a.sif\n', { scratch: false }), [], 'home is the only work folder')
})

test('container definitions', () => {
  const def = 'Bootstrap: docker\nFrom: nvidia/cuda:13.0-runtime\n%files\n  .venv /app/.venv\n%post\n  export UV_CACHE_DIR=/root/.cache/uv\n  pip install flash-attn\n  rm -rf /root/.cache/uv\n'
  assert.deepEqual(lintDef(def, { maxCuda: '12.8' }).map((f) => f.code).sort(), ['cache-not-created', 'copies-venv', 'cuda-too-new', 'deletes-cache', 'no-runscript', 'runtime-image'])
  assert.ok(!lintDef(def).some((f) => f.code === 'cuda-too-new'), 'no ceiling known: nothing said')
  assert.ok(!lintDef(def.replace('13.0', '12.4'), { maxCuda: '12.8' }).some((f) => f.code === 'cuda-too-new'))
  assert.equal(lintFile('x.def', '%runscript\n').length, 0)
  assert.deepEqual(lintDef('Bootstrap: docker\nFrom: ubuntu\n%setup\n  mkdir -p "$APPTAINER_ROOTFS/root/.cache/uv"\n%post\n  export UV_CACHE_DIR=/root/.cache/uv\n%runscript\n  exec "$@"\n'), [])
})
