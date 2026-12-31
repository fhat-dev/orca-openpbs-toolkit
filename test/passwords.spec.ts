// Passwords where Orca has no usable key store: a plain file only this account can read, and a
// warning wherever such a password is saved or listed.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, rmSync, statSync, writeFileSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'opbs-pw-'))
process.env.OPENPBS_TOOLKIT_HOME = join(root, 'home')
after(() => rmSync(root, { recursive: true, force: true }))
const { passwordStore, filePasswords, passwordFileWarning, PasswordFileUnreadable } = await import('../src/worker/passwords.ts')
const { startBroker } = await import('../src/core/broker.ts')
const { paths } = await import('../src/core/paths.ts')
const { Toolkit } = await import('../src/worker/service.ts')

function fakeSecrets(o: { keyring: boolean | 'throws'; setFails?: boolean; deleteFails?: boolean }) {
  const kept = new Map<string, string>()
  return {
    kept,
    api: {
      keyring: async () => {
        if (o.keyring === 'throws') throw new Error('no host')
        return o.keyring
      },
      get: async (k: string) => kept.get(k) ?? null,
      set: async (k: string, v: string) => {
        if (o.setFails) throw new Error('the login keyring is locked')
        kept.set(k, v)
      },
      delete: async (k: string) => {
        if (o.deleteFails) throw new Error('the key store refused')
        kept.delete(k)
      }
    }
  }
}

test('no key store: the password goes to a file only this account can read', { skip: process.platform === 'win32' }, async () => {
  const { api, kept } = fakeSecrets({ keyring: false })
  const store = passwordStore(api)
  assert.equal(await store.set('hpc', 'secret-1'), 'file')
  assert.equal(kept.size, 0)
  assert.equal(await store.get('hpc'), 'secret-1')
  assert.equal(store.inFile('hpc'), true)
  assert.equal(statSync(paths.passwords()).mode & 0o777, 0o600, 'file 0600')
  assert.equal(statSync(paths.home()).mode & 0o777, 0o700, 'folder 0700')
  await store.delete('hpc')
  assert.equal(await store.get('hpc'), null)
  assert.equal(store.inFile('hpc'), false)
})

test('a key store that refuses the secret (locked keyring) falls back to the file', async () => {
  const logs: string[] = []
  const store = passwordStore(fakeSecrets({ keyring: true, setFails: true }).api, (m) => logs.push(m))
  assert.equal(await store.set('locked', 'pw'), 'file')
  assert.equal(await store.get('locked'), 'pw')
  assert.match(logs.join('\n'), /could not store it in the key store/)
  // Asking Orca about its key store failing is treated as "none" too.
  assert.equal(await passwordStore(fakeSecrets({ keyring: 'throws' }).api).set('nohost', 'pw'), 'file')
  for (const n of ['locked', 'nohost']) filePasswords.delete(n)
})

test('with a key store the password stays out of the file, and an old file copy goes', async () => {
  filePasswords.set('moved', 'old')
  const { api, kept } = fakeSecrets({ keyring: true })
  const store = passwordStore(api)
  assert.equal(await store.set('moved', 'new'), 'keyring')
  assert.equal(kept.get('password:moved'), 'new')
  assert.equal(store.inFile('moved'), false, 'the plain copy is removed')
  assert.equal(await store.get('moved'), 'new')
  await store.delete('moved')
  assert.equal(kept.size, 0)
})

test('the panel and the CLI get the warning for passwords kept in the file', async () => {
  const store = passwordStore(fakeSecrets({ keyring: false }).api)
  const tk = new Toolkit({
    getPassword: (p) => store.get(p),
    setPassword: async (p, pw) => void (await store.set(p, pw)),
    deletePassword: (p) => store.delete(p),
    passwordInFile: (p) => store.inFile(p),
    passwordKeyring: () => store.keyring(),
    getLocks: async () => [],
    setLocks: async () => {},
    settings: async () => ({ pollMinutes: 60 }),
    notify: () => {},
    statusBar: () => {},
    changed: () => {},
    log: () => {}
  })
  await tk.saveProfile({ name: 'srv', host: 'login.example.org', user: 'me', auth: 'password', pbsServers: ['pbs1'], projects: [], enabled: false }, 'pw')
  await tk.saveProfile({ name: 'bykey', host: 'login.example.org', user: 'me', auth: 'key', pbsServers: ['pbs1'], projects: [], enabled: false })
  const st = await tk.panelState()
  assert.equal(st.passwordFileWarning, passwordFileWarning(), 'warned before a password is typed')
  assert.match(st.profiles.find((p) => p.name === 'srv')?.passwordWarning ?? '', /unencrypted in .*passwords\.json.*root/)
  assert.equal(st.profiles.find((p) => p.name === 'bykey')?.passwordWarning, undefined)
  const h = tk.brokerHandlers()
  const listed = (await h.profiles!({})) as { profiles: { name: string; passwordWarning?: string }[] }
  assert.ok(listed.profiles.find((p) => p.name === 'srv')?.passwordWarning)
  const set = (await h['profile.password']!({ name: 'srv', password: 'pw2' })) as { passwordWarning?: string }
  assert.ok(set.passwordWarning, 'set-password says where it went')
  assert.ok(!JSON.stringify(st).includes('pw2') && !JSON.stringify(listed).includes('"pw"'), 'the password itself is never sent')
  tk.stop()
})

