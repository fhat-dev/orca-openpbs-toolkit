// OpenPBS sidebar panel: jobs, cluster, events, profiles. No build step; imports only `orca`
// and pure relative modules. All cluster access goes through the worker (plugin.request).
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  CodeView,
  Collapsible,
  EmptyState,
  Field,
  Heading,
  IconButton,
  Input,
  KeyValue,
  plugin,
  RadioGroup,
  read,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Switch,
  Tab,
  Table,
  Tabs,
  Text,
  type PanelContext
} from 'orca'
import type { PanelState } from './protocol.ts'
import type { Job, Profile, Snapshot } from '../core/types.ts'
import { describeExit, formatWalltime } from '../core/pbs/units.ts'

type LogView = { jobId: string; source: string; path: string | null; text: string; state: string | null }

const state = atom<PanelState | null>(null)
const error = atom<string | null>(null)
const busy = atom<string | null>(null)
const notice = atom<string | null>(null)
const tab = atom('tab', 'jobs', { persist: 'plugin' })
const profileSel = atom('profile', '', { persist: 'plugin' })
const selectedJob = atom<string | null>(null)
const log = atom<LogView | null>(null)

// Profile form: closed (the list), or open to add (editing null) or edit a profile.
const formOpen = atom(false)
const fName = atom('')
const fHost = atom('')
const fUser = atom('')
const fAuth = atom<'key' | 'password'>('key')
const fKeyPath = atom('')
const fPassword = atom('')
const fProjects = atom('')
const fJump = atom('')
const fJumpKey = atom('')
const fScratch = atom('')
const fEnabled = atom(true)
const fSshConfig = atom(true)
const editing = atom<string | null>(null)
/** The jump fields as loaded, so an edit that leaves them alone keeps per-hop settings. */
const loadedJump = atom({ text: '', key: '' })

const FINISHED = new Set(['F', 'X'])

async function load(): Promise<void> {
  try {
    set(state, await plugin.request('state.get'))
    set(error, null)
  } catch (err) {
    set(error, (err as Error).message)
  }
}

async function act<T>(label: string, fn: () => Promise<T>, done?: (v: T) => string | void): Promise<void> {
  set(busy, label)
  set(notice, null)
  try {
    const v = await fn()
    if (v && typeof v === 'object' && 'profiles' in (v as object)) set(state, v as unknown as PanelState)
    const msg = done?.(v)
    if (msg) set(notice, msg)
    set(error, null)
  } catch (err) {
    set(error, (err as Error).message)
  } finally {
    set(busy, null)
  }
}

let reloadTimer: ReturnType<typeof setTimeout> | null = null

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('state.changed', () => {
      // Coalesce bursts (a poll posts once per profile and once per connection change).
      if (reloadTimer) clearTimeout(reloadTimer)
      reloadTimer = setTimeout(() => void load(), 300)
    })
  )
  void load()
}

function currentProfile(s: PanelState): (PanelState['profiles'][number]) | undefined {
  const want = read(profileSel)
  return s.profiles.find((p) => p.name === want) ?? s.profiles.find((p) => p.name === s.defaultProfile) ?? s.profiles[0]
}

function connBadge(p: PanelState['profiles'][number]) {
  const st = p.status.state
  if (p.auth !== 'key' && !p.hasPassword) return <Badge tone="warning">no password</Badge>
  if (st === 'locked') return <Badge tone="danger">locked</Badge>
  if (st === 'connected') return <Badge tone="success">connected</Badge>
  if (st === 'error') return <Badge tone="warning">error</Badge>
  if (st === 'connecting') return <Badge tone="accent">connecting</Badge>
  return <Badge>idle</Badge>
}

const gb = (kb: number | null | undefined) => (kb ? `${Math.round(kb / 1048576)}G` : '-')

function jobRows(jobs: Job[]) {
  return jobs.map((j) => ({
    key: j.id,
    cells: {
      id: j.id.split('.')[0]!,
      name: j.name,
      state: j.state,
      queue: j.queue,
      res: `${j.requested.ngpus ? `${j.requested.ngpus}g/` : ''}${j.requested.ncpus ?? '?'}c`,
      wall: FINISHED.has(j.state) ? `exit ${j.exitStatus ?? '?'}` : `${formatWalltime(j.used.walltimeS)} / ${formatWalltime(j.requested.walltimeS)}`,
      when: (FINISHED.has(j.state) ? j.obittime : j.state === 'Q' ? j.qtime : j.stime) ? { type: 'relative' as const, at: (FINISHED.has(j.state) ? j.obittime : j.state === 'Q' ? j.qtime : j.stime)!, format: 'short' as const } : null
    }
  }))
}

