# Crawler Docker launcher (T14)

`src/crawl/docker/launcher.ts` is a pure `docker run` argv builder; it never starts Docker. Every argv carries
`--rm --read-only --tmpfs /tmp:rw,nosuid,nodev,size=1g --cap-drop ALL --security-opt no-new-privileges
--pids-limit 256 --memory 6g --cpus 2 --user 10001:10001`, exactly two mounts (`<in>:/in:ro`, `<out>:/out:rw`) and
an image pinned as `name@sha256:<64 hex>`. The staged dirs must be absolute, exist, contain no `..`, not be
symlinks, not be `/`, `$HOME` or an ancestor, the Docker socket or system dirs, be distinct and not nested.
MOCK-ALL and REPLAY always get `--network none` (a requested network is ignored). PASS-THROUGH needs
`--i-accept-data-loss`, a session script and an explicit network (`internal` compose network by name, or
`bridge` for third-party); otherwise it throws before any argv exists. `tools/docker/net-probe.mjs` is the
in-container probe for the later isolation test (DNS for a `.invalid` name, TCP and HTTP to TEST-NET-1
192.0.2.1; prints one JSON line). Tests: `tests/gate/crawl/docker-argv.test.ts`.
