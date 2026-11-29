# SecT Relay (Rust/QUIC). Built binary lives in /usr/local/bin; the relay reads
# .env.local + server.crt/server.key + private_key.pem/public_key.pem from its
# working dir, which docker-compose bind-mounts from the host (so gen-keys.sh
# output is used and no secrets are baked into the image).
FROM rust:1-bookworm AS builder
WORKDIR /src
COPY . .
RUN cargo build --release

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=builder /src/target/release/relay_server /usr/local/bin/relay_server
WORKDIR /app
EXPOSE 4242/udp
ENTRYPOINT ["/usr/local/bin/relay_server"]
