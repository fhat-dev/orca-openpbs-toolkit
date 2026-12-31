# Containers: when to build, how, and what to check

Jobs run an Apptainer/Singularity image (`.sif`). Many clusters cannot build one on the login node
(no fakeroot), so build elsewhere and send it with the project. `opbs` does not build images.

## Build only when needed

It is the slow step, and the only one to skip. Sending the project never is.

- Rebuild when `pyproject.toml`, the lock file, `.python-version` or the `.def` is newer than the
  `.sif`. After a fresh checkout file times mean nothing: compare against a recorded hash if the
  project keeps one, else ask.
- Rebuild after an environment failure on the cluster, whatever the dates: `ModuleNotFoundError`,
  a version mismatch, a missing program.
- Do not rebuild for a bug in the code, a bad setting or running out of memory.

## The definition

For a project with `pyproject.toml` and `uv.lock`:

```
Bootstrap: docker
From: nvidia/cuda:12.4.1-cudnn-devel-ubuntu22.04

%setup
    # A bind target must exist before the build can bind to it.
    mkdir -p "$APPTAINER_ROOTFS/root/.cache/uv"

%files
    pyproject.toml /app/pyproject.toml
    uv.lock /app/uv.lock
    .python-version /app/.python-version

%post
    apt-get update && apt-get install -y curl git build-essential
    curl -LsSf https://astral.sh/uv/install.sh | sh
    export UV_CACHE_DIR=/root/.cache/uv
    cd /app
    /root/.local/bin/uv python install
    /root/.local/bin/uv sync --locked --no-install-project

%environment
    export PATH=/app/.venv/bin:/root/.local/bin:$PATH
    export VIRTUAL_ENV=/app/.venv

%runscript
    exec "$@"

%test
    /app/.venv/bin/python -c "import torch; print(torch.__version__)"
```

- With any other dependency setup (`requirements.txt`, conda, poetry, no lock file), do not guess
  the install step: say what you found and ask.
- The image's CUDA must not be newer than the cluster's driver takes. Look in the notes of
  `opbs facts`, or run `nvidia-smi` in a short job; record it as `maxCuda` in the target.
- Compiling CUDA code needs a `-devel` base, and `TORCH_CUDA_ARCH_LIST` set to the cluster's GPUs
  (`8.0` for A100, `9.0` for H100). Build for x86_64 without `-march=native`.
- Never put a secret in it, never copy a finished `.venv` in, never delete a cache that is bound.
- `opbs lint image.def` checks these. **Show the definition to the user before building.**

## Build and test, before sending

```
apptainer build --bind ~/.cache/uv:/root/.cache/uv env.sif env.def
apptainer test env.sif
apptainer exec --nv --bind "$PWD":/workspace --pwd /workspace env.sif python src/train.py --help
```

Run the project's own entry point: a finished build is not a working one, and a queue is the
slowest place to find out. Leave out `--nv` on a machine without a GPU. Drivers, modules and paths
on the cluster are checked by the ten-minute job (`projects.md`).

## Using it

Put the `.sif` in the project (check that no ignore file skips `*.sif`) and name it with `--image`
or in the target. The first push sends all of it; later ones skip it while it is unchanged. Any
rebuild is a full send. An absolute path uses an image already on the cluster.

The job needs `apptainer` or `singularity` on its `PATH`: usually a `--setup 'module load ...'`.
Find the name with `opbs exec -- 'bash -lc "module avail" 2>&1 | grep -i -e apptainer -e singularity'`.