const JOB_COLUMNS = [
  { key: 'id', label: 'Job', width: 'sm' as const },
  { key: 'name', label: 'Name' },
  { key: 'state', label: 'S', width: 'xs' as const },
  { key: 'queue', label: 'Queue', width: 'sm' as const, hideBelow: 'sm' as const },
  { key: 'res', label: 'Res', width: 'xs' as const, hideBelow: 'md' as const },
  { key: 'wall', label: 'Wall / exit', width: 'md' as const, hideBelow: 'sm' as const },
  { key: 'when', label: 'When', width: 'sm' as const }
]

async function showLog(profile: string, jobId: string): Promise<void> {
  await act('Reading log…', () => plugin.request('log.tail', { profile, jobId, lines: 300 }), (r) => {
    set(log, { jobId: r.jobId, source: r.source, path: r.path, text: r.text, state: r.state })
  })
}

function JobDetail({ job, profile }: { job: Job; profile: string }) {
  const lv = read(log)
  const items = [
    { label: 'Job', value: job.id, code: true },
    { label: 'Name', value: job.name },
    { label: 'State', value: `${job.state}${job.movedTo ? ` (via ${job.movedTo})` : ''}` },
    { label: 'Queue', value: `${job.queue} @ ${job.pbsServer}` },
    { label: 'Project', value: job.project ?? '-' },
    { label: 'Requested', value: `${job.requested.ngpus ?? 0} GPU · ${job.requested.ncpus ?? '?'} CPU · ${gb(job.requested.memKb)} · ${formatWalltime(job.requested.walltimeS)}` },
    { label: 'Used', value: `${formatWalltime(job.used.walltimeS)} wall · ${gb(job.used.memKb)} mem` },
    ...(job.nodes.length ? [{ label: 'Nodes', value: job.nodes.join(', ') }] : []),
    ...(FINISHED.has(job.state) ? [{ label: 'Outcome', value: describeExit(job.exitStatus), tone: job.exitStatus === 0 ? ('success' as const) : ('danger' as const) }] : []),
    ...(job.comment ? [{ label: 'Comment', value: job.comment }] : []),
    ...(job.isArray ? [{ label: 'Subjobs', value: `${job.subjobs.length} (${job.subjobs.filter((s) => FINISHED.has(s.state)).length} done, ${job.subjobs.filter((s) => s.state === 'R').length} running)` }] : [])
  ]
  return (
    <Stack gap="sm">
      <KeyValue label="Job" items={items} />
      <Row gap="xs">
        <Button size="sm" icon="file-text" onPress={() => showLog(profile, job.id)}>
          {lv?.jobId === job.id ? 'Refresh log' : 'Show log'}
        </Button>
        <Button size="sm" variant="ghost" onPress={() => (set(selectedJob, null), set(log, null))}>
          Close
        </Button>
      </Row>
      {lv && lv.jobId === job.id ? (
        lv.source === 'none' ? (
          <Text muted size="sm">
            No log yet. Live logs exist for jobs submitted with `opbs submit`; PBS writes its own .OU when the job ends.
          </Text>
        ) : (
          <CodeView label={`${lv.source === 'live' ? 'Live log' : 'PBS output'}: ${lv.path ?? ''}`} code={lv.text || '(empty)'} wrap maxHeight="lg" />
        )
      ) : null}
    </Stack>
  )
}

