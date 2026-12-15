// Find out what a profile needs to know about its cluster by asking the cluster, so a profile
// is just host + user + login method: where qstat lives, which PBS servers to query, the time
// zone PBS prints times in, and the login shell. Two read-only round trips.
import type { Discovered } from './types.ts'
import { batchScript, parseSections, type RemoteRunner } from './collect.ts'
import { asRecord } from './pbs/units.ts'
import { validZone } from './profiles.ts'

const PBS_DIRS = ['/opt/pbs/bin', '/usr/pbs/bin', '/opt/openpbs/bin', '/usr/local/pbs/bin', '/usr/local/bin', '/usr/bin']

export class DiscoveryError extends Error {}

const FOLDER_PROBE = [
  'u=$(id -un)',
  'for d in "$SCRATCH" "$WORK" "/scratch/$u" "/scratch/users/$u" /scratch/users/*/"$u" /scratch/*/"$u" "/work/$u" "/data/$u" "/project/$u"; do',
  '  [ -n "$d" ] && [ -d "$d" ] && [ -w "$d" ] && (cd "$d" 2>/dev/null && pwd -P)',
  'done 2>/dev/null | awk \'!seen[$0]++\' | head -n 8; true'
].join('\n')

/** Step 1: environment facts that need no PBS. */
export function probeScript(): string {
  return batchScript([
    { name: 'shell', argv: ['sh', '-c', 'printf %s "$SHELL"'] },
    { name: 'home', argv: ['sh', '-c', 'printf %s "$HOME"'] },
    // Work space that exists for this user: $SCRATCH/$WORK if the site sets them, then the usual layouts.
    { name: 'folders', argv: ['sh', '-c', FOLDER_PROBE] },
    // The login shell's PATH (modules, profile.d) is where users find qstat; bash -l reads it.
    { name: 'qstat_path', argv: ['bash', '-lc', 'command -v qstat'] },
    { name: 'qstat_dirs', argv: ['sh', '-c', `for d in ${PBS_DIRS.join(' ')}; do [ -x "$d/qstat" ] && echo "$d"; done; true`] },
    { name: 'pbs_conf', argv: ['sh', '-c', 'cat "${PBS_CONF_FILE:-/etc/pbs.conf}" 2>/dev/null; true'] },
    { name: 'tz_env', argv: ['sh', '-c', 'printf %s "$TZ"'] },
    { name: 'tz_ctl', argv: ['sh', '-c', 'timedatectl show -p Timezone --value 2>/dev/null; true'] },
    { name: 'tz_file', argv: ['sh', '-c', 'cat /etc/timezone 2>/dev/null; true'] },
    { name: 'tz_link', argv: ['sh', '-c', 'readlink /etc/localtime 2>/dev/null; true'] },
    { name: 'tz_offset', argv: ['date', '+%z'] }
  ])
}

/** Step 2: the default server and its queues, with the qstat found in step 1. */
export function serverScript(pbsBin: string): string {
  return batchScript([
    { name: 'server', argv: [`${pbsBin}/qstat`, '-B', '-f', '-F', 'json'] },
    { name: 'queues', argv: [`${pbsBin}/qstat`, '-Q', '-f', '-F', 'json'] }
  ])
}

/** `/etc/pbs.conf` -> PBS_EXEC/bin, if it names one. */
export function binFromPbsConf(conf: string): string | null {
  const m = /^\s*PBS_EXEC\s*=\s*(\/\S*)\s*$/m.exec(conf)
  return m ? `${m[1]!.replace(/\/+$/, '')}/bin` : null
}

/** First IANA zone among the candidates, else a whole-hour offset as Etc/GMT±N, else null. */
export function pickZone(c: { env?: string; ctl?: string; file?: string; link?: string; offset?: string }): string | null {
  const fromPath = (s?: string) => {
    const t = (s ?? '').trim().replace(/^:/, '')
    const i = t.indexOf('zoneinfo/')
    return i >= 0 ? t.slice(i + 'zoneinfo/'.length) : t
  }
  for (const cand of [fromPath(c.env), c.ctl?.trim(), c.file?.trim().split('\n')[0], fromPath(c.link)]) {
    if (cand && /^[A-Za-z0-9_+\/-]+$/.test(cand) && validZone(cand)) return cand
  }
  const m = /^([+-])(\d{2})(\d{2})$/.exec((c.offset ?? '').trim())
  if (m && m[3] === '00') {
    const h = Number(m[2])
    if (h === 0) return 'UTC'
    // POSIX-style names invert the sign: UTC+8 is Etc/GMT-8.
    const zone = `Etc/GMT${m[1] === '+' ? '-' : '+'}${h}`
    if (validZone(zone)) return zone
  }
  return null
}

