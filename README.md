# OpenPBS Toolkit

**PBS Pro / OpenPBS clusters for the agents you run in [Orca](https://github.com/stablyai/orca).**
Save a cluster login once; then you and your agents submit, size, watch and debug jobs without
typing a password, polling `qstat`, or guessing queue limits. When a job finishes, the agent
that submitted it is told.

![The OpenPBS dashboard: every job across the cluster, with state, resources, walltime and the Orca project it came from](images/screenshots/dashboard-jobs.png)

<table>
  <tr>
    <td width="25%"><img src="images/screenshots/panel-jobs.png" alt="Sidebar: active and finished jobs"></td>
    <td width="25%"><img src="images/screenshots/panel-facts.png" alt="Sidebar: the cluster's queue limits and node shapes"></td>
    <td width="25%"><img src="images/screenshots/panel-events.png" alt="Sidebar: watched jobs and recent job events"></td>
    <td width="25%"><img src="images/screenshots/panel-profiles.png" alt="Sidebar: cluster profiles"></td>
  </tr>
  <tr>
    <td align="center"><sub>Your jobs</sub></td>
    <td align="center"><sub>The cluster's rules</sub></td>
    <td align="center"><sub>Job events</sub></td>
    <td align="center"><sub>Cluster profiles</sub></td>
  </tr>
</table>

<sub>Screenshots show a made-up cluster (`login.hpc.example.org`, user `alice`).</sub>

## Features

- **One login per cluster, held for you.** A profile is a login host, a username and an SSH key
  or password. The plugin keeps one SSH connection per profile, so agents never see or type
  credentials. Jump hosts and `~/.ssh/config` aliases work as they do for `ssh`.
- **Nothing cluster-specific to configure.** On first connect it finds `qstat`, the PBS servers
  and the peers that routing queues send jobs to, the time zone PBS prints times in, and the
  work folders you have.
- **Job events instead of polling.** `opbs submit` watches the job. When it starts, nears its
  walltime or finishes, the submitting agent in Orca's chat view gets a one-line message, and
  you get a desktop notification. Agents in a terminal run `opbs wait <id>`.
- **The cluster's rules, as memory for agents.** Routing, walltime/CPU/GPU ranges, per-user
  running and queued limits, node shapes and maintenance reservations, read from PBS itself and
  kept in `FACTS.md`. When a limit or route changes you are notified. `opbs advise` says which
  queue a request lands in, and what the limits and backlog are there.
- **Live job output.** `opbs log <id> -f` follows a job's output while it runs (PBS itself only
  copies `.OU` back at the end).
- **Work folders.** Each profile has named folders (`scratch`, `home`, `proj-md`, ...) jobs may
  run in; agents pick one by name, so nothing lands in a small home directory by accident. Free
  space and quota are shown per folder.
- **Sidebar panel, dashboard and status bar.** Jobs, cluster load, facts, events and profiles
  in the sidebar; a full-page dashboard with filters and a large live log; a status-bar item.
- **An agent skill for Claude Code and Codex** that teaches agents all of the above. One click
  installs it.

