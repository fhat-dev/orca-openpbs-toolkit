# `opbs` command reference

Every command talks to the OpenPBS Toolkit plugin running in Orca, which holds the cluster
connection. Global options: `--profile NAME` (or `OPBS_PROFILE`; default: the profile marked
default, or the only one), `--json` for machine-readable output where noted.

Exit codes common to all commands: **64** usage error · **5** setup problem (plugin not
running, no profile, password locked) · **1** the operation failed (message on stderr).

## Setup and state

| Command | What it does |
| --- | --- |
| `opbs doctor` | Plugin, each profile's connection, last snapshot, and how job events reach this agent (chat message, or `opbs wait`). Start here. |
| `opbs profile list [--json]` | Profiles: host, user, login method, status. (Add/change profiles in the Orca panel; only on the user's request.) |
| `opbs profile export [NAME...] [-o FILE]` / `opbs profile import FILE` | Copy profiles between computers (no passwords, key files or jump hosts in the file; import adds all or none and refuses a name already used). Only on the user's request. |
| `opbs refresh [--cluster] [--account]` | Collect now instead of waiting for the next poll. `--cluster` includes queues/nodes (and facts), `--account` allocation and quota. |

## Rules and sizing

**`opbs facts [--refresh] [--changes [--since 30d]] [--ack] [--path] [--json]`**
Prints `FACTS.md`: routing (default queue → destinations in order), a table of execution
queues with walltime/CPU/GPU/memory ranges and per-user running/queued limits, node pools
(CPUs, GPUs, memory per node and per GPU), server settings (job history window, array
size limit, defaults for unspecified resources), reservations, recent rule changes, and
the user's curated notes. `--changes` lists recorded rule changes (`!` = notified).
`--ack` marks them seen (the user's call, normally). `--path` prints the file locations.
Exit 4: no facts yet (try `--refresh`).

**`opbs advise [job.pbs] [--select 2:ncpus=8:ngpus=1] [--ncpus N] [--ngpus N] [--mem 64gb] [--walltime HH:MM:SS] [--queue Q[@server]] [--array N|1-100:2] [--refresh] [--json]`**
Follows PBS routing for the request: flags win over the script's `#PBS -l/-q/-J` lines;
unset resources take the queue's then the server's defaults (listed as *assumed*). Prints
the destination queue and route, queues passed over with the reason, per-user limits there
vs your current jobs, the queue's backlog, free capacity in its node pool, and warnings.
Exit **0** a queue accepts it · **1** nothing accepts it. It is an estimate: site hooks
can still change a request at submit time.

**`opbs queues [--refresh] [--json]`** — live view: each queue's limits and current
running/queued counts, node pools with free GPUs/CPUs and down nodes.

**`opbs folders [--refresh] [--json]`** — work folders (alias → path), which is the
default, free space and quota. Jobs run inside these.

## Jobs

**`opbs submit <script> [--in ALIAS[/SUBDIR] | --cwd DIR] [--project CODE] [--no-tee] [--no-watch] [--no-push] [--json] [-- qsub args]`**
**`opbs submit --remote <path-on-cluster> ...`**
Uploads the local script to the default folder's `.opbs/scripts/`, inserts the live-log
preamble (bash scripts only; `--no-tee` to skip), runs `qsub` in the work directory (the
`--in` folder, created if missing; else the remote script's directory; else the default
folder), and watches the job for the caller. Charge code: a `-P` after `--`, else
`--project`, else the script's `#PBS -P`, else the profile's default; none of them → error.
`--no-push`: watch, but desktop notification only. Output: job id, folder, script path,
live log path, and the Orca project the job is filed under in the dashboard (the workspace you
run in; submit from inside your workspace so it is found). Exit 1 if `qsub` refused (its message is shown).

**`opbs status [--refresh] [--all] [--json]`** (alias `jobs`) — my jobs: live ones plus
those finished within PBS's history window (10 most recent; `--all` for every one).

**`opbs job <id> [--refresh] [--json]`** — one job: state, queue, server, project,
requested vs used, times, nodes, scheduler outcome, PBS comment, GPU use when reported,
array subjob summary and failed indices. Accepts `1234567`, `1234567.pbs101`,
`1234567[].pbs101`, `1234567[3].pbs101`. Exit 4: not in PBS (live or history).

**`opbs log <id> [-n LINES] [-f] [--stderr] [--interval 5s]`** — the live log while the
job runs (only for jobs submitted with the preamble), then PBS's `.OU` (or `.ER` with
`--stderr`) once it ends. `-f` follows by byte offset and stops after the job ends and the
file stops growing. Exit 4: no log yet (not started, or no live log and not ended).

**`opbs cancel <id> [<id>...] [--json]`** — `qdel` on the server that holds the job; the
watch is removed. Exit 1 if any failed (already finished, unknown id, not yours).

## Waiting and events

**`opbs watch <id> [--no-push] [--note TEXT]`** — adopt a job: events (started, held,
walltime warning, finished, array progress) are posted as a chat message to an agent in
Orca's chat view, plus a desktop notification. Nothing is typed into terminals: agents in a
terminal use `opbs wait`. `opbs unwatch <id>`, `opbs watches`.

**`opbs wait <id> [--timeout 4h] [--json]`** — how an agent in a terminal learns a job ended:
run it in the background. Blocks until the job ends; reads the
plugin's state (no SSH of its own). Prints state changes on stderr, the final job detail on
stdout. Exit **0** exit status 0 · **1** non-zero or unknown exit status · **2** this wait's
timeout passed (the job may still be running: wait again) · **3** vanished from PBS with no
recorded outcome · **4** no such job · **5** setup problem (plugin not running, cannot watch).
A recorded outcome is matched by job id and time (since the job's watch was made, else the
last 7 days); PBS reuses job ids only after a long time.
An outcome already recorded (the job ended while no wait ran, even if PBS has forgotten it)
is reported at once, without the plugin. For a job that was watched or seen, "not found" is
left to the plugin, which may still be recovering the exit status from the live log.
After a laptop sleep it allows up to 3 minutes for a fresh poll before honouring an
expired timeout.

**`opbs events [--since 24h] [-f] [--json]`** — the event log (all profiles' watched jobs
and finished jobs), `-f` to follow.

## Escape hatch

**`opbs exec [--in ALIAS] [--stdin] [--timeout 2m] -- '<command>'`** — runs one command on
the login node over the shared connection, in the folder when `--in` is given; prints its
stdout/stderr and exits with its exit code. Not a login shell: PBS commands may not be on
`PATH` (see `opbs facts`/`opbs doctor` for where they are) and modules need
`bash -lc '...'`. `--stdin` pipes local **text** (up to 16 MB) to the command:
`opbs exec --in scratch --stdin -- 'cat > config.yaml' < config.yaml`. Say in your reply
when you used `exec` for something, so nothing happens silently.