/** `qstat -B -f -F json` -> the server's name. */
export function serverName(raw: string): string | null {
  const servers = asRecord(asRecord(JSON.parse(raw)).Server)
  return Object.keys(servers)[0] ?? null
}

/** Servers other than `self` that routing queues send jobs to (`queue@server`). */
export function peerServers(rawQueues: string, self: string): string[] {
  const queues = asRecord(asRecord(JSON.parse(rawQueues)).Queue)
  const out = new Set<string>()
  for (const q of Object.values(queues)) {
    for (const dest of String(asRecord(q).route_destinations ?? '').split(',')) {
      const m = /@([A-Za-z0-9._-]+)\s*$/.exec(dest.trim())
      if (m && m[1] !== self && m[1]!.split('.')[0] !== self) out.add(m[1]!)
    }
  }
  return [...out].sort()
}

export async function discover(run: RemoteRunner, now = Date.now()): Promise<Discovered> {
  const notes: string[] = []
  const r1 = await run(probeScript(), { timeoutMs: 60_000 })
  const s1 = parseSections(r1.stdout)
  if (!s1.size) throw new DiscoveryError(`the login node gave no usable output (exit ${r1.code}): ${r1.stderr.trim().split('\n').pop() ?? ''}`.trim())
  const out = (name: string) => s1.get(name)?.stdout.trim() ?? ''

  const fromPath = out('qstat_path').split('\n').find((l) => l.startsWith('/'))
  const candidates = [
    ...(fromPath ? [fromPath.replace(/\/qstat$/, '')] : []),
    ...(binFromPbsConf(out('pbs_conf')) ? [binFromPbsConf(out('pbs_conf'))!] : []),
    ...out('qstat_dirs').split('\n').filter(Boolean)
  ]
  const pbsBin = candidates.find((d) => /^\/[A-Za-z0-9._\/+-]*$/.test(d))
  if (!pbsBin) throw new DiscoveryError('qstat was not found on the login node (not on the login PATH, not in /etc/pbs.conf, not in the usual places). Is this a PBS login node? Set the PBS bin directory on the profile if it lives elsewhere.')

  const timezone = pickZone({ env: out('tz_env'), ctl: out('tz_ctl'), file: out('tz_file'), link: out('tz_link'), offset: out('tz_offset') })
  if (!timezone) notes.push('could not tell the cluster time zone; using UTC (set it on the profile if job times look shifted)')

  const r2 = await run(serverScript(pbsBin), { timeoutMs: 60_000 })
  const s2 = parseSections(r2.stdout)
  const server = s2.get('server')
  if (!server || server.rc !== 0 || !server.stdout.trim().startsWith('{')) {
    const why = (server?.stderr || server?.stdout || r2.stderr).trim().split('\n')[0] ?? ''
    throw new DiscoveryError(`${pbsBin}/qstat -B -f -F json failed${why ? `: ${why}` : ''}. The toolkit needs PBS Pro 18+ or OpenPBS (JSON output).`)
  }
  let self: string | null
  try {
    self = serverName(server.stdout)
  } catch (err) {
    throw new DiscoveryError(`could not read qstat -B output: ${(err as Error).message}`)
  }
  if (!self) throw new DiscoveryError('qstat -B named no PBS server')
  // Short names: jobs are named <seq>.<short server>, and `@short` works on the login node.
  const short = self.split('.')[0]!
  let peers: string[] = []
  const queues = s2.get('queues')
  if (queues && queues.rc === 0 && queues.stdout.trim().startsWith('{')) {
    try {
      peers = peerServers(queues.stdout, short).map((s) => s.split('.')[0]!)
    } catch (err) {
      notes.push(`could not read the queue list (${(err as Error).message}); only ${short} is queried`)
    }
  }
  const shell = out('shell')
  return JSON.parse(
    JSON.stringify({
      at: now,
      pbsServers: [short, ...peers.filter((p) => p !== short)],
      defaultPbsServer: short,
      pbsBin,
      timezone: timezone ?? undefined,
      loginShell: shell.startsWith('/') ? shell : undefined,
      home: out('home').startsWith('/') ? out('home') : undefined,
      folderSuggestions: out('folders').split('\n').map((l) => l.trim()).filter((l) => /^\/[A-Za-z0-9._\/+-]*$/.test(l) && l !== out('home')),
      notes: notes.length ? notes : undefined
    })
  ) as Discovered
}

export function describeDiscovered(d: Discovered): string {
  return [`PBS servers ${d.pbsServers.join(', ')}`, d.timezone ? `time zone ${d.timezone}` : null, d.pbsBin ? `qstat in ${d.pbsBin}` : null].filter(Boolean).join('; ')
}
