# hbc2js-vm: Linux Hermes VM + the hbc2js CLI, for running untrusted boot/crawl work
# with no network and a read-only root. Build with tools/docker/build-vm-image.sh
# (context = repo root). Digest placeholders are resolved by `build-vm-image.sh --pin`;
# the build script refuses to run while any placeholder remains.

# ---- stage 1: build the Hermes VM from source (network allowed at build time only)
FROM debian:bookworm-slim@sha256:<pin> AS hermes
ARG HERMES_VERSIONS="96"
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates cmake ninja-build git python3 g++ libicu-dev zip libreadline-dev \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /build
COPY tools/build-hermes-vm.sh tools/build-hermes-vm.sh
RUN for v in $HERMES_VERSIONS; do bash tools/build-hermes-vm.sh "$v"; done

# ---- stage 2: runtime
FROM node:22.18-bookworm-slim@sha256:<pin> AS app
RUN apt-get update \
 && apt-get install -y --no-install-recommends libicu72 \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY src/ /app/src/
COPY --from=hermes /build/tools/hermes-vm/v96/bin/hermes /app/tools/hermes-vm/v96/bin/hermes
ENV HERMES_VM_V96=/app/tools/hermes-vm/v96/bin/hermes
USER 10001:10001
WORKDIR /out
ENTRYPOINT ["node","/app/src/cli.ts"]
