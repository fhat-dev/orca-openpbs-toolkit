# OpenPBS Toolkit — an Orca plugin for PBS clusters

Makes any **PBS Pro / OpenPBS** cluster a first-class environment for agents working in
[Orca](https://github.com/stablyai/orca):

- **Cluster profiles** — any number of cluster logins: a login host, a username, and an SSH
  key or a password. The plugin holds one persistent SSH connection per profile, so agents
  never type or see credentials. Works on macOS, Linux and Windows.
  - **SSH key** (default): your ssh-agent, then `IdentityFile` from `~/.ssh/config`, then
    `~/.ssh/id_*`, or a key file you name. Nothing secret is stored.
  - **Password**: entered once and kept in Orca's encrypted secrets (OS keychain). Each
    connect tries it once; if the cluster rejects it, the profile stops until you enter it
    again, so a wrong password cannot lock your account.
    Where Orca has no usable key store (typically a Linux server reached over SSH, whose login
    keyring stays locked), the password is kept unencrypted in `~/.openpbs-toolkit/passwords.json`
    (mode 0600, readable only by your account; anyone with root on that machine can read it).
    The panel, `opbs profile` and `opbs doctor` warn wherever this applies.
  - Jump hosts (ProxyJump chains) and `~/.ssh/config` aliases work as they do for `ssh`.
- **Nothing cluster-specific to configure** — on first connect the plugin asks the cluster
  where `qstat` lives (login `PATH` or `/etc/pbs.conf`), which PBS server it talks to and which
  peer servers its routing queues send jobs to, the time zone PBS prints times in, and your
  login shell. You can override any of these on the profile.
- **Work folders** — each profile has named folders where jobs may run (`scratch`, `home`,
  `proj-md`, ...), filled in from what the cluster offers on first connect. Agents pick one by
  alias (`opbs submit job.pbs --in proj-md/run42`); by default a job may only run inside these
  folders, so nothing lands in a small home directory by accident. The default folder is where
  `qsub` runs when a job names none, and holds the toolkit's `.opbs/scripts` and `.opbs/live`.
  Free space and quota per folder are collected with the account info.
- **Dashboard** — a full-page view in an editor tab: every job with filters (state, text, and
  the Orca project it was submitted from) and a large live-following log, and the cluster's node pools, queues and reservations with all columns.
  Open it from the status bar item, the sidebar (the ↗ button, or **Full view**) or the command
  **OpenPBS: Open dashboard**. Orca shows plugin pages only as editors for a file, so the tab
  opens on an empty placeholder, `.openpbs/dashboard.opbs`, created in the project on first open
  and added to the checkout's local `.git/info/exclude`: it never shows in `git status`, holds
  nothing and sets no defaults.
- **Monitor** — background polling of your jobs (merged across PBS servers), queues, node
  pools and reservations. A sidebar panel and a status-bar item, plus optional history.
- **Cluster facts** — the cluster's own rules, kept as a refreshable memory for agents:
  how jobs are routed, walltime/CPU/GPU ranges and per-user running and queued limits per
  queue, node shapes (CPUs and memory per GPU), the job-history window, array limits and
  maintenance reservations. Taken from the regular queue/node collection (no extra SSH), written
  to `~/.openpbs-toolkit/facts/<profile>/FACTS.md` with your own curated `notes.md` appended,
  and compared on every collection: when a limit or route changes you get a notification and an
  amber status bar until you acknowledge it. Limits that name other users are never stored.
  `opbs advise` answers which queue a request lands in, with the limits and backlog there.
- **Agent skill** — `skills/openpbs`: how an agent should use all of this (check setup, size
  from the facts, submit into a work folder, end its turn and wait for the event instead of
  polling, read logs, cancel), with reference pages for every command, job scripts and
  troubleshooting. Orca cannot load skills from plugins yet, so the toolkit installs it into
  `~/.claude/skills/openpbs` (Claude Code) and `~/.codex/skills/openpbs` (Codex): the
  **Agent skill** card under Profiles, the command **OpenPBS: Install agent skill**, or
  `opbs skill install`. Installed copies follow plugin updates; a copy you edit, or another
  skill of that name, is never overwritten.
- **Job events instead of polling** — `opbs submit`/`opbs watch` register the calling agent;
  when the job starts, nears its walltime or finishes, the plugin posts a one-line event as a
  chat message to an agent in Orca's chat view, and shows a desktop notification. Nothing is
  typed into terminals: an agent in a terminal runs `opbs wait <id>` in the background, which
  ends when the job does, without SSH traffic of its own.
- **Live job output** — `opbs submit` adds a `tee` preamble so `opbs log <id> -f` shows output
  while the job runs (PBS itself only copies `.OU` back at the end).

Requirements: PBS Pro 18+ or OpenPBS on the cluster (`qstat -F json`). Slurm, Torque and SGE
are not supported. Logins that need a second factor (a one-time code after the key or
password) are not supported yet; a key with a passphrase must be loaded into ssh-agent.

## Install (local, while in development)

```sh
npm install
npm run build                # bundles dist/worker.mjs and dist/opbs.mjs (commit dist/)
orca plugin validate . --json
orca plugin dev load . --json   # prints the access it asks for and an --approve fingerprint
```

The plugin runs code (`trusted-worker`), so Orca asks you to approve it and the access it
requests: storage, secrets, settings, notifications, reading and opening workspaces (the
dashboard), and a hook on agent launch (it tells agents where the `opbs` CLI is).

**Outside what Orca asks you to approve:** the plugin API has no call that posts to an agent
in Orca's chat view, or that says whether an Orca session is a chat or a terminal agent. The
worker runs Orca's own CLI for both, always on this machine (`--environment local`):
`orca agent show --id orca_session_id:<id>` when an agent registers a watch (is it in the chat
view?), and `orca agent send --id orca_session_id:<id> --text <event>`
to post an event to a chat-view agent. It uses only the session id the agent's
`opbs submit`/`opbs watch` recorded, and sends nothing but job events. The CLI is found through
`ORCA_CLI_BIN_DIR` or Orca's install folder; `opbs doctor` says whether it works.

Events sent to agents carry only ids, states and numbers: job names and PBS comments come from
the cluster and could read as instructions, so they stay in `opbs job` and the desktop
notification. A message whose delivery is uncertain (the CLI timed out, or answered with
anything but a clear accept or refusal) is not sent again: a missed event is preferred to a
duplicate. A refused one is retried with a growing wait (up to five tries within 24 hours).
Orca queues each message behind the agent's turn. A session Orca cannot place yet is asked
about again with a growing wait (up to 10 minutes); one that turns out to be a terminal agent
gets no messages (`orca agent send` refuses terminal agents, and nothing is typed into
terminals).

Turning off *Send job events to the submitting agent* in the plugin's settings stops chat
messages, events already queued included; a watch made with `opbs watch --push` is the
exception, as an explicit request.
Then open the **OpenPBS** panel in the right sidebar → **Profiles** → **Add profile**.

## The `opbs` CLI

The plugin writes a shim to `~/.openpbs-toolkit/bin/opbs` (and `opbs.cmd` on Windows) each
time it starts. Agents that Orca launches also get `OPENPBS_TOOLKIT_BIN` and
`OPENPBS_ORCA_TERMINAL` and `OPENPBS_ORCA_WORKSPACE` in their environment.

`opbs submit` records which Orca project and workspace the job came from: the workspace Orca
launched the agent in, else the local workspace that contains the current directory. A job is
matched to its record by PBS's creation time; a profile time zone that is off by whole quarter
hours (for example the UTC fallback on a cluster in another zone) still matches, so a job ID
PBS reuses exactly such an offset later could take the record. PBS has no field for it, so the toolkit keeps it on this computer
(`~/.openpbs-toolkit/job-origins.json`) and adds it to each job as `orca` in snapshots and
`--json` output. Jobs submitted with plain `qsub` have none. The dashboard starts on the project
of the workspace focused when its tab opens and remembers the last choice per project (Orca does
not tell a plugin page which workspace its tab belongs to, so a tab restored while another
workspace is focused starts on that one's project; the dropdown says which).

```sh
opbs doctor                                   # plugin, profiles, connections
opbs profile add --name hpc --host login.hpc.example.org --user me --key
opbs status                                   # my jobs, live + PBS history
opbs queues --refresh                         # limits, per-user caps, backlog, free GPUs
opbs facts                                    # routing, per-user limits, node shapes (FACTS.md)
opbs advise --ngpus 1 --walltime 10:00:00     # which queue that lands in, limits, backlog
opbs advise train.pbs                         # the same, from a job script's #PBS lines
opbs folders --refresh                        # work folders, free space and quota
opbs submit train.pbs --in scratch/run1       # upload, tee, qsub in that folder, watch
opbs log 1234567.pbs1 -f                      # live output
opbs wait 1234567.pbs1                        # exit 0 ok, 1 failed, 2 timeout
opbs job 1234567.pbs1                         # scheduler outcome, resources, next step
opbs cancel 1234567.pbs1                      # qdel on the server that holds it
opbs skill install                            # the agent skill for Claude Code / Codex
opbs exec -- 'ls $HOME'                       # anything else, over the shared connection
```

`--profile NAME` (or `OPBS_PROFILE`) picks a profile; `--json` gives machine-readable
output. State lives in `~/.openpbs-toolkit/` (`OPENPBS_TOOLKIT_HOME` overrides).

## Develop

```sh
orca plugin types .     # regenerate .orca/types (git-ignored)
npm run check           # tsc + Node tests (parsers, discovery, events, an end-to-end run) + build
orca plugin test .      # panel tests in Orca's runtime
```

`test/e2e.spec.ts` runs the whole chain without a cluster: an in-process SSH server (password
and key logins), fake `qsub`/`qstat` that really run the job script, the worker service and
the CLI. Fixtures in `test/fixtures/` are real PBS dumps with personal and site data replaced
(`scripts/scrub-fixtures.mjs <your-username>` handles personal data; run it on any new dump
before committing).

Layout: `src/core/` (pure logic: SSH, route, discovery, PBS parsers, collector, events, store,
broker), `src/worker/` (Orca worker), `src/panel/` (sidebar panel, no build step),
`src/dashboard/` (the full-page dashboard: Preact, bundled to `dist/dashboard.js` and loaded by
`editor/main.ts`), `src/cli/`.
