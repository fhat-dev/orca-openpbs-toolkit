// OpenPBS sidebar panel: jobs, cluster, events, profiles. No build step; imports only `orca`
// and pure relative modules. All cluster access goes through the worker (plugin.request).
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  CodeView,
  Collapsible,
  EmptyState,
  Field,
  files,
  Heading,
  IconButton,
  Input,
  KeyValue,
  Link,
  plugin,
  RadioGroup,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  shell,
  Spinner,
  Stack,
  Switch,
  Table,
  Text,
  Textarea,
  type PanelContext
} from 'orca'
import type { PanelState } from './protocol.ts'
import type { FolderUsage, Job, Profile, Snapshot, WorkFolder } from '../core/types.ts'
import { describeExit, formatWalltime } from '../core/pbs/units.ts'
import { fmtKb, fmtTime, limitLabel, perUser, range } from '../core/factlabels.ts'
import { describeImport, exportFileName, exportProfiles, parseProfileExport, takenMessage, takenNames } from '../core/profileio.ts'

type LogView = { jobId: string; source: string; path: string | null; text: string; state: string | null }

const state = atom<PanelState | null>(null)
const error = atom<string | null>(null)
const busy = atom<string | null>(null)
const notice = atom<string | null>(null)
const tab = atom('tab', 'jobs', { persist: 'plugin' })
const profileSel = atom('profile', '', { persist: 'plugin' })
const selectedJob = atom<string | null>(null)
// Profile cards start folded to their name and status; these are the unfolded ones.
const openCards = atom<string[]>('openCards', [], { persist: 'plugin' })
/** The tip on where Orca's link setting is, once dismissed. */
const linkTipSeen = atom('linkTipSeen', false, { persist: 'plugin' })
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
const fFolders = atom<WorkFolder[]>([])
const fDefaultFolder = atom('')
const fRestrict = atom(true)
const fNewAlias = atom('')
const fNewPath = atom('')
const fEnabled = atom(true)
const fSshConfig = atom(true)
const editing = atom<string | null>(null)
/** The uid of the profile the form opened (null: none, or one made before uids). */
const editingUid = atom<string | null>(null)
/** The jump fields as loaded, so an edit that leaves them alone keeps per-hop settings. */
const loadedJump = atom({ text: '', key: '' })

// Import: closed, or open with the pasted file.
const importOpen = atom(false)
const importText = atom('')

const FINISHED = new Set(['F', 'X'])

/** Reading the state failed: kept apart from an action's error, which stays until dismissed. */
const loadError = atom<string | null>(null)
/** The dashboard page's address, read ahead: opening the person's browser must follow the press at once. */
const webUrl = atom<string | null>(null)

async function load(): Promise<void> {
  try {
    set(state, await plugin.request('state.get'))
    set(loadError, null)
  } catch (err) {
    set(loadError, (err as Error).message)
  }
  // Each load: the worker may have restarted on another address.
  try {
    set(webUrl, (await plugin.request('dashboard.url', null))?.url ?? null)
  } catch {
    set(webUrl, null) // an older worker, or none: no web page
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

/**
 * The full-page dashboard as a link to its page: a click on Orca's own Link is the person's, so
 * it opens where Orca's "open links in Orca" setting says (a tab of Orca's browser, or with the
 * setting off, the person's browser; Shift flips it), with no "agent is using this page" mark.
 * Without a served page, a button asks the worker instead (Orca's CLI, which Orca marks as an agent).
 */
function DashboardLink({ label, icon }: { label: string; icon?: boolean }) {
  const url = read(webUrl)
  if (url) return <Link href={url}>{label}</Link>
  return icon ? (
    <IconButton icon="open-external" label="Open dashboard" tooltip="Open the full-page dashboard" disabled={!!read(busy)} onPress={() => void openDashboard()} />
  ) : (
    <Button size="sm" variant="ghost" icon="open-external" onPress={() => void openDashboard()}>
      {label}
    </Button>
  )
}

/**
 * Where the Dashboard link opens is Orca's setting, which a plugin can neither read nor open
 * (no API, no orca:// link to Settings), so the panel says once where to find it.
 */
function LinkTip() {
  if (!read(webUrl) || read(linkTipSeen)) return null
  return (
    <Callout tone="neutral" icon="info">
      <Row justify="between" align="start" gap="xs">
        <Text size="sm">
          To open the Dashboard link inside Orca rather than your web browser, turn on Orca Settings → Browser → Link routing (or search Settings for "link routing"). ⇧⌘-click opens it in the other one.
        </Text>
        <IconButton icon="close" label="Dismiss the link tip" size="sm" variant="ghost" onPress={() => set(linkTipSeen, true)} />
      </Row>
    </Callout>
  )
}

/** The full-page dashboard, for the focused project, in a tab of Orca's browser in the focused workspace. */
async function openDashboard(): Promise<void> {
  await act('Opening the dashboard…', () => plugin.request('dashboard.open', null))
}

/** The dashboard page in the person's own browser (Orca asks once before opening 127.0.0.1). */
async function openInBrowser(url: string): Promise<void> {
  try {
    const r = await shell.openExternal(url)
    if (!r.opened) set(notice, r.reason === 'consent-unavailable' ? "Orca's window must be showing to open your browser." : 'Not opened.')
  } catch (err) {
    set(error, (err as Error).message)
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
  { key: 'name', label: 'Name', minWidth: 'xs' as const },
  { key: 'state', label: 'S', width: 'xs' as const },
  { key: 'queue', label: 'Queue', width: 'sm' as const, hideBelow: 'sm' as const },
  { key: 'res', label: 'Res', width: 'xs' as const, hideBelow: 'md' as const },
  { key: 'wall', label: 'Wall / exit', width: 'md' as const, hideBelow: 'sm' as const },
  { key: 'when', label: 'When', width: 'sm' as const, hideBelow: 'sm' as const }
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
      <Row justify="between" align="center" gap="xs" wrap>
        <Text muted size="xs">{`Snapshot ${new Date(snap.collectedAt).toLocaleTimeString()} · ${snap.durationMs} ms${snap.ok ? '' : ` · ${snap.errors.length} error(s)`}`}</Text>
        <DashboardLink label="Full view" />
      </Row>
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
          { key: 'pool', label: 'Pool', minWidth: 'xs' },
          { key: 'nodes', label: 'Nodes', hideBelow: 'md' },
          { key: 'gpu', label: 'GPU free', width: 'sm' },
          { key: 'cpu', label: 'CPU free', width: 'sm', hideBelow: 'sm' },
          { key: 'shape', label: 'Per node', width: 'md', hideBelow: 'md' }
        ]}
        rows={pools}
        maxHeight="md"
      />
      <Table
        label="Execution queues"
        columns={[
          { key: 'queue', label: 'Queue', minWidth: 'xs' },
          { key: 'limits', label: 'Limits', hideBelow: 'sm' },
          { key: 'peruser', label: 'Run/user', width: 'xs', hideBelow: 'md' },
          { key: 'now', label: 'Now', width: 'sm' }
        ]}
        rows={queues}
        maxHeight="md"
      />
    </Stack>
  )
}

