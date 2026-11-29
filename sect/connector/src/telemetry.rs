//! Telemetry to the CTE (Continuous Trust Engine), in two modes.
//!
//! - `emit()` is fire-and-forget: a `try_send` into a bounded queue, batched and posted to
//!   `/telemetry`. It never blocks or awaits on the packet path; a full queue drops the event
//!   rather than back-pressuring the connector's forwarding loop.
//! - `decide()` is hold-until-decide, for a packet to a high-criticality resource (a resource
//!   with `hold` set). It goes through the same queue, so everything emitted before it is
//!   scored before it, and waits for the engine's decision on `/decide`. The caller drops the
//!   packet unless the answer is ALLOW; no answer within the hold timeout is not ALLOW.

use serde::{Deserialize, Serialize};
use std::sync::OnceLock;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};

const QUEUE_CAP: usize = 1000;
const BATCH_MAX: usize = 50;
const FLUSH_MS: u64 = 500;
const DEFAULT_HOLD_TIMEOUT_MS: u64 = 50;

#[derive(Serialize, Clone, Debug)]
pub struct TelemetryEvent {
    pub ts: u64,
    pub sender_device_id: String,
    pub user_id: String,
    pub resource_id: String,
    pub dst_ip: String,
    pub msg_type: u8,
    pub payload_bytes: usize,
    pub policy_status: String, // "ALLOW" or "DENY"
    // P-10: the sending device's authorisation-token window, as pushed by the
    // Controller. `None` when no window has been pushed for this device yet, which
    // the CTE reads as "no claim", not as a stale credential.
    pub token_iat: Option<u64>,
    pub token_exp: Option<u64>,
    // Packet detail for the engine's live flow statistics: the time in milliseconds (inter-arrival
    // jitter needs better than whole seconds) and the transport ports and protocol. An engine that
    // does not use them ignores them.
    pub ts_ms: u64,
    pub src_port: Option<u16>,
    pub dst_port: Option<u16>,
    pub l4_protocol: String,
}

#[derive(Serialize)]
struct TelemetryBatch {
    events: Vec<TelemetryEvent>,
}

/// Body of POST /decide (cte/contracts.py DecideRequest).
#[derive(Serialize)]
struct DecideRequest {
    pending: Vec<TelemetryEvent>,
    event: TelemetryEvent,
}

#[derive(Deserialize)]
struct DecideResponse {
    decision: String,
    /// false when the engine runs observe-only: it scores and logs but must not act, so the held
    /// packet is forwarded whatever the decision. Absent (an older engine) means enforce.
    #[serde(default = "enforce_by_default")]
    enforce: bool,
}

fn enforce_by_default() -> bool {
    true
}

/// The engine's answer for a held packet.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Allow,
    StepUp,
    Revoke,
    /// No engine configured, the engine unreachable or too slow, or an answer that did not
    /// parse. Not ALLOW: the caller fails closed unless the operator chose otherwise.
    Unavailable,
}

impl Verdict {
    fn parse(decision: &str) -> Verdict {
        match decision {
            "ALLOW" => Verdict::Allow,
            "STEP_UP" => Verdict::StepUp,
            "REVOKE" => Verdict::Revoke,
            _ => Verdict::Unavailable,
        }
    }
}

enum Msg {
    Event(TelemetryEvent),
    Decide(TelemetryEvent, oneshot::Sender<Verdict>),
}

static TX: OnceLock<mpsc::Sender<Msg>> = OnceLock::new();
static HOLD_TIMEOUT: OnceLock<Duration> = OnceLock::new();

/// Initialize telemetry from the `CTE_URL` env var. No default URL: if unset
/// or empty, telemetry is disabled entirely (and every held packet is Unavailable).
pub fn init_from_env() {
    let hold_ms = std::env::var("CTE_HOLD_TIMEOUT_MS").ok().and_then(|v| v.parse().ok())
        .unwrap_or(DEFAULT_HOLD_TIMEOUT_MS);
    let _ = HOLD_TIMEOUT.set(Duration::from_millis(hold_ms));

    let url = match std::env::var("CTE_URL") {
        Ok(u) if !u.is_empty() => u,
        _ => {
            log::info!("[TELEMETRY] CTE_URL not set — telemetry disabled, held resources fail closed");
            return;
        }
    };

    let (tx, rx) = mpsc::channel(QUEUE_CAP);
    let _ = TX.set(tx);

    // Mutual TLS (src/mtls.rs) when CERTUS_TLS_* is set: the engine then answers only the
    // connector certificate on /telemetry and /decide.
    let client = match crate::mtls::from_env().and_then(|f| crate::mtls::reqwest_client(f.as_ref())) {
        Ok(c) => c,
        Err(e) => {
            log::error!("[TELEMETRY] TLS setup failed, telemetry disabled and held resources fail closed: {:#}", e);
            return;
        }
    };
    log::info!("[TELEMETRY] posting batches to {}/telemetry, held packets to {}/decide ({} ms)", url, url, hold_ms);
    tokio::spawn(run_batcher(rx, url, client));
}