function JobsTab({ snap, profile }: { snap: Snapshot | null; profile: string }) {
  if (!snap) return <EmptyState title="No data yet" description="The first poll runs a few seconds after a profile can log in." icon="activity" />
  const active = snap.jobs.filter((j) => !FINISHED.has(j.state))
  const done = snap.jobs.filter((j) => FINISHED.has(j.state))
  const sel = read(selectedJob)
  const job = sel ? snap.jobs.find((j) => j.id === sel) : undefined
  const pick = ({ key }: { key: string }) => {
    set(selectedJob, key)
    set(log, null)
  }
  return (
    <Stack gap="md">
      <Text muted size="xs">
        Snapshot {new Date(snap.collectedAt).toLocaleTimeString()} · {snap.durationMs} ms{snap.ok ? '' : ` · ${snap.errors.length} error(s)`}
      </Text>
      {!snap.ok ? (
        <Callout tone="warning" title="Collection errors">
          {snap.errors.slice(0, 5).join('\n')}
        </Callout>
      ) : null}
      {job ? <JobDetail job={job} profile={profile} /> : null}
      <Table label="Active jobs" columns={JOB_COLUMNS} rows={jobRows(active)} emptyText="No running or queued jobs" selectionMode="single" selected={sel ? [sel] : []} onSelectionChange={({ keys }) => keys[0] && pick({ key: keys[0] })} onRowAction={pick} maxHeight="md" />
      <Heading level={3}>Recently finished</Heading>
      <Table label="Finished jobs" columns={JOB_COLUMNS} rows={jobRows(done)} emptyText="None in PBS history" selectionMode="single" selected={sel ? [sel] : []} onSelectionChange={({ keys }) => keys[0] && pick({ key: keys[0] })} onRowAction={pick} maxHeight="md" />
    </Stack>
  )
}

function ClusterTab({ snap }: { snap: Snapshot | null }) {
  if (!snap || !snap.info.pools.length) return <EmptyState title="No cluster data yet" description="Cluster info is collected every 15 minutes, or press refresh." icon="gauge" />
  const pools = snap.info.pools
    .filter((p) => p.nodesTotal > 0)
    .sort((a, b) => b.ngpusUsable - a.ngpusUsable || b.ncpusUsable - a.ncpusUsable)
    .map((p) => ({
      key: `${p.pbsServer}/${p.pool}`,
      cells: {
        pool: p.pool,
        nodes: `${p.nodesTotal} (${p.free} free, ${p.down + p.offline} down)`,
        gpu: p.ngpusUsable ? `${p.ngpusFree}/${p.ngpusUsable}` : '-',
        cpu: `${p.ncpusFree}/${p.ncpusUsable}`,
        shape: `${p.ngpusPerNode ? `${p.ngpusPerNode}g ` : ''}${p.ncpusPerNode ?? '?'}c ${gb(p.memPerNodeKb)}`
      }
    }))
  const queues = snap.info.queues
    .filter((q) => q.enabled && q.type.toLowerCase().startsWith('exec'))
    .sort((a, b) => b.counts.queued - a.counts.queued)
    .map((q) => ({
      key: `${q.pbsServer}/${q.name}`,
      cells: {
        queue: q.name,
        limits: `${q.minNgpus ?? 0}-${q.maxNgpus ?? '∞'}g ≤${formatWalltime(q.maxWalltimeS)}`,
        peruser: q.maxRunPerUser ?? '-',
        now: `${q.counts.running}R / ${q.counts.queued}Q`
      }
    }))
  const resv = snap.info.reservations.filter((r) => r.end && r.end > Date.now())
  return (
    <Stack gap="md">
      <Text muted size="xs">Cluster info from {new Date(snap.collectedAt).toLocaleString()}</Text>
      {resv.length ? (
        <Callout tone="warning" title={`${resv.length} upcoming reservation(s)`} icon="calendar">
          {resv.slice(0, 5).map((r) => `${r.name ?? r.id}: ${r.start ? new Date(r.start).toLocaleString() : '?'} → ${r.end ? new Date(r.end).toLocaleString() : '?'} (${r.nodes.length} nodes)`).join('\n')}
        </Callout>
      ) : null}
      <Table
        label="Node pools"
        columns={[
          { key: 'pool', label: 'Pool' },
          { key: 'nodes', label: 'Nodes', hideBelow: 'md' },
          { key: 'gpu', label: 'GPU free', width: 'sm' },
          { key: 'cpu', label: 'CPU free', width: 'sm' },
          { key: 'shape', label: 'Per node', width: 'md', hideBelow: 'sm' }
        ]}
        rows={pools}
        maxHeight="md"
      />
      <Table
        label="Execution queues"
        columns={[
          { key: 'queue', label: 'Queue', width: 'sm' },
          { key: 'limits', label: 'Limits' },
          { key: 'peruser', label: 'Run/user', width: 'xs' },
          { key: 'now', label: 'Now', width: 'sm' }
        ]}
        rows={queues}
        maxHeight="md"
      />
    </Stack>
  )
}

