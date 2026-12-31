# OpenPBS Toolkit

**PBS Pro / OpenPBS clusters for the agents you run in [Orca](https://github.com/stablyai/orca).**

Your agent sizes the job from the cluster's own rules, submits it, and ends its turn. Hours
later the plugin posts the job's result into the chat, and the agent picks up where it left
off: no passwords, no polling `qstat`, no guessing queue limits.

![An agent in Orca checks where a 4-GPU job lands, submits it, waits without polling, and reports the result when the job-finished event arrives](images/chat-demo.gif)

## Features

- **Logins held for you.** Save a cluster once (SSH key or password, jump hosts included); the
  plugin keeps the connection, and agents never see credentials.
- **Job events instead of polling.** When a job starts, nears its walltime or finishes, the
  agent that submitted it gets a message in its chat, and you get a desktop notification.
- **Your project, sent and run.** One command sends the project (only what changed), writes the job
  script and submits it. Each run gets its own snapshot, so later edits never reach a queued job.
- **The cluster's rules, known up front.** Queue routing, walltime and GPU limits, per-user caps
  and node shapes come from PBS itself, so agents size jobs to fit. You are told when they change.
- **Live logs and work folders.** Follow a job's output while it runs; jobs run only in the
  folders you allow.
- **A sidebar and a dashboard.** Your jobs, cluster load and events at a glance in Orca.
- **Zero cluster setup.** It finds `qstat`, the PBS servers and time zone on first connect.
- **A skill for Claude Code and Codex**, installed with one click, that teaches agents all this.

![The OpenPBS dashboard in Orca: every job with its state, resources, walltime and the Orca project it came from](images/dashboard.png)

<sub>The chat above is an illustration of a session, and both pictures use a made-up cluster (`hpc`, user `alice`); the `opbs` output and the event text are the toolkit's real wording.</sub>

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
- reading and opening your workspaces (the dashboard opens in a tab of the focused workspace);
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
opbs run --in scratch/exp --ngpus 1 --walltime 2:00:00 -- python train.py   # no job script needed
opbs run --target sweep --commands-file sweep.txt --dry-run   # an array; show the plan only
opbs target init sweep --profile hpc --project P123 --ngpus 1 --walltime 2:00:00
opbs push . --in scratch/data                 # send a folder, only what changed
opbs lint train.pbs env.def                   # secrets, Slurm syntax, container mistakes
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
- A stored password is only used by the profile it was entered for, and only while its user,
  host and port stay the same. Removing a profile deletes its password and everything kept for
  it (watches, queued chat events, snapshot, history, cluster facts, job events, job origins).
  A profile that later takes the name, by add, import or rename, starts clean even if that
  removal was cut short, and a command still running for the old profile (`opbs wait`,
  `opbs log -f`) stops instead of reading the new one's jobs. Password profiles made with
  version 0.1.1 or earlier ask for their password once more after this update.
- A profile is one account on one cluster. Editing its login to another login node of the same
  cluster keeps everything; to use another cluster (or another account), add a new profile
  instead of editing this one: its jobs, watches, history and cluster facts belong to the
  account they came from. (Until the next poll after a login edit, logs open only for jobs
  that poll lists.)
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
nothing but job events. The CLI is found through `ORCA_CLI_BIN_DIR`, beside the running Orca,
in Orca's install folder, or on Linux as `orca-ide` on `PATH` (a bare `orca` there only when it
links into Orca, never GNOME's screen reader); `opbs doctor` says whether it works. The same
CLI opens the dashboard in Orca's browser (`orca tab list|show|create`), for which the plugin
API has no call either.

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
<summary><b>Sending projects, snapshots and repeated submits</b></summary>

`opbs push`, `opbs run` and `opbs submit --push` send files over the profile's own connection, with
`tar`, `perl` and `sha256sum` on the cluster (without `perl` everything is sent each time). A file is
unchanged when its size and modification time match. Files of 32 MB or more go one by one, resume
after an interruption and are checked by SHA-256. Nothing half-sent is ever put in place, and nothing
on the cluster is deleted. `.opbsignore` (gitignore syntax) says what to skip.

`run` and `submit --push` put the project in `<folder>/.opbs/snapshots/<time>-<id>`. Unchanged files
are hard links to the snapshot before, so a job that edits a sent file in place changes the others
too; `--copy` avoids that. The toolkit never deletes snapshots.

Each request is recorded in `~/.openpbs-toolkit/submissions.json` before `qsub` runs. If `qsub` times
out or the connection drops, the job is looked for in PBS by its script's path; when it cannot be
found the outcome is reported as unknown (exit 3), never as failed, and the same request is refused
until you pass `--force`. `opbs run` also refuses to repeat a request within ten minutes.

A project's `.openpbs/targets.json` applies only to commands that name one of its targets. Its `setup`
lines run on the cluster as you, so read them in a project you did not write.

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

Open the dashboard from the sidebar's ↗ or **Full view** link, the status-bar item or
the command **OpenPBS: Open dashboard**. It keeps running in its tab: a job's live log goes on
while you work in another workspace. The page is the same whichever way it opens; Orca asks once
before it opens `127.0.0.1`.

- **The sidebar's links** are ordinary links, so they follow Orca's setting for opening links: with
  **Link routing** on (Orca Settings → Browser), a tab of Orca's browser in the focused workspace;
  off, your own browser (⇧⌘-click opens the other). In a workspace on another host, your own
  browser (a remote workspace's browser cannot reach this computer's `127.0.0.1`). The sidebar
  says once where the setting is: a plugin can neither read it nor open Settings.
- **The status-bar item and the command** open it as a tab of Orca's browser in the focused
  workspace (a paired Orca server's included), and show that tab again rather than open another.
  The plugin API has no call for Orca's browser, so these go through Orca's CLI, and Orca marks
  the tab "An agent is using this page" for about 20 seconds; the sidebar's links do not.

The page is served by the plugin on this computer, at `http://127.0.0.1:<port>/<key>/`: the key
is random (256 bits), kept in the plugin's storage with its port so a tab Orca restores still
works after a restart (if the port is taken by then, the new one gets a new key), and anything
without it gets nothing. Logs open only for jobs the dashboard lists. The server answers only this computer, only its
own address (another host name, as a DNS-rebinding page would send, is refused), only
same-origin JSON requests, and only what the dashboard reads (state, jobs, logs, Refresh and its
own two settings): it cannot add, change or remove profiles. Anyone with the address can see
your jobs and logs, as in the sidebar, so do not share it.

It opens through Orca's CLI; if Orca cannot open it (no Orca CLI found, or Orca refuses), the
sidebar says why. Before 0.1.7 the dashboard opened as an editor tab on a placeholder file,
`.openpbs/dashboard.opbs`; the toolkit no longer creates those, and you can delete any left in
your projects (one still opens the dashboard as before).

`opbs submit` records which Orca project and workspace the job came from: the workspace Orca
launched the agent in, else the local workspace that contains the current directory. PBS has no
field for it, so the toolkit keeps it on this computer (`~/.openpbs-toolkit/job-origins.json`)
and matches it to the job by PBS's creation time; a profile time zone that is off by whole
quarter hours (for example the UTC fallback on a cluster in another zone) still matches, so a
job ID PBS reuses exactly such an offset later could take the record. Jobs submitted with plain
`qsub` have none.

The job also carries it, so another computer polling the same account files it the same way
(for example your laptop's panel showing jobs that agents on a remote Orca server sent):
`opbs submit` adds `OPBS_ORCA` to the job's environment (`qsub -v`), holding the project's id
and name, the workspace name and branch (names cut to 80 characters), base64url-encoded; a
workspace's path only when it belongs to no project. Anyone who can read your job's variables on
the cluster (`qstat -f`, usually you and the administrators) can read it. It is added only when it
cannot change what you asked for: not when the script or your qsub arguments carry a `-v` of
their own (qsub keeps one variable list, so it would replace yours) or a custom directive prefix
(`-C`), or when an option cannot be read safely (one qsub does not know, an open quote, a backslash on a `#PBS` line). Options are
read as qsub reads them, so a value such as `-Nvideo` or `-l vmem=2gb` is not a `-v`. The plugin log
says why a tag was left out. If the connection drops while a submit waits for the project, the submit
stops before qsub (the script stays uploaded) rather than log in again. When the other computer's Orca names the project by another id, the panel takes the one
project of that name on another host, if exactly one; otherwise the job keeps its own entry.

The dashboard starts on the project of the workspace focused when its tab opens, on whatever
host that workspace is (the address names that project), and remembers the last choice per
project.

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

<details>
<summary><b>Moving profiles to another computer</b></summary>

**Profiles → Export all** in the panel (or `opbs profile export [NAME...] -o FILE`) writes the
profiles to one JSON file: host, port, user, login method, work folders, projects, time zone and
PBS settings. What belongs to one computer stays there: passwords, key files, jump hosts and the
`~/.ssh/config` switch, and anything discovered about the cluster. On the other computer,
**Profiles → Import…** (paste the file) or `opbs profile import FILE` adds every profile in it,
all or none: if a name is already used there, nothing is imported and the error names it (rename
or remove that profile, or edit the name in the file, then import again). Afterwards, password
profiles ask for their password, and key profiles log in with the SSH agent or the default keys
until a key file or jump hosts are set in the panel.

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

`npm run build` bundles `dist/worker.mjs`, `dist/opbs.mjs`, `dist/dashboard.js` and
`dist/webshim.js` (the dashboard's stand-in for Orca when it runs as a web page); commit
`dist/`, since Orca installs straight from the repository.

`test/e2e.spec.ts` runs the whole chain without a cluster: an in-process SSH server (password
and key logins), fake `qsub`/`qstat` that really run the job script, the worker service and
the CLI. Fixtures in `test/fixtures/` are real PBS dumps with personal and site data replaced
(`scripts/scrub-fixtures.mjs <your-username>` handles personal data; run it on any new dump
before committing).

The README's pictures use made-up data: `node scripts/screenshots.mjs chat` builds
`images/chat-demo.gif` from `scripts/chat-demo.html` (headless Chrome and ffmpeg), and
`node scripts/screenshots.mjs dashboard` the dashboard from `src/panel/demo.ts`.
`node scripts/screenshots.mjs panel` (with Orca's window minimized) shoots the sidebar into
`images/screenshots/`, and `node scripts/screenshots.mjs store` makes the plugin directory's cover
and screenshots in `images/store/` (named in `orca-plugin.json`).

Layout: `src/core/` (pure logic: SSH, route, discovery, PBS parsers, collector, events, store,
broker), `src/worker/` (Orca worker), `src/panel/` (sidebar panel, no build step),
`src/dashboard/` (the full-page dashboard: Preact, bundled to `dist/dashboard.js` and loaded by
`editor/main.ts`, or served as a web page by `src/worker/webdash.ts` with `src/web/shim.ts`),
`src/cli/`.

## License

[MIT](LICENSE)
