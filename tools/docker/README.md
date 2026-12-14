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
