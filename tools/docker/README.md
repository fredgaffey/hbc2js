# tools/docker

## Self-hosted backend stack (`compose.selfhosted.yml`)

Generic and committed: it names no app. The stack lives on one `internal: true` network (no route to
the internet), publishes no ports, mounts neither the docker socket nor `$HOME`, and takes every image
from a variable. `tests/gate/crawl/compose-safety.test.ts` enforces this.

### Supplying a target (local only, never committed)

A target directory, `local/crawl-targets/<alias>/`, provides:

- `backend.env` (copy `backend.env.template`): `DB_IMAGE`, `BACKEND_IMAGE`, credentials and the
  target's own settings. Every image is pinned as `<tag>@sha256:<digest>`; never `latest` or a
  floating tag. Read the digest with `docker buildx imagetools inspect` after the pull is approved.
- `compose.override.yml` (optional): target-specific additions (extra env, healthchecks). It must not
  add `ports:`, host networking, privileged mode, or any network that is not `internal: true`.

Run `tools/docker/backend-check.sh local/crawl-targets/<alias>`: it validates the merged config, brings
the stack up, checks that no port is published, and tears it down again. `JOB_IN`/`JOB_OUT` are only
needed for the `pass-through` profile.

## hbc2js-vm image (T13)

`hbc2js-vm.Dockerfile` builds the Linux Hermes VM (stage `hermes`, `HERMES_VERSIONS`, default `96`)
and a minimal Node runtime (stage `app`) that runs `src/cli.ts` as uid 10001 with `WORKDIR /out`.
Build context is the repo root; `.dockerignore` keeps `local/`, `.git/`, `tests/`, `node_modules/`,
`tools/hermes-vm/` and `dist/` out (`hbc2js-vm.Dockerfile.dockerignore` is a symlink so BuildKit
picks the same list up for `-f`).

- `build-vm-image.sh --pin` resolves the base-image digests with `docker buildx imagetools inspect`
  and rewrites the `@sha256:<pin>` placeholders in place; commit the result.
- `build-vm-image.sh [--arch arm64|amd64] [--tag hbc2js-vm:local]` builds one architecture and
  refuses to run while any `<pin>` remains.
- Run flags (read-only root, no network, caps dropped) come from the launcher in
  `src/crawl/docker/launcher.ts`, not from the image.

Status: written without a container runtime; the digests are unresolved and the image has not been
built yet.
