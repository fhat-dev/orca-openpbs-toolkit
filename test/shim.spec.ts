// The opbs launcher: which executable runs the CLI, and that the scripts really run it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { cmdLauncher, scriptRuntimes, shLauncher } from '../src/worker/shim.ts'

test('launcher: Orca\'s compiled runtime runs no script, so its Electron executable is used', () => {
  const mac = '/Applications/Orca.app/Contents/Resources/runtime/bun-aot/orca-runtime'
  assert.deepEqual(scriptRuntimes({ execPath: mac, platform: 'darwin', env: {}, bun: '1.5.0' }), ['/Applications/Orca.app/Contents/MacOS/Orca'])
  assert.deepEqual(scriptRuntimes({ execPath: 'C:\\Orca\\resources\\runtime\\bun-aot\\orca-runtime.exe', platform: 'win32', env: {}, bun: '1.5.0' }), ['C:\\Orca\\Orca.exe'])
  assert.deepEqual(scriptRuntimes({ execPath: '/data/aot/orca-runtime', platform: 'linux', env: { ORCA_CLI_BIN_DIR: '/opt/Orca/resources/bin' }, bun: '1.5.0' }), ['/opt/Orca/orca-ide', '/opt/Orca/orca'])
  assert.deepEqual(scriptRuntimes({ execPath: '/x/Orca', platform: 'darwin', env: {} }), ['/x/Orca'], 'Electron or Node: itself')
})

test('launcher: skips a missing runtime, falls back to node, keeps arguments and exit status', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), "opbs shim '"))
  const cli = join(dir, 'cli.mjs')
  writeFileSync(cli, 'console.log(JSON.stringify(process.argv.slice(2))); process.exit(7)')
  const sh = join(dir, 'opbs')
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'node'), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`)
  chmodSync(join(bin, 'node'), 0o755)
  for (const runtimes of [[process.execPath], [join(dir, 'gone')]]) {
    writeFileSync(sh, shLauncher(cli, runtimes))
    const r = spawnSync('/bin/sh', [sh, 'a b', '$x', '--', "it's"], { encoding: 'utf8', env: { PATH: bin } })
    assert.equal(r.status, 7, r.stderr)
    assert.deepEqual(JSON.parse(r.stdout), ['a b', '$x', '--', "it's"])
  }
  const none = spawnSync('/bin/sh', [sh], { encoding: 'utf8', env: { PATH: '/nonexistent' } })
  assert.equal(none.status, 5)
  assert.match(none.stderr, /install Node 22/)
  assert.match(cmdLauncher('C:\\p\\opbs.mjs', ['C:\\Orca\\Orca.exe']), /if not exist "C:\\Orca\\Orca.exe" goto next0\r\n"C:\\Orca\\Orca.exe" "C:\\p\\opbs.mjs" %\*/)
})
