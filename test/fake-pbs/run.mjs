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
const out = openSync(join(rec.cwd, `${rec.id}.OU`), 'w')
const child = spawn('bash', [rec.script], { cwd: rec.cwd, env: { ...process.env, PBS_JOBID: rec.id, PBS_O_WORKDIR: rec.cwd }, stdio: ['ignore', out, out] })
write(seq, { ...read(seq), pid: child.pid })
child.on('exit', (code) => {
  const now = read(seq)
  // qdel already recorded the end (exit 271, as PBS reports a deleted running job).
  if (!now.deleted) write(seq, { ...now, state: 'F', exit: code ?? 271, obittime: Date.now() })
})
