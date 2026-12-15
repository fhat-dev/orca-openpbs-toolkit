// Data model shared by the worker, the CLI, the MCP server and the panels.
// Plain JSON only (no Date objects): times are epoch milliseconds or null, so every value
// survives storage, the broker and the panel bridge unchanged.

export type Millis = number

// ---------------------------------------------------------------- profiles

export interface ProjectCode {
  code: string
  label?: string
}

/** A jump host as the user wrote it; an ~/.ssh/config alias is fine. */
export interface JumpHost {
  host: string
  port?: number
  user?: string
  /** Key file for this hop. Without one: the SSH agent, then IdentityFile / OpenSSH's default keys. */
  keyPath?: string
}

/** What the toolkit found out about the cluster by asking it (see core/discover.ts). */
export interface Discovered {
  at: Millis
  /** The default PBS server, then peer servers that routing queues send jobs to. */
  pbsServers: string[]
  defaultPbsServer?: string
  /** Directory holding qstat/qsub, from the login shell's PATH or /etc/pbs.conf. */
  pbsBin?: string
  /** IANA zone the cluster prints times in. */
  timezone?: string
  /** The account's login shell ($SHELL); PBS runs a script without a shebang in it. */
  loginShell?: string
  /** Folders that exist for this user and look like work space ($HOME, $SCRATCH, /scratch/...). */
  folderSuggestions?: string[]
  /** The account's home directory on the cluster, to show where job files go. */
  home?: string
  /** Problems worth showing (e.g. time zone not found, fell back to UTC). */
  notes?: string[]
}

/** A folder on the cluster that jobs may run in, under a short name agents use (`--in scratch`). */
export interface WorkFolder {
  /** Lowercase letters, digits, `-` and `_`: `scratch`, `proj-md`. */
  alias: string
  /** Absolute, or `$HOME/...`; `{user}` becomes the username. */
  path: string
}

/** How the toolkit logs in to the cluster. Jump hosts always use keys or the agent. */
export type AuthMethod = 'key' | 'password'

/** One login on one cluster. Secrets are never stored here. */
export interface Profile {
  /** Unique, kebab-case: `hpc-main`. */
  name: string
  host: string
  port?: number
  user: string
  /** Default 'password' for profiles saved before key login existed. */
  auth?: AuthMethod
  /** Key file for `auth: 'key'`. Without one: the SSH agent, then IdentityFile / OpenSSH's default keys. */
  keyPath?: string
  /** PBS servers to query, set by the user; empty: the discovered ones. Routed jobs are merged. */
  pbsServers: string[]
  /** Server the bare `qstat` talks to; queries to it skip `@server`. */
  defaultPbsServer?: string
  /** Set by the user; else discovered; else /opt/pbs/bin. */
  pbsBin?: string
  /** Older single work root; `folders` replaces it and wins when set. */
  scratch?: string
  /**
   * Where jobs may run, by alias. Unset: filled in from discovery on first connect. The default
   * folder holds the toolkit's own files (.opbs/scripts, .opbs/live) and is where qsub runs
   * when a job names no folder.
   */
  folders?: WorkFolder[]
  defaultFolder?: string
  /** Refuse to submit from a directory outside `folders` (default true). */
  restrictFolders?: boolean
  projects: ProjectCode[]
  defaultProject?: string
  /** Jump hosts in order (ProxyJump a,b). Empty: whatever ~/.ssh/config says for `host`. */
  jumps?: JumpHost[]
  /** Resolve hosts through ~/.ssh/config (`ssh -G`), as `ssh` would. Default true. */
  sshConfig?: boolean
  /** IANA zone the cluster prints times in, set by the user; else discovered; else UTC. */
  timezone?: string
  /** Poll this profile in the background. */
  enabled: boolean
  discovered?: Discovered
}

export interface ProfilesFile {
  version: 1
  defaultProfile?: string
  profiles: Profile[]
}

// ---------------------------------------------------------------- PBS

export interface Resources {
  ncpus?: number | null
  ngpus?: number | null
  memKb?: number | null
  walltimeS?: number | null
  cputS?: number | null
  cpupercent?: number | null
  nodect?: number | null
}

export interface GpuUsage {
  host: string
  index: number
  smUtilAvg?: number | null
  smUtilMax?: number | null
  memUtilAvg?: number | null
  maxMemUsedMb?: number | null
  energyJ?: number | null
}

export interface Subjob {
  id: string
  index: number
  state: string
  nodes: string[]
  stime?: Millis | null
  obittime?: Millis | null
  exitStatus?: number | null
  comment?: string | null
  placeholder?: boolean
}

export interface ArrayInfo {
  indicesSubmitted?: string | null
  indicesRemaining?: string | null
  queued: number
  running: number
  exiting: number
  expired: number
}

