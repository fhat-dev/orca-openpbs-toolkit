/** @jsxImportSource preact */
// The OpenPBS dashboard: a custom editor bundled with Preact into dist/dashboard.js. Orca shows
// plugin pages only as editors for a file, so it opens on a project's `.cluster.opbs`, an empty
// placeholder whose content is ignored. It shows one profile's jobs, logs and cluster in full
// width; all cluster access goes through the plugin's worker (orca.plugin.request), as in the
// sidebar panel. The profile choice is kept in the plugin's storage, not in the file.
import { render } from 'preact'
import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import type { Job, Snapshot } from '../core/types.ts'
import { summarizeProjects, type ProjectSummary } from '../core/orcakeys.ts'

/** A snapshot as the worker sends it: one Orca project's jobs, with counts for every project. */
type ProjectSnapshot = Snapshot & { orcaSummary?: ProjectSummary }
import type { PanelState } from '../worker/service.ts'
import { describeExit } from '../core/pbs/units.ts'
import { CSS } from './styles.ts'
import { ago, ALL_PROJECTS, bytes, chunkDecoder, duration, filterStorageKey, initialProjectFilter, inOrcaProject, startProjectOf, isDone, jobTime, jobTone, kb, matches, NO_PROJECT, poolUse, projectKey, queueLimits, sortBy, STATE_LABEL, wallFraction, type SortDir } from './util.ts'

type ProfileRow = PanelState['profiles'][number]

const PROFILE_KEY = 'dashboard.profile'

/** Orca draws a custom editor once it has asked for its document; the content is not used. */
function useDocumentHandshake(): void {
  useEffect(() => {
    void orca.document?.get().catch(() => {})
  }, [])
}

/** The profile picked in the dashboard ('' = the default profile), remembered across tabs. */
function useChosenProfile(): [string | null, (name: string) => void] {
  const [chosen, setChosen] = useState<string | null>(null)
  // Each read or choice takes a number; a read's answer counts only if nothing came after it.
  const gen = useRef(0)
  useEffect(() => {
    let live = true
    const first = ++gen.current
    void orca.storage
      .get(PROFILE_KEY)
      .then((v) => live && gen.current === first && setChosen(typeof v === 'string' ? v : ''))
      .catch(() => live && gen.current === first && setChosen(''))
    const sub = orca.storage.onDidChange((c) => {
      const key = (c as { key?: string }).key
      // '*': the web page reconnected and anything may have changed meanwhile.
      if (key !== PROFILE_KEY && key !== '*') return
      const mine = ++gen.current
      void orca.storage
        .get(PROFILE_KEY)
        .then((v) => live && gen.current === mine && setChosen(typeof v === 'string' ? v : ''))
        .catch(() => {}) // keep what is shown
    })
    return () => ((live = false), sub.dispose())
  }, [])
  const choose = (name: string) => {
    gen.current++
    setChosen(name)
    void orca.storage.set(PROFILE_KEY, name).catch(() => {})
  }
  return [chosen, choose]
}

interface ProjectFilter {
  /** Null until the remembered choice is read. */
  value: string | null
  set: (v: string) => void
  /** The Orca project the dashboard is opened in, when Orca names one. */
  current: { key: string; name: string } | null
}

/**
 * The Orca-project filter. The first time the dashboard opens in a project it shows that
 * project's jobs; after that, whatever was last picked there (remembered per project, so the
 * dashboards of two projects keep their own choice).
 *
 * "The project it opens in" is the project of the workspace focused when the tab starts: Orca
 * gives a custom editor neither its file's path nor its workspace, so a tab that starts while
 * another workspace is focused (restored in the background, or focus moved within that moment)
 * takes that workspace's project, and remembers choices under it. The dropdown names it.
 */
