// Removing a profile: nothing of it is left for a later profile that reuses the name.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'opbs-rm-'))
process.env.OPENPBS_TOOLKIT_HOME = join(root, 'home')
after(() => rmSync(root, { recursive: true, force: true }))
const { loadProfiles, saveProfiles } = await import('../src/core/profiles.ts')
const { paths } = await import('../src/core/paths.ts')
const { readLatest, writeLatest } = await import('../src/core/store.ts')
const { recordEvents, readEvents } = await import('../src/core/events.ts')
const { recordOrigin, originsFor } = await import('../src/core/origins.ts')
const { Toolkit } = await import('../src/worker/service.ts')
import type { JobEvent, Snapshot } from '../src/core/types.ts'

function toolkit() {
  const secrets = new Map<string, string>()
  let gate: Promise<void> | null = null
  let failDelete = false
  const tk = new Toolkit({
    getPassword: async (p) => secrets.get(p) ?? null,
    setPassword: async (p, pw) => void secrets.set(p, pw),
    deletePassword: async (p) => {
      if (gate) await gate
      if (failDelete) throw new Error('the key store refused')
      secrets.delete(p)
    },
    getLocks: async () => [],
    setLocks: async () => {},
    settings: async () => ({ pollMinutes: 60 }),
    notify: () => {},
    statusBar: () => {},
    changed: () => {},
    log: () => {}
  })
  const hold = () => {
    let release!: () => void
    gate = new Promise((r) => (release = r))
    return () => ((gate = null), release())
  }
  return { tk, secrets, hold, failDeletes: (v: boolean) => (failDelete = v) }
}

const acct = { host: 'login.example.org', user: 'alice', auth: 'password' as const, pbsServers: ['pbs1'], projects: [], enabled: false }
const tick = () => new Promise((r) => setTimeout(r, 10))

test('a later profile with the same name and account never gets the earlier one\'s password', async () => {
  const { tk, secrets, failDeletes } = toolkit()
  try {
    const first = await tk.saveProfile({ name: 'same', ...acct }, 'old-pw')
    assert.ok(first.uid, 'a new profile gets a uid')
    assert.equal(await tk.passwordFor(first), 'old-pw')
    // The key store will not delete it: the secret stays behind under the name.
    failDeletes(true)
    await assert.rejects(tk.deleteProfile('same'), /removed same, but could not delete its stored password/)
    failDeletes(false)
    assert.ok(secrets.has('same'))
    const second = await tk.saveProfile({ name: 'same', ...acct })
    assert.notEqual(second.uid, first.uid)
    assert.equal(await tk.passwordFor(second), null, 'the leftover secret belongs to the removed profile')
    // An edit or a rename keeps the uid, and so the password.
    await tk.setPassword('same', 'new-pw')
    const edited = await tk.saveProfile({ name: 'same', projects: [{ code: 'p1' }] })
    assert.equal(edited.uid, second.uid)
    assert.equal(await tk.passwordFor(edited), 'new-pw')
    const moved = await tk.renameProfile('same', 'moved')
    assert.equal(moved.uid, second.uid)
    assert.equal(await tk.passwordFor(moved), 'new-pw')
  } finally {
    tk.stop()
  }
})

test('profiles and passwords from before uids keep working together', async () => {
  const { tk, secrets } = toolkit()
  try {
    const f = loadProfiles()
    f.profiles.push({ name: 'legacy', ...acct })
    saveProfiles(f)
    secrets.set('legacy', JSON.stringify({ v: 1, identity: 'alice@login.example.org:22', password: 'pw' }))
    const p = loadProfiles().profiles.find((x) => x.name === 'legacy')!
    assert.equal(p.uid, undefined)
    assert.equal(await tk.passwordFor(p), 'pw')
    const edited = await tk.saveProfile({ name: 'legacy', projects: [{ code: 'p2' }] })
    assert.equal(edited.uid, undefined, 'an edit does not give it a uid (that would orphan its password)')
    assert.equal(await tk.passwordFor(edited), 'pw')
  } finally {
    tk.stop()
  }
})

test('removal deletes the snapshot, history, facts, events and origins kept under the name', async () => {
  const { tk } = toolkit()
  try {
    await tk.saveProfile({ name: 'gone', ...acct }, 'pw')
    await tk.saveProfile({ name: 'stays', ...acct }, 'pw')
    for (const name of ['gone', 'stays']) {
      writeLatest({ profile: name, host: acct.host, collectedAt: Date.now(), durationMs: 1, ok: true, errors: [], jobs: [], info: { servers: [], pools: [], queues: [], reservations: [] } } as unknown as Snapshot)
      mkdirSync(paths.factsDir(name), { recursive: true })
      writeFileSync(join(paths.factsDir(name), 'FACTS.md'), 'x')
      recordEvents([{ id: `e-${name}`, at: Date.now(), profile: name, jobId: '123.pbs1', kind: 'finished', state: 'F', text: 'done' } as JobEvent])
      recordOrigin(name, '123.pbs1', { at: Date.now(), project: 'p', projectId: 'p', workspace: 'w', workspaceId: 'w' } as never)
    }
    await tk.deleteProfile('gone')
    assert.equal(readLatest('gone'), null)
    assert.equal(existsSync(paths.monitorDir('gone')), false)
    assert.equal(existsSync(paths.factsDir('gone')), false)
    assert.deepEqual(readEvents(0, 'gone'), [])
    assert.deepEqual(originsFor('gone'), {})
    // Another profile's are untouched.
    assert.ok(readLatest('stays'))
    assert.ok(existsSync(paths.factsDir('stays')))
    assert.equal(readEvents(0, 'stays').length, 1)
    assert.ok(originsFor('stays')['123.pbs1'])
  } finally {
    tk.stop()
  }
})