function EventsTab({ s }: { s: PanelState }) {
  return (
    <Stack gap="md">
      <Heading level={3}>Watched jobs</Heading>
      <Table
        label="Watches"
        columns={[
          { key: 'job', label: 'Job' },
          { key: 'profile', label: 'Profile', width: 'sm' },
          { key: 'last', label: 'Last', width: 'xs' },
          { key: 'to', label: 'Delivers to', hideBelow: 'sm' }
        ]}
        rows={s.watches.map((w) => ({
          key: `${w.profile}/${w.jobId}`,
          cells: { job: w.jobId, profile: w.profile, last: w.lastState ?? '?', to: w.push === false ? 'notification' : w.terminalId ? `terminal ${w.terminalId.slice(0, 8)}` : w.sessionId ? 'agent session' : 'notification' }
        }))}
        emptyText="Nothing watched. Agents watch jobs with `opbs watch <id>`; `opbs submit` watches automatically."
        onRowAction={({ key }) => {
          const [profile, ...rest] = key.split('/')
          void act('Removing watch…', () => plugin.request('watch.remove', { profile: profile!, jobId: rest.join('/') }))
        }}
      />
      {s.pendingPushes ? <Text muted size="sm">{s.pendingPushes} event(s) waiting for a busy agent to finish its turn.</Text> : null}
      <Heading level={3}>Recent events</Heading>
      <Table
        label="Events"
        columns={[
          { key: 'at', label: 'When', width: 'sm' },
          { key: 'text', label: 'Event' }
        ]}
        rows={s.events.map((e) => ({ key: e.id, cells: { at: { type: 'relative', at: e.at, format: 'short' }, text: e.text.replace(/^\[opbs\] /, '') } }))}
        emptyText="No job events in the last 3 days"
        maxHeight="lg"
      />
    </Stack>
  )
}

function fillForm(p?: Profile): void {
  set(editing, p?.name ?? null)
  set(fName, p?.name ?? '')
  set(fHost, p ? `${p.host}${p.port && p.port !== 22 ? `:${p.port}` : ''}` : '')
  set(fUser, p?.user ?? '')
  set(fAuth, p ? (p.auth ?? 'password') : 'key')
  set(fKeyPath, p?.keyPath ?? '')
  set(fProjects, p?.projects.map((x) => x.code).join(', ') ?? '')
  set(fJump, jumpText(p?.jumps))
  set(fJumpKey, p?.jumps?.find((j) => j.keyPath)?.keyPath ?? '')
  set(loadedJump, { text: jumpText(p?.jumps), key: p?.jumps?.find((j) => j.keyPath)?.keyPath ?? '' })
  set(fScratch, p?.scratch ?? '')
  set(fSshConfig, p?.sshConfig ?? true)
  set(fPassword, '')
  set(fEnabled, p?.enabled ?? true)
}

function openForm(p?: Profile): void {
  fillForm(p)
  set(error, null)
  set(notice, null)
  set(formOpen, true)
}

function closeForm(): void {
  fillForm()
  set(formOpen, false)
}

/** Orca's bridge carries JSON only: drop undefined fields (they are not JSON). */
function clean<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T
}

function jumpText(jumps: Profile['jumps']): string {
  return (jumps ?? []).map((j) => `${j.user ? `${j.user}@` : ''}${j.host}${j.port ? `:${j.port}` : ''}`).join(', ')
}

/** "host" or "host:port". */
function splitHost(text: string): { host: string; port?: number } {
  const m = /^(.+):(\d+)$/.exec(text.trim())
  return m ? { host: m[1]!, port: Number(m[2]) } : { host: text.trim() }
}

