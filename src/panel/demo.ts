// A made-up cluster for screenshots and `orca plugin check`: every name, host, user, project
// code and number here is invented (example.org, alice). Used by panel.check.ts and by
// scripts/screenshots.mjs for the dashboard; nothing at runtime imports it.
import type { PanelState } from './protocol.ts'
import { summarizeProjects, type ProjectSummary } from '../core/orcakeys.ts'
import type { ClusterFacts, Job, JobEvent, PoolSummary, Queue, QueueRules, Snapshot } from '../core/types.ts'

const MIN = 60_000
const H = 60 * MIN
const GB = 1024 * 1024

export function demoState(now = Date.now()): PanelState {
  const job = (id: string, name: string, state: string, queue: string, o: Partial<Job> & { gpus?: number; cpus?: number; memGb?: number; wallH?: number; usedMin?: number } = {}): Job => {
    const { gpus, cpus, memGb, wallH, usedMin, ...rest } = o
    return {
      id: `${id}.pbs1`,
      name,
      owner: 'alice',
      state,
      queue,
      pbsServer: 'pbs1',
      project: '10004217',
      requested: { ngpus: gpus ?? 0, ncpus: cpus ?? 16, memKb: (memGb ?? 64) * GB, walltimeS: (wallH ?? 24) * 3600 },
      used: { walltimeS: (usedMin ?? 0) * 60, cputS: usedMin ? Math.round(usedMin * 60 * (cpus ?? 16) * 0.85) : null, memKb: usedMin ? Math.round((memGb ?? 64) * 0.6) * GB : null },
      nodes: state === 'R' ? ['gpu-n014'] : [],
      isArray: false,
      subjobs: [],
      gpuUsage: [],
      fromHistory: state === 'F',
      orca: { projectId: 'demo-llm', project: 'llm-finetune', workspaceId: 'w1', workspace: 'main', branch: 'main', at: now - 6 * H },
      ...rest
    }
  }
  const jobs: Job[] = [
    job('48231', 'llama-ft-lr3e-5', 'R', 'gpu', { gpus: 4, cpus: 64, memGb: 440, wallH: 24, usedMin: 312, stime: now - 312 * MIN }),
    job('48236', 'llama-ft-lr1e-5', 'R', 'gpu', { gpus: 4, cpus: 64, memGb: 440, wallH: 24, usedMin: 95, stime: now - 95 * MIN, nodes: ['gpu-n021'] }),
    job('48240', 'eval-mmlu', 'Q', 'gpu', { gpus: 1, cpus: 16, memGb: 110, wallH: 4, qtime: now - 22 * MIN, comment: 'Not Running: Insufficient amount of resource: ngpus' }),
    job('48244', 'preprocess-shards', 'Q', 'normal', { cpus: 128, memGb: 240, wallH: 12, qtime: now - 6 * MIN, orca: { projectId: 'demo-data', project: 'data-pipeline', workspaceId: 'w2', workspace: 'main', at: now - 6 * MIN } }),
    job('48198', 'tokenize-corpus', 'F', 'normal', { cpus: 64, wallH: 6, usedMin: 141, exitStatus: 0, obittime: now - 2 * H, orca: { projectId: 'demo-data', project: 'data-pipeline', workspaceId: 'w2', workspace: 'main', at: now - 5 * H } }),
    job('48177', 'llama-ft-lr1e-4', 'F', 'gpu', { gpus: 4, cpus: 64, memGb: 440, usedMin: 47, exitStatus: 1, obittime: now - 5 * H }),
    job('48150', 'sweep-baseline', 'F', 'gpu', { gpus: 1, cpus: 16, memGb: 110, usedMin: 240, exitStatus: -29, obittime: now - 9 * H, comment: 'job killed: walltime 14412 exceeded limit 14400' })
  ]
  const counts = (running: number, queued: number) => ({ transit: 0, queued, held: 0, waiting: 0, running, exiting: 0, begun: 0 })
  const pool = (name: string, nodes: number, free: number, down: number, gpn: number, cpn: number, memGb: number, gpuFree: number, cpuFree: number): PoolSummary => ({
    pbsServer: 'pbs1', pool: name, nodesTotal: nodes, free, busy: nodes - free - down, exclusive: 0, down, offline: 0, other: 0, nodesIdle: free,
    ncpusUsable: (nodes - down) * cpn, ngpusUsable: (nodes - down) * gpn, memUsableKb: (nodes - down) * memGb * GB,
    ncpusFree: cpuFree, ngpusFree: gpuFree, memFreeKb: free * memGb * GB, jobsRunning: nodes - free,
    ncpusPerNode: cpn, ngpusPerNode: gpn || null, memPerNodeKb: memGb * GB
  })
  const pools = [pool('gpu', 32, 2, 1, 4, 64, 500, 14, 900), pool('cpu', 120, 18, 2, 0, 128, 250, 0, 4100), pool('bigmem', 8, 3, 0, 0, 128, 2000, 0, 512)]
  const queue = (name: string, o: Partial<Queue>): Queue => ({
    name, pbsServer: 'pbs1', type: 'Execution', enabled: true, started: true, totalJobs: 0, counts: counts(0, 0), fromRouteOnly: true, routeDestinations: [], aclUserEnable: false, ...o
  })
  const queues = [
    queue('gpu', { counts: counts(96, 41), minNgpus: 1, maxNgpus: 8, maxWalltimeS: 24 * 3600, maxRunPerUser: 4, nodePool: 'gpu' }),
    queue('normal', { counts: counts(210, 37), maxNgpus: 0, maxWalltimeS: 48 * 3600, maxRunPerUser: 20, nodePool: 'cpu' }),
    queue('long', { counts: counts(18, 9), maxNgpus: 0, maxWalltimeS: 168 * 3600, maxRunPerUser: 2, nodePool: 'cpu' }),
    queue('bigmem', { counts: counts(5, 2), maxNgpus: 0, maxWalltimeS: 72 * 3600, maxRunPerUser: 2, nodePool: 'bigmem' }),
    queue('debug', { counts: counts(3, 0), maxNgpus: 1, maxWalltimeS: 3600, maxRunPerUser: 1, fromRouteOnly: false }),
    queue('workq', { type: 'Route', routeDestinations: ['debug', 'normal', 'long', 'gpu', 'bigmem'], fromRouteOnly: false })
  ]
  const snap: Snapshot = {
    profile: 'hpc',
    host: 'login.hpc.example.org',
    collectedAt: now - 40_000,
    durationMs: 1180,
    ok: true,
    errors: [],
    jobs,
    info: {
      servers: [{ name: 'pbs1', state: 'Active', totalJobs: 412, counts: counts(332, 89), defaultQueue: 'workq', jobHistoryDurationS: 3 * 86400, pbsVersion: '2022.1.1' }],
      pools,
      queues,
      reservations: [{ id: 'R1093.pbs1', name: 'maintenance', owner: 'root', state: 'CO', start: now + 4 * 86400_000, end: now + 4 * 86400_000 + 10 * H, nodes: Array.from({ length: 160 }, (_, i) => `n${i}`) }]
    },
    projects: [{ code: '10004217', title: 'Language model fine-tuning', grant: 50000, used: 31250, balance: 18750, gpuSu: 21400, cpuSu: 9850 }],
    folders: [
      { alias: 'scratch', path: '/scratch/alice', exists: true, usedBytes: 1.8 * 1024 ** 4, quotaBytes: 10 * 1024 ** 4, fsFreeBytes: 420 * 1024 ** 4 },
      { alias: 'home', path: '/home/alice', exists: true, usedBytes: 31 * 1024 ** 3, quotaBytes: 50 * 1024 ** 3 }
    ],
    accountCollectedAt: now - 20 * MIN
  }
  const rule = (name: string, o: Partial<QueueRules>): QueueRules => ({
    name, server: 'pbs1', type: 'execution', enabled: true, started: true, fromRouteOnly: true, routeTo: [], min: {}, max: {}, defaults: {}, defaultChunk: {}, limits: [], ...o
  })
  const facts: ClusterFacts = {
    version: 1,
    profile: 'hpc',
    host: 'login.hpc.example.org',
    at: now - 12 * MIN,
    servers: [{ name: 'pbs1', version: '2022.1.1', defaultQueue: 'workq', history: '72:00:00', maxArraySize: 10000, defaults: {}, defaultChunk: {}, limits: [] }],
    queues: [
      rule('workq', { type: 'route', fromRouteOnly: false, routeTo: ['debug', 'normal', 'long', 'gpu', 'bigmem'] }),
      rule('debug', { fromRouteOnly: false, max: { walltime: '01:00:00', ngpus: '1', ncpus: '32' }, limits: [{ attr: 'max_run', scope: 'user', value: 1 }, { attr: 'max_queued', scope: 'user', value: 2 }] }),
      rule('gpu', { nodePool: 'gpu', min: { ngpus: '1' }, max: { walltime: '24:00:00', ngpus: '8', ncpus: '128' }, limits: [{ attr: 'max_run', scope: 'user', value: 4 }, { attr: 'max_queued', scope: 'user', value: 20 }, { attr: 'max_run_res.ngpus', scope: 'user', value: 16 }] }),
      rule('normal', { nodePool: 'cpu', max: { walltime: '48:00:00', ngpus: '0', ncpus: '1024' }, limits: [{ attr: 'max_run', scope: 'user', value: 20 }, { attr: 'max_queued', scope: 'user', value: 100 }] }),
      rule('long', { nodePool: 'cpu', min: { walltime: '48:00:01' }, max: { walltime: '168:00:00', ngpus: '0', ncpus: '256' }, limits: [{ attr: 'max_run', scope: 'user', value: 2 }] }),
      rule('bigmem', { nodePool: 'bigmem', max: { walltime: '72:00:00', ngpus: '0', ncpus: '128' }, limits: [{ attr: 'max_run', scope: 'user', value: 2 }] })
    ],
    pools: [
      { server: 'pbs1', pool: 'gpu', nodes: 32, ncpusPerNode: 64, ngpusPerNode: 4, memPerNodeKb: 500 * GB },
      { server: 'pbs1', pool: 'cpu', nodes: 120, ncpusPerNode: 128, memPerNodeKb: 250 * GB },
      { server: 'pbs1', pool: 'bigmem', nodes: 8, ncpusPerNode: 128, memPerNodeKb: 2000 * GB }
    ],
    reservations: [{ id: 'R1093.pbs1', name: 'maintenance', start: now + 4 * 86400_000, end: now + 4 * 86400_000 + 10 * H, nodes: 160, pools: { 'gpu@pbs1': 32, 'cpu@pbs1': 120, 'bigmem@pbs1': 8 }, mine: false }]
  }
  const ev = (id: string, ago: number, kind: JobEvent['kind'], jobId: string, text: string): JobEvent => ({ id, at: now - ago, profile: 'hpc', jobId: `${jobId}.pbs1`, kind, state: kind === 'finished' ? 'F' : 'R', text })
  const events = [
    ev('e5', 4 * MIN, 'walltime-warning', '48231', '[opbs] Job 48231.pbs1 (llama-ft-lr3e-5) has used 90% of its walltime (21:36 of 24:00). Details: opbs job 48231.pbs1'),
    ev('e4', 95 * MIN, 'started', '48236', '[opbs] Job 48236.pbs1 (llama-ft-lr1e-5) started on gpu-n021 in queue gpu. Details: opbs job 48236.pbs1'),
    ev('e3', 2 * H, 'finished', '48198', '[opbs] Job 48198.pbs1 (tokenize-corpus) finished OK (exit 0) after 2:21 in queue normal. Details: opbs job 48198.pbs1'),
    ev('e2', 5 * H, 'finished', '48177', '[opbs] Job 48177.pbs1 (llama-ft-lr1e-4) failed with exit 1 after 0:47 in queue gpu. Details: opbs job 48177.pbs1'),
    ev('e1', 9 * H, 'finished', '48150', '[opbs] Job 48150.pbs1 (sweep-baseline) was killed: walltime exceeded after 4:00 in queue gpu. PBS: job killed: walltime 14412 exceeded limit 14400. Details: opbs job 48150.pbs1')
  ]
  const profile = (name: string, host: string, o: Partial<PanelState['profiles'][number]> = {}): PanelState['profiles'][number] => ({
    name,
    host,
    user: 'alice',
    auth: 'key',
    keyPath: '~/.ssh/id_ed25519',
    pbsServers: [],
    projects: [{ code: '10004217' }],
    defaultProject: '10004217',
    folders: [
      { alias: 'scratch', path: '/scratch/{user}' },
      { alias: 'home', path: '$HOME' }
    ],
    defaultFolder: 'scratch',
    enabled: true,
    discovered: { at: now - H, pbsServers: ['pbs1'], defaultPbsServer: 'pbs1', timezone: 'Europe/Berlin', home: '/home/alice' },
    status: { profile: name, state: 'connected', since: now - 3 * H },
    hasPassword: false,
    ...o
  })
  return {
    profiles: [
      profile('hpc', 'login.hpc.example.org'),
      profile('hpc-dev', 'login.dev.example.org', { jumps: [{ host: 'gateway.example.org' }], status: { profile: 'hpc-dev', state: 'idle', since: now } })
    ],
    defaultProfile: 'hpc',
    snapshots: { hpc: snap, 'hpc-dev': null },
    watches: [
      { jobId: '48231.pbs1', profile: 'hpc', createdAt: now - 6 * H, route: 'chat', sessionId: 'demo-session', lastState: 'R' },
      { jobId: '48240.pbs1', profile: 'hpc', createdAt: now - 22 * MIN, route: 'chat', sessionId: 'demo-session', lastState: 'Q' }
    ],
    events,
    pendingPushes: 0,
    facts: {
      hpc: {
        facts,
        unacked: [],
        recent: [{ at: now - 2 * 86400_000, profile: 'hpc', changes: [{ entity: 'queue gpu@pbs1', what: 'running jobs per user', before: '6', after: '4', text: 'queue gpu: running jobs per user 6 → 4', kind: 'rule', notify: true }] }],
        mdPath: '~/.openpbs-toolkit/facts/hpc.md',
        notesPath: '~/.openpbs-toolkit/facts/hpc.notes.md'
      }
    },
    skill: [
      { agent: 'claude', label: 'Claude Code', dir: '~/.claude/skills/openpbs', agentPresent: true, state: 'current', installed: '0.1.0', bundled: '0.1.0' },
      { agent: 'codex', label: 'Codex', dir: '~/.codex/skills/openpbs', agentPresent: true, state: 'current', installed: '0.1.0', bundled: '0.1.0' }
    ],
    settings: { pollMinutes: 3 } as PanelState['settings'],
    brokerPort: 1234
  }
}

/** The dashboard's `snapshot.get` answer for the demo profile: every Orca project's jobs. */
export function demoSnapshot(now = Date.now()): (Snapshot & { orcaSummary: ProjectSummary }) | null {
  const snap = demoState(now).snapshots.hpc
  return snap ? { ...snap, orcaSummary: summarizeProjects(snap.jobs) } : null
}