function useProjectFilter(): ProjectFilter {
  const [current, setCurrent] = useState<ProjectFilter['current']>(null)
  const [value, setValue] = useState<string | null>(null)
  const storeKey = useRef(filterStorageKey(null))
  const ready = useRef(false)
  /** Opened for a named project: it shows that one until a choice is made or changed elsewhere. */
  const fromStart = useRef(false)
  const currentKey = useRef<string | null>(null)
  // Each reread or choice takes a number; a reread's answer counts only if nothing came after it.
  const gen = useRef(0)
  useEffect(() => {
    let live = true
    // Another tab of this project picked another filter, or (`*`) the web page reconnected and
    // may have missed that (or its first read failed): read the remembered choice again.
    const sub = orca.storage.onDidChange((c) => {
      const key = (c as { key?: string }).key
      if (!ready.current || !(key === storeKey.current || (key === '*' && !fromStart.current))) return
      const mine = ++gen.current
      void orca.storage
        .get(storeKey.current)
        .then((v) => {
          if (!live || gen.current !== mine || (typeof v !== 'string' && key === '*')) return
          fromStart.current = false
          setValue(initialProjectFilter(v, currentKey.current))
        })
        .catch(() => {})
    })
    void (async () => {
      let cur: ProjectFilter['current'] = null
      // Opened in another workspace than the focused one (that one was not on this computer):
      // the placeholder says which project to start on, whatever was picked here before.
      let start: { key: string; name: string } | null = null
      try {
        start = startProjectOf((await orca.document?.get())?.content)
      } catch {
        /* no document yet: the usual start */
      }
      if (start) {
        if (!live) return
        cur = start.key === ALL_PROJECTS ? null : start
        storeKey.current = filterStorageKey(cur?.key ?? null)
        currentKey.current = cur?.key ?? null
        fromStart.current = true
        ready.current = true
        setCurrent(cur)
        setValue(start.key)
        return
      }
      try {
        const c = await orca.plugin.request('orca.current', null)
        if (c) cur = { key: projectKey(c), name: c.project }
      } catch {
        /* an older worker, or no focused workspace: no default project */
      }
      const k = filterStorageKey(cur?.key ?? null)
      let remembered: unknown
      try {
        remembered = await orca.storage.get(k)
      } catch {
        /* nothing remembered */
      }
      if (!live) return
      storeKey.current = k
      currentKey.current = cur?.key ?? null
      ready.current = true
      setCurrent(cur)
      setValue(initialProjectFilter(remembered, cur?.key ?? null))
    })()
    return () => ((live = false), sub.dispose())
  }, [])
  // Before the remembered choice is read the dropdown is disabled; a choice is stored only once
  // the key is known, and only when the person picks one (never automatically).
  const set = (v: string) => {
    if (!ready.current) return
    gen.current++
    fromStart.current = false
    setValue(v)
    void orca.storage.set(storeKey.current, v).catch(() => {})
  }
  return { value, set, current }
}

// ---------------------------------------------------------------- data

/**
 * Panel state and the chosen profile's snapshot, holding the jobs of the chosen Orca project
 * (filtered in the worker, so a large snapshot is cut to fit after filtering, not before).
 * Replies are tagged with the request that asked, so switching profiles never shows (or keeps)
 * another profile's data. Nothing loads until the project filter is known.
 */