/// Enqueue an event. `try_send` only — never awaits, never blocks, never
/// unwraps. A full queue silently drops the event; the data plane must not
/// be slowed by the CTE.
pub fn emit(ev: TelemetryEvent) {
    if let Some(tx) = TX.get() {
        let _ = tx.try_send(Msg::Event(ev));
    }
}

/// Hold-until-decide: score this packet now and return the engine's decision. Bounded by the
/// hold timeout end to end (queueing included), so a slow engine costs one timeout, never a
/// stalled data path.
pub async fn decide(ev: TelemetryEvent) -> Verdict {
    let tx = match TX.get() {
        Some(tx) => tx,
        None => return Verdict::Unavailable,
    };
    let timeout = hold_timeout();
    let (reply_tx, reply_rx) = oneshot::channel();
    let ask = async {
        tx.send(Msg::Decide(ev, reply_tx)).await.ok()?;
        reply_rx.await.ok()
    };
    match tokio::time::timeout(timeout, ask).await {
        Ok(Some(v)) => v,
        _ => Verdict::Unavailable,
    }
}

fn hold_timeout() -> Duration {
    *HOLD_TIMEOUT.get().unwrap_or(&Duration::from_millis(DEFAULT_HOLD_TIMEOUT_MS))
}

async fn run_batcher(mut rx: mpsc::Receiver<Msg>, url: String, client: reqwest::Client) {
    let mut buf: Vec<TelemetryEvent> = Vec::with_capacity(BATCH_MAX);
    let mut ticker = tokio::time::interval(Duration::from_millis(FLUSH_MS));
    loop {
        tokio::select! {
            maybe = rx.recv() => match maybe {
                Some(Msg::Event(ev)) => {
                    buf.push(ev);
                    if buf.len() >= BATCH_MAX { flush(&client, &url, &mut buf).await; }
                }
                Some(Msg::Decide(ev, reply)) => {
                    let verdict = post_decide(&client, &url, &mut buf, ev).await;
                    let _ = reply.send(verdict);  // the caller may have timed out already
                }
                None => { flush(&client, &url, &mut buf).await; break; }
            },
            _ = ticker.tick() => { if !buf.is_empty() { flush(&client, &url, &mut buf).await; } }
        }
    }
}

/// One POST /decide carrying the unflushed buffer, so the engine scores in arrival order.
async fn post_decide(client: &reqwest::Client, url: &str, buf: &mut Vec<TelemetryEvent>,
                     event: TelemetryEvent) -> Verdict {
    let body = DecideRequest { pending: buf.drain(..).collect(), event };
    let endpoint = format!("{}/decide", url);
    let resp = client.post(&endpoint).json(&body).timeout(hold_timeout()).send().await;
    match resp {
        Ok(r) if r.status().is_success() => match r.json::<DecideResponse>().await {
            Ok(d) if !d.enforce => Verdict::Allow,   // observe-only engine: score, never act
            Ok(d) => Verdict::parse(&d.decision),
            Err(e) => { log::warn!("[TELEMETRY] /decide answer did not parse: {}", e); Verdict::Unavailable }
        },
        Ok(r) => { log::warn!("[TELEMETRY] /decide returned {}", r.status()); Verdict::Unavailable }
        Err(e) => { log::warn!("[TELEMETRY] /decide to {} failed: {}", endpoint, e); Verdict::Unavailable }
    }
}

