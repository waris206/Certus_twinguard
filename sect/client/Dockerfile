# SecT Client (Rust/QUIC). Linux only — needs TUN + `ip route`.
# Run with: privileged (or cap_add NET_ADMIN), device /dev/net/tun, and the
# component dir bind-mounted to /app (for .env.local + public_key.pem + device id).
#
# NOTE: the PKCE login callback server binds 127.0.0.1:8080 inside the container,
# so completing the browser login from the host is awkward. For single-PC use the
# client is usually easier to run directly in WSL (see README.md).
FROM rust:1-bookworm AS builder
WORKDIR /src
COPY . .
RUN cargo build --release

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
        iproute2 ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=builder /src/target/release/client /usr/local/bin/client
WORKDIR /app
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/client"]
