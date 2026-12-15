// Replace personal data in captured cluster dumps before they are committed as test fixtures:
// usernames, uids, project codes, and the free-text fields of `myprojects`.
// Usage: node scripts/scrub-fixtures.mjs <your-username> [files...]   (default: test/fixtures/*)
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const me = process.argv[2]
if (!me) throw new Error('usage: scrub-fixtures.mjs <your-cluster-username> [files...]')
const files = process.argv.length > 3 ? process.argv.slice(3) : readdirSync('test/fixtures').map((f) => join('test/fixtures', f))

const users = new Map([[me, 'alice']])
const codes = new Map()
const alias = (map, key, make) => (map.has(key) ? map.get(key) : (map.set(key, make(map.size)), map.get(key)))

for (const file of files) {
  let t = readFileSync(file, 'utf8')
  // Other users named in queue limits: [u:name=N]
  t = t.replace(/\[u:([A-Za-z0-9._-]+)=/g, (m, u) => (u === 'PBS_GENERIC' ? m : `[u:${alias(users, u, (n) => `user${n}`)}=`))
  // People allowed into a queue or reservation: acl_users (qstat -Qf) and Authorized_Users
  // (pbs_rstat), as `name`, `+name@*` or `name@host`. Service accounts stay.
  const person = (name) => (/^(pbsadmin|root|PBS_GENERIC)$/.test(name) ? name : alias(users, name, (n) => `user${n}`))
  const scrubList = (list) => list.replace(/([+-]?)([A-Za-z0-9._-]+)(@[^,"\s]*)?/g, (m, sign, name, at) => `${sign}${person(name)}${at && at !== '@*' ? '@host' : at ?? ''}`)
  t = t.replace(/("acl_users"\s*:\s*")([^"]*)(")/g, (m, a, list, b) => a + scrubList(list) + b)
  t = t.replace(/^(Authorized_Users = )(.*)$/gm, (m, a, list) => a + scrubList(list))
  // myprojects: names, member lists, titles, project codes
  t = t.replace(/^(P\.Inves\t?\s*:\s*).*$/gm, '$1Principal Investigator')
  t = t.replace(/^(Appl\.Id\t?\s*:\s*).*$/gm, '$1applicant')
  t = t.replace(/^(P\.Title\t?\s*:\s*).*$/gm, '$1Example project title')
  t = t.replace(/^(Members\t?\s*:\s*).*$/gm, '$1alice bob carol')
  t = t.replace(/^((?:Members|P\.Title)[^\n]*\n)((?:[ \t]+\S[^\n]*\n)+)/gm, '$1')
  t = t.replace(/\b1\d{7}\b/g, (c) => alias(codes, c, (n) => String(10000001 + n)))
  t = t.replace(/personal-[A-Za-z0-9._-]+/g, 'personal-alice')
  t = t.replace(/\b(uid|gid|id) \d{3,}\b/g, '$1 10001')
  for (const [real, fake] of users) t = t.replace(new RegExp(`\\b${real.replace(/[.]/g, '\\.')}\\b`, 'gi'), fake)
  writeFileSync(file, t)
}
console.log(`scrubbed ${files.length} files; users: ${users.size}, project codes: ${codes.size}`)