function FactsTab({ s, profile }: { s: PanelState; profile: Profile }) {
  const v = s.facts?.[profile.name]
  const f = v?.facts
  if (!v || !f) return <EmptyState title="No cluster facts yet" description="Facts come from the cluster's own PBS settings, collected with queues and nodes (every 15 minutes, or press refresh)." icon="book" />
  const zone = profile.timezone ?? profile.discovered?.timezone ?? 'UTC'
  const exec = f.queues.filter((q) => q.type === 'execution')
  const routes = f.queues.filter((q) => q.type === 'route')
  const recent = v.recent.flatMap((c) => c.changes.filter((x) => x.kind === 'rule' || x.notify).map((x, i) => ({ key: `${c.at}-${i}`, at: c.at, text: x.text })))
  return (
    <Stack gap="md">
      {v.unacked.length ? (
        <Callout tone="warning" title={`Cluster rules changed (${v.unacked.length})`} icon="bell">
          {v.unacked.slice(0, 6).map((c) => c.text).join('\n') + (v.unacked.length > 6 ? `\n… and ${v.unacked.length - 6} more` : '')}
        </Callout>
      ) : null}
      {v.unacked.length ? (
        <Row>
          <Button size="sm" variant="outline" onPress={() => void act('Acknowledging…', () => plugin.request('facts.ack', { profile: profile.name }))}>
            Acknowledge
          </Button>
        </Row>
      ) : null}
      <Text muted size="xs">{`Verified ${fmtTime(f.at, zone)} (${zone}). Agents read ${v.mdPath}; curated notes go in ${v.notesPath}.`}</Text>
      <Heading level={3}>Routing</Heading>
      <Feed>
        {[
          ...f.servers.map((sv) => <Line key={`s-${sv.name}`} title={`${sv.name}: default queue ${sv.defaultQueue ?? '?'}`} detail={[sv.history && sv.history !== 'off' ? `finished jobs visible ${sv.history}` : 'no job history', sv.maxArraySize ? `arrays ≤ ${sv.maxArraySize}` : null, sv.version ? `PBS ${sv.version}` : null].filter(Boolean).join(' · ')} />),
          ...routes.map((q) => <Line key={`r-${q.name}@${q.server}`} title={`${q.name}@${q.server} →`} detail={q.routeTo.join(', ') || '(no destinations)'} />)
        ]}
      </Feed>
      <Table
        label="Queue limits"
        columns={[
          { key: 'queue', label: 'Queue', minWidth: 'xs' },
          { key: 'wall', label: 'Walltime', minWidth: 'xs' },
          { key: 'gpu', label: 'GPUs', width: 'xs' },
          { key: 'cpu', label: 'CPUs', width: 'xs', hideBelow: 'md' },
          { key: 'run', label: 'Run/user', width: 'sm', hideBelow: 'sm' },
          { key: 'queued', label: 'Queued/user', width: 'sm', hideBelow: 'md' },
          { key: 'notes', label: 'Notes', hideBelow: 'md' }
        ]}
        rows={exec.map((q) => ({
          key: `${q.name}@${q.server}`,
          cells: {
            queue: f.servers.length > 1 ? `${q.name}@${q.server}` : q.name,
            wall: range(q.min.walltime, q.max.walltime),
            gpu: range(q.min.ngpus, q.max.ngpus),
            cpu: range(q.min.ncpus, q.max.ncpus),
            run: perUser(q, 'max_run') ?? '-',
            queued: perUser(q, 'max_queued') ?? '-',
            notes: [
              !q.enabled && 'disabled',
              q.enabled && !q.started && 'not started',
              q.aclMe === false && 'not for you',
              q.nodePool && `pool ${q.nodePool}`,
              ...q.limits.filter((l) => !((l.attr === 'max_run' || l.attr === 'max_queued') && (l.scope === 'user' || l.scope === 'me'))).map((l) => `${limitLabel(l)} ${l.value}`)
            ].filter(Boolean).join('; ')
          }
        }))}
        maxHeight="lg"
      />
      <Table
        label="Node shapes"
        columns={[
          { key: 'pool', label: 'Pool', width: 'sm' },
          { key: 'nodes', label: 'Nodes', width: 'xs' },
          { key: 'shape', label: 'Per node', minWidth: 'sm' },
          { key: 'gpu', label: 'Per GPU', hideBelow: 'md' }
        ]}
        rows={f.pools.map((x) => ({
          key: `${x.pool}@${x.server}`,
          cells: {
            pool: f.servers.length > 1 ? `${x.pool}@${x.server}` : x.pool,
            nodes: x.nodes,
            shape: `${x.ngpusPerNode ? `${x.ngpusPerNode} GPUs, ` : ''}${x.ncpusPerNode ?? '?'} CPUs, ${fmtKb(x.memPerNodeKb)}`,
            gpu: x.ngpusPerNode ? `${x.ncpusPerNode ? Math.floor(x.ncpusPerNode / x.ngpusPerNode) : '?'} CPUs, ${fmtKb(x.memPerNodeKb ? x.memPerNodeKb / x.ngpusPerNode : null)}` : '-'
          }
        }))}
        maxHeight="md"
      />
      {f.reservations.length ? (
        <Table
          label="Reservations"
          columns={[
            { key: 'name', label: 'Reservation', minWidth: 'xs' },
            { key: 'when', label: 'When', minWidth: 'sm' },
            { key: 'nodes', label: 'Nodes', width: 'xs', hideBelow: 'sm' }
          ]}
          rows={f.reservations.map((r) => ({ key: r.id, cells: { name: `${r.name ?? r.id}${r.mine ? ' (yours)' : ''}`, when: `${fmtTime(r.start, zone)} → ${fmtTime(r.end, zone)}`, nodes: r.nodes } }))}
          maxHeight="sm"
        />
      ) : null}
      <Heading level={3}>Changes in the last 7 days</Heading>
      <Feed empty="No rule changes in the last 7 days" scroll>
        {recent.map((x) => <Line key={x.key} title={x.text} at={x.at} />)}
      </Feed>
    </Stack>
  )
}