test('while a removal runs the name is held: no add, import, rename to it, or second removal', async () => {
  const { tk, hold } = toolkit()
  try {
    await tk.saveProfile({ name: 'held', ...acct }, 'pw')
    await tk.saveProfile({ name: 'other', ...acct }, 'pw')
    const release = hold()
    const removing = tk.deleteProfile('held')
    await tick()
    await assert.rejects(tk.saveProfile({ name: 'held', ...acct }), /being removed/)
    await assert.rejects(tk.importProfiles([{ name: 'held', host: 'h.example.org', user: 'u' }]), /already exist/)
    await assert.rejects(tk.renameProfile('other', 'held'), /being removed/)
    await assert.rejects(tk.deleteProfile('held'), /no profile named|being removed/)
    release()
    await removing
    await tk.saveProfile({ name: 'held', ...acct })
    assert.ok(loadProfiles().profiles.some((x) => x.name === 'held'), 'free again afterwards')
  } finally {
    tk.stop()
  }
})

test('while a rename runs, its old name is held until the rename is done', async () => {
  const { tk, hold } = toolkit()
  try {
    await tk.saveProfile({ name: 'src', ...acct }, 'pw')
    // Pause the rename at its last step, deleting the old name's copy of the password.
    const release = hold()
    const renaming = tk.renameProfile('src', 'dst')
    await tick()
    assert.ok(loadProfiles().profiles.some((x) => x.name === 'dst'), 'the list has moved')
    await assert.rejects(tk.refresh('src'), /being renamed/, 'no poll writes under the old name meanwhile')
    await assert.rejects(tk.saveProfile({ name: 'src', ...acct }), /being renamed/)
    await assert.rejects(tk.importProfiles([{ name: 'src', host: 'h.example.org', user: 'u' }]), /already exist/)
    release()
    await renaming
    await tk.saveProfile({ name: 'src', ...acct })
  } finally {
    tk.stop()
  }
})

test('removal needs an existing, valid name: "..", "." or "" never reach a folder', async () => {
  const { tk } = toolkit()
  try {
    await tk.saveProfile({ name: 'keep', ...acct }, 'pw')
    writeLatest({ profile: 'keep', host: acct.host, collectedAt: Date.now(), durationMs: 1, ok: true, errors: [], jobs: [], info: { servers: [], pools: [], queues: [], reservations: [] } } as unknown as Snapshot)
    for (const bad of ['..', '.', '', 'nope', '../keep']) await assert.rejects(tk.deleteProfile(bad), /no profile named/, bad)
    assert.ok(existsSync(paths.profiles()), 'the toolkit folder is intact')
    assert.ok(readLatest('keep'))
  } finally {
    tk.stop()
  }
})

test('a cleanup step that fails is reported, and the name is free again', async () => {
  const { tk } = toolkit()
  try {
    await tk.saveProfile({ name: 'stuck', ...acct }, 'pw')
    // events.jsonl as a folder: rewriting it fails.
    const ev = paths.events()
    const had = existsSync(ev)
    if (had) rmSync(ev)
    mkdirSync(ev, { recursive: true })
    writeFileSync(join(ev, 'x'), '')
    try {
      await assert.rejects(tk.deleteProfile('stuck'), /removed stuck, but could not delete its job events/)
    } finally {
      rmSync(ev, { recursive: true, force: true })
    }
    assert.ok(!loadProfiles().profiles.some((x) => x.name === 'stuck'))
    await tk.saveProfile({ name: 'stuck', ...acct })
  } finally {
    tk.stop()
  }
})

test('a rename takes the events and cluster facts along, so the old name is left with none', async () => {
  const { tk } = toolkit()
  try {
    await tk.saveProfile({ name: 'before', ...acct }, 'pw')
    recordEvents([{ id: 'e-before', at: Date.now(), profile: 'before', jobId: '7.pbs1', kind: 'finished', state: 'F', text: 'done' } as JobEvent])
    mkdirSync(paths.factsDir('before'), { recursive: true })
    writeFileSync(join(paths.factsDir('before'), 'FACTS.md'), 'x')
    await tk.renameProfile('before', 'after')
    assert.deepEqual(readEvents(0, 'before'), [])
    assert.equal(readEvents(0, 'after').find((e) => e.id === 'e-before')?.profile, 'after')
    assert.equal(existsSync(paths.factsDir('before')), false)
    assert.ok(existsSync(join(paths.factsDir('after'), 'FACTS.md')))
  } finally {
    tk.stop()
  }
})