function useWorker(chosen: string | null, orcaProject: string | null, currentProject?: string) {
  const [state, setState] = useState<PanelState | null>(null)
  const [snap, setSnap] = useState<{ profile: string; project: string | null; data: ProjectSnapshot | null } | null>(null)
  // The selection as it is now: a load started by an older render (a Refresh, an event) still
  // asks for what is on screen, and the reply is tagged with what it was asked for.
  const want = useRef({ chosen, orcaProject, currentProject })
  want.current = { chosen, orcaProject, currentProject }
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const gen = useRef(0)
  const resolveName = (st: PanelState | null, c = chosen) => {
    if (!st) return undefined
    if (c && st.profiles.some((p) => p.name === c)) return c
    return st.defaultProfile ?? st.profiles[0]?.name
  }
  const name = resolveName(state)
  const missing = !!chosen && !!state && !state.profiles.some((p) => p.name === chosen)
  const load = async () => {
    const mine = ++gen.current
    try {
      const st = (await orca.plugin.request('state.get')) as PanelState
      if (mine !== gen.current) return
      setState(st)
      const { chosen: c, orcaProject: project, currentProject: here } = want.current
      const n = resolveName(st, c)
      const data = n ? await orca.plugin.request('snapshot.get', { profile: n, orcaProject: project ?? undefined, ...(here ? { currentProject: here } : {}) }) : null
      if (mine !== gen.current) return
      setSnap(n ? { profile: n, project, data } : null)
      setError(null)
    } catch (err) {
      if (mine === gen.current) setError((err as Error).message)
    }
  }
  useEffect(() => {
    if (chosen !== null) setSnap(null)
  }, [chosen])
  useEffect(() => {
    if (chosen === null || orcaProject === null) return
    void load()
    let timer: ReturnType<typeof setTimeout> | undefined
    const sub = orca.plugin.on('state.changed', () => {
      clearTimeout(timer)
      timer = setTimeout(() => void load(), 300)
    })
    return () => (clearTimeout(timer), sub.dispose(), gen.current++)
  }, [chosen, orcaProject])
  const refresh = async () => {
    if (!name || missing) return
    setBusy(true)
    try {
      await orca.plugin.request('refresh', { name })
      await load()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  // Only ever hand out the snapshot of the profile on screen; `snapProject` says which project's jobs it holds.
  const mine = snap && snap.profile === name ? snap : null
  return { state, snap: mine?.data ?? null, snapProject: mine ? mine.project : null, loading: !mine, error, busy, refresh, name, missing }
}

// ---------------------------------------------------------------- small parts

const Badge = ({ tone, children }: { tone: string; children: preact.ComponentChildren }) => <span class={`badge ${tone}`}>{children}</span>

function connTone(p: ProfileRow): [string, string] {
  if (p.auth !== 'key' && !p.hasPassword) return ['warning', 'no password']
  const st = p.status.state
  if (st === 'connected') return ['success', 'connected']
  if (st === 'locked') return ['danger', 'locked']
  if (st === 'error') return ['warning', 'error']
  if (st === 'connecting') return ['accent', 'connecting']
  return ['neutral', 'idle']
}

function Bar({ value }: { value: number | null }) {
  if (value === null) return <span class="muted">-</span>
  return (
    <span class={`bar ${value >= 0.98 ? 'full' : value >= 0.85 ? 'warn' : ''}`} title={`${Math.round(value * 100)}%`}>
      <i style={{ width: `${Math.round(value * 100)}%` }} />
    </span>
  )
}

interface Col<T> {
  key: string
  label: string
  num?: boolean
  sort?: (r: T) => string | number | null | undefined
  cell: (r: T) => preact.ComponentChildren
  cls?: string
}

function DataTable<T>({ rows, cols, rowKey, selected, onSelect, initial, empty }: { rows: T[]; cols: Col<T>[]; rowKey: (r: T) => string; selected?: string | null; onSelect?: (r: T) => void; initial?: [string, SortDir]; empty: string }) {
  const [sort, setSort] = useState<[string, SortDir] | null>(initial ?? null)
  const col = sort && cols.find((c) => c.key === sort[0])
  const shown = col?.sort ? sortBy(rows, col.sort, sort![1]) : rows
  if (!rows.length) return <div class="empty">{empty}</div>
  return (
    <table>
      <thead>
        <tr>
          {cols.map((c) => (
            <th class={c.num ? 'num' : ''} onClick={() => c.sort && setSort(sort?.[0] === c.key ? [c.key, (sort[1] * -1) as SortDir] : [c.key, c.num ? -1 : 1])}>
              {c.label}
              {sort?.[0] === c.key ? (sort[1] === 1 ? ' ↑' : ' ↓') : ''}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {shown.map((r) => (
          <tr class={`${onSelect ? 'row' : ''} ${selected === rowKey(r) ? 'sel' : ''}`} onClick={() => onSelect?.(r)} key={rowKey(r)}>
            {cols.map((c) => (
              <td class={`${c.num ? 'num' : ''} ${c.cls ?? ''}`}>{c.cell(r)}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

// ---------------------------------------------------------------- jobs

const JOB_COLS: Col<Job>[] = [
  { key: 'id', label: 'Job', sort: (j) => Number(j.id.split(/[.[]/)[0]), cell: (j) => <span class="mono" title={j.id}>{j.id.split('.')[0]}<span class="muted">{`.${j.id.split('.').slice(1).join('.')}`}</span></span> },
  { key: 'name', label: 'Name', sort: (j) => j.name, cell: (j) => <span class="ellipsis" style={{ display: 'inline-block' }} title={j.name}>{j.name}</span> },
  { key: 'state', label: 'State', sort: (j) => j.state, cell: (j) => <Badge tone={jobTone(j)}>{isDone(j) ? `exit ${j.exitStatus ?? '?'}` : (STATE_LABEL[j.state] ?? j.state)}</Badge> },
  { key: 'queue', label: 'Queue', sort: (j) => j.queue, cell: (j) => j.queue },
  { key: 'orca', label: 'Orca project', sort: (j) => j.orca?.project ?? '', cell: (j) => (j.orca ? <span class="ellipsis" style={{ display: 'inline-block' }} title={`Submitted from workspace ${j.orca.workspace}${j.orca.branch ? ` (${j.orca.branch})` : ''}`}>{j.orca.project}</span> : <span class="muted">-</span>) },
  { key: 'project', label: 'Charge code', sort: (j) => j.project ?? '', cell: (j) => (j.project && !j.project.startsWith('_pbs') ? j.project : <span class="muted">-</span>) },
  { key: 'res', label: 'GPU · CPU · Mem', cell: (j) => `${j.requested.ngpus ?? 0} · ${j.requested.ncpus ?? '?'} · ${kb(j.requested.memKb)}` },
  { key: 'wall', label: 'Walltime', sort: (j) => wallFraction(j), cell: (j) => (
    <span title={`${duration(j.used.walltimeS)} of ${duration(j.requested.walltimeS)}`}>
      <Bar value={wallFraction(j)} /> <span class="small muted">{duration(j.used.walltimeS)}/{duration(j.requested.walltimeS)}</span>
    </span>
  ) },
  { key: 'nodes', label: 'Nodes', cell: (j) => <span class="ellipsis mono" style={{ display: 'inline-block' }} title={j.nodes.join(', ')}>{j.nodes.length ? j.nodes.join(', ') : '-'}</span> },
  { key: 'when', label: 'When', num: true, sort: (j) => jobTime(j), cell: (j) => <span class="muted">{ago(jobTime(j))}</span> }
]

/** How long to keep reading after a job ends: PBS may still be copying its output back. */
const DRAIN_MS = 90_000
const POLL_MS = 3000

function LogViewer({ profile, job }: { profile: string; job: Job }) {
  const [text, setText] = useState('')
  const [source, setSource] = useState<string | null>(null)
  const [stream, setStream] = useState<'out' | 'err'>('out')
  const [follow, setFollow] = useState(true)
  const [lines, setLines] = useState(500)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const pre = useRef<HTMLPreElement>(null)
  const stick = useRef(true)
  // Read live through a ref so a state change does not restart the reader (and its cursor).
  const jobRef = useRef(job)
  jobRef.current = job

  useEffect(() => {
    let stop = false
    let offset = 0
    let path: string | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    let decode = chunkDecoder()
    let endedAt = 0
    const keep = (s: string) => {
      const parts = s.split('\n')
      return parts.length > lines + 1 ? parts.slice(-lines - 1).join('\n') : s
    }
    // The last bytes of the file, as an exact range: the cursor is where they end.
    const start = async () => {
      setLoading(true)
      try {
        const r = await orca.plugin.request('log.tail', { profile, jobId: job.id, fromEnd: Math.min(512 * 1024, lines * 400), stream })
        if (stop) return
        decode = chunkDecoder()
        path = r.source === 'none' ? null : r.path
        offset = r.size
        let s = r.source === 'none' ? '' : decode(r.data ?? '')
        // Started mid-file: drop the partial first line.
        if ((r.bytes ?? 0) < r.size) s = s.slice(s.indexOf('\n') + 1)
        setText(keep(s))
        setSource(r.source === 'none' ? null : `${r.source === 'live' ? 'Live log' : stream === 'err' ? 'PBS errors' : 'PBS output'} · ${r.path ?? ''}`)
        setError(null)
      } catch (err) {
        if (!stop) setError((err as Error).message)
      }
      if (!stop) setLoading(false)
      next()
    }
    const poll = async () => {
      try {
        const r = await orca.plugin.request('log.tail', { profile, jobId: job.id, offset, stream })
        if (stop) return
        // A new file (the live log appeared, or PBS's copy replaced it), or the same one cut
        // shorter: read it again from its end.
        if ((r.source !== 'none' && r.path !== path) || (r.source !== 'none' && r.size < offset)) return void start()
        if (r.bytes) {
          offset += r.bytes
          const add = decode(r.data ?? '')
          setText((t) => keep(t + add))
        }
        setError(null)
      } catch (err) {
        if (!stop) setError((err as Error).message)
      }
      next()
    }
    const next = () => {
      if (stop || !follow) return
      if (isDone(jobRef.current)) {
        endedAt ||= jobRef.current.obittime ?? Date.now()
        if (Date.now() - endedAt > DRAIN_MS) return
      }
      timer = setTimeout(() => void poll(), POLL_MS)
    }
    setText('')
    setSource(null)
    void start()
    return () => {
      stop = true
      clearTimeout(timer)
    }
  }, [profile, job.id, stream, follow, lines])

  useEffect(() => {
    const el = pre.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [text])

  return (
    <>
      <div class="toolbar">
        <button class={`btn ${stream === 'out' ? 'on' : ''}`} onClick={() => setStream('out')}>Output</button>
        <button class={`btn ${stream === 'err' ? 'on' : ''}`} onClick={() => setStream('err')} title="PBS's .ER copy (the live log merges both)">Errors</button>
        <label class="small">
          <input type="checkbox" checked={follow} onChange={(e) => setFollow((e.target as HTMLInputElement).checked)} /> Follow
        </label>
        <select class="field small" value={lines} onChange={(e) => setLines(Number((e.target as HTMLSelectElement).value))} aria-label="Lines">
          {[200, 500, 1000].map((n) => (
            <option value={n}>last {n} lines</option>
          ))}
        </select>
        <span class="spacer" />
        <span class="small muted ellipsis" title={source ?? ''}>{source ?? ''}</span>
      </div>
      {error ? <div class="error small">{error}</div> : null}
      <pre
        class="log"
        ref={pre}
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 30
        }}
      >
        {text || (loading ? 'Reading the log…' : source ? '(empty)' : 'No log yet. Jobs submitted with opbs submit have a live log; PBS writes its own output file when the job ends.')}
      </pre>
    </>
  )
}

function JobDetail({ profile, job }: { profile: string; job: Job }) {
  const items: [string, preact.ComponentChildren][] = [
    ['Job', <span class="mono">{job.id}</span>],
    ['State', <>{STATE_LABEL[job.state] ?? job.state}{job.movedTo ? ` (via ${job.movedTo})` : ''} · queue {job.queue} @ {job.pbsServer}</>],
    ['Requested', `${job.requested.ngpus ?? 0} GPU · ${job.requested.ncpus ?? '?'} CPU · ${kb(job.requested.memKb)} · ${duration(job.requested.walltimeS)}`],
    ['Used', `${duration(job.used.walltimeS)} wall · ${duration(job.used.cputS)} CPU · ${kb(job.used.memKb)} memory`],
    ...(job.select ? [['Select', <span class="mono">{job.select}</span>] as [string, preact.ComponentChildren]] : []),
    ...(job.nodes.length ? [['Nodes', <span class="mono">{job.nodes.join(', ')}</span>] as [string, preact.ComponentChildren]] : []),
    ...(isDone(job) ? [['Outcome', <span class={job.exitStatus === 0 ? '' : 'error'}>{describeExit(job.exitStatus)}</span>] as [string, preact.ComponentChildren]] : []),
    ...(job.comment ? [['Comment', job.comment] as [string, preact.ComponentChildren]] : []),
    ...(job.workdir ? [['Directory', <span class="mono">{job.workdir}</span>] as [string, preact.ComponentChildren]] : []),
    ...(job.gpuUsage.length ? [['GPUs', job.gpuUsage.map((g) => `${g.host}#${g.index} ${g.smUtilAvg ?? '?'}% · ${g.maxMemUsedMb ?? '?'} MB`).join('; ')] as [string, preact.ComponentChildren]] : [])
  ]
  return (
    <div class="detail">
      <div class="toolbar">
        <strong>{job.name}</strong>
        <Badge tone={jobTone(job)}>{isDone(job) ? `exit ${job.exitStatus ?? '?'}` : (STATE_LABEL[job.state] ?? job.state)}</Badge>
      </div>
      <dl class="kv">
        {items.map(([k, v]) => (
          <>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </>
        ))}
      </dl>
      <LogViewer profile={profile} job={job} key={job.id} />
    </div>
  )
}

function JobsView({ profile, snap, snapProject, projectFilter }: { profile: string; snap: ProjectSnapshot | null; snapProject: string | null; projectFilter: ProjectFilter }) {
  const [filter, setFilter] = useState<'active' | 'finished' | 'all'>('active')
  const [q, setQ] = useState('')
  const orcaProject = projectFilter.value ?? ALL_PROJECTS
  const cur = projectFilter.current
  const [sel, setSel] = useState<string | null>(null)
  const picked = useRef(false)
  // The jobs on hand are another project's until the reply for this one arrives: show none.
  const switching = !!snap && snapProject !== projectFilter.value
  const all = switching ? [] : (snap?.jobs ?? [])
  // Counts and the project list cover the whole snapshot; `all` may hold one project's jobs only.
  const summary = snap?.orcaSummary ?? summarizeProjects(all)
  const projects = [...summary.projects]
  // The project the dashboard is opened in is always offered, even before it has jobs.
  if (cur && !projects.some((p) => p.key === cur.key)) projects.push({ key: cur.key, name: cur.name, count: 0 })
  // A project whose jobs all left the snapshot stays chosen (and listed) until the person changes it.
  const projectGone = orcaProject !== ALL_PROJECTS && orcaProject !== NO_PROJECT && !projects.some((p) => p.key === orcaProject)
  const jobs = all.filter((j) => inOrcaProject(j, orcaProject))
  const active = jobs.filter((j) => !isDone(j))
  const done = jobs.filter(isDone)
  // Only the first data decides the starting filter; after that it is the person's choice.
  // Decided on this project's jobs, so it waits for the project filter too.
  useEffect(() => {
    if (!snap || switching || projectFilter.value === null || picked.current) return
    picked.current = true
    if (!active.length && done.length) setFilter('all')
  }, [snap, switching, projectFilter.value])
  const choose = (f: typeof filter) => ((picked.current = true), setFilter(f))
  const rows = (filter === 'active' ? active : filter === 'finished' ? done : jobs).filter((j) => matches(j, q))
  const job = sel ? jobs.find((j) => j.id === sel) : undefined
  const table = (
    <div class="pane">
      <div class="toolbar">
        <button class={`btn ${filter === 'active' ? 'on' : ''}`} onClick={() => choose('active')}>Active {active.length}</button>
        <button class={`btn ${filter === 'finished' ? 'on' : ''}`} onClick={() => choose('finished')}>Finished {done.length}</button>
        <button class={`btn ${filter === 'all' ? 'on' : ''}`} onClick={() => choose('all')}>All</button>
        <select class="field" value={orcaProject} disabled={projectFilter.value === null} aria-label="Orca project" title="The Orca project each job was submitted from with opbs submit" onChange={(e) => projectFilter.set((e.target as HTMLSelectElement).value)}>
          <option value={ALL_PROJECTS}>{`All Orca projects (${summary.all})`}</option>
          {projects.map((p) => (
            <option value={p.key}>{`${p.name}${p.key === cur?.key ? ' — focused when opened' : ''} (${p.count})`}</option>
          ))}
          {projectGone ? <option value={orcaProject}>(no jobs left in this project)</option> : null}
          <option value={NO_PROJECT}>{`Not from an Orca project (${summary.none})`}</option>
        </select>
        <input class="field" placeholder="Filter by name, id, queue, node…" value={q} onInput={(e) => setQ((e.target as HTMLInputElement).value)} style={{ flex: '1', maxWidth: '320px' }} />
        <span class="spacer" />
        {snap ? <span class="small muted">{`${snap.durationMs} ms poll · ${ago(snap.collectedAt)}`}</span> : null}
      </div>
      {snap?.errors.length ? <div class={`${snap.ok ? 'muted' : 'error'} small`}>{snap.errors.slice(0, 3).join(' · ')}</div> : null}
      <DataTable rows={rows} cols={JOB_COLS} rowKey={(j) => j.id} selected={sel} onSelect={(j) => setSel(j.id === sel ? null : j.id)} empty={switching ? 'Loading…' : snap ? 'No jobs here.' : 'No data yet: the first poll runs shortly after the profile connects.'} />
    </div>
  )
  if (!job) return <div class="body">{table}</div>
  return (
    <div class="split">
      {table}
      <div class="pane">
        <JobDetail profile={profile} job={job} key={`${profile}/${job.id}`} />
      </div>
    </div>
  )
}

// ---------------------------------------------------------------- cluster

function ClusterView({ snap }: { snap: Snapshot | null }) {
  const info = snap?.info
  if (!info || (!info.servers.length && !info.pools.length && !info.queues.length && !info.reservations.length)) return <div class="pane"><div class="empty">No cluster data yet: queues and nodes are collected every 15 minutes, or press Refresh.</div></div>
  const pools = info.pools.filter((p) => p.nodesTotal > 0)
  // Enabled first; disabled ones stay listed (dimmed) so the table is the whole picture.
  const queues = [...info.queues].sort((a, b) => Number(b.enabled) - Number(a.enabled))
  const resv = info.reservations.filter((r) => !r.end || r.end > Date.now())
  return (
    <div class="pane">
      {info.servers.length ? <div class="section">Servers</div> : null}
      <div class="cards">
        {info.servers.map((s) => (
          <div class="card">
            <strong>{s.name}</strong> <span class="muted small">{s.pbsVersion ?? ''}</span>
            <div class="small muted">{`${s.counts.running} running · ${s.counts.queued} queued · ${s.counts.held} held`}</div>
            <div class="small muted">{`history ${duration(s.jobHistoryDurationS)} · default queue ${s.defaultQueue ?? '-'}`}</div>
          </div>
        ))}
      </div>
      {pools.length ? <div class="section">Node pools</div> : null}
      {pools.length ? <DataTable
        rows={pools}
        rowKey={(p) => `${p.pbsServer}/${p.pool}`}
        initial={['gpu', 1]}
        empty="No node pools"
        cols={[
          { key: 'pool', label: 'Pool', sort: (p) => p.pool, cell: (p) => <strong>{p.pool}</strong> },
          { key: 'server', label: 'Server', sort: (p) => p.pbsServer, cell: (p) => <span class="muted">{p.pbsServer}</span> },
          { key: 'nodes', label: 'Nodes', num: true, sort: (p) => p.nodesTotal, cell: (p) => p.nodesTotal },
          { key: 'free', label: 'Free', num: true, sort: (p) => p.free, cell: (p) => p.free },
          { key: 'busy', label: 'Busy', num: true, sort: (p) => p.busy + p.exclusive, cell: (p) => p.busy + p.exclusive },
          { key: 'down', label: 'Down', num: true, sort: (p) => p.down + p.offline, cell: (p) => (p.down + p.offline ? <span class="error">{p.down + p.offline}</span> : 0) },
          { key: 'gpu', label: 'GPU use (free/total)', num: true, sort: (p) => poolUse(p).gpu, cell: (p) => (p.ngpusUsable ? <><Bar value={poolUse(p).gpu} /> {p.ngpusFree}/{p.ngpusUsable}</> : <span class="muted">-</span>) },
          { key: 'cpu', label: 'CPU use (free/total)', num: true, sort: (p) => poolUse(p).cpu, cell: (p) => <><Bar value={poolUse(p).cpu} /> {p.ncpusFree}/{p.ncpusUsable}</> },
          { key: 'mem', label: 'Memory (free/total)', num: true, sort: (p) => p.memFreeKb, cell: (p) => `${kb(p.memFreeKb)}/${kb(p.memUsableKb)}` },
          { key: 'shape', label: 'Per node', cell: (p) => <span class="muted">{`${p.ngpusPerNode ? `${p.ngpusPerNode} GPU · ` : ''}${p.ncpusPerNode ?? '?'} CPU · ${kb(p.memPerNodeKb)}`}</span> },
          { key: 'jobs', label: 'Jobs', num: true, sort: (p) => p.jobsRunning, cell: (p) => p.jobsRunning }
        ]}
      /> : null}
      {queues.length ? <div class="section">Queues</div> : null}
      {queues.length ? <DataTable
        rows={queues}
        rowKey={(q) => `${q.pbsServer}/${q.name}`}
        initial={['queued', -1]}
        empty="No queues"
        cols={[
          { key: 'name', label: 'Queue', sort: (q) => q.name, cell: (q) => (q.enabled ? <strong>{q.name}</strong> : <span class="muted" title="disabled">{`${q.name} (disabled)`}</span>) },
          { key: 'server', label: 'Server', sort: (q) => q.pbsServer, cell: (q) => <span class="muted">{q.pbsServer}</span> },
          { key: 'type', label: 'Type', sort: (q) => q.type, cell: (q) => (q.routeDestinations.length ? <span title={q.routeDestinations.join(', ')}>route → {q.routeDestinations.length}</span> : q.type.toLowerCase().startsWith('exec') ? 'execution' : q.type) },
          { key: 'limits', label: 'Limits', cell: (q) => <span class="muted">{queueLimits(q)}</span> },
          { key: 'wall', label: 'Max walltime', num: true, sort: (q) => q.maxWalltimeS, cell: (q) => duration(q.maxWalltimeS) },
          { key: 'peruser', label: 'Run / user', num: true, sort: (q) => q.maxRunPerUser, cell: (q) => q.maxRunPerUser ?? '-' },
          { key: 'qperuser', label: 'Queued / user', num: true, sort: (q) => q.maxQueuedPerUser, cell: (q) => q.maxQueuedPerUser ?? '-' },
          { key: 'running', label: 'Running', num: true, sort: (q) => q.counts.running, cell: (q) => q.counts.running },
          { key: 'queued', label: 'Queued', num: true, sort: (q) => q.counts.queued, cell: (q) => q.counts.queued },
          { key: 'held', label: 'Held', num: true, sort: (q) => q.counts.held, cell: (q) => q.counts.held }
        ]}
      /> : null}
      {resv.length ? (
        <>
          <div class="section">Reservations</div>
          <DataTable
            rows={resv}
            rowKey={(r) => r.id}
            initial={['start', 1]}
            empty="None"
            cols={[
              { key: 'name', label: 'Reservation', sort: (r) => r.name ?? r.id, cell: (r) => r.name ?? r.id },
              { key: 'state', label: 'State', cell: (r) => r.state ?? '-' },
              { key: 'start', label: 'Starts', sort: (r) => r.start, cell: (r) => (r.start ? new Date(r.start).toLocaleString() : '-') },
              { key: 'end', label: 'Ends', sort: (r) => r.end, cell: (r) => (r.end ? new Date(r.end).toLocaleString() : '-') },
              { key: 'nodes', label: 'Nodes', num: true, sort: (r) => r.nodes.length, cell: (r) => r.nodes.length }
            ]}
          />
        </>
      ) : null}
    </div>
  )
}

// ---------------------------------------------------------------- page

function App() {
  useDocumentHandshake()
  const [chosen, choose] = useChosenProfile()
  const [tab, setTab] = useState<'jobs' | 'cluster'>('jobs')
  const projectFilter = useProjectFilter()
  const { state, snap, snapProject, loading, error, busy, refresh, name, missing } = useWorker(chosen, projectFilter.value, projectFilter.current?.key)
  const profile = useMemo(() => state?.profiles.find((p) => p.name === name), [state, name])
  if (!state) return <div class="app"><div class="note muted">{error ? <span class="error">{error}</span> : 'Loading…'}</div></div>
  const [tone, label] = profile ? connTone(profile) : ['neutral', 'no profile']
  return (
    <div class="app">
      <div class="top">
        <h1>OpenPBS</h1>
        <select class="field" value={missing ? chosen! : (chosen ?? '')} aria-label="Profile" onChange={(e) => choose((e.target as HTMLSelectElement).value)}>
          <option value="">{state.defaultProfile ? `Default profile (${state.defaultProfile})` : 'Default profile'}</option>
          {missing ? <option value={chosen!} disabled>{`${chosen} (removed)`}</option> : null}
          {state.profiles.map((p) => (
            <option value={p.name}>{`${p.name} — ${p.user}@${p.host}`}</option>
          ))}
        </select>
        <Badge tone={tone}>{label}</Badge>
        {profile && profile.status.state !== 'connected' && profile.status.message ? <span class="small error">{profile.status.message}</span> : null}
        <span class="spacer" />
        {snap?.folders?.length ? <span class="small muted">{snap.folders.filter((x) => x.quotaBytes).map((x) => `${x.alias} ${bytes(x.usedBytes)}/${bytes(x.quotaBytes)}`).join(' · ')}</span> : null}
        <button class="btn" disabled={busy || !name || missing} onClick={() => void refresh()}>{busy ? 'Refreshing…' : 'Refresh'}</button>
      </div>
      {error ? <div class="note error small">{error}</div> : null}
      {missing ? <div class="note small error">{`Profile "${chosen}" no longer exists; showing the default profile. Pick another above.`}</div> : null}
      {!state.profiles.length ? <div class="pane"><div class="empty">No cluster profiles yet. Add one in the OpenPBS sidebar panel.</div></div> : (
        <>
          <div class="tabs">
            <button class={`tab ${tab === 'jobs' ? 'on' : ''}`} onClick={() => setTab('jobs')}>{`Jobs${snap ? ` (${snap.jobs.filter((j) => !isDone(j)).length} active)` : ''}`}</button>
            <button class={`tab ${tab === 'cluster' ? 'on' : ''}`} onClick={() => setTab('cluster')}>Cluster</button>
          </div>
          {loading ? <div class="pane"><div class="empty">Loading {name}…</div></div> : null}
          {!loading && tab === 'jobs' && name ? <JobsView profile={name} snap={snap} snapProject={snapProject} projectFilter={projectFilter} key={name} /> : null}
          {!loading && tab === 'cluster' ? <div class="body"><ClusterView snap={snap} /></div> : null}
        </>
      )}
    </div>
  )
}

const style = document.createElement('style')
style.textContent = CSS
document.head.append(style)
render(<App />, document.body)
