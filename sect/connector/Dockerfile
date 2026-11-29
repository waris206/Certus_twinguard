# SecT Connector (Rust/QUIC). Linux only — needs TUN + iptables NAT.
# Run with: privileged (or cap_add NET_ADMIN), device /dev/net/tun, and the
# component dir bind-mounted to /app (for .env.local + public_key.pem).
FROM rust:1-bookworm AS builder
WORKDIR /src
COPY . .
RUN cargo build --release

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
        iproute2 iptables ca-certificates procps \
    && rm -rf /var/lib/apt/lists/*
COPY --from=builder /src/target/release/connector /usr/local/bin/connector
WORKDIR /app
ENTRYPOINT ["/usr/local/bin/connector"]