async fn flush(client: &reqwest::Client, url: &str, buf: &mut Vec<TelemetryEvent>) {
    let batch = TelemetryBatch { events: buf.drain(..).collect() };
    let endpoint = format!("{}/telemetry", url);
    let result = client
        .post(&endpoint)
        .json(&batch)
        .timeout(Duration::from_secs(2))
        .send()
        .await;
    // A dead CTE must never affect forwarding — log and move on.
    if let Err(e) = result {
        log::warn!("[TELEMETRY] flush to {} failed: {}", endpoint, e);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> TelemetryEvent {
        TelemetryEvent {
            ts: 1751702400,
            sender_device_id: "dev-frontlock".into(),
            user_id: "alice@home.local".into(),
            resource_id: "r_frontlock".into(),
            dst_ip: "10.0.0.5".into(),
            msg_type: crate::utils::MSG_DATA,
            payload_bytes: 142,
            policy_status: "ALLOW".into(),
            token_iat: Some(1751702000),
            token_exp: Some(1751788800),
            ts_ms: 1751702400123,
            src_port: Some(40000),
            dst_port: Some(8000),
            l4_protocol: "tcp".into(),
        }
    }

    /// The CTE's TelemetryEvent is a frozen pydantic contract
    /// (continuous-trust-engine/cte/contracts.py). Pydantic rejects a batch
    /// outright if a required field is missing, so a rename on either side
    /// silently stops all telemetry rather than failing loudly. Pin the wire
    /// shape here so the break shows up as a failed build instead.
    #[test]
    fn wire_shape_matches_the_cte_contract() {
        let batch = TelemetryBatch { events: vec![sample()] };
        let v: serde_json::Value = serde_json::to_value(&batch).unwrap();
        // `cargo test -- --nocapture` prints the exact bytes the connector puts
        // on the wire, which is what you POST at /telemetry to check interop.
        println!("{}", serde_json::to_string(&batch).unwrap());

        let ev = v.get("events").and_then(|e| e.get(0)).expect("events[0]");
        let mut keys: Vec<&str> = ev.as_object().unwrap().keys().map(|k| k.as_str()).collect();
        keys.sort();
        assert_eq!(
            keys,
            vec!["dst_ip", "dst_port", "l4_protocol", "msg_type", "payload_bytes", "policy_status",
                 "resource_id", "sender_device_id", "src_port", "token_exp", "token_iat",
                 "ts", "ts_ms", "user_id"],
            "field names must match cte/contracts.py TelemetryEvent exactly"
        );

        // The contract documents msg_type 1 as DATA/actuation; the Behaviour and
        // Environment worlds only score events matching it.
        assert_eq!(ev["msg_type"], 1);
        assert_eq!(ev["policy_status"], "ALLOW");
    }

    /// cte/contracts.py DecideRequest: {"pending": [...], "event": {...}}.
    #[test]
    fn decide_request_shape_matches_the_cte_contract() {
        let req = DecideRequest { pending: vec![sample()], event: sample() };
        let v: serde_json::Value = serde_json::to_value(&req).unwrap();
        let mut keys: Vec<&str> = v.as_object().unwrap().keys().map(|k| k.as_str()).collect();
        keys.sort();
        assert_eq!(keys, vec!["event", "pending"]);
        assert_eq!(v["pending"].as_array().unwrap().len(), 1);
        assert_eq!(v["event"]["resource_id"], "r_frontlock");
    }

    #[test]
    fn only_an_explicit_allow_is_allow() {
        assert_eq!(Verdict::parse("ALLOW"), Verdict::Allow);
        assert_eq!(Verdict::parse("STEP_UP"), Verdict::StepUp);
        assert_eq!(Verdict::parse("REVOKE"), Verdict::Revoke);
        assert_eq!(Verdict::parse("allow"), Verdict::Unavailable);
        assert_eq!(Verdict::parse(""), Verdict::Unavailable);
    }

    /// With no engine configured a held packet has no decision, and no decision is not ALLOW.
    #[tokio::test]
    async fn no_engine_means_unavailable() {
        assert_eq!(decide(sample()).await, Verdict::Unavailable);
    }

    /// A one-shot HTTP server: answers the first request with `body` after `delay`, and hands
    /// back the request it received.
    async fn fake_engine(body: &'static str, delay: Duration) -> (String, tokio::task::JoinHandle<String>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let handle = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {   // read headers, then exactly Content-Length bytes of body
                let n = sock.read(&mut chunk).await.unwrap();
                req.extend_from_slice(&chunk[..n]);
                let text = String::from_utf8_lossy(&req).to_string();
                if let Some(end) = text.find("\r\n\r\n") {
                    let len = text.lines().find_map(|l| l.to_ascii_lowercase()
                        .strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap()))
                        .unwrap_or(0);
                    if req.len() >= end + 4 + len { break; }
                }
                if n == 0 { break; }
            }
            tokio::time::sleep(delay).await;
            let resp = format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{}",
                               body.len(), body);
            let _ = sock.write_all(resp.as_bytes()).await;
            String::from_utf8_lossy(&req).to_string()
        });
        (url, handle)
    }

    #[tokio::test]
    async fn decide_sends_the_pending_buffer_first_and_reads_the_verdict() {
        let (url, server) = fake_engine(r#"{"decision":"REVOKE"}"#, Duration::ZERO).await;
        let mut buf = vec![sample(), sample()];
        let v = post_decide(&reqwest::Client::new(), &url, &mut buf, sample()).await;
        assert_eq!(v, Verdict::Revoke);
        assert!(buf.is_empty(), "the pending buffer goes with the held packet, not after it");
        let req = server.await.unwrap();
        assert!(req.starts_with("POST /decide "));
        let body: serde_json::Value = serde_json::from_str(&req[req.find("\r\n\r\n").unwrap() + 4..]).unwrap();
        assert_eq!(body["pending"].as_array().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn an_observe_only_engine_never_drops_a_held_packet() {
        let (url, _server) = fake_engine(r#"{"decision":"REVOKE","enforce":false}"#, Duration::ZERO).await;
        let v = post_decide(&reqwest::Client::new(), &url, &mut Vec::new(), sample()).await;
        assert_eq!(v, Verdict::Allow);
    }

    #[tokio::test]
    async fn a_slow_engine_is_unavailable_not_allow() {
        let (url, _server) = fake_engine(r#"{"decision":"ALLOW"}"#, Duration::from_millis(400)).await;
        let started = std::time::Instant::now();
        let v = post_decide(&reqwest::Client::new(), &url, &mut Vec::new(), sample()).await;
        assert_eq!(v, Verdict::Unavailable);
        assert!(started.elapsed() < Duration::from_millis(300), "bounded by the hold timeout");
    }
}