function saveForm(s: PanelState): void {
  const specs = read(fJump).split(',').map((x) => x.trim()).filter(Boolean)
  const parsed = specs.map((x) => /^(?:([^@]+)@)?([^:\s]+)(?::(\d+))?$/.exec(x))
  if (parsed.some((m) => !m)) return set(error, 'Jump hosts: user@host[:port], comma separated, in order')
  const keyPath = read(fJumpKey).trim() || undefined
  const ed = read(editing)
  const untouched = !!ed && read(fJump).trim() === read(loadedJump).text && read(fJumpKey).trim() === read(loadedJump).key
  const jumps = untouched ? undefined : parsed.map((m) => ({ user: m![1], host: m![2]!, port: m![3] ? Number(m![3]) : undefined, keyPath }))
  const projects = read(fProjects).split(/[,\s]+/).filter(Boolean).map((code) => ({ code }))
  const { host, port } = splitHost(read(fHost))
  const auth = read(fAuth)
  const profile = clean({
    name: read(fName).trim(),
    host,
    port,
    user: read(fUser).trim(),
    auth,
    keyPath: auth === 'key' ? read(fKeyPath).trim() : undefined,
    projects,
    defaultProject: projects[0]?.code,
    jumps,
    sshConfig: read(fSshConfig),
    scratch: read(fScratch).trim(),
    enabled: read(fEnabled)
  })
  const password = auth === 'password' ? read(fPassword) : ''
  const hadPassword = !!s.profiles.find((p) => p.name === (ed ?? profile.name))?.hasPassword
  void act('Saving…', async () => {
    // A new name first: the password, snapshot and watches move with it, then the edit applies.
    if (ed && profile.name !== ed) await plugin.request('profile.rename', { from: ed, to: profile.name })
    const st = await plugin.request('profile.save', clean({ profile: profile as never, password: password || undefined }))
    set(fPassword, '')
    set(profileSel, profile.name)
    set(formOpen, false)
    if (auth === 'password' && !password && !hadPassword) {
      set(notice, `Saved ${profile.name}. Add its password (Edit) before it can connect.`)
      return st
    }
    set(busy, 'Connecting…')
    const t = await plugin.request('profile.test', { name: profile.name })
    set(notice, t.ok ? `Saved. ${t.message}` : `Saved, but: ${t.message}`)
    return await plugin.request('state.get')
  })
}

/** Login hosts other profiles use, for one-tap reuse (most used first). */
function hostSuggestions(s: PanelState, typed: string): { host: string; user: string }[] {
  const seen = new Map<string, { host: string; user: string; n: number }>()
  for (const p of s.profiles) {
    const h = `${p.host}${p.port && p.port !== 22 ? `:${p.port}` : ''}`
    const e = seen.get(h)
    if (e) e.n++
    else seen.set(h, { host: h, user: p.user, n: 1 })
  }
  const q = typed.trim().toLowerCase()
  return [...seen.values()]
    .filter((e) => e.host.toLowerCase() !== q && (!q || e.host.toLowerCase().includes(q)))
    .sort((a, b) => b.n - a.n)
    .slice(0, 5)
}

