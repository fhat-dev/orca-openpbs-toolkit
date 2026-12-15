import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.OPENPBS_TOOLKIT_HOME = mkdtempSync(join(tmpdir(), 'opbs-folders-'))
const { buildProfile, folderAllowed, folderFor, resolveIn, scratchFor, suggestedFolders } = await import('../src/core/profiles.ts')
const { parseFolderUsage, parseQuota } = await import('../src/core/pbs/parse.ts')

const H = 'login.hpc.example.org'
const p = {
  ...buildProfile({
    name: 'p',
    host: H,
    user: 'alice',
    folders: [
      { alias: 'scratch', path: '/scratch/{user}/' },
      { alias: 'home', path: '$HOME' },
      { alias: 'proj-md', path: '/data/projects/md' }
    ],
    defaultFolder: 'scratch'
  }),
  discovered: { at: 1, pbsServers: ['pbs1'], home: '/home/alice' }
}

test('work folders are validated, trailing slashes dropped, default kept valid', () => {
  assert.deepEqual(p.folders!.map((f) => f.path), ['/scratch/{user}', '$HOME', '/data/projects/md'])
  assert.equal(p.restrictFolders, undefined, 'unset means on')
  assert.throws(() => buildProfile({ name: 'p', host: H, user: 'a', folders: [{ alias: 'Bad Alias', path: '/x' }] }), /alias/)
  assert.throws(() => buildProfile({ name: 'p', host: H, user: 'a', folders: [{ alias: 'a', path: 'relative' }] }), /absolute/)
  assert.throws(() => buildProfile({ name: 'p', host: H, user: 'a', folders: [{ alias: 'a', path: '/x/../etc' }] }), /\.\./)
  assert.throws(() => buildProfile({ name: 'p', host: H, user: 'a', folders: [{ alias: 'a', path: '/x' }, { alias: 'a', path: '/y' }] }), /twice/)
  assert.throws(() => buildProfile({ name: 'p', host: H, user: 'a', folders: [{ alias: 'a', path: '/x;rm -rf ~' }] }), /absolute path/)
  assert.equal(buildProfile({ name: 'p', defaultFolder: 'gone' }, p).defaultFolder, 'scratch', 'an unknown default falls back to the first')
  assert.equal(scratchFor(p), '/scratch/alice', 'the default folder holds .opbs')
})

test('--in alias[/sub] resolves; unknown aliases name the ones there are', () => {
  assert.equal(resolveIn(p, 'scratch'), '/scratch/alice')
  assert.equal(resolveIn(p, 'proj-md/run42/a'), '/data/projects/md/run42/a')
  assert.equal(resolveIn(p, 'home/x'), '$HOME/x')
  assert.equal(resolveIn(p, '/abs/dir/'), '/abs/dir')
  assert.throws(() => resolveIn(p, 'nope'), /no work folder "nope".*have: scratch, home, proj-md/)
  assert.throws(() => resolveIn(p, 'scratch/../../etc'), /\.\./)
  assert.throws(() => resolveIn(p, 'scratch/a b'), /absolute path/)
})

test('only directories inside a work folder are allowed, unless restriction is off', () => {
  assert.equal(folderFor(p, '/scratch/alice/run1')?.alias, 'scratch')
  assert.equal(folderFor(p, '/home/alice/x')?.alias, 'home', '$HOME compared through the discovered home')
  assert.equal(folderFor(p, '$HOME')?.alias, 'home')
  assert.equal(folderFor(p, '/scratch/alicex'), null, 'a sibling with the same prefix is not inside')
  assert.equal(folderAllowed(p, '/tmp/elsewhere'), false)
  assert.equal(folderAllowed({ ...p, restrictFolders: false }, '/tmp/elsewhere'), true)
  assert.equal(folderAllowed({ ...p, folders: [] }, '/tmp/elsewhere'), true, 'nothing to restrict to')
})

test('first-connect folders: a scratch-like folder as default, then home', () => {
  assert.deepEqual(suggestedFolders(['/scratch/users/org/alice'], '/home/alice'), {
    folders: [
      { alias: 'scratch', path: '/scratch/users/org/alice' },
      { alias: 'home', path: '$HOME' }
    ],
    defaultFolder: 'scratch'
  })
  assert.deepEqual(suggestedFolders([], '/home/alice'), { folders: [{ alias: 'home', path: '$HOME' }], defaultFolder: 'home' })
})

test('folder space: df free space, the Lustre quota, else a matching quota -s entry', () => {
  const lustre = `@@DF\n10.0.0.1@o2ib:/scratch 1099511627776 549755813888 549755813888 50% /scratch\n@@LFS\n${readFileSync(new URL('./fixtures/quota_scratch.txt', import.meta.url), 'utf8')}`
  const s = parseFolderUsage('scratch', '/scratch/users/alice', lustre)
  assert.equal(s.exists, true)
  assert.equal(s.mount, '/scratch')
  assert.equal(s.fsFreeBytes, 549755813888 * 1024)
  assert.ok(s.usedBytes! > 40 * 1024 ** 4 && s.quotaBytes === 100 * 1024 ** 4, JSON.stringify(s))
  const quotas = parseQuota(readFileSync(new URL('./fixtures/quota_home.txt', import.meta.url), 'utf8'))
  const h = parseFolderUsage('home', '$HOME', '@@DF\n10.103.89.93:/home 2000000 1000000 1000000 50% /home\n', quotas)
  assert.equal(h.quotaBytes, 200 * 1024 ** 4, 'the NFS home quota, matched by device')
  assert.deepEqual(parseFolderUsage('gone', '/x', 'MISSING\n'), { alias: 'gone', path: '/x', exists: false })
})