/**
 * Lines of text that wrap instead of being cut off (a table cell or list row truncates, which in
 * a narrow sidebar hides most of an event). `scroll` caps a long feed at a fixed height.
 */
function Feed({ empty, scroll, children }: { empty?: string; scroll?: boolean; children: unknown[] }) {
  if (!children.length) return empty ? <Text muted size="sm">{empty}</Text> : null
  return (
    <Box border radius="md" padding="sm" gap="sm" {...(scroll ? { maxHeight: 360, scroll: 'y' as const } : {})}>
      {children as never}
    </Box>
  )
}

/** `clip` keeps the detail to one line (the whole of it is in `opbs events` and the dashboard). */
function Line({ title, detail, at, clip }: { title: string; detail?: string; at?: number; clip?: boolean }) {
  return (
    <Stack gap="none">
      <Text size="sm">{title}</Text>
      {detail ? (
        <Text muted size="xs" truncate={clip}>
          {detail}
        </Text>
      ) : null}
      {at !== undefined ? (
        <Text muted size="xs">
          <RelativeTime at={at} format="short" />
        </Text>
      ) : null}
    </Stack>
  )
}

/**
 * An event's first sentence (job, outcome, queue) as the headline and the rest (subjobs, the PBS
 * comment) as detail, without the `opbs job` / `opbs log` hints written for agents.
 */
function eventParts(text: string): { title: string; detail?: string } {
  const t = text.replace(/^\[opbs\] /, '').replace(/\s*Details: opbs job .*$/s, '').trim()
  const i = t.search(/\.\s/)
  if (i < 0) return { title: t }
  const detail = t.slice(i + 1).trim()
  return { title: t.slice(0, i + 1), ...(detail ? { detail } : {}) }
}

