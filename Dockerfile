# Castle Siege on Temper: one image with temper-serve (vendored, untouched), temper-gateway, a local SeaweedFS
# bucket, the already-admitted Castle Siege bundle, and the static UI. Built by Render straight from this repo.
#
# Stage 1 builds the two Rust binaries in release mode with the toolchain vendor/temper pins (Rust 1.99.1).
FROM rust:1.99.1-bookworm AS build
WORKDIR /src
COPY . .
# temper-serve: the unmodified upstream Temper node.
RUN cd vendor/temper && cargo build --release --locked -p temper-serve
# temper-gateway: our generic WebSocket + static UI layer (this repo's own workspace).
RUN cargo build --release --locked -p temper-gateway

# Stage 2 fetches the SeaweedFS release that tools/run-local.sh uses locally (4.53), pinned by sha256.
FROM debian:bookworm-slim AS seaweed
ARG SEAWEEDFS_VERSION=4.53
ARG SEAWEEDFS_SHA256=d1a7dec9f48d8b33895a0ea8951971defc2dc5312906dcc76fa5a5f74a6ee90d
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && curl -fsSL -o /tmp/weed.tgz "https://github.com/seaweedfs/seaweedfs/releases/download/${SEAWEEDFS_VERSION}/linux_amd64.tar.gz" \
    && echo "${SEAWEEDFS_SHA256}  /tmp/weed.tgz" | sha256sum -c - \
    && tar -xzf /tmp/weed.tgz -C /usr/local/bin weed && chmod +x /usr/local/bin/weed

# Stage 3 is the small runtime image: no compiler, no Quint, no Verus.
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl openssl \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /src/vendor/temper/target/release/temper-serve /usr/local/bin/temper-serve
COPY --from=build /src/target/release/temper-gateway /usr/local/bin/temper-gateway
COPY --from=seaweed /usr/local/bin/weed /usr/local/bin/weed
# node-keys.sh makes each boot's node certificate (read by the entrypoint, never modified).
COPY vendor/temper/tools/first-run/node-keys.sh /app/node-keys.sh
# The bundle admitted at development time (spec + Verus-verified castle_engine WASM + verdict), so the container
# never needs the solvers or Verus.
COPY deploy/admitted/ /app/admitted/
COPY apps/castle-siege-temper/ui/ /app/ui/
COPY docker-entrypoint.sh /app/docker-entrypoint.sh
RUN chmod +x /app/docker-entrypoint.sh

ENV PORT=10000 TEMPER_DATA=/data
EXPOSE 10000
CMD ["/app/docker-entrypoint.sh"]