export interface Job {
  id: string
  name: string
  owner: string
  state: string
  queue: string
  /** PBS server we read the record from (the JSON header names the origin server for routed jobs). */
  pbsServer: string
  movedTo?: string | null
  project?: string | null
  comment?: string | null
  requested: Resources
  used: Resources
  select?: string | null
  nodes: string[]
  ctime?: Millis | null
  qtime?: Millis | null
  stime?: Millis | null
  mtime?: Millis | null
  obittime?: Millis | null
  exitStatus?: number | null
  runCount?: number | null
  workdir?: string | null
  outputPath?: string | null
  errorPath?: string | null
  isArray: boolean
  array?: ArrayInfo | null
  subjobs: Subjob[]
  gpuUsage: GpuUsage[]
  fromHistory: boolean
}

export type NodeStatus = 'free' | 'busy' | 'exclusive' | 'down' | 'offline' | 'other'

export interface PbsNode {
  name: string
  pbsServer: string
  state: string
  status: NodeStatus
  pool?: string | null
  ncpusAvail: number
  ncpusAssigned: number
  ngpusAvail: number
  ngpusAssigned: number
  memAvailKb: number
  memAssignedKb: number
  jobs: string[]
  resv: string[]
  comment?: string | null
}

export interface PoolSummary {
  pbsServer: string
  pool: string
  nodesTotal: number
  free: number
  busy: number
  exclusive: number
  down: number
  offline: number
  other: number
  nodesIdle: number
  ncpusUsable: number
  ngpusUsable: number
  memUsableKb: number
  ncpusFree: number
  ngpusFree: number
  memFreeKb: number
  jobsRunning: number
  ncpusPerNode?: number | null
  ngpusPerNode?: number | null
  memPerNodeKb?: number | null
}

export interface StateCount {
  transit: number
  queued: number
  held: number
  waiting: number
  running: number
  exiting: number
  begun: number
}

export interface Queue {
  name: string
  pbsServer: string
  type: string
  enabled: boolean
  started: boolean
  priority?: number | null
  totalJobs: number
  counts: StateCount
  fromRouteOnly: boolean
  routeDestinations: string[]
  nodePool?: string | null
  maxWalltimeS?: number | null
  minWalltimeS?: number | null
  maxNcpus?: number | null
  minNcpus?: number | null
  maxNgpus?: number | null
  minNgpus?: number | null
  maxMemKb?: number | null
  maxRunPerUser?: number | null
  maxRunTotal?: number | null
  maxQueuedPerUser?: number | null
  aclUserEnable: boolean
}

export interface PbsServerInfo {
  name: string
  state?: string | null
  totalJobs: number
  counts: StateCount
  defaultQueue?: string | null
  jobHistoryDurationS?: number | null
  pbsVersion?: string | null
}

export interface Reservation {
  id: string
  name?: string | null
  owner?: string | null
  state?: string | null
  queue?: string | null
  start?: Millis | null
  end?: Millis | null
  nodes: string[]
  ncpus?: number | null
  ngpus?: number | null
}

export interface Project {
  code: string
  title?: string | null
  expires?: string | null
  grant?: number | null
  used?: number | null
  balance?: number | null
  inDoubt?: number | null
  balanceAsOf?: string | null
  cpuSu?: number | null
  gpuSu?: number | null
}

/** Space for one work folder: its file system, and the user's quota there when the site has one. */
export interface FolderUsage {
  alias: string
  path: string
  exists: boolean
  /** Mount point and file system (`df`). */
  mount?: string | null
  fsSizeBytes?: number | null
  fsFreeBytes?: number | null
  usedBytes?: number | null
  quotaBytes?: number | null
  limitBytes?: number | null
  filesUsed?: number | null
  filesQuota?: number | null
}

export interface Quota {
  name: string
  path: string
  usedBytes?: number | null
  quotaBytes?: number | null
  limitBytes?: number | null
  filesUsed?: number | null
  filesQuota?: number | null
}

// ---------------------------------------------------------------- snapshot

export interface ClusterInfo {
  servers: PbsServerInfo[]
  pools: PoolSummary[]
  queues: Queue[]
  reservations: Reservation[]
  /** Rule attributes for facts (core/facts.ts); absent in snapshots from older versions. */
  rules?: ClusterRules
}

export interface Snapshot {
  profile: string
  /** Login host the snapshot came from. */
  host: string
  collectedAt: Millis
  durationMs: number
  ok: boolean
  errors: string[]
  /** My jobs: everything live plus PBS history (finished within the server's history window). */
  jobs: Job[]
  /** False when some PBS server did not answer: its jobs are carried over, absence proves nothing. */
  jobsComplete?: boolean
  info: ClusterInfo
  /** Only collected every `accountEveryMinutes`; carried over between polls. */
  projects?: Project[]
  quotas?: Quota[]
  /** Free space and quota per work folder (collected with the account info). */
  folders?: FolderUsage[]
  accountCollectedAt?: Millis | null
}

// ---------------------------------------------------------------- connection

