// `orca plugin test .` runs this in Node with the runtime and checks Orca uses.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { PanelState } from './protocol.ts'

const now = Date.now()
const job = (id: string, state: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `train-${id.split('.')[0]}`,
  owner: 'alice',
  state,
  queue: 'aiq1',
  pbsServer: 'pbs102',
  requested: { ngpus: 1, ncpus: 16, walltimeS: 3600, memKb: 110 * 1048576 },
  used: { walltimeS: 600 },
  nodes: ['gpu001'],
  isArray: false,
  subjobs: [],
  gpuUsage: [],
  fromHistory: true,
  qtime: now - 3_600_000,
  stime: now - 600_000,
  ...extra
})

function sampleState(profiles = 1): PanelState {
  const p = {
    name: 'hpc',
    uid: 'uid-hpc',
    host: 'login.hpc.example.org',
    user: 'alice',
    auth: 'password' as const,
    pbsServers: [],
    discovered: { at: now, pbsServers: ['pbs101', 'pbs102'], defaultPbsServer: 'pbs101', timezone: 'Europe/Berlin', home: '/home/alice' },
    projects: [{ code: '10000001' }],
    defaultProject: '10000001',
    enabled: true,
    status: { profile: 'hpc', state: 'connected' as const, since: now },
    hasPassword: true
  }
  return {
    profiles: profiles ? [p] : [],
    defaultProfile: profiles ? 'hpc' : null,
    snapshots: profiles
      ? {
          hpc: {
            profile: 'hpc',
            host: 'login.hpc.example.org',
            collectedAt: now,
            durationMs: 900,
            ok: true,
            errors: [],
            jobs: [job('101.pbs101', 'R'), job('100.pbs101', 'F', { exitStatus: 137, obittime: now - 60_000, comment: 'job killed' })],
            info: { servers: [], pools: [], queues: [], reservations: [] }
          }
        }
      : {},
    watches: [],
    events: [],
    pendingPushes: 0,
    facts: {},
    skill: [],
    settings: {} as PanelState['settings'],
    brokerPort: 1234
  }
}

