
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
