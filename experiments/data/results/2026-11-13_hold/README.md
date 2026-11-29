# What holding a packet costs (13 Nov 2026)

`experiments/bench_hold.py`: every allowed telemetry event of the recorded laboratory day (1,040), in
order, sent to the real engine as a held packet (POST /decide, nothing pending), with the twin's state
snapshots posted as recorded. Loopback, one persistent client, the test laptop (Windows, Python).

| | n | median | p95 | p99 | max | over the 50 ms hold timeout |
|---|---|---|---|---|---|---|
| Plain HTTP | 1,040 | 2.73 ms | 4.28 ms | 5.60 ms | 8.79 ms | 0 |
| Mutual TLS | 1,040 | 3.01 ms | 3.92 ms | 5.04 ms | 24.7 ms | 0 |

The decision itself is about 0.3 ms (paper, Table XII); the rest is the HTTP round trip. Not measured
here: the Rust gateway's own share, and a live end-to-end request with hold on (run `bash run.sh
open` with the lock held and compare with `bench_tunnel.sh`).

    python experiments/bench_hold.py bench_hold.json <pki dir from infra/pki/make_home_ca.sh>
