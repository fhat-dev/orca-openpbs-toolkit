# Writing PBS job scripts

`opbs run` writes the script for you (`projects.md`). Write your own for several nodes, `place=`, or a
script the user keeps. Check it with `opbs lint job.pbs`, and add `--push` to `opbs submit` when it runs
the project's code.

`opbs submit` takes an ordinary PBS script. Check the cluster's numbers in `opbs facts`
and the destination with `opbs advise job.pbs` before submitting.

## Skeleton

```bash
#!/bin/bash
#PBS -N train-baseline
#PBS -l select=1:ncpus=16:ngpus=1:mem=110gb
#PBS -l walltime=12:00:00
#PBS -q normal
#PBS -P <charge-code>            # or leave out and let the profile's default apply
#PBS -j oe                       # one output file
#PBS -o logs/                    # a directory, trailing slash: PBS writes <jobid>.OU there

set -euo pipefail
cd "$PBS_O_WORKDIR"              # PBS starts jobs in $HOME, not where you submitted
module load cuda/12.4            # names from `module avail` on the cluster (opbs exec -- 'bash -lc "module avail cuda"')
python train.py --seed 1
```

- **Shebang:** `#!/bin/bash`. The live-log preamble is only added to bash scripts. With
  no shebang PBS uses the account's login shell.
- **`#PBS` lines must come before the first command.** qsub stops reading them at the first
  non-comment line.
- **`set -euo pipefail`** stops at the first error. The live log never hides a failing
  command's exit status.
- **`cd "$PBS_O_WORKDIR"`**: that is the folder `opbs submit --in` chose.

## Resources

- `select=N:ncpus=C:ngpus=G:mem=M` asks for **N chunks**, each of that size. A chunk
  must fit on one node (`opbs facts` → node pools). For several GPUs on one node, use
  `select=1:ngpus=4:...`, not `select=4:ngpus=1` (that may spread over four nodes).
- Size CPUs and memory per GPU to the node's share (the facts' "Per GPU" column).
  Asking for more than a node's share of CPU or memory leaves GPUs idle for others.
- `walltime` decides the queue as much as GPUs do: routing queues pick a destination by
  walltime range. Too short and the job dies (exit 143/271). Too long and it can land in a
  long queue with a tighter per-user cap. Leave margin, and ask `opbs advise`.
- Unset resources take the queue's or server's defaults. A missing walltime is often a
  few minutes (`opbs facts` → Servers).
- `mem` is per chunk in `select`. Units `gb`/`mb`.

## Arrays

```bash
#PBS -J 1-20                     # subjobs 1..20; 1-20:2 for odd only
python sweep.py --index "$PBS_ARRAY_INDEX"
```

- Ids look like `1234567[].server`. One subjob is `1234567[3].server`. Every `opbs` command
  takes either form.
- The queue's **per-user running limit** decides how many subjobs run at once.
  `opbs advise job.pbs` warns when the array is wider. The server's `max_array_size`
  caps the count.
- Each subjob gets its own live log. `opbs job <array-id>` lists failed indices.

## Output and logs

- PBS **buffers** `-o`/`-e` on the compute node and copies them back when the job ends. The
  live log that `opbs submit` adds (`.opbs/live/<jobid>.log` in the default folder) is
  what `opbs log -f` reads while it runs. Python output is unbuffered there
  (`PYTHONUNBUFFERED=1`). Other programs may need their own flush.
- `-o dir/` with the trailing slash makes PBS name the file `<full-job-id>.OU`, and
  `.ER` for stderr unless `-j oe`. `%j` is Slurm syntax and is not expanded.
- Do not set your own `trap ... EXIT` if you can avoid it. The preamble uses the EXIT trap
  to record the exit status for recovery after long disconnections. `opbs submit` warns
  when a script has one.

## Where things go

- Run in a **work folder** (`opbs folders`, `--in alias/subdir`). Home directories are
  usually small and slow. Point caches there too: `export HF_HOME=...`,
  `APPTAINER_CACHEDIR=...`, `PIP_CACHE_DIR=...`.
- Containers: see `containers.md`. Run with `apptainer exec --nv image.sif python ...` (or
  `singularity`), and call the interpreter inside the image explicitly.
