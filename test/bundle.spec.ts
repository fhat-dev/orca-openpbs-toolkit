// The other specs run the TypeScript sources; Orca and the CLI shim run the esbuild bundles in
// dist/. Load those bundles in a fresh Node process so a crash at module load (for example a
// CommonJS dependency reading __dirname, which ESM does not define) fails here, not in Orca.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const dist = fileURLToPath(new URL('../dist/', import.meta.url))
const env = { ...process.env, OPENPBS_TOOLKIT_HOME: mkdtempSync(join(tmpdir(), 'opbs-bundle-')) }

function node(args: string[]) {
  const r = spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 30_000 })
  return { ...r, all: `${r.stdout}\n${r.stderr}` }
}

test('bundle: dist/worker.mjs loads and exports activate/deactivate', () => {
  const url = pathToFileURL(join(dist, 'worker.mjs')).href
  const r = node([
    '--input-type=module',
    '-e',
    `const m = await import(${JSON.stringify(url)});` +
      ' console.log(JSON.stringify({ activate: typeof m.default, deactivate: typeof m.deactivate }))'
  ])
  assert.equal(r.status, 0, r.all)
  assert.deepEqual(JSON.parse(r.stdout.trim().split('\n').at(-1)!), { activate: 'function', deactivate: 'function' })
})

test('bundle: dist/opbs.mjs loads and prints its help', () => {
  const r = node([join(dist, 'opbs.mjs'), '--help'])
  assert.equal(r.status, 0, r.all)
  assert.match(r.stdout, /^opbs \d+\.\d+\.\d+/)
})

test('bundle: dist/ is plain text, with no raw control bytes', () => {
  // Orca's plugin directory refuses binary files, and one raw control byte (esbuild writes
  // '\u0003' in the source as the byte itself) is enough to make a file look binary.
  for (const f of ['worker.mjs', 'opbs.mjs', 'dashboard.js']) {
    const bytes = readFileSync(join(dist, f))
    const at = bytes.findIndex((b) => b < 9 || (b > 13 && b < 32) || b === 127)
    assert.equal(at, -1, `${f} has control byte 0x${bytes[at]?.toString(16)} at ${at}`)
  }
})