![The dashboard's cluster view: node pools, queues and reservations](images/screenshots/dashboard-cluster.png)

## Install

You need [Orca](https://github.com/stablyai/orca) 1.4.300 or newer, and a cluster running
PBS Pro 18+ or OpenPBS (Slurm, Torque and SGE are not supported).

```sh
orca plugin install fhat-dev/orca-openpbs-toolkit
```

The plugin runs its own code, so Orca shows what it asks for and prints the same command
with `--approve <fingerprint>`; run that to install. It asks for:

- its own storage, encrypted secrets (for a saved password) and settings;
- desktop notifications;
- reading and opening your workspaces (the dashboard opens in a project tab);
- a hook on agent launch, which tells agents where the `opbs` command is.

Update later with `orca plugin update fhat-dev.openpbs-toolkit`. Works on macOS, Linux and
Windows.

## Get started

1. Open the **OpenPBS** panel in Orca's right sidebar → **Profiles** → **Add profile**. Enter
   the login host and your username, and choose an SSH key (the default: your ssh-agent, then
   `~/.ssh/config`, then `~/.ssh/id_*`) or a password. Add jump hosts under **Network** if the
   cluster is not directly reachable. **Save** connects and fills in the rest.
2. On the **Agent skill** card under Profiles, press **Install** (for Claude Code and/or Codex).
3. Ask an agent in Orca: *"Train this on the cluster with one GPU for 10 hours and tell me how
   it went."* It checks the queue rules, submits into a work folder, ends its turn, and picks up
   again when the job's event arrives.

Run `opbs doctor` in a terminal any time to check the plugin, the profiles and their connections.

## The `opbs` command

The plugin puts `opbs` in `~/.openpbs-toolkit/bin` (and tells agents Orca launches where it is).

```sh
opbs doctor                                   # plugin, profiles, connections
opbs status                                   # my jobs, live + PBS history
opbs queues --refresh                         # limits, per-user caps, backlog, free GPUs
opbs facts                                    # routing, per-user limits, node shapes
opbs advise --ngpus 1 --walltime 10:00:00     # which queue that lands in, limits, backlog
opbs advise train.pbs                         # the same, from a job script's #PBS lines
opbs folders --refresh                        # work folders, free space and quota
opbs submit train.pbs --in scratch/run1       # upload, qsub in that folder, watch
opbs log 1234567.pbs1 -f                      # live output
opbs wait 1234567.pbs1                        # exit 0 ok, 1 failed, 2 timeout
opbs job 1234567.pbs1                         # scheduler outcome, resources, next step
opbs cancel 1234567.pbs1                      # qdel on the server that holds it
opbs exec -- 'ls $HOME'                       # anything else, over the shared connection
opbs profile add --name hpc --host login.hpc.example.org --user me --key
opbs skill install                            # the agent skill for Claude Code / Codex
```

`--profile NAME` (or `OPBS_PROFILE`) picks a profile; `--json` gives machine-readable output.
State lives in `~/.openpbs-toolkit/` (`OPENPBS_TOOLKIT_HOME` overrides).

## Settings

In Orca's plugin settings: how often to poll your jobs (default every 3 minutes, every minute
while an agent waits on one), the cluster (15 minutes) and your allocation and quota (an hour);
how much history to keep; whether job events go to the submitting agent; which jobs give desktop
notifications; whether a change in the cluster's rules notifies you; and when to warn a watched
job about its walltime.

## How it works, in more detail

<details>
<summary><b>Passwords and keys</b></summary>

- **SSH key** (default): your ssh-agent, then `IdentityFile` from `~/.ssh/config`, then
  `~/.ssh/id_*`, or a key file you name. Nothing secret is stored. A key with a passphrase must
  be loaded into ssh-agent.
- **Password**: entered once and kept in Orca's encrypted secrets (OS keychain). Each connect
  tries it once; if the cluster rejects it, the profile stops until you enter it again, so a
  wrong password cannot lock your account. Where Orca has no usable key store (typically a
  Linux server reached over SSH, whose login keyring stays locked), the password is kept
  unencrypted in `~/.openpbs-toolkit/passwords.json` (mode 0600, readable only by your account;
  anyone with root on that machine can read it). The panel, `opbs profile` and `opbs doctor`
  warn wherever this applies.
- Logins that need a second factor (a one-time code after the key or password) are not
  supported yet.

</details>

<details>
<summary><b>Job events, and what the plugin does outside Orca's approval</b></summary>

`opbs submit` and `opbs watch` register the calling agent. Nothing is typed into terminals: an
agent in a terminal runs `opbs wait <id>` in the background, which ends when the job does,
without SSH traffic of its own.

The plugin API has no call that posts to an agent in Orca's chat view, or that says whether an
Orca session is a chat or a terminal agent. So the worker runs Orca's own CLI for both, always
on this machine (`--environment local`): `orca agent show --id orca_session_id:<id>` when an
agent registers a watch (is it in the chat view?), and
`orca agent send --id orca_session_id:<id> --text <event>` to post an event to a chat-view
agent. It uses only the session id the agent's `opbs submit`/`opbs watch` recorded, and sends
nothing but job events. The CLI is found through `ORCA_CLI_BIN_DIR` or Orca's install folder;
`opbs doctor` says whether it works.

Events sent to agents carry only ids, states and numbers: job names and PBS comments come from
the cluster and could read as instructions, so they stay in `opbs job` and the desktop
notification. A message whose delivery is uncertain (the CLI timed out, or answered with
anything but a clear accept or refusal) is not sent again: a missed event is preferred to a
duplicate. A refused one is retried with a growing wait (up to five tries within 24 hours).
Orca queues each message behind the agent's turn. A session Orca cannot place yet is asked
about again with a growing wait (up to 10 minutes); one that turns out to be a terminal agent
gets no messages.

Turning off *Send job events to the submitting agent* in the plugin's settings stops chat
messages, events already queued included; a watch made with `opbs watch --push` is the
exception, as an explicit request.

</details>

<details>
<summary><b>Work folders</b></summary>

Each profile has named folders where jobs may run, filled in from what the cluster offers on
first connect. Agents pick one by alias (`opbs submit job.pbs --in proj-md/run42`); by default a
job may only run inside these folders. The default folder is where `qsub` runs when a job names
none, and holds the toolkit's `.opbs/scripts` and `.opbs/live`.

</details>

<details>
<summary><b>Cluster facts</b></summary>

Facts come from the regular queue and node collection (no extra SSH) and are written to
`~/.openpbs-toolkit/facts/<profile>/FACTS.md`, with your own curated `notes.md` appended. They
are compared on every collection: when a limit or route changes you get a notification and an
amber status bar until you acknowledge it. Limits that name other users are never stored.

</details>

<details>
<summary><b>The dashboard, and which Orca project a job came from</b></summary>

Open the dashboard from the status-bar item, the sidebar (the ↗ button, or **Full view**) or the
command **OpenPBS: Open dashboard**. Orca shows plugin pages only as editors for a file, so the
tab opens on an empty placeholder, `.openpbs/dashboard.opbs`, created in the project on first
open and added to the checkout's local `.git/info/exclude`: it never shows in `git status`,
holds nothing and sets no defaults.

`opbs submit` records which Orca project and workspace the job came from: the workspace Orca
launched the agent in, else the local workspace that contains the current directory. PBS has no
field for it, so the toolkit keeps it on this computer (`~/.openpbs-toolkit/job-origins.json`)
and matches it to the job by PBS's creation time; a profile time zone that is off by whole
quarter hours (for example the UTC fallback on a cluster in another zone) still matches, so a
job ID PBS reuses exactly such an offset later could take the record. Jobs submitted with plain
`qsub` have none. The dashboard starts on the project of the workspace focused when its tab
opens and remembers the last choice per project (Orca does not tell a plugin page which
workspace its tab belongs to, so a tab restored while another workspace is focused starts on
that one's project; the dropdown says which).

</details>

<details>
<summary><b>The agent skill</b></summary>

`skills/openpbs` tells an agent how to use all of this (check setup, size from the facts, submit
into a work folder, end its turn and wait for the event instead of polling, read logs, cancel),
with reference pages for every command, job scripts and troubleshooting. Orca cannot load skills
from plugins yet, so the toolkit installs it into `~/.claude/skills/openpbs` (Claude Code) and
`~/.codex/skills/openpbs` (Codex): the **Agent skill** card under Profiles, the command
**OpenPBS: Install agent skill**, or `opbs skill install`. Installed copies follow plugin
updates; a copy you edit, or another skill of that name, is never overwritten.

</details>

## Develop

```sh
npm install
npm run check                     # tsc + Node tests (parsers, discovery, events, an end-to-end run) + build
orca plugin types .               # regenerate .orca/types (git-ignored)
orca plugin dev load . --json     # load this folder into Orca; prints an --approve fingerprint
orca plugin test .                # panel tests in Orca's runtime
orca plugin check .               # render the panel in each scenario of src/panel/panel.check.ts
```

`npm run build` bundles `dist/worker.mjs`, `dist/opbs.mjs` and `dist/dashboard.js`; commit
`dist/`, since Orca installs straight from the repository.

`test/e2e.spec.ts` runs the whole chain without a cluster: an in-process SSH server (password
and key logins), fake `qsub`/`qstat` that really run the job script, the worker service and
the CLI. Fixtures in `test/fixtures/` are real PBS dumps with personal and site data replaced
(`scripts/scrub-fixtures.mjs <your-username>` handles personal data; run it on any new dump
before committing).

The screenshots come from the made-up cluster in `src/panel/demo.ts`:
`node scripts/screenshots.mjs dashboard` (headless Chrome) and
`node scripts/screenshots.mjs panel` (with Orca's window minimized).

Layout: `src/core/` (pure logic: SSH, route, discovery, PBS parsers, collector, events, store,
broker), `src/worker/` (Orca worker), `src/panel/` (sidebar panel, no build step),
`src/dashboard/` (the full-page dashboard: Preact, bundled to `dist/dashboard.js` and loaded by
`editor/main.ts`), `src/cli/`.

## License

[MIT](LICENSE)
