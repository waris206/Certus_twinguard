# Live testbed, secure mode, with and without the lock held (13 Nov 2026)

The running stack on the testbed laptop (Docker under WSL2): mutual TLS on every machine link
(`bash run.sh secure on`), the docker client signed in, readings signed. **No sensor board was
connected**: the home and away states come from `bash run.sh home` / `away`, which publish signed
readings exactly as the bridge does. Everything else is the real system: QUIC relay, end-to-end
session, gateway, engine, Controller.

`experiments/bench_tunnel.sh --revoke` (N=200 requests 0.2 s apart; through the client container).

| | Lock held (`secure_hold.json`) | Lock not held (`secure_nohold.json`) |
|---|---|---|
| In the home, twin answering locally | 0.9 ms median (p99 1.7) | 0.8 ms (p99 2.2) |
| Through the tunnel, engine on | **18.5 ms** median, p95 22.5, p99 24.9; 200/200 | **10.2 ms**, p95 11.6, p99 12.4; 200/200 |
| Through the tunnel, engine stopped | **0/10 answered** (held packets fail closed) | 200/200 at 10.3 ms |
| Attack: home empty and armed, remote unlocks | **1 sent, 0 reached the lock**: the first unlock was revoked on its own packet and dropped | 2 sent, **1 reached the lock**; the second was dropped 0.38 s after the first |

Holding the lock costs about 8 ms per request (median 18.5 against 10.2 ms): a request is several
held packets, each waiting for its decision (about 2 ms on a reused mutual-TLS connection).

Audit log of the held run: decision 12:51:30.428, enforced and pushed to every gateway 12:51:30.436
(8 ms later); the gateway had already dropped the packet and denied the device locally.

`run1_sync_recorder_secure_hold.*`: the first held run, before the engine's recorder was moved off
the request path. Each record was a file open and append on the Windows-mounted data folder inside
the engine's lock (30-40 ms), 296 held packets missed the 50 ms deadline and were dropped, and TCP
retransmissions put the median at 119 ms and the p99 at 2.2 s. Fixed in commit 23a72ca.

Not measured here: the sensor board's readings live (not connected), the signed reset after a live
step-up (the client recovered by restore and a new sign-in), wide-area latency (everything on one
laptop).