function ProfileCard({ p, s }: { p: PanelState['profiles'][number]; s: PanelState }) {
  const d = p.discovered
  const facts = [
    p.auth === 'key' ? 'SSH key' : 'password',
    p.jumps?.length ? `via ${jumpText(p.jumps)}` : null,
    p.projects.length ? `projects ${p.projects.map((x) => x.code).join(', ')}` : null
  ].filter(Boolean)
  return (
    <Card title={`${p.name}${p.name === s.defaultProfile ? ' (default)' : ''}`} description={`${p.user}@${p.host}${p.port && p.port !== 22 ? `:${p.port}` : ''}`}>
      <Stack gap="xs">
        <Row gap="xs" align="center" wrap>
          {connBadge(p)}
          <Text muted size="sm">{facts.join(' · ')}</Text>
        </Row>
        {d ? (
          <Text muted size="sm">
            PBS {(p.pbsServers.length ? p.pbsServers : d.pbsServers).join(', ')}
            {d.timezone || p.timezone ? ` · ${p.timezone ?? d.timezone}` : ''}
          </Text>
        ) : null}
        {d?.notes?.length ? <Text size="sm" tone="warning">{d.notes.join('; ')}</Text> : null}
        {p.status.message ? <Text size="sm" tone={p.status.state === 'locked' ? 'danger' : 'warning'}>{p.status.message}</Text> : null}
        <Row gap="xs" wrap>
          <Button size="sm" variant="outline" onPress={() => openForm(p)}>
            Edit
          </Button>
          <Button size="sm" variant="outline" onPress={() => void act('Testing…', () => plugin.request('profile.test', { name: p.name }), (r) => `${p.name}: ${r.ok ? r.message : `failed: ${r.message}`}`)}>
            Test
          </Button>
          {p.name !== s.defaultProfile ? (
            <Button size="sm" variant="ghost" onPress={() => void act('…', () => plugin.request('profile.default', { name: p.name }))}>
              Make default
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" tone="danger" onPress={() => void act('Removing…', () => plugin.request('profile.remove', { name: p.name }))}>
            Remove
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

function ProfileForm({ s }: { s: PanelState }) {
  const ed = read(editing)
  const auth = read(fAuth)
  const suggestions = hostSuggestions(s, read(fHost))
  const hadPassword = !!ed && !!s.profiles.find((p) => p.name === ed)?.hasPassword
  return (
    <Stack gap="sm">
      <Heading level={3}>{ed ? `Edit ${ed}` : 'Add a profile'}</Heading>
      <Field label="Name" description="Lowercase letters, digits and dashes. Agents pick a profile with --profile NAME.">
        <Input label="Name" labelHidden placeholder="hpc" value={read(fName)} onChange={(v) => set(fName, v)} />
      </Field>
      <Field label="Login host" description="host or host:port. A ~/.ssh/config alias works.">
        <Input label="Login host" labelHidden placeholder="login.cluster.example.org" value={read(fHost)} onChange={(v) => set(fHost, v)} />
      </Field>
      {suggestions.length ? (
        <Row gap="xs" align="center" wrap>
          <Text muted size="xs">Used before:</Text>
          {suggestions.map((x) => (
            <Button
              size="sm"
              variant="ghost"
              onPress={() => {
                set(fHost, x.host)
                if (!read(fUser)) set(fUser, x.user)
              }}
            >
              {x.host}
            </Button>
          ))}
        </Row>
      ) : null}
      <Input label="Username" value={read(fUser)} onChange={(v) => set(fUser, v)} />
      <RadioGroup
        label="Log in with"
        orientation="horizontal"
        value={auth}
        options={[
          { value: 'key', label: 'SSH key' },
          { value: 'password', label: 'Password' }
        ]}
        onChange={(v) => set(fAuth, v === 'password' ? 'password' : 'key')}
      />
      {auth === 'key' ? (
        <Field label="Key file (optional)" description="Default: your ssh-agent, then IdentityFile from ~/.ssh/config, then ~/.ssh/id_*. A key with a passphrase must be in the agent.">
          <Input label="Key file" labelHidden placeholder="~/.ssh/id_ed25519" value={read(fKeyPath)} onChange={(v) => set(fKeyPath, v)} />
        </Field>
      ) : (
        <Field label={hadPassword ? 'New password (leave empty to keep)' : 'Password'} description="Stored in Orca's encrypted secrets (OS keychain). One login attempt per connect: if the cluster rejects it, the profile stops until you enter it again, so a wrong password cannot lock your account.">
          <Input label="Password" labelHidden type="password" value={read(fPassword)} onChange={(v) => set(fPassword, v)} />
        </Field>
      )}
      <Field label="Project codes (optional)" description="Charge codes for qsub -P, comma separated; the first is the default.">
        <Input label="Project codes" labelHidden placeholder="e.g. 12345678, gpu-proj" value={read(fProjects)} onChange={(v) => set(fProjects, v)} />
      </Field>
      <Switch label="Poll in the background" checked={read(fEnabled)} onChange={(v) => set(fEnabled, v)} />
      <Collapsible title="Advanced" description="Jump hosts, SSH config, work directory" defaultOpen={!!(read(fJump) || read(fScratch) || !read(fSshConfig))}>
        <Stack gap="sm">
          <Field label="Jump hosts" description="Like ProxyJump: user@host[:port], comma separated, in order. ~/.ssh/config aliases work. Keys or ssh-agent only: a password is never sent to a jump host.">
            <Input label="Jump hosts" labelHidden placeholder="me@bastion.example.org" value={read(fJump)} onChange={(v) => set(fJump, v)} />
          </Field>
          {read(fJump) ? <Input label="Jump host key file (optional)" placeholder="default: ssh-agent, then ~/.ssh/id_*" value={read(fJumpKey)} onChange={(v) => set(fJumpKey, v)} /> : null}
          <Switch label="Use ~/.ssh/config for this host (aliases, keys, ProxyJump)" checked={read(fSshConfig)} onChange={(v) => set(fSshConfig, v)} />
          <Field label="Work directory" description="Where uploaded job scripts and live logs go on the cluster. Default: your home directory. {user} is replaced by the username.">
            <Input label="Work directory" labelHidden placeholder="/scratch/{user}" value={read(fScratch)} onChange={(v) => set(fScratch, v)} />
          </Field>
        </Stack>
      </Collapsible>
      <Text muted size="xs">PBS servers, the time zone and where qstat lives are found automatically when the profile connects.</Text>
      <Row gap="xs">
        <Button tone="accent" onPress={() => saveForm(s)} disabled={!read(fName).trim() || !read(fHost).trim() || !read(fUser).trim()}>
          {ed ? 'Save' : 'Add profile'}
        </Button>
        <Button variant="ghost" onPress={closeForm}>
          Cancel
        </Button>
      </Row>
    </Stack>
  )
}

function ProfilesTab({ s }: { s: PanelState }) {
  if (read(formOpen)) return <ProfileForm s={s} />
  if (!s.profiles.length) {
    return (
      <Stack gap="md" align="center">
        <EmptyState title="No cluster profiles yet" description="A profile is one login on one PBS cluster: host, username, and an SSH key or password." icon="settings" />
        <Button tone="accent" icon="add" onPress={() => openForm()}>
          Add profile
        </Button>
      </Stack>
    )
  }
  return (
    <Stack gap="md">
      {s.profiles.map((p) => (
        <ProfileCard p={p} s={s} />
      ))}
      <Row>
        <Button icon="add" onPress={() => openForm()}>
          Add profile
        </Button>
      </Row>
    </Stack>
  )
}

export default function Panel() {
  const s = read(state)
  const err = read(error)
  const b = read(busy)
  const note = read(notice)
  if (!s) return err ? <Callout tone="danger" title="OpenPBS worker unavailable">{err}</Callout> : <Spinner label="Loading" />
  const p = currentProfile(s)
  const snap = p ? (s.snapshots[p.name] ?? null) : null
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        {s.profiles.length > 1 ? (
          <Select label="Profile" labelHidden value={p?.name ?? ''} options={s.profiles.map((x) => ({ value: x.name, label: `${x.name} (${x.host})` }))} onChange={(v) => (set(profileSel, v), set(selectedJob, null), set(log, null))} />
        ) : (
          <Heading level={2}>{p ? p.name : 'OpenPBS'}</Heading>
        )}
        <Row gap="xs" align="center">
          {p ? connBadge(p) : null}
          {p ? <IconButton icon="refresh" label="Refresh now" disabled={!!b} onPress={() => void act('Refreshing…', () => plugin.request('refresh', { name: p.name }))} /> : null}
        </Row>
      </Row>
      {b ? <Spinner label={b} /> : null}
      {err ? <Callout tone="danger">{err}</Callout> : null}
      {note ? <Callout tone="neutral">{note}</Callout> : null}
      {p && p.status.state === 'locked' ? (
        <Callout tone="danger" title="Password rejected" icon="warning">
          The cluster rejected the stored password, so nothing will retry (many clusters lock accounts after repeated failures). Set it again under Profiles.
        </Callout>
      ) : null}
      <Tabs label="OpenPBS" value={s.profiles.length ? read(tab) : 'profiles'} onChange={(v) => set(tab, v)}>
        <Tab value="jobs" label="Jobs" icon="activity" disabled={!p}>
          {p ? <JobsTab snap={snap} profile={p.name} /> : null}
        </Tab>
        <Tab value="cluster" label="Cluster" icon="gauge" disabled={!p}>
          <ClusterTab snap={snap} />
        </Tab>
        <Tab value="events" label="Events" icon="bell" disabled={!p}>
          <EventsTab s={s} />
        </Tab>
        <Tab value="profiles" label="Profiles" icon="settings">
          <ProfilesTab s={s} />
        </Tab>
      </Tabs>
    </Stack>
  )
}
