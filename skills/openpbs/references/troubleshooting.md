# When something goes wrong

Start with `opbs job <id>`. It separates the **scheduler outcome** (exit status, PBS
comment) from the program's own result, which is in `opbs log <id>`.

## Exit status

| Status | Meaning | Usually |
| --- | --- | --- |
| `0` | the script ended normally | still read the log: a script without `set -e` can end 0 after a failure |
| `1`–`127` | the script's own exit code | the last command failed: read the end of the log |
| `137` / `265` | killed with SIGKILL | out of memory (raise `mem`, or per-GPU share), or a forced qdel |
| `143` / `271` | killed with SIGTERM | walltime reached, or `qdel` |
| `139` | segmentation fault | crash in native code, CUDA/driver mismatch |
| `134` | abort | failed assertion, CUDA error |
| negative | PBS could not start or finish the job | `-1`/`-2`: node or file problem, look at the PBS comment; `-3`: stage-out |

PBS reports a signal it sent as `256 + signal`. A shell reports one as `128 + signal`.

## Stuck in the queue

`opbs job <id>` → the PBS **comment** says why (`Not Running: ...`):

- **Insufficient amount of resource** (`ngpus`, `ncpus`, `mem`): the pool is busy, or the
  request is larger than any node (check `opbs facts` → node pools). `opbs advise`
  shows free GPUs in the pool.
- **would exceed ... user's limit** / *max_run*: you already run the per-user number of
  jobs in that queue. It starts when one of yours ends. Cancel or wait. Don't resubmit
  copies.
- **reservation / dedicated time**: a reservation or maintenance window covers the nodes.
  `opbs facts` lists reservations. A job whose walltime would cross into one waits until
  after it.
- **held (H)**: a dependency, a failed start (`run_count`), or an admin hold. The comment
  says which. A failed start usually means a bad path in `-o`/`-e` or the work directory.

Nothing in the comment and the queue is long: check `opbs queues` for the backlog. A
shorter walltime can route to a queue with more capacity.

## Failed within seconds

- **`permission denied` on the command**: it has no interpreter. `python train.py`, not `train.py`.
- **`ModuleNotFoundError`, version mismatch**: the image is out of date. Rebuild (`containers.md`).
- **`No such file`**: skipped by the ignore file (`opbs push --dry-run`), or a path from this computer.
- **`no apptainer or singularity here`, `module: command not found`**: the setup lacks its `module load`.
- **`not a git repository`**: `.git` is never sent (`projects.md`).
- **Quota error naming the home directory**: a cache landed there; point it at a work folder.
- **The same node in every failure**: probably a bad node. Tell the user, do not resubmit blindly.

## Submit refused

- **"Project not specified" / charge code**: pass `--project` or set the profile's
  default (ask the user for the code).
- **"Job exceeds queue resource limits" / "Unknown queue"**: you submitted to an
  execution queue directly, or outside every route's range. `opbs advise` shows which
  queue accepts the request.
- **"not inside a work folder"**: use `--in <alias>` (`opbs folders`).
- **"would exceed queue's per-user limit of jobs" at submit**: the queued-jobs limit.
  Wait for some to finish, or use an array instead of many single jobs.

## `opbs run` or `opbs push` did not finish

- **Slow or interrupted**: run the same command again. It continues, and cannot submit twice.
- **Exit 3**: see "Submitted twice?" in `projects.md`.
- **"another push to ... is still running"**: wait for it, or stop the command that started it.
- **"changed while it was being sent"**: something writes into the project (a log, a checkpoint).
  Ignore that file, then push again.
- **"could not write" / "No space left" / "quota"**: `opbs folders --refresh`, and tell the user.

## Logs

- `opbs log` says **no log yet**: the job has not started, or it was not submitted with
  the live-log preamble and has not ended. PBS copies `.OU`/`.ER` back only at the end.
- The live log stops mid-run: the program buffers output. Python is unbuffered under
  `opbs submit`. For others, flush or use `stdbuf -oL`.
- A job ended while the laptop was asleep and PBS's history window has passed: the plugin
  recovers the exit status from the live log. Without a live log you get a
  `vanished` event and `opbs wait` exits 3. Check output files with
  `opbs exec --in <folder> -- 'ls -la'`.

## Connection

- `opbs doctor` names the problem. **Password rejected/locked**: the user re-enters it in
  the Orca panel. Never retry, and never ask for it in chat. **Host key changed**: the
  user decides, because it can be an attack. **Jump host** errors are about the jump host's
  key/agent, not the cluster password.
- **Plugin not running (exit 5)**: Orca is closed or the plugin is disabled. Tell the user.
