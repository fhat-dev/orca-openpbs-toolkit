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
    host: 'login.hpc.example.org',
    user: 'alice',
    auth: 'password' as const,
    pbsServers: [],
    discovered: { at: now, pbsServers: ['pbs101', 'pbs102'], defaultPbsServer: 'pbs101', timezone: 'Europe/Berlin' },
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
  await view.select({ label: 'OpenPBS' }, 'profiles')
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
  await view.select({ label: 'OpenPBS' }, 'profiles')
  await view.press({ text: 'Edit' })
  await view.type({ label: 'Name' }, 'hpc-main', { replace: true })
  await view.press({ text: 'Save' })
  assert.deepEqual(calls, ['rename hpc->hpc-main', 'save hpc-main'])
  assert.ok(view.find({ text: /Saved\. connected/ }), 'the password moved too, so it connects')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
