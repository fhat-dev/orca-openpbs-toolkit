// Shared by the fake PBS commands: job records in $FAKE_PBS_STATE/<seq>.json.
import { readFileSync, readdirSync, writeFileSync, mkdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
export const dir = process.env.FAKE_PBS_STATE
mkdirSync(dir, { recursive: true })
export const read = (seq) => JSON.parse(readFileSync(join(dir, `${seq}.json`), 'utf8'))
export const write = (seq, rec) => {
  // Atomic: another fake command may be reading the state at the same moment.
  const tmp = join(dir, `.${seq}.${process.pid}.tmp`)
  writeFileSync(tmp, JSON.stringify(rec))
  renameSync(tmp, join(dir, `${seq}.json`))
}
const parse = (f) => {
  try {
    return JSON.parse(readFileSync(join(dir, f), 'utf8'))
  } catch {
    return {} // claimed by a concurrent qsub, not written yet
  }
}
export const all = () => readdirSync(dir).filter((f) => /^\d+\.json$/.test(f)).map(parse).filter((r) => r.id)
const D = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const M = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const p2 = (n) => String(n).padStart(2, '0')
/** PBS ctime style, in UTC (the test profile's timezone). */
export const ctime = (ms) => { const d = new Date(ms); return `${D[d.getUTCDay()]} ${M[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2)} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())} ${d.getUTCFullYear()}` }