// ---------------------------------------------------------------- review findings

test('a: a newer password in the file wins over an older key-store copy, which is removed', async () => {
  const o = { keyring: true as boolean | 'throws', setFails: false }
  const { api, kept } = fakeSecrets(o)
  const store = passwordStore(api)
  assert.equal(await store.set('stale', 'A'), 'keyring')
  o.setFails = true // the keyring locks
  assert.equal(await store.set('stale', 'B'), 'file')
  assert.equal(await store.get('stale'), 'B', 'the new password is the one sent')
  assert.equal(kept.has('password:stale'), false, 'the old key-store copy is gone')
  filePasswords.delete('stale')
})

test('b: set-password against a worker that returns nothing (older plugin) does not crash', async () => {
  const b = await startBroker({ 'profile.password': async () => undefined, 'profile.test': async () => ({ ok: true, message: 'ok' }) })
  try {
    const cli = fileURLToPath(new URL('../src/cli/opbs.ts', import.meta.url))
    const child = spawn(process.execPath, [cli, 'profile', 'set-password', 'srv', '--password-stdin'], { env: { ...process.env } })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    child.stdin.end('pw\n')
    const code = await new Promise<number | null>((r) => child.on('close', r))
    assert.equal(code, 0, err)
    assert.match(out, /password stored/)
  } finally {
    b.stop()
  }
})

test('c: a profile named like an Object property is not "in the file"', () => {
  for (const n of ['constructor', 'tostring', '__proto__']) {
    assert.equal(filePasswords.has(n), false, n)
    assert.equal(filePasswords.get(n), null, n)
  }
  filePasswords.set('constructor', 'pw')
  assert.equal(filePasswords.get('constructor'), 'pw')
  filePasswords.delete('constructor')
  assert.equal(filePasswords.has('constructor'), false)
})

test('d: switching a profile to key login drops its stored password and its warning', async () => {
  const store = passwordStore(fakeSecrets({ keyring: false }).api)
  const tk = new Toolkit({
    getPassword: (p) => store.get(p),
    setPassword: async (p, pw) => void (await store.set(p, pw)),
    deletePassword: (p) => store.delete(p),
    passwordInFile: (p) => store.inFile(p),
    passwordKeyring: () => store.keyring(),
    getLocks: async () => [],
    setLocks: async () => {},
    settings: async () => ({ pollMinutes: 60 }),
    notify: () => {},
    statusBar: () => {},
    changed: () => {},
    log: () => {}
  })
  const base = { name: 'sw', host: 'login.example.org', user: 'me', pbsServers: ['pbs1'], projects: [], enabled: false }
  await tk.saveProfile({ ...base, auth: 'password' }, 'pw')
  assert.equal(store.inFile('sw'), true)
  await tk.saveProfile({ ...base, auth: 'key' })
  assert.equal(store.inFile('sw'), false, 'the plain-text password is removed')
  const st = await tk.panelState()
  assert.equal(st.profiles.find((p) => p.name === 'sw')?.passwordWarning, undefined)
  // And a key profile whose name happens to be in the file is never shown as "password (file)".
  filePasswords.set('sw', 'leftover')
  assert.equal(tk.passwordWarning({ name: 'sw', auth: 'key' }).passwordWarning, undefined)
  filePasswords.delete('sw')
  tk.stop()
})

test('e: removing a password passes on a key-store failure while a key store is in use', async () => {
  const logs: string[] = []
  const { api, kept } = fakeSecrets({ keyring: true, deleteFails: true })
  kept.set('password:rm', 'x')
  await assert.rejects(passwordStore(api, (m) => logs.push(m)).delete('rm'), /refused/)
  assert.match(logs.join('\n'), /could not remove it from the key store/)
  // Without a key store there is nothing there to fail on.
  await passwordStore(fakeSecrets({ keyring: false, deleteFails: true }).api).delete('rm')
})

test('f: an unreadable password file is never overwritten', async () => {
  filePasswords.set('keep', 'precious')
  const good = readFileSync(paths.passwords(), 'utf8')
  writeFileSync(paths.passwords(), good.slice(0, good.length - 3)) // truncated
  const store = passwordStore(fakeSecrets({ keyring: false }).api)
  await assert.rejects(store.set('other', 'pw'), PasswordFileUnreadable)
  assert.throws(() => filePasswords.delete('keep'), PasswordFileUnreadable)
  assert.equal(readFileSync(paths.passwords(), 'utf8'), good.slice(0, good.length - 3), 'left as it was')
  writeFileSync(paths.passwords(), good)
  assert.equal(filePasswords.get('keep'), 'precious')
  filePasswords.delete('keep')
})
