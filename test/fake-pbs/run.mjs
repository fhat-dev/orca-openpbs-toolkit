// Runs a submitted job like a PBS MoM: stdout -> <cwd>/<id>.OU when it ends.
import { spawn } from 'node:child_process'
import { openSync } from 'node:fs'
import { join } from 'node:path'
import { read, write } from './state.mjs'
const seq = process.argv[2]
let rec = read(seq)
await new Promise((r) => setTimeout(r, 1500)) // queued for a moment
rec = { ...rec, state: 'R', stime: Date.now(), host: 'gpu001' }
write(seq, rec)
const finish = (code) => {
  const now = read(seq)
  // qdel already recorded the end (exit 271, as PBS reports a deleted running job).
  if (!now.deleted) write(seq, { ...now, state: 'F', exit: code ?? 271, obittime: Date.now() })
}
const one = (id, extra = {}) =>
  new Promise((done) => {
    const out = openSync(join(rec.cwd, `${id}.OU`), 'w')
    const child = spawn('bash', [rec.script], { cwd: rec.cwd, env: { ...process.env, PBS_JOBID: id, PBS_O_WORKDIR: rec.cwd, ...rec.vars, ...extra }, stdio: ['ignore', out, out] })
    write(seq, { ...read(seq), pid: child.pid })
    child.on('exit', done)
  })
if (!rec.array) finish(await one(rec.id))
else {
  const [from, to] = rec.array.split('-').map(Number)
  let worst = 0
  for (let i = from; i <= to; i++) worst = Math.max(worst, (await one(rec.id.replace('[]', `[${i}]`), { PBS_ARRAY_INDEX: String(i) })) ?? 271)
  finish(worst)
}
