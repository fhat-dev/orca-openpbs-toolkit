// Passwords where Orca has no usable key store: a plain file only this account can read, and a
// warning wherever such a password is saved or listed.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'opbs-pw-'))
process.env.OPENPBS_TOOLKIT_HOME = join(root, 'home')
after(() => rmSync(root, { recursive: true, force: true }))
const { passwordStore, filePasswords, passwordFileWarning } = await import('../src/worker/passwords.ts')
const { paths } = await import('../src/core/paths.ts')
const { Toolkit } = await import('../src/worker/service.ts')

function fakeSecrets(o: { keyring: boolean | 'throws'; setFails?: boolean }) {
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
      delete: async (k: string) => void kept.delete(k)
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