export type ConnState =
  | 'unconfigured' // no password stored
  | 'idle' // not connected yet
  | 'connecting'
  | 'connected'
  | 'error' // last attempt failed for a reason that is safe to retry
  | 'locked' // password rejected: no automatic retry until the password is re-entered

export interface ConnStatus {
  profile: string
  state: ConnState
  message?: string
  since: Millis
}

// ---------------------------------------------------------------- watches & events

export interface Watch {
  /** Full job id as PBS prints it: `123456.pbs101`, `123456[].pbs101`. */
  jobId: string
  profile: string
  createdAt: Millis
  /** Orca terminal of the agent that asked; the worker types events into it. */
  terminalId?: string
  /** Orca agent session id, used to find the terminal when terminalId is missing. */
  sessionId?: string
  cwd?: string
  note?: string
  /** Type events into the agent's terminal. Default from settings. */
  push?: boolean
  /** Event kinds to deliver; default all. */
  on?: JobEventKind[]
  lastState?: string
  done?: boolean
}

export type JobEventKind = 'started' | 'finished' | 'held' | 'walltime-warning' | 'array-progress' | 'vanished'

export interface JobEvent {
  id: string
  at: Millis
  profile: string
  jobId: string
  kind: JobEventKind
  state: string
  queue?: string
  exitStatus?: number | null
  comment?: string | null
  /** One line, the text pushed to agents and shown in notifications. */
  text: string
  job?: Job
}

// ---------------------------------------------------------------- facts (rules, not load)

/**
 * One entry of a PBS limit attribute such as `max_run = [u:PBS_GENERIC=10]`. Only entries that
 * apply to everyone, to all users together, or to this account (its user or one of its
 * project codes) are kept: other people's names never reach the facts.
 */
export interface LimitEntry {
  /** `max_run`, `max_queued`, `max_run_res.ngpus`, ... */
  attr: string
  /** generic: per user/group/project; all: everyone together; me / project: this account. */
  scope: 'user' | 'group' | 'project' | 'all' | 'me' | 'my-project'
  /** Project code for `my-project`. */
  who?: string
  value: number
}

export interface QueueRules {
  name: string
  server: string
  type: 'route' | 'execution' | 'other'
  enabled: boolean
  started: boolean
  priority?: number | null
  fromRouteOnly: boolean
  /** As PBS lists them: `q1`, `ai@pbs102`. */
  routeTo: string[]
  nodePool?: string | null
  /** Resource bounds and defaults as PBS prints them (`24:00:00`, `440gb`, `4`). */
  min: Record<string, string>
  max: Record<string, string>
  defaults: Record<string, string>
  defaultChunk: Record<string, string>
  limits: LimitEntry[]
  /** Set when the queue has a user ACL: whether this account is on it. */
  aclMe?: boolean | null
  /** Set when the queue has a group ACL (membership is not checked). */
  aclGroups?: boolean
}

export interface ServerRules {
  name: string
  version?: string | null
  defaultQueue?: string | null
  /** `job_history_duration` as printed (`12:00:00`): how long finished jobs stay visible. */
  history?: string | null
  maxArraySize?: number | null
  queryOtherJobs?: boolean | null
  defaults: Record<string, string>
  defaultChunk: Record<string, string>
  limits: LimitEntry[]
}

/** What one cluster collection said about the rules, before they become facts. */
export interface ClusterRules {
  servers: ServerRules[]
  queues: QueueRules[]
  /** Servers whose `qstat -Q` and `qstat -B` both answered. */
  serversOk: string[]
  /** Servers whose `pbsnodes` answered. */
  nodesOk: string[]
  /** Reservation id -> nodes it holds per pool (`pool@server`). */
  resvPools: Record<string, Record<string, number>>
  /** `pbs_rstat` answered (an empty list then means no reservations). */
  resvOk?: boolean
}

export interface PoolFact {
  server: string
  pool: string
  nodes: number
  ncpusPerNode?: number | null
  ngpusPerNode?: number | null
  memPerNodeKb?: number | null
}

export interface ReservationFact {
  id: string
  name?: string | null
  queue?: string | null
  start?: Millis | null
  end?: Millis | null
  nodes: number
  /** Nodes held per pool (`pool@server`). */
  pools: Record<string, number>
  mine: boolean
}

export interface ClusterFacts {
  version: 1
  profile: string
  host: string
  at: Millis
  servers: ServerRules[]
  queues: QueueRules[]
  pools: PoolFact[]
  reservations: ReservationFact[]
}

export interface FactChange {
  /** `queue gdev@pbs101`, `server pbs101`, `pool gpu@pbs101`, `reservation R12.pbs101`. */
  entity: string
  /** What changed within it (`running jobs per user`), absent when the whole entity came or went. */
  what?: string
  before?: string | null
  after?: string | null
  text: string
  kind: 'rule' | 'reservation'
  /** Worth a desktop notification. */
  notify: boolean
}

export interface FactChangeSet {
  at: Millis
  profile: string
  changes: FactChange[]
}
