# Running a project on the cluster

`opbs run` sends the project and submits a job in one step. Use it unless the request needs
something it cannot express; then write a script (`job-scripts.md`) and submit it with
`opbs submit job.pbs --push --in <folder>`, which sends the project the same way.

## Targets: what the user decided for this workflow

`.openpbs/targets.json` in the project keeps, per workflow, the cluster profile, the charge code
and the usual size. One project can run its baseline on one cluster and its sweep on another.

1. `opbs target list`. If the workflow has a target, use `--target <name>` on every command and
   do not ask again for what it records.
2. If not, ask the user **once** which profile and which charge code, then record it:

```
opbs target init train --profile hpc --project P123 --in scratch/myproj \
     --ngpus 1 --walltime 12:00:00 --image env.sif --setup 'module load singularity'
```

A target applies only when named. Flags win over it, and it wins over the profile's defaults.
Fields: `profile project in queue ngpus ncpus mem walltime image setup passEnv maxCuda`. Never put a
secret in it. Leave `ncpus`/`mem` out unless you know the cluster's defaults do not suit
(`opbs facts`).

## opbs run

```
opbs run --target train --dry-run -- python train.py --lr 0.1
opbs run --target train -- python train.py --lr 0.1
opbs run --target sweep --cmd 'python a.py' --cmd 'python b.py'      # an array, one job each
opbs run --target sweep --commands-file sweep.txt                    # the same, from a file
opbs run --in scratch/x --ngpus 1 --walltime 1:00:00 -- 'make && ./bench > out.txt'
```

- Several words after `--` are one command's arguments. One quoted word is shell, so `&&`, `>`
  and `$VAR` work, on the cluster.
- Write the interpreter: `python train.py`, never `train.py`.
- `--dry-run` prints the charge code, what would be sent, the queue it lands in and the script. It
  sends and submits nothing.
- With `--image`, the whole command runs inside the container, with the project at `/workspace`
  and GPUs available. `--pass-env WANDB_API_KEY` hands in a variable when it is set in the
  account's environment on the cluster; an unset one is left out.
- Multi-node or anything `--select` cannot say: write a script.

## Snapshots

Each run gets its own copy, `<folder>/.opbs/snapshots/<time>-<id>/`, and starts in it. Editing the
project afterwards cannot change what a queued job runs. Unchanged files are hard links to the last
snapshot, so a copy costs only what changed.

- **Never modify a sent file in place from a job** (append to it, `sed -i`, open for update): every
  snapshot that shares it changes. Write new files, or use `--copy`.
- Relative outputs land in the snapshot. For results that should outlive it, write to an absolute
  path in a work folder.
- Nothing deletes old snapshots. When they take too much space, tell the user; delete only what
  they name, never one a queued or running job uses.
- `--no-snapshot` runs in the `--in` folder as it is there now, without sending anything.

## What is sent

`opbs push --dry-run` lists it. `opbs push <dir> --in scratch/myproj` updates one shared folder
instead of making a snapshot: for data and other things no queued job depends on.

- `.opbsignore` (gitignore syntax) says what to skip; else an `.aspireignore`; else a built-in list
  (virtual environments, caches, `logs/`, `results/`, `wandb/`). `.gitignore` is **not** used: it
  often hides images and data the job needs.
- `.git` is never sent. A program that records its revision must cope, or read it from a file you
  write before the push.
- A push never deletes anything on the cluster.
- Heed warnings about `.env` files and keys: ask before sending credentials.
- Keep big datasets out of the project. Put them in a work folder once and use absolute paths.

**A big image can take long.** Run the command in the background and wait for it. If it is
interrupted, run the same command again: it continues where it stopped.

## Submitted twice?

Exit code **3** means nothing new was submitted:

- *"this same request was submitted ... as <id>"*: it is running already. Use that id.
- *"got no answer"*: `qsub` timed out and the job may exist. Check `opbs status --refresh`. Running
  the same command again is safe: it looks for the job first.

`--force` submits regardless. Use it only when the user wants a second copy, never to get past a
slow or interrupted command.

## Before a long or wide run

1. Agree the scope with the user: target, commands, size, walltime. Ask only what is not recorded.
2. Is the image current? (`containers.md`)
3. `--dry-run`, and show the user the plan: cluster, charge code, queue, size, commands. Submit on
   their word, except for a small repeat of something they already approved.
4. **Try it for ten minutes first**: the same target, image and setup, `--ngpus 1 --walltime
   00:10:00`, with one real step of the program. It finds what this computer cannot show: drivers,
   modules, paths, missing variables. Skip it only when this shape already ran on this cluster.
5. Submit the full run.