test('jobs tab lists active and finished jobs, and a job opens its log', async () => {
  const asked: unknown[] = []
  const host = mockHost({
    requests: {
      'state.get': () => sampleState(),
      'log.tail': (input) => (asked.push(input), { source: 'live', path: '/scratch/u/.opbs/live/101.pbs101.log', size: 12, text: 'epoch 1 loss 0.5\n', jobId: '101.pbs101', state: 'R' })
    }
  })
  const view = await mount(panel, { host })
  const summary = view.summary().join('\n')
  assert.match(summary, /Active jobs/)
  assert.ok(view.find({ text: /train-101/ }), 'running job shown')
  assert.ok(view.find({ text: /exit 137/ }), 'finished job shows its exit status')
  assert.deepEqual(view.errors, [])

  await view.selectRows({ label: 'Active jobs' }, ['101.pbs101'])
  assert.ok(view.find({ text: /Show log/ }), 'job detail opened')
  await view.press({ text: 'Show log' })
  assert.deepEqual(asked, [{ profile: 'hpc', jobId: '101.pbs101', lines: 300 }])
  assert.ok(view.find({ text: /epoch 1 loss 0.5/ }), 'log text shown')
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('with no profiles: an empty list and a button that opens the form; saving a key profile', async () => {
  const saved: unknown[] = []
  const host = mockHost({
    requests: {
      'state.get': () => (saved.length ? sampleState(1) : sampleState(0)),
      'profile.save': (input) => (saved.push(input), sampleState(1)),
      'profile.test': () => ({ ok: true, message: 'connected as alice@login1; PBS servers pbs101, pbs102' })
    }
  })
  const view = await mount(panel, { host })
  assert.match(view.summary().join('\n'), /EmptyState "No cluster profiles yet"/)
  assert.ok(!view.find({ text: 'Add a profile' }), 'the form stays closed until asked for')
  for (const label of ['Jobs', 'Cluster', 'Events']) {
    assert.equal((view.find({ text: label }) as unknown as { props?: { disabled?: boolean } } | null)?.props?.disabled, true, `${label} needs a profile`)
  }
  await view.press({ text: 'Add profile' })
  assert.ok(view.find({ text: 'Add a profile' }), view.summary().join('\n'))
  assert.ok(view.find({ label: 'Username' }) && view.find({ label: 'Login host' }), 'plain host and username fields, no cluster presets')
  await view.type({ label: 'Name' }, 'hpc')
  await view.type({ label: 'Login host' }, 'login.hpc.example.org:2222')
  await view.type({ label: 'Username' }, 'alice')
  await view.type({ label: 'Project codes' }, 'P1, P2')
  await view.press({ text: 'Add profile' })
  assert.equal(saved.length, 1)
  const s = saved[0] as { profile: Record<string, unknown>; password?: string }
  assert.equal(s.profile.name, 'hpc')
  assert.equal(s.profile.host, 'login.hpc.example.org')
  assert.equal(s.profile.port, 2222)
  assert.equal(s.profile.auth, 'key', 'SSH key is the default')
  assert.equal(s.profile.cluster, undefined)
  assert.deepEqual((s.profile.projects as { code: string }[]).map((p) => p.code), ['P1', 'P2'])
  assert.equal(s.password, undefined)
  assert.ok(view.find({ text: /PBS servers pbs101, pbs102/ }), view.summary().join('\n'))
  assert.ok(!view.find({ text: 'Add a profile' }), 'back to the list after saving')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('the profile list shows each profile; adding another suggests hosts already in use', async () => {
  const saved: unknown[] = []
  const host = mockHost({
    requests: {
      'state.get': () => sampleState(1),
      'profile.save': (input) => (saved.push(input), sampleState(1)),
      'profile.test': () => ({ ok: true, message: 'connected' })
    }
  })
  const view = await mount(panel, { host })
  await view.press({ text: 'Profiles' })
  await view.press({ label: 'Show hpc details' })
  assert.ok(view.find({ label: 'Hide hpc details' }), 'the arrow folds it again')
  assert.ok(view.find({ text: /alice@login\.hpc\.example\.org/ }), view.summary().join('\n'))
  assert.ok(view.find({ text: /PBS pbs101, pbs102 · Europe\/Berlin/ }), 'discovered facts shown')
  await view.press({ text: 'Add profile' })
  await view.press({ text: 'login.hpc.example.org' })
  await view.type({ label: 'Name' }, 'hpc-gpu')
  await view.select({ label: 'Log in with' }, 'password')
  await view.type({ label: 'Password' }, 'secret')
  await view.press({ text: 'Add profile' })
  const s = saved[0] as { profile: Record<string, unknown>; password?: string }
  assert.equal(s.profile.host, 'login.hpc.example.org', 'host taken from the suggestion')
  assert.equal(s.profile.user, 'alice', 'and its username, since none was typed')
  assert.equal(s.profile.auth, 'password')
  assert.equal(s.password, 'secret')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('editing a profile can rename it: rename first, then save under the new name', async () => {
  const calls: string[] = []
  const host = mockHost({
    requests: {
      'state.get': () => sampleState(1),
      'profile.rename': (input) => (calls.push(`rename ${input.from}->${input.to}`), sampleState(1)),
      'profile.save': (input) => (calls.push(`save ${input.profile.name}`), sampleState(1)),
      'profile.test': () => ({ ok: true, message: 'connected' })
    }
  })
  const view = await mount(panel, { host })
  await view.press({ text: 'Profiles' })
  await view.press({ label: 'Show hpc details' })
  await view.press({ text: 'Edit' })
  await view.type({ label: 'Name' }, 'hpc-main', { replace: true })
  await view.press({ text: 'Save' })
  assert.deepEqual(calls, ['rename hpc->hpc-main', 'save hpc-main'])
  assert.ok(view.find({ text: /Saved\. connected/ }), 'the password moved too, so it connects')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('work folders: listed with space on the card, added, made default, removed, and saved', async () => {
  const saved: { profile: Record<string, unknown> }[] = []
  const state = () => {
    const st = sampleState(1)
    Object.assign(st.profiles[0]!, {
      folders: [
        { alias: 'scratch', path: '/scratch/{user}' },
        { alias: 'home', path: '$HOME' }
      ],
      defaultFolder: 'scratch'
    })
    st.profiles[0]!.discovered!.folderSuggestions = ['/scratch/alice', '/data/alice']
    st.snapshots.hpc!.folders = [{ alias: 'scratch', path: '/scratch/alice', exists: true, usedBytes: 2 * 1024 ** 4, quotaBytes: 10 * 1024 ** 4, fsFreeBytes: 400 * 1024 ** 4 }]
    return st
  }
  const host = mockHost({
    requests: {
      'state.get': state,
      'profile.save': (input) => (saved.push(input as never), state()),
      'profile.test': () => ({ ok: true, message: 'connected' })
    }
  })
  const view = await mount(panel, { host })
  await view.press({ text: 'Profiles' })
  assert.ok(!view.find({ text: '/scratch/alice' }) && !view.find({ text: 'Edit' }), 'the card starts folded to name and status')
  await view.press({ label: 'Show hpc details' })
  assert.ok(view.find({ text: 'scratch (default) · 2T/10T' }) && view.find({ text: '/scratch/alice' }), view.summary().join('\n'))
  assert.ok(view.find({ text: 'home' }) && view.find({ text: '/home/alice' }), 'home resolved through discovery; no figures yet')
  assert.ok(view.find({ label: 'Remove hpc' }), 'remove is an icon button')

  await view.press({ text: 'Edit' })
  const locations = () =>
    Object.fromEntries(((view.find({ label: 'Job file locations' }) as unknown as { props: { items: { label: string; value: string }[] } }).props.items).map((i) => [i.label, i.value]))
  assert.equal(locations()['Live logs'], '/scratch/alice/.opbs/live/')
  assert.ok(view.find({ text: '/data/alice' }), 'only folders not already listed are suggested')
  assert.equal(view.find({ text: '/scratch/alice' }) && view.findAll({ text: '/scratch/alice' }).length, 1, 'the listed scratch is not offered again')

  await view.press({ text: '/data/alice' })
  await view.press({ text: 'Add folder' })
  assert.ok(view.find({ text: 'data' }), 'alias guessed from the path')
  await view.type({ label: 'New folder alias' }, 'Bad Alias')
  await view.type({ label: 'New folder path' }, '/x')
  await view.press({ text: 'Add folder' })
  assert.ok(view.find({ text: /lowercase letters/ }), 'bad alias explained')
  await view.press({ label: 'Remove folder home' })
  await view.press({ text: 'Make default' })
  assert.equal(locations()['Job scripts'], '/data/alice/.opbs/scripts/', 'the default moved')
  await view.toggle({ label: 'Only run jobs in these folders' })
  await view.press({ text: 'Save' })
  assert.deepEqual(saved[0]!.profile.folders, [
    { alias: 'scratch', path: '/scratch/{user}' },
    { alias: 'data', path: '/data/alice' }
  ])
  assert.equal(saved[0]!.profile.defaultFolder, 'data')
  assert.equal(saved[0]!.profile.restrictFolders, false)
  await view.unmount()
})

test('a new profile leaves its folders to the first connect', async () => {
  const saved: { profile: Record<string, unknown> }[] = []
  const host = mockHost({ requests: { 'state.get': () => sampleState(0), 'profile.save': (i) => (saved.push(i as never), sampleState(1)), 'profile.test': () => ({ ok: true, message: 'ok' }) } })
  const view = await mount(panel, { host })
  await view.press({ text: 'Add profile' })
  assert.ok(view.find({ text: /added when the profile first connects/ }))
  await view.type({ label: 'Name' }, 'x')
  await view.type({ label: 'Login host' }, 'h')
  await view.type({ label: 'Username' }, 'u')
  await view.press({ text: 'Add profile' })
  assert.equal(saved[0]!.profile.folders, undefined)
  await view.unmount()
})

test('the sidebar opens the full-page dashboard for this project', async () => {
  const asked: unknown[] = []
  const host = mockHost({ requests: { 'state.get': () => sampleState(1), 'dashboard.open': (i) => (asked.push(i), { workspace: 'w', url: 'http://127.0.0.1:1/k/', reused: false }) } })
  const view = await mount(panel, { host })
  await view.press({ label: 'Open dashboard' })
  assert.deepEqual(asked, [null], 'nothing is sent: the worker reads the focus itself')
  await view.press({ text: 'Full view' })
  assert.equal(asked.length, 2)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('facts tab: limits and node shapes, rule changes with an Acknowledge button', async () => {
  const change = { entity: 'queue gdev@pbs101', what: 'running jobs per user', before: '10', after: '5', text: 'queue gdev@pbs101: running jobs per user 10 → 5', kind: 'rule' as const, notify: true }
  const withFacts = (acked: boolean): PanelState => {
    const s = sampleState()
    s.facts = {
      hpc: {
        facts: {
          version: 1, profile: 'hpc', host: 'login.hpc.example.org', at: now,
          servers: [{ name: 'pbs101', defaultQueue: 'normal', history: '12:00:00', maxArraySize: 1000, defaults: {}, defaultChunk: {}, limits: [] }],
          queues: [
            { name: 'normal', server: 'pbs101', type: 'route', enabled: true, started: true, fromRouteOnly: false, routeTo: ['gdev'], min: {}, max: {}, defaults: {}, defaultChunk: {}, limits: [] },
            { name: 'gdev', server: 'pbs101', type: 'execution', enabled: true, started: true, fromRouteOnly: true, routeTo: [], nodePool: 'gpu', min: { ngpus: '1' }, max: { ngpus: '4', walltime: '02:00:00' }, defaults: {}, defaultChunk: { node_pool: 'gpu' }, limits: [{ attr: 'max_run', scope: 'user', value: 5 }] }
          ],
          pools: [{ server: 'pbs101', pool: 'gpu', nodes: 62, ncpusPerNode: 64, ngpusPerNode: 4, memPerNodeKb: 461373440 }],
          reservations: []
        },
        unacked: acked ? [] : [change],
        recent: [{ at: now, profile: 'hpc', changes: [change] }],
        mdPath: '/home/alice/.openpbs-toolkit/facts/hpc/FACTS.md',
        notesPath: '/home/alice/.openpbs-toolkit/facts/hpc/notes.md'
      }
    }
    return s
  }
  const acks: unknown[] = []
  const host = mockHost({
    requests: {
      'state.get': () => withFacts(false),
      'facts.ack': (input) => (acks.push(input), withFacts(true))
    }
  })
  const view = await mount(panel, { host })
  await view.press({ text: 'Facts' })
  const summary = view.summary().join('\n')
  assert.match(summary, /Cluster rules changed \(1\)/, summary)
  assert.ok(view.find({ text: /≤ 02:00:00/ }), 'walltime range of gdev')
  assert.ok(view.find({ text: /16 CPUs, 110 GB/ }), 'per-GPU share of a gpu node')
  assert.ok(view.find({ text: /default queue normal/ }))
  await view.press({ text: 'Acknowledge' })
  assert.deepEqual(acks, [{ profile: 'hpc' }])
  assert.ok(!view.find({ text: /Cluster rules changed/ }), 'gone once acknowledged')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('profiles tab: the agent skill card installs for the agents used here', async () => {
  const skill = (state: 'not-installed' | 'current') => [
    { agent: 'claude' as const, label: 'Claude Code', dir: '/home/alice/.claude/skills/openpbs', agentPresent: true, state, installed: state === 'current' ? '0.1.0' : null, bundled: '0.1.0' },
    { agent: 'codex' as const, label: 'Codex', dir: '/home/alice/.codex/skills/openpbs', agentPresent: false, state: 'not-installed' as const, installed: null, bundled: '0.1.0' }
  ]
  let installed = false
  const host = mockHost({
    requests: {
      'state.get': () => ({ ...sampleState(), skill: skill(installed ? 'current' : 'not-installed') }),
      'skill.install': () => ((installed = true), { ...sampleState(), skill: skill('current'), skillResult: { installed: ['Claude Code'], skipped: [] } })
    }
  })
  const view = await mount(panel, { host })
  await view.press({ text: 'Profiles' })
  assert.ok(view.find({ text: /not used on this machine/ }), 'Codex is not offered where it is not used')
  await view.press({ text: 'Install for Claude Code' })
  assert.ok(view.find({ text: /Installed for Claude Code/ }), view.summary().join('\n'))
  assert.ok(!view.find({ text: 'Install for Claude Code' }), 'nothing left to install')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('events: a headline that wraps, the PBS comment as detail, no agent command hints; the views wrap as buttons', async () => {
  const s = sampleState()
  s.events = [
    {
      id: 'e1',
      at: now - 60_000,
      profile: 'hpc',
      jobId: '101.pbs101',
      kind: 'finished',
      state: 'F',
      text: '[opbs] 101.pbs101 (train-101) on hpc finished: exit 0 (success) after 0:10:00 in aiq1. PBS comment: "Job run at Wed". Details: opbs job 101.pbs101 --profile hpc; output: opbs log 101.pbs101 --profile hpc'
    } as PanelState['events'][number]
  ]
  const view = await mount(panel, { host: mockHost({ requests: { 'state.get': () => s } }) })
  await view.press({ text: 'Events' })
  assert.ok(view.find({ text: '101.pbs101 (train-101) on hpc finished: exit 0 (success) after 0:10:00 in aiq1.' }), view.summary().join('\n'))
  assert.ok(view.find({ text: 'PBS comment: "Job run at Wed".' }))
  assert.ok(!view.find({ text: /opbs log/ }), 'agent hints are left out')
  await view.press({ text: 'Jobs' })
  assert.ok(view.find({ text: /train-101/ }), 'back on the jobs view')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('profiles tab: Export all offers a file without machine settings; Import… adds all, or refuses a taken name', async () => {
  const imported: unknown[] = []
  const host = mockHost({
    results: { 'files.saveAs': { status: 'saved' } },
    requests: {
      'state.get': () => sampleState(1),
      'profile.import': (input) => (imported.push(input), { ...sampleState(1), results: [{ name: 'lab', needsPassword: true }, { name: 'constructor' }] })
    }
  })
  const view = await mount(panel, { host })
  await view.press({ text: 'Profiles' })
  await view.press({ text: 'Export all' })
  const saved = host.callsOf('files.saveAs') as { suggestedName: string; data: string }[]
  assert.equal(saved.length, 1, view.summary().join('\n'))
  assert.match(saved[0]!.suggestedName, /^openpbs-profiles-\d{4}-\d{2}-\d{2}\.json$/)
  const file = JSON.parse(saved[0]!.data)
  assert.equal(file.profiles[0].name, 'hpc')
  assert.equal(file.profiles[0].discovered, undefined)
  assert.ok(view.find({ text: /Exported 1 profile\. Passwords, key files and jump hosts are not in the file/ }), view.summary().join('\n'))

  // A name already used here: an error, nothing sent.
  await view.press({ text: 'Import…' })
  await view.type({ label: 'Exported profiles' }, JSON.stringify({ profiles: [{ name: 'hpc', host: 'h', user: 'u' }, { name: 'lab', host: 'l', user: 'u' }] }))
  await view.press({ text: 'Import' })
  assert.deepEqual(imported, [])
  assert.ok(view.find({ text: /nothing imported: a profile named "hpc" already exists here/ }), view.summary().join('\n'))

  // All new ("constructor" is just a name): every one is sent and added.
  await view.type({ label: 'Exported profiles' }, JSON.stringify({ profiles: [{ name: 'lab', host: 'l', user: 'u' }, { name: 'constructor', host: 'c', user: 'u', auth: 'key' }] }), { replace: true })
  await view.press({ text: 'Import' })
  assert.deepEqual(imported, [{ profiles: [{ name: 'lab', host: 'l', user: 'u', auth: 'password' }, { name: 'constructor', host: 'c', user: 'u', auth: 'key' }] }])
  assert.ok(view.find({ text: /lab: added — needs its password/ }), view.summary().join('\n'))
  assert.ok(view.find({ text: 'Export all' }), 'back to the list')
  assert.deepEqual(view.refusals, [])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('opens the dashboard page in the person\'s browser straight from the press', async () => {
  const url = 'http://127.0.0.1:4321/key/'
  const host = mockHost({
    requests: { 'state.get': () => sampleState(1), 'dashboard.url': () => ({ url }) },
    results: { 'shell.openExternal': { opened: true } }
  })
  const view = await mount(panel, { host })
  await view.press({ label: 'Open dashboard in your browser' })
  assert.deepEqual(host.callsOf('shell.openExternal'), [{ url }])
  assert.deepEqual(view.refusals, [])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('with the page served, the dashboard is an Orca link to it, opened by the person and not through the worker', async () => {
  const url = 'http://127.0.0.1:4321/key/'
  const asked: unknown[] = []
  const host = mockHost({
    requests: { 'state.get': () => sampleState(1), 'dashboard.url': () => ({ url }), 'dashboard.open': (i) => (asked.push(i), { workspace: 'w', url, reused: false }) },
    results: { 'shell.openExternal': { opened: true } }
  })
  const view = await mount(panel, { host })
  assert.equal(view.find({ label: 'Open dashboard' }), null, 'no worker button while the page is served')
  await view.press({ text: 'Dashboard' })
  await view.press({ text: 'Full view' })
  assert.deepEqual(host.callsOf('shell.openExternal'), [{ url }, { url }])
  assert.deepEqual(asked, [], 'the worker (Orca CLI) is not asked')
  assert.deepEqual(view.refusals, [])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('says once where Orca\'s link setting is, and stays quiet once dismissed', async () => {
  const host = mockHost({ requests: { 'state.get': () => sampleState(1), 'dashboard.url': () => ({ url: 'http://127.0.0.1:4321/key/' }) } })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: /Link routing/ }))
  await view.press({ label: 'Dismiss the link tip' })
  assert.equal(view.find({ text: /Link routing/ }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('no browser button when the worker serves no dashboard page', async () => {
  const host = mockHost({ requests: { 'state.get': () => sampleState(1), 'dashboard.url': () => null } })
  const view = await mount(panel, { host })
  assert.equal(view.find({ label: 'Open dashboard in your browser' }), null)
  assert.ok(view.find({ label: 'Open dashboard' }))
  assert.equal(view.find({ text: /Link routing/ }), null, 'no tip without the page')
  await view.unmount()
})