function EventsTab({ s }: { s: PanelState }) {
  return (
    <Stack gap="md">
      <Heading level={3}>Watched jobs</Heading>
      <Table
        label="Watches"
        columns={[
          { key: 'job', label: 'Job', minWidth: 'sm' },
          { key: 'profile', label: 'Profile', width: 'sm', hideBelow: 'sm' },
          { key: 'last', label: 'Last', width: 'xs' },
          { key: 'to', label: 'Delivers to', hideBelow: 'md' }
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
      <Feed empty="No job events in the last 3 days" scroll>
        {s.events.map((e) => {
          const { title, detail } = eventParts(e.text)
          return <Line key={e.id} title={title} detail={detail} at={e.at} clip />
        })}
      </Feed>
    </Stack>
  )
}

function fillForm(p?: Profile): void {
  set(editing, p?.name ?? null)
  set(editingUid, p?.uid ?? null)
  set(fName, p?.name ?? '')
  set(fHost, p ? `${p.host}${p.port && p.port !== 22 ? `:${p.port}` : ''}` : '')
  set(fUser, p?.user ?? '')
  set(fAuth, p ? (p.auth ?? 'password') : 'key')
  set(fKeyPath, p?.keyPath ?? '')
  set(fProjects, p?.projects.map((x) => x.code).join(', ') ?? '')
  set(fJump, jumpText(p?.jumps))
  set(fJumpKey, p?.jumps?.find((j) => j.keyPath)?.keyPath ?? '')
  set(loadedJump, { text: jumpText(p?.jumps), key: p?.jumps?.find((j) => j.keyPath)?.keyPath ?? '' })
  // An older single folder shows as one work folder, so saving converts it.
  const folders = p?.folders ?? (p?.scratch ? [{ alias: 'work', path: p.scratch }] : [])
  set(fFolders, folders)
  set(fDefaultFolder, p?.defaultFolder ?? folders[0]?.alias ?? '')
  set(fRestrict, p?.restrictFolders ?? true)
  set(fNewAlias, '')
  set(fNewPath, '')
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
    // Never configured and left empty: let the first connect fill them in.
    folders: read(fFolders).length || (ed && s.profiles.find((p) => p.name === ed)?.folders !== undefined) ? read(fFolders) : undefined,
    defaultFolder: read(fDefaultFolder) || undefined,
    restrictFolders: read(fRestrict),
    enabled: read(fEnabled)
  })
  const password = auth === 'password' ? read(fPassword) : ''
  const hadPassword = !!s.profiles.find((p) => p.name === (ed ?? profile.name))?.hasPassword
  void act('Saving…', async () => {
    // A new name first: the password, snapshot and watches move with it, then the edit applies.
    // Pinned to the profile the form opened: if it was removed or replaced meanwhile, nothing is
    // renamed or saved over the other one. A new profile needs its name to be free.
    const uid = ed ? read(editingUid) : null
    // Opened before the worker gave the profile a uid: nothing to pin to, so ask for a reopen
    // rather than rename and then fail the save.
    if (ed && !uid) throw new Error(`${ed} was opened before it had an id; close the form and edit it again`)
    if (ed && profile.name !== ed) await plugin.request('profile.rename', { from: ed, to: profile.name, uid })
    const st = await plugin.request('profile.save', clean({ profile: profile as never, password: password || undefined, expectUid: ed ? (uid ?? '') : null }))
    set(fPassword, '')
    set(profileSel, profile.name)
    set(formOpen, false)
    if (auth === 'password' && !password && !hadPassword) {
      set(notice, `Saved ${profile.name}. Add its password (Edit) before it can connect.`)
      return st
    }
    set(busy, 'Connecting…')
    const t = await plugin.request('profile.test', { name: profile.name, uid: st.profiles.find((x) => x.name === profile.name)?.uid ?? null })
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
  const isDefault = p.name === s.defaultProfile
  const servers = p.pbsServers.length ? p.pbsServers : (d?.pbsServers ?? [])
  const zone = p.timezone ?? d?.timezone
  const usage = s.snapshots[p.name]?.folders ?? []
  const def = p.defaultFolder ?? p.folders?.[0]?.alias
  // A healthy connection's route is already said by "via ..."; show the message only when it matters.
  const message = p.status.message && p.status.state !== 'connected' ? p.status.message : null
  const open = read(openCards).includes(p.name)
  return (
    <Card>
      <Stack gap="sm">
        {/* The name keeps its width; the badges wrap under it rather than squeeze it. */}
        <Row justify="between" align="center" gap="xs" wrap>
          <Row gap="xs" align="center">
            <IconButton
              icon={open ? 'collapse' : 'expand'}
              label={`${open ? 'Hide' : 'Show'} ${p.name} details`}
              variant="ghost"
              size="sm"
              onPress={() => set(openCards, open ? read(openCards).filter((n) => n !== p.name) : [...read(openCards), p.name])}
            />
            <Box shrink={false}>
              <Text weight="semibold">{p.name}</Text>
            </Box>
          </Row>
          <Row gap="xs" align="center">
            {isDefault ? <Badge tone="accent">default</Badge> : null}
            {connBadge(p)}
          </Row>
        </Row>
        {message ? <Text size="sm" tone={p.status.state === 'locked' ? 'danger' : 'warning'}>{message}</Text> : null}
        {p.passwordWarning ? <Text size="sm" tone="warning">{p.passwordWarning}</Text> : null}
        {open ? (
          <Stack gap="sm">
            <Text muted size="sm">{`${p.user}@${p.host}${p.port && p.port !== 22 ? `:${p.port}` : ''}${p.jumps?.length ? ` via ${jumpText(p.jumps)}` : ''}`}</Text>
            <KeyValue
              label={`${p.name} details`}
              items={[
                { label: 'Login', value: p.auth === 'key' ? 'SSH key' : 'Password' },
                { label: 'PBS', value: servers.length ? `${servers.join(', ')}${zone ? ` · ${zone}` : ''}` : 'found on first connect' },
                ...(p.projects.length ? [{ label: 'Projects', value: p.projects.map((x) => x.code).join(', ') }] : [])
              ]}
            />
            {p.folders?.length ? (
              <Stack gap="xs">
                {p.folders.map((f) => {
                  const fig = shortUsage(usage.find((x) => x.alias === f.alias))
                  // Paths wrap: a cut-off path hides the part that tells folders apart.
                  return <Line key={f.alias} title={`${f.alias}${f.alias === def ? ' (default)' : ''}${fig ? ` · ${fig}` : ''}`} detail={jobFiles(f.path, p.user, d?.home).base} />
                })}
              </Stack>
            ) : (
              <Text muted size="sm">{`Job files in ${jobFiles(p.scratch ?? '', p.user, d?.home).base}/.opbs`}</Text>
            )}
            {d?.notes?.length ? <Text size="sm" tone="warning">{d.notes.join('; ')}</Text> : null}
            <Row gap="xs" align="center" wrap>
              <Button size="sm" variant="outline" onPress={() => openForm(p)}>
                Edit
              </Button>
              <Button size="sm" variant="outline" onPress={() => void act('Testing…', () => plugin.request('profile.test', { name: p.name, uid: p.uid ?? null }), (r) => `${p.name}: ${r.ok ? r.message : `failed: ${r.message}`}`)}>
                Test
              </Button>
              {!isDefault ? (
                <Button size="sm" variant="ghost" onPress={() => void act('…', () => plugin.request('profile.default', { name: p.name, uid: p.uid ?? null }))}>
                  Make default
                </Button>
              ) : null}
              <IconButton icon="delete" label={`Remove ${p.name}`} tone="danger" variant="ghost" size="sm" onPress={() => void act('Removing…', () => plugin.request('profile.remove', { name: p.name, uid: p.uid ?? null }))} />
            </Row>
          </Stack>
        ) : null}
      </Stack>
    </Card>
  )
}

/**
 * Where `opbs submit` puts things for this profile, as the person will find them on the
 * cluster: the folder (or home), then its .opbs/scripts and .opbs/live. `home` comes from
 * discovery; before the first connect it shows as ~.
 */
function jobFiles(folder: string, user: string, home: string | undefined): { base: string; scripts: string; logs: string } {
  const h = home ?? '~'
  const f = folder.trim().replace(/\{user\}/g, user.trim() || '{user}').replace(/^\$HOME(?=\/|$)/, h)
  const base = (f || h).replace(/\/+$/, '') || '/'
  return { base, scripts: `${base}/.opbs/scripts/`, logs: `${base}/.opbs/live/` }
}

const ALIAS_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

/** `/scratch/users/x/alice` -> `scratch`, made unique among the folders. */
function guessAlias(path: string, folders: WorkFolder[]): string {
  const word = /scratch|work|data|project|home/i.exec(path)?.[0]?.toLowerCase() ?? 'work'
  let alias = word
  for (let i = 2; folders.some((f) => f.alias === alias); i++) alias = `${word}${i}`
  return alias
}

function addFolder(): void {
  const alias = read(fNewAlias).trim()
  const path = read(fNewPath).trim().replace(/(.)\/+$/, '$1')
  const folders = read(fFolders)
  if (!ALIAS_RE.test(alias)) return set(error, `Folder alias "${alias}": lowercase letters, digits, "-" and "_", e.g. scratch`)
  if (folders.some((f) => f.alias === alias)) return set(error, `There is already a folder called ${alias}`)
  if (!/^(\/|\$HOME(\/|$))[A-Za-z0-9._\/{}+-]*$/.test(path) || path.split('/').includes('..')) return set(error, `Folder path "${path}": an absolute path (or $HOME/...) without spaces or ..`)
  set(error, null)
  set(fFolders, [...folders, { alias, path }])
  if (!read(fDefaultFolder)) set(fDefaultFolder, alias)
  set(fNewAlias, '')
  set(fNewPath, '')
}

function removeFolder(alias: string): void {
  const rest = read(fFolders).filter((f) => f.alias !== alias)
  set(fFolders, rest)
  if (read(fDefaultFolder) === alias) set(fDefaultFolder, rest[0]?.alias ?? '')
}

const size = (b: number | null | undefined) => {
  if (b === null || b === undefined) return null
  const u = ['B', 'K', 'M', 'G', 'T', 'P']
  let v = b
  let i = 0
  while (v >= 1024 && i < u.length - 1) (v /= 1024), i++
  return `${v >= 10 || i === 0 ? Math.round(v) : Number(v.toFixed(1))}${u[i]}`
}

/** "1.2T of 5T used · 40T free on disk" for a folder, from the last account poll. */
function usageText(u: FolderUsage | undefined): string {
  if (!u) return ''
  if (!u.exists) return ' · missing on the cluster'
  const used = u.quotaBytes ? `${size(u.usedBytes) ?? '?'} of ${size(u.quotaBytes)} used` : u.usedBytes ? `${size(u.usedBytes)} used` : null
  const free = size(u.fsFreeBytes)
  return [used, free ? `${free} free on disk` : null].filter(Boolean).map((x) => ` · ${x}`).join('')
}

/** One-line figure for a folder row: "77T/100T" against a quota, else "50G free". */
function shortUsage(u: FolderUsage | undefined): string {
  if (!u) return ''
  if (!u.exists) return 'missing'
  if (u.quotaBytes) return `${size(u.usedBytes) ?? '?'}/${size(u.quotaBytes)}`
  return u.fsFreeBytes ? `${size(u.fsFreeBytes)} free` : ''
}

function ProfileForm({ s }: { s: PanelState }) {
  const ed = read(editing)
  const auth = read(fAuth)
  const suggestions = hostSuggestions(s, read(fHost))
  const current = ed ? s.profiles.find((p) => p.name === ed) : undefined
  const hadPassword = !!current?.hasPassword
  // The discovered home only describes this host.
  const home = current && splitHost(read(fHost)).host === current.host ? current.discovered?.home : undefined
  const folders = read(fFolders)
  const def = folders.find((f) => f.alias === read(fDefaultFolder)) ?? folders[0]
  const files = jobFiles(def?.path ?? '', read(fUser), home)
  const found = (current?.discovered?.folderSuggestions ?? []).filter((d) => !folders.some((f) => jobFiles(f.path, read(fUser), home).base === d))
  const networkUsed = !!(read(fJump) || !read(fSshConfig))
  return (
    <Stack gap="md">
      <Heading level={3}>{ed ? `Edit ${ed}` : 'Add a profile'}</Heading>

      <Card title="Connection" description="How to reach the cluster's login node. PBS servers, the time zone and where qstat lives are found automatically.">
        <Stack gap="sm">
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
            <Stack gap="sm">
              {s.passwordFileWarning ? (
                <Callout tone="warning" title="Password stored unencrypted" icon="warning">
                  {s.passwordFileWarning}
                </Callout>
              ) : null}
              <Field label={hadPassword ? 'New password (leave empty to keep)' : 'Password'} description={`${s.passwordFileWarning ? 'Kept in a file only your account can read (see above).' : "Kept in Orca's encrypted secrets (OS keychain)."} Tried once per connect; if the cluster rejects it, the profile stops until you enter it again, so a wrong password cannot lock your account.`}>
                <Input label="Password" labelHidden type="password" value={read(fPassword)} onChange={(v) => set(fPassword, v)} />
              </Field>
            </Stack>
          )}
        </Stack>
      </Card>

      <Card title="Jobs" description="Defaults for jobs submitted with opbs submit.">
        <Stack gap="sm">
          <Field label="Project codes (optional)" description="Charge codes for qsub -P, comma separated; the first is the default.">
            <Input label="Project codes" labelHidden placeholder="e.g. 12345678, gpu-proj" value={read(fProjects)} onChange={(v) => set(fProjects, v)} />
          </Field>
          <Field label="Work folders" description="Where jobs run on the cluster. Agents pick one by alias: opbs submit job.pbs --in scratch (or --in scratch/run42). {user} becomes your username.">
            <Stack gap="xs">
              {folders.length ? (
                folders.map((f) => (
                  <Row justify="between" align="center" gap="xs" wrap>
                    <Stack gap="none">
                      <Text weight="semibold" size="sm">{`${f.alias}${f.alias === def?.alias ? ' (default)' : ''}`}</Text>
                      <Text muted size="xs">{jobFiles(f.path, read(fUser), home).base}</Text>
                    </Stack>
                    <Row gap="xs" align="center">
                      {f.alias !== def?.alias ? (
                        <Button size="sm" variant="ghost" onPress={() => set(fDefaultFolder, f.alias)}>
                          Make default
                        </Button>
                      ) : null}
                      <IconButton icon="delete" label={`Remove folder ${f.alias}`} size="sm" variant="ghost" onPress={() => removeFolder(f.alias)} />
                    </Row>
                  </Row>
                ))
              ) : (
                <Text muted size="sm">{ed ? 'No work folders: jobs may run anywhere.' : 'None yet: the folders found on the cluster are added when the profile first connects.'}</Text>
              )}
              {found.length ? (
                <Row gap="xs" align="center" wrap>
                  <Text muted size="xs">Found on the cluster:</Text>
                  {found.map((d) => (
                    <Button size="sm" variant="ghost" icon="add" onPress={() => (set(fNewPath, d), read(fNewAlias) || set(fNewAlias, guessAlias(d, folders)))}>
                      {d}
                    </Button>
                  ))}
                </Row>
              ) : null}
              <Row gap="xs" align="end" wrap>
                <Input label="New folder alias" placeholder="proj-md" value={read(fNewAlias)} onChange={(v) => set(fNewAlias, v)} />
                <Input label="New folder path" placeholder="/scratch/{user}/md" value={read(fNewPath)} onChange={(v) => set(fNewPath, v)} />
              </Row>
              <Row>
                <Button size="sm" icon="add" disabled={!read(fNewAlias).trim() || !read(fNewPath).trim()} onPress={addFolder}>
                  Add folder
                </Button>
              </Row>
            </Stack>
          </Field>
          <Switch label="Only run jobs in these folders" checked={read(fRestrict)} onChange={(v) => set(fRestrict, v)} />
          <KeyValue
            label="Job file locations"
            items={[
              { label: 'qsub runs in', value: `${files.base} (unless a job picks another folder)`, code: true },
              { label: 'Job scripts', value: files.scripts, code: true },
              { label: 'Live logs', value: files.logs, code: true }
            ]}
          />
          <Switch label="Poll my jobs in the background" checked={read(fEnabled)} onChange={(v) => set(fEnabled, v)} />
        </Stack>
      </Card>

      <Collapsible title="Network (optional)" description="Jump hosts and ~/.ssh/config, if the login host is not directly reachable" defaultOpen={networkUsed}>
        <Stack gap="sm">
          <Field label="Jump hosts" description="Like ProxyJump: user@host[:port], comma separated, in order. ~/.ssh/config aliases work. Keys or ssh-agent only: a password is never sent to a jump host.">
            <Input label="Jump hosts" labelHidden placeholder="me@bastion.example.org" value={read(fJump)} onChange={(v) => set(fJump, v)} />
          </Field>
          {read(fJump) ? <Input label="Jump host key file (optional)" placeholder="default: ssh-agent, then ~/.ssh/id_*" value={read(fJumpKey)} onChange={(v) => set(fJumpKey, v)} /> : null}
          <Switch label="Use ~/.ssh/config for this host (aliases, keys, ProxyJump)" checked={read(fSshConfig)} onChange={(v) => set(fSshConfig, v)} />
        </Stack>
      </Collapsible>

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

/** Whether Claude Code / Codex have the skill that teaches them `opbs`, with a button to install it. */
function SkillCard({ s }: { s: PanelState }) {
  const st = s.skill ?? []
  if (!st.length) return null
  const want = st.filter((x) => x.agentPresent)
  const needs = want.filter((x) => x.state === 'not-installed' || x.state === 'outdated')
  const word = (x: PanelState['skill'][number]) =>
    ({ 'not-installed': 'not installed', current: `installed (${x.installed ?? '?'})`, outdated: `update to ${x.bundled ?? '?'} available`, modified: 'installed, edited by you: left alone', foreign: 'another skill named openpbs is there: left alone' })[x.state]
  return (
    <Card title="Agent skill" description="Teaches Claude Code and Codex to use opbs: submit, wait for events, size jobs from the cluster's facts.">
      <Stack gap="sm">
        <KeyValue label="Agent skill" items={st.map((x) => ({ label: x.label, value: x.agentPresent ? word(x) : `${word(x)} (not used on this machine)` }))} />
        {needs.length ? (
          <Row>
            <Button
              size="sm"
              icon="download"
              onPress={() =>
                void act('Installing the agent skill…', () => plugin.request('skill.install', null), (r) =>
                  [r.skillResult.installed.length ? `Installed for ${r.skillResult.installed.join(' and ')}. New agent sessions use it.` : '', ...r.skillResult.skipped].filter(Boolean).join(' ')
                )
              }
            >
              {needs.some((x) => x.state === 'outdated') ? 'Update skill' : `Install for ${needs.map((x) => x.label).join(' and ')}`}
            </Button>
          </Row>
        ) : null}
      </Stack>
    </Card>
  )
}

/** Every profile to a JSON file through Orca's save dialog (called straight from the press). */
function exportAll(s: PanelState): void {
  const out = exportProfiles(s.profiles)
  const data = JSON.stringify(out, null, 2) + '\n'
  void act('Exporting…', () => files.saveAs({ suggestedName: exportFileName(), mimeType: 'application/json', data }), (r) =>
    r.status === 'saved' ? `Exported ${out.profiles.length} profile${out.profiles.length === 1 ? '' : 's'}. Passwords, key files and jump hosts are not in the file: they belong to this computer.` : undefined
  )
}

function openImport(): void {
  set(importText, '')
  set(error, null)
  set(notice, null)
  set(importOpen, true)
}

function closeImport(): void {
  set(importOpen, false)
  set(importText, '')
}

/** All or none: a name already used here is an error, and nothing is imported. */
function runImport(s: PanelState): void {
  if (read(busy)) return // one request at a time
  let profiles
  try {
    profiles = parseProfileExport(read(importText))
  } catch (err) {
    return void set(error, (err as Error).message)
  }
  const taken = takenNames(profiles, s.profiles)
  if (taken.length) return void set(error, takenMessage(taken))
  void act('Importing…', () => plugin.request('profile.import', { profiles }), (r) => {
    closeImport()
    const pw = r.results.filter((x) => x.needsPassword).map((x) => x.name)
    return [...describeImport(r.results), pw.length ? `Add the password for ${pw.join(', ')} (Edit) before ${pw.length === 1 ? 'it' : 'they'} can connect.` : ''].filter(Boolean).join(' · ')
  })
}

function ImportView({ s }: { s: PanelState }) {
  const pending = !!read(busy)
  return (
    <Stack gap="md">
      <Heading level={3}>Import profiles</Heading>
      <Text muted>Paste the contents of an exported file (Export all on another computer, or opbs profile export). Every profile in it is added; if a name is already used here, nothing is imported. Passwords, key files and jump hosts are not in the file: add them here afterwards where needed.</Text>
      <Textarea label="Exported profiles" rows={12} disabled={pending} value={read(importText)} placeholder={'{ "kind": "openpbs-toolkit-profiles", "profiles": [ … ] }'} onChange={(v) => set(importText, v)} />
      <Row>
        <Button tone="accent" icon="upload" disabled={pending || !read(importText).trim()} onPress={() => runImport(s)}>
          Import
        </Button>
        <Button variant="ghost" disabled={pending} onPress={closeImport}>
          Cancel
        </Button>
      </Row>
    </Stack>
  )
}

function ProfilesTab({ s }: { s: PanelState }) {
  if (read(formOpen)) return <ProfileForm s={s} />
  if (read(importOpen)) return <ImportView s={s} />
  if (!s.profiles.length) {
    return (
      <Stack gap="md" align="center">
        <EmptyState title="No cluster profiles yet" description="A profile is one login on one PBS cluster: host, username, and an SSH key or password." icon="settings" />
        <Row>
          <Button tone="accent" icon="add" onPress={() => openForm()}>
            Add profile
          </Button>
          <Button icon="upload" onPress={openImport}>
            Import…
          </Button>
        </Row>
      </Stack>
    )
  }
  return (
    <Stack gap="md">
      {s.profiles.map((p) => (
        <ProfileCard p={p} s={s} />
      ))}
      <Row wrap>
        <Button icon="add" onPress={() => openForm()}>
          Add profile
        </Button>
        <Button icon="download" variant="outline" onPress={() => exportAll(s)}>
          Export all
        </Button>
        <Button icon="upload" variant="outline" onPress={openImport}>
          Import…
        </Button>
      </Row>
      <SkillCard s={s} />
    </Stack>
  )
}

/** Progress, errors and notes: under the tab bar, so they never push the tabs around. */
function Feedback({ p }: { p: PanelState['profiles'][number] | undefined }) {
  const err = read(error) ?? read(loadError)
  const b = read(busy)
  const note = read(notice)
  if (!b && !err && !note && p?.status.state !== 'locked') return null
  const dismissible = (tone: 'danger' | 'neutral', text: string, clear: () => void) => (
    <Callout tone={tone}>
      <Row justify="between" align="start" gap="xs">
        <Text size="sm">{text}</Text>
        <IconButton icon="close" label="Dismiss" size="sm" variant="ghost" onPress={clear} />
      </Row>
    </Callout>
  )
  return (
    <Stack gap="sm">
      {b ? <Spinner label={b} /> : null}
      {err ? dismissible('danger', err, () => (set(error, null), set(loadError, null))) : null}
      {note ? dismissible('neutral', note, () => set(notice, null)) : null}
      {p && p.status.state === 'locked' ? (
        <Callout tone="danger" title="Password rejected" icon="warning">
          The cluster rejected the stored password, so nothing will retry (many clusters lock accounts after repeated failures). Set it again under Profiles.
        </Callout>
      ) : null}
    </Stack>
  )
}

const VIEWS = [
  { value: 'jobs', label: 'Jobs', icon: 'activity' },
  { value: 'cluster', label: 'Cluster', icon: 'gauge' },
  { value: 'facts', label: 'Facts', icon: 'book' },
  { value: 'events', label: 'Events', icon: 'bell' },
  { value: 'profiles', label: 'Profiles', icon: 'settings' }
] as const

/**
 * The views, as buttons that wrap onto a second line in a narrow sidebar (Orca's Tabs keep one
 * line and cut off the rest). Everything but Profiles needs a profile.
 */
function Nav({ current, hasProfile }: { current: string; hasProfile: boolean }) {
  return (
    <Row gap="xs" wrap>
      {VIEWS.map((v) => (
        <Button
          size="xs"
          icon={v.icon}
          variant={v.value === current ? 'solid' : 'ghost'}
          disabled={v.value !== 'profiles' && !hasProfile}
          onPress={() => (set(tab, v.value), set(notice, null))}
        >
          {v.label}
        </Button>
      ))}
    </Row>
  )
}

export default function Panel() {
  const s = read(state)
  const err = read(error) ?? read(loadError)
  const b = read(busy)
  if (!s) return err ? <Callout tone="danger" title="OpenPBS worker unavailable">{err}</Callout> : <Spinner label="Loading" />
  const p = currentProfile(s)
  const snap = p ? (s.snapshots[p.name] ?? null) : null
  const hasProfiles = s.profiles.length > 0
  const view = hasProfiles ? read(tab) : 'profiles'
  return (
    <Stack gap="md">
      <Row justify="between" align="center" gap="xs" wrap>
        {s.profiles.length > 1 ? (
          <Select label="Profile" labelHidden value={p?.name ?? ''} options={s.profiles.map((x) => ({ value: x.name, label: x.name }))} onChange={(v) => (set(profileSel, v), set(selectedJob, null), set(log, null))} />
        ) : (
          <Heading level={2}>{p ? p.name : 'OpenPBS'}</Heading>
        )}
        <Row gap="xs" align="center">
          {p ? connBadge(p) : null}
          {p ? <DashboardLink label="Dashboard" icon /> : null}
          {p && read(webUrl) ? <IconButton icon="globe" label="Open dashboard in your browser" tooltip="Open the full-page dashboard in your own web browser" onPress={() => void openInBrowser(read(webUrl)!)} /> : null}
          {p ? <IconButton icon="refresh" label="Refresh now" disabled={!!b} onPress={() => void act('Refreshing…', () => plugin.request('refresh', { name: p.name }))} /> : null}
        </Row>
      </Row>
      <Nav current={view} hasProfile={!!p} />
      <Feedback p={p} />
      {p ? <LinkTip /> : null}
      {view === 'jobs' && p ? <JobsTab snap={snap} profile={p.name} /> : null}
      {view === 'cluster' && p ? <ClusterTab snap={snap} /> : null}
      {view === 'facts' && p ? <FactsTab s={s} profile={p} /> : null}
      {view === 'events' && p ? <EventsTab s={s} /> : null}
      {view === 'profiles' || !p ? <ProfilesTab s={s} /> : null}
    </Stack>
  )
}
