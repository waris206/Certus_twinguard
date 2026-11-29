use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use std::fs;
use std::env;
use quinn::{Endpoint, Connection, SendStream, RecvStream};
use rustls::ServerConfig as RustlsServerConfig;
use aes::cipher::{KeyIvInit, BlockDecryptMut, BlockEncryptMut};
use aes::Aes256;
use cbc::Decryptor;
use serde::{Deserialize, Serialize};
use rsa::{RsaPrivateKey, RsaPublicKey, Oaep};
use rsa::pkcs8::{DecodePrivateKey, DecodePublicKey};
use sha2::{Sha256, Digest};
use hex;
use jsonwebtoken::{decode, Algorithm, DecodingKey, Validation};
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use base64::Engine as _;
use uuid::Uuid;
use tokio::sync::Mutex as TokioMutex;

type Aes256CbcDec = Decryptor<Aes256>;

/// Perf/correctness fix: one persistent uni-directional QUIC stream per target device,
/// reused across every forwarded frame, instead of opening a new stream per frame.
/// QUIC guarantees in-order delivery WITHIN a stream but not ACROSS streams opened on the
/// same connection; opening a fresh stream per frame let frames to the same target complete
/// out of order under loss/congestion, which could exceed the receiver's replay window under
/// real network conditions. Reusing one stream per target restores in-order delivery for the
/// whole relay hop and removes repeated per-frame stream-open overhead.
type StreamCache = Arc<TokioMutex<HashMap<String, Arc<TokioMutex<SendStream>>>>>;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    // Load env from .env.local (preferred) or .env so CONTROLLER_PUBLIC_KEY etc. are set
    dotenvy::from_filename(".env.local").ok();
    dotenvy::dotenv().ok();

    let relay_port = env::var("RELAY_PORT").unwrap_or_else(|_| "4242".to_string());
    let addr: SocketAddr = format!("0.0.0.0:{}", relay_port).parse()?;

    let server = RelayServer::new(addr).await?;
    server.run().await?;

    Ok(())
}

#[derive(Debug, Clone)]
pub struct SessionInfo {
    pub device_id: String,
    pub user_id: String,
    pub device_type: String,
    pub session_key: Vec<u8>,
    pub last_seen: u64,
    /// `exp` from the authorising JWT, unix seconds. 0 means the token carried no
    /// expiry. The token is verified once at handshake; storing the claim is what
    /// lets the sweeper below keep enforcing it for the life of the session
    /// instead of only at the moment of admission.
    pub session_exp: u64,
    pub ip: String,
    pub port: String,
}

/// Evicts one session map's dead entries, and drops the matching connection.
///
/// A session is dead when it has gone quiet for longer than the liveness interval,
/// or when the token that authorised it has expired. Before this existed, a session
/// admitted once stayed in the map forever: nothing re-checked `exp`, and nothing
/// removed a peer that simply went away, so the squatting guard in the handshake had
/// to be weakened to a same-user check because a legitimate device could otherwise
/// never reconnect under its own id.
/// Refresh last_seen for every device registered on `conn`. Pings carry no device id, so the
/// session is found by the connection the ping arrived on. The two locks are never held together.
fn touch_sessions_on_connection(
    conn: &Connection,
    streams: &Arc<Mutex<HashMap<String, Connection>>>,
    sessions: &Arc<Mutex<HashMap<String, SessionInfo>>>,
    now: u64,
) {
    let ids: Vec<String> = streams.lock().unwrap().iter()
        .filter(|(_, c)| c.stable_id() == conn.stable_id())
        .map(|(id, _)| id.clone())
        .collect();
    if ids.is_empty() {
        return;
    }
    let mut map = sessions.lock().unwrap();
    for id in ids {
        if let Some(s) = map.get_mut(&id) {
            s.last_seen = now;
        }
    }
}

fn reap_dead_sessions(
    label: &str,
    sessions: &Arc<Mutex<HashMap<String, SessionInfo>>>,
    streams: &Arc<Mutex<HashMap<String, Connection>>>,
    now: u64,
    idle_timeout: u64,
) {
    let mut reaped: Vec<String> = Vec::new();
    {
        let mut map = sessions.lock().unwrap();
        map.retain(|device_id, s| {
            let idle = now.saturating_sub(s.last_seen) > idle_timeout;
            let expired = s.session_exp != 0 && now >= s.session_exp;
            if idle || expired {
                eprintln!(
                    "[RELAY] session evicted: {} {} ({})",
                    label,
                    device_id,
                    if expired { "token expired" } else { "idle" }
                );
                reaped.push(device_id.clone());
                false
            } else {
                true
            }
        });
    }
    if !reaped.is_empty() {
        let mut st = streams.lock().unwrap();
        for id in &reaped {
            st.remove(id);
        }
    }
}

#[derive(Serialize, Deserialize, Debug, Default)]
pub struct Message {
    #[serde(rename = "type")]
    pub msg_type: String,
    
    // Device routing fields (outer packet - for relay routing)
    #[serde(rename = "sender-device-id", skip_serializing_if = "Option::is_none")]
    pub sender_device_id: Option<String>,
    #[serde(rename = "target-device-id", skip_serializing_if = "Option::is_none")]
    pub target_device_id: Option<String>,
    
    // Handshake fields
    #[serde(rename = "device-id", skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(rename = "client-type", skip_serializing_if = "Option::is_none")]
    pub client_type: Option<String>,
    #[serde(rename = "session-key", skip_serializing_if = "Option::is_none")]
    pub session_key: Option<Vec<u8>>,
    #[serde(rename = "session-key-hash", skip_serializing_if = "Option::is_none")]
    pub session_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub access_token: Option<String>,
    
    // Message fields
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<serde_json::Value>,
}

/// T1.3 — dual-stack frame type returned by `read_message`.
/// JSON frames use the existing `Message` struct; binary ver=2 frames carry raw routing info.
enum RawFrame {
    Json(Message),
    BinaryV2 {
        msg_type_byte:    u8,
        sender_device_id: String,  // UUID canonicalized to hyphenated-lowercase
        target_device_id: String,
        raw_body:         Vec<u8>, // entire body (starting with 0x02) for passthrough
    },
}

#[derive(Serialize, Deserialize, Debug)]
pub struct HandshakeData {
    #[serde(rename = "session-key")]
    pub session_key_hex: String,
    #[serde(rename = "session-key-hash")]
    pub session_key_hash: String,
    #[serde(rename = "client-type")]
    pub client_type_enc: String,
    #[serde(rename = "id")]
    pub id_enc: String,
    #[serde(rename = "ip")]
    pub ip_enc: String,
    pub access_token: String,
    pub code_verifier: String,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct MessageData {
    #[serde(rename = "payload")]
    pub payload_hex: String,
    pub access_token: String,
    pub target_ip: String,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct HandshakeResponse {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// Per-sender frame counter for the relay's flood/DoS rate limit: (window_start_unix_sec, count).
type RateLimiter = Arc<Mutex<HashMap<String, (u64, u32)>>>;

pub struct RelayServer {
    endpoint: Endpoint,
    client_sessions: Arc<Mutex<HashMap<String, SessionInfo>>>,
    connector_sessions: Arc<Mutex<HashMap<String, SessionInfo>>>,
    client_streams: Arc<Mutex<HashMap<String, Connection>>>,
    connector_streams: Arc<Mutex<HashMap<String, Connection>>>,
    send_streams: StreamCache,
    rate_limiter: RateLimiter,
    max_frames_per_sec: u32,
    session_idle_timeout_s: u64,
    server_private_key: RsaPrivateKey,
    #[allow(dead_code)]
    server_public_key: RsaPublicKey,
    controller_pubkey_pem: Vec<u8>,
}

impl RelayServer {
    pub async fn new(addr: SocketAddr) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        let server_config = configure_server()?;
        let endpoint = Endpoint::server(server_config, addr)?;

        // Load RSA keys
        let (private_key, public_key) = load_rsa_keys()?;
        // Load controller public key (base64-encoded PEM in CONTROLLER_PUBLIC_KEY)
        let controller_pubkey_b64 = env::var("CONTROLLER_PUBLIC_KEY").map_err(|_| {
            "CONTROLLER_PUBLIC_KEY not found. Set it in .env or .env.local in the relay directory (copy .env.example to .env.local and fill in), or export CONTROLLER_PUBLIC_KEY."
        })?;
        let controller_pubkey_pem = BASE64_STD.decode(controller_pubkey_b64)?;

        // Rate limit: caps forwarded frames per sender per second. Default of 2000/s is well
        // above realistic legitimate load (e.g. four 1080p camera streams at 15 Mbps each
        // is ~5300 pkt/s AGGREGATE, ~1300/s per stream) and well below a flood attack. The
        // relay is zero-knowledge by design and cannot inspect payload legitimacy, but frame
        // RATE per sender is metadata, not content, so counting it doesn't compromise that.
        let max_frames_per_sec: u32 = env::var("RELAY_MAX_FRAMES_PER_SEC")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(2000);

        // How long a session may go without a frame before it is treated as gone.
        // Generous by default: a quiet but live client should not be evicted, and a
        // device that is genuinely absent costs only one sweep interval of delay.
        let session_idle_timeout_s: u64 = env::var("RELAY_SESSION_IDLE_TIMEOUT_S")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(300);

        Ok(RelayServer {
            endpoint,
            client_sessions: Arc::new(Mutex::new(HashMap::new())),
            connector_sessions: Arc::new(Mutex::new(HashMap::new())),
            client_streams: Arc::new(Mutex::new(HashMap::new())),
            connector_streams: Arc::new(Mutex::new(HashMap::new())),
            rate_limiter: Arc::new(Mutex::new(HashMap::new())),
            max_frames_per_sec,
            session_idle_timeout_s,
            send_streams: Arc::new(TokioMutex::new(HashMap::new())),
            server_private_key: private_key,
            server_public_key: public_key,
            controller_pubkey_pem,
        })
    }

    /// Background sweep that keeps `S_active` honest: a session stays in it only
    /// while it is live and its token is unexpired.
    fn spawn_session_sweeper(&self) {
        let client_sessions = self.client_sessions.clone();
        let connector_sessions = self.connector_sessions.clone();
        let client_streams = self.client_streams.clone();
        let connector_streams = self.connector_streams.clone();
        let idle_timeout = self.session_idle_timeout_s;
        let period = std::cmp::max(5, idle_timeout / 4);

        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(period));
            loop {
                ticker.tick().await;
                let now = match SystemTime::now().duration_since(UNIX_EPOCH) {
                    Ok(d) => d.as_secs(),
                    Err(_) => continue,
                };
                reap_dead_sessions("client", &client_sessions, &client_streams, now, idle_timeout);
                reap_dead_sessions("connector", &connector_sessions, &connector_streams, now, idle_timeout);
            }
        });
    }

    pub async fn run(&self) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        println!("Relay QUIC server listening on {}", self.endpoint.local_addr()?);
        println!(
            "Session sweeper active: idle timeout {}s, token expiry enforced continuously",
            self.session_idle_timeout_s
        );
        self.spawn_session_sweeper();
        
        while let Some(conn) = self.endpoint.accept().await {
            let client_sessions = self.client_sessions.clone();
            let connector_sessions = self.connector_sessions.clone();
            let client_streams = self.client_streams.clone();
            let connector_streams = self.connector_streams.clone();
            let send_streams = self.send_streams.clone();
            let rate_limiter = self.rate_limiter.clone();
            let max_frames_per_sec = self.max_frames_per_sec;
            let private_key = self.server_private_key.clone();

            tokio::spawn(async move {
                match conn.await {
                    Ok(connection) => {
                        if let Err(e) = handle_connection(
                            connection,
                            client_sessions,
                            connector_sessions,
                            client_streams,
                            connector_streams,
                            send_streams,
                            rate_limiter,
                            max_frames_per_sec,
                            private_key,
                        ).await {
                            eprintln!("Connection error: {}", e);
                        }
                    }
                    Err(e) => eprintln!("Connection failed: {}", e),
                }
            });
        }
        
        Ok(())
    }
}

async fn handle_connection(
    conn: Connection,
    client_sessions: Arc<Mutex<HashMap<String, SessionInfo>>>,
    connector_sessions: Arc<Mutex<HashMap<String, SessionInfo>>>,
    client_streams: Arc<Mutex<HashMap<String, Connection>>>,
    connector_streams: Arc<Mutex<HashMap<String, Connection>>>,
    send_streams: StreamCache,
    rate_limiter: RateLimiter,
    max_frames_per_sec: u32,
    private_key: RsaPrivateKey,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let remote_addr = conn.remote_address();
    let (ip, port) = parse_socket_addr(remote_addr);

    let (mut send, mut recv) = conn.accept_bi().await?;
    println!("New stream from {}:{}", ip, port);

    loop {
        match read_message(&mut recv).await {
            Ok(frame) => {
                if let Err(e) = process_message(
                    frame,
                    &mut send,
                    &ip,
                    &port,
                    &conn,
                    &client_sessions,
                    &connector_sessions,
                    &client_streams,
                    &connector_streams,
                    &send_streams,
                    &rate_limiter,
                    max_frames_per_sec,
                    &private_key,
                ).await {
                    eprintln!("Error processing message: {}", e);
                }
            }
            Err(_) => {
                println!("Connection closed: {}:{}", ip, port);
                break;
            }
        }
    }
    
    Ok(())
}

async fn read_message(stream: &mut RecvStream) -> Result<RawFrame, Box<dyn std::error::Error + Send + Sync>> {
    let mut length_buf = [0u8; 4];
    stream.read_exact(&mut length_buf).await?;
    let length = u32::from_be_bytes(length_buf) as usize;
    let mut buf = vec![0u8; length];
    stream.read_exact(&mut buf).await?;

    // T1.3 dual-stack: first byte 0x02 → ver=2 binary frame.
    if buf.first() == Some(&0x02) {
        if buf.len() < 38 {
            return Err(format!("ver=2 binary frame too short: {} < 38", buf.len()).into());
        }
        let msg_type_byte = buf[5];
        let sender_id_bytes: [u8; 16] = buf[6..22]
            .try_into()
            .map_err(|_| "sender UUID slice error")?;
        let target_id_bytes: [u8; 16] = buf[22..38]
            .try_into()
            .map_err(|_| "target UUID slice error")?;
        // UUID canonicalization: relay session maps are keyed by hyphenated-lowercase strings.
        let sender_device_id = Uuid::from_bytes(sender_id_bytes).to_string();
        let target_device_id = Uuid::from_bytes(target_id_bytes).to_string();
        // Per-frame trace intentionally omitted here — this is the relay's hottest path and a
        // stdout write (global lock + syscall + formatting) per frame caps throughput. Errors
        // are still logged at their call sites.
        return Ok(RawFrame::BinaryV2 { msg_type_byte, sender_device_id, target_device_id, raw_body: buf });
    }

    // JSON frame (handshake, legacy data, legacy e2e, ping).
    let message_str = String::from_utf8_lossy(&buf);
    if let Ok(json_val) = serde_json::from_str::<serde_json::Value>(&message_str) {
        if let Some(msg_type) = json_val.get("type").and_then(|v| v.as_str()) {
            println!("Received {} message: {}", msg_type, message_str);
        } else {
            println!("Received unknown message type: {}", message_str);
        }
    } else {
        println!("Received malformed message: {}", message_str);
    }
    let msg: Message = match serde_json::from_slice(&buf) {
        Ok(m) => m,
        Err(e) => {
            eprintln!("Deserialization error: {}", e);
            return Err(Box::new(e));
        }
    };
    Ok(RawFrame::Json(msg))
}

async fn write_message(stream: &mut SendStream, msg: &Message) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let data = serde_json::to_vec(msg)?;
    let length = data.len() as u32;
    
    stream.write_all(&length.to_be_bytes()).await?;
    stream.write_all(&data).await?;
    Ok(())
}

async fn process_message(
    frame: RawFrame,
    stream: &mut SendStream,
    ip: &str,
    port: &str,
    conn: &Connection,
    client_sessions: &Arc<Mutex<HashMap<String, SessionInfo>>>,
    connector_sessions: &Arc<Mutex<HashMap<String, SessionInfo>>>,
    client_streams: &Arc<Mutex<HashMap<String, Connection>>>,
    connector_streams: &Arc<Mutex<HashMap<String, Connection>>>,
    send_streams: &StreamCache,
    rate_limiter: &RateLimiter,
    max_frames_per_sec: u32,
    private_key: &RsaPrivateKey,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    match frame {
        RawFrame::Json(msg) => {
            println!("[RELAY] Processing message type: '{}' from {}", msg.msg_type, ip);
            match msg.msg_type.as_str() {
                "handshake" => {
                    handle_handshake(msg, stream, ip, port, conn, client_sessions, connector_sessions, client_streams, connector_streams, private_key).await?;
                }
                // P-30 / P-29: the ver=1 JSON data and handshake path is GONE. It forwarded
                // on a sender id read straight out of the JSON, with no comparison against the
                // connection the frame actually arrived on, so P-17's connection binding -- which
                // only ever went into handle_binary_relay -- was bypassed by simply not setting
                // the first byte to 0x02. Data and handshake frames are binary ver=2 only now;
                // JSON stays for the control messages the relay itself answers (handshake, ping).
                "message" | "e2e_init" | "e2e_response" => {
                    eprintln!(
                        "[RELAY] X rejected legacy JSON '{}' frame from {}:{} -- data and handshake frames must be binary ver=2 (first byte 0x02), fail-closed",
                        msg.msg_type, ip, port
                    );
                }
                "ping" => {
                    // A heartbeat proves the device is alive, so it must keep its session from
                    // being swept as idle. Without this, a gateway that carried no data for
                    // RELAY_SESSION_IDLE_TIMEOUT_S was evicted while still connected and pinging,
                    // and every frame to it failed with "target ... not connected" until restart.
                    let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
                    touch_sessions_on_connection(conn, client_streams, client_sessions, now);
                    touch_sessions_on_connection(conn, connector_streams, connector_sessions, now);
                    handle_ping(msg, stream, client_sessions, connector_sessions, ip, port).await?;
                }
                _ => {
                    println!("Unknown message type: {}", msg.msg_type);
                }
            }
        }
        RawFrame::BinaryV2 { msg_type_byte, sender_device_id, target_device_id, raw_body } => {
            handle_binary_relay(&sender_device_id, &target_device_id, msg_type_byte, raw_body, conn, client_sessions, connector_sessions, client_streams, connector_streams, send_streams, rate_limiter, max_frames_per_sec, ip, port).await?;
        }
    }
    Ok(())
}

/// Frame-rate cap per sender. Fixed 1-second window: returns false (reject) once a sender
/// exceeds `max_per_sec` forwarded frames within the current second. Applies uniformly to
/// both wire versions and all binary msg_types (DATA, E2E_INIT, etc.) since a flood attack
/// via forced E2E_INIT handshakes is exactly as costly to the receiver as a raw DATA flood.
fn check_rate_limit(limiter: &RateLimiter, sender_id: &str, max_per_sec: u32) -> bool {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let mut map = limiter.lock().unwrap();
    // Fast path: existing sender, no allocation. The `.entry()` API would force a
    // `sender_id.to_string()` heap allocation on EVERY frame (its key arg is owned); this is
    // the relay's hottest path, so allocate a key only on the first frame from a new sender.
    if let Some(entry) = map.get_mut(sender_id) {
        if entry.0 != now {
            *entry = (now, 1);
            true
        } else {
            entry.1 += 1;
            entry.1 <= max_per_sec
        }
    } else {
        map.insert(sender_id.to_string(), (now, 1));
        true
    }
}

/// Get the cached uni-stream to `target_device_id`, opening and caching one if none exists yet.
/// Callers must remove the entry from `streams` if a subsequent write on the returned stream
/// fails, so the next call opens a fresh replacement.
/// Keys are "<device>#<connection id>#<category>". Opening a stream for a device's current
/// connection drops the entries left by its earlier connections, so a device that reconnects
/// over and over cannot grow the cache: it holds at most one data and one control stream for
/// its live connection.
fn evict_stale_streams<V>(cache: &mut HashMap<String, V>, key: &str) {
    if let Some((device, rest)) = key.split_once('#') {
        if let Some((conn_id, _)) = rest.split_once('#') {
            let device_prefix = format!("{}#", device);
            let current_prefix = format!("{}#{}#", device, conn_id);
            cache.retain(|k, _| !k.starts_with(&device_prefix) || k.starts_with(&current_prefix));
        }
    }
}

async fn get_or_open_stream(
    streams: &StreamCache,
    target_device_id: &str,
    conn: &Connection,
) -> Result<Arc<TokioMutex<SendStream>>, Box<dyn std::error::Error + Send + Sync>> {
    {
        let cache = streams.lock().await;
        if let Some(s) = cache.get(target_device_id) {
            return Ok(s.clone());
        }
    }
    let send_stream = conn.open_uni().await?;
    let wrapped = Arc::new(TokioMutex::new(send_stream));
    let mut cache = streams.lock().await;
    evict_stale_streams(&mut cache, target_device_id);
    // Another task may have raced us and already inserted one — keep a single logical
    // stream per target rather than clobbering it.
    let entry = cache.entry(target_device_id.to_string()).or_insert(wrapped);
    Ok(entry.clone())
}

async fn handle_handshake(
    msg: Message,
    stream: &mut SendStream,
    ip: &str,
    port: &str,
    conn: &Connection,
    client_sessions: &Arc<Mutex<HashMap<String, SessionInfo>>>,
    connector_sessions: &Arc<Mutex<HashMap<String, SessionInfo>>>,
    client_streams: &Arc<Mutex<HashMap<String, Connection>>>,
    connector_streams: &Arc<Mutex<HashMap<String, Connection>>>,
    private_key: &RsaPrivateKey,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let session_key_enc = msg.session_key.as_ref().ok_or("Missing session-key")?;
    let session_key_hash = msg.session_hash.as_ref().ok_or("Missing session-key-hash")?;
    let access_token = msg.access_token.as_ref().ok_or("Missing access_token")?;
    
    // New device-based routing: device-id is required
    let device_id = msg.device_id.as_ref().ok_or("Missing device-id")?;
    
    // Decrypt session key with safety bounds
    let padding = Oaep::new::<Sha256>();
    
    // Add bounds checking to prevent massive memory allocation
    eprintln!("DEBUG: Session key length: {} bytes", session_key_enc.len());
    if session_key_enc.len() > 4096 { // RSA key size limit
        eprintln!("Session key too large: {} bytes", session_key_enc.len());
        let response = serde_json::json!({"status":"failed","message":"Session key encrypted data too large"});
        let data = serde_json::to_vec(&response)?;
        stream.write_all(&(data.len() as u32).to_be_bytes()).await?;
        stream.write_all(&data).await?;
        return Ok(());
    }
    
    eprintln!("DEBUG: About to attempt RSA decryption...");
    let session_key = match private_key.decrypt(padding, session_key_enc) {
        Ok(key) => {
            eprintln!("DEBUG: RSA decryption successful! Key length: {} bytes", key.len());
            key
        },
        Err(e) => {
            eprintln!("RSA decryption failed: {}", e);
            let response = serde_json::json!({"status":"failed","message":"Session key decryption failed"});
            let data = serde_json::to_vec(&response)?;
            stream.write_all(&(data.len() as u32).to_be_bytes()).await?;
            stream.write_all(&data).await?;
            return Ok(());
        }
    };
    
    // Validate decrypted session key size (should be ~32 bytes for AES-256)
    if session_key.len() > 512 || session_key.len() == 0 {
        eprintln!("Invalid session key size: {} bytes", session_key.len());
        let response = serde_json::json!({"status":"failed","message":"Invalid session key size"});
        let data = serde_json::to_vec(&response)?;
        stream.write_all(&(data.len() as u32).to_be_bytes()).await?;
        stream.write_all(&data).await?;
        return Ok(());
    }
    
    eprintln!("DEBUG: About to calculate hash...");
    let calc_hash = hex::encode(Sha256::digest(&session_key));
    eprintln!("DEBUG: Hash calculated successfully!");
    eprintln!("DEBUG: Hash comparison - Calculated: {}, Received: {}", calc_hash, session_key_hash);
    if &calc_hash != session_key_hash {
        eprintln!("DEBUG: Hash mismatch detected!");
        let response = serde_json::json!({"status":"failed","message":"Session key hash mismatch"});
        let data = serde_json::to_vec(&response)?;
        stream.write_all(&(data.len() as u32).to_be_bytes()).await?;
        stream.write_all(&data).await?;
        return Ok(());
    }
    eprintln!("DEBUG: Hash verification passed!");

    // Verify JWT and extract user id
    eprintln!("DEBUG: About to start JWT verification...");
    let controller_pubkey_b64 = env::var("CONTROLLER_PUBLIC_KEY").unwrap_or_default();
    eprintln!("DEBUG: Controller pubkey length: {} chars", controller_pubkey_b64.len());
    if controller_pubkey_b64.is_empty() {
        eprintln!("DEBUG: Warning - CONTROLLER_PUBLIC_KEY is empty!");
    }
    let controller_pubkey_pem = BASE64_STD.decode(controller_pubkey_b64)?;
    eprintln!("DEBUG: PEM decoded successfully: {} bytes", controller_pubkey_pem.len());
    let decoding_key = DecodingKey::from_rsa_pem(&controller_pubkey_pem)?;
    eprintln!("DEBUG: Decoding key created successfully");
    let validation = Validation::new(Algorithm::RS256);
    eprintln!("DEBUG: Validation created successfully");
    // Do not validate issuer/audience here unless configured
    eprintln!("DEBUG: About to decode JWT token...");
    let token_data: jsonwebtoken::TokenData<serde_json::Value> = decode(access_token, &decoding_key, &validation)?;
    eprintln!("DEBUG: JWT decoded successfully!");
    let claims = token_data.claims;
    eprintln!("DEBUG: Claims extracted successfully");
    let user_id = claims.get("id").and_then(|v| v.as_str()).ok_or("id not found in token")?.to_string();
    eprintln!("DEBUG: User ID extracted successfully: {}", user_id);

    // T10: device_id here comes from the untrusted handshake JSON, not from the JWT —
    // the JWT proves a valid USER, not which device this connection is entitled to be.
    // Without this check, ANY valid JWT can silently overwrite ANY existing device_id's
    // session (HashMap::insert has no ownership check). Two rejections, in order of how
    // much they prove:
    //   1. A DIFFERENT user claiming a registered device_id is always squatting.
    //   2. The same user claiming a device_id that is still held by a LIVE connection is
    //      a duplicate, not a reconnect — one enrolled identifier, one session at a time.
    // (2) used to be impossible to enforce: nothing removed dead sessions, so a hard
    // reject would have locked a legitimate device out of its own reconnect forever.
    // The sweeper reaps stale entries now, and QUIC reports a peer that went away, so the
    // liveness of the STORED connection is what the check keys on rather than the mere
    // presence of a map entry. A genuine reconnect (WiFi drop, app restart) hits a
    // connection whose close_reason is set, or re-uses the same connection, and proceeds.
    let existing_user_id = client_sessions.lock().unwrap().get(device_id).map(|s| s.user_id.clone())
        .or_else(|| connector_sessions.lock().unwrap().get(device_id).map(|s| s.user_id.clone()));
    if let Some(existing_uid) = existing_user_id {
        if existing_uid != user_id {
            eprintln!(
                "[RELAY] ✗ device_id {} squatting attempt: already bound to user {}, rejecting registration from user {} (fail-closed)",
                device_id, existing_uid, user_id
            );
            let response = serde_json::json!({"status":"failed","message":"Device ID already registered to a different user"});
            let data = serde_json::to_vec(&response)?;
            stream.write_all(&(data.len() as u32).to_be_bytes()).await?;
            stream.write_all(&data).await?;
            return Ok(());
        }

        // P-11: same user — accept only if whatever connection currently holds this
        // device_id is gone, or is this very connection re-handshaking.
        let held_by = {
            let clients = client_streams.lock().unwrap();
            if let Some(c) = clients.get(device_id) {
                Some((c.stable_id(), c.close_reason().is_some()))
            } else {
                drop(clients);
                let connectors = connector_streams.lock().unwrap();
                connectors.get(device_id).map(|c| (c.stable_id(), c.close_reason().is_some()))
            }
        };
        if let Some((held_conn_id, closed)) = held_by {
            if !closed && held_conn_id != conn.stable_id() {
                eprintln!(
                    "[RELAY] ✗ device_id {} is already live on another connection (user {}) — rejecting duplicate registration from {}:{} (fail-closed)",
                    device_id, user_id, ip, port
                );
                let response = serde_json::json!({"status":"failed","message":"Device ID already active on another connection"});
                let data = serde_json::to_vec(&response)?;
                stream.write_all(&(data.len() as u32).to_be_bytes()).await?;
                stream.write_all(&data).await?;
                return Ok(());
            }
        }
    }

    // Determine device type: handshake "client-type" takes precedence, else JWT "type", else "client"
    let device_type = msg.client_type.as_deref()
        .or_else(|| claims.get("type").and_then(|v| v.as_str()))
        .unwrap_or("client")
        .to_string();
    eprintln!("DEBUG: Device type determined: {}", device_type);

    // Store session keyed by device_id
    eprintln!("DEBUG: About to store session...");
    let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
    eprintln!("DEBUG: SystemTime obtained successfully");
    // Keep the token's expiry with the session. `Validation` already rejected an
    // expired token at this point, but only at this point; the sweeper needs the
    // claim to keep enforcing it afterwards.
    let session_exp = claims.get("exp").and_then(|v| v.as_u64()).unwrap_or(0);
    let info = SessionInfo {
        device_id: device_id.clone(),
        user_id: user_id.clone(),
        device_type: device_type.clone(),
        session_key: session_key.clone(),
        last_seen: now,
        session_exp,
        ip: ip.to_string(),
        port: port.to_string(),
    };
    eprintln!("DEBUG: SessionInfo created successfully");
    eprintln!("DEBUG: About to check device type: {}", device_type);
    if device_type == "client" {
        eprintln!("DEBUG: Processing as client...");
        eprintln!("DEBUG: About to lock client_sessions...");
        client_sessions.lock().unwrap().insert(device_id.clone(), info);
        eprintln!("DEBUG: client_sessions lock completed!");
        eprintln!("DEBUG: About to lock client_streams...");
        client_streams.lock().unwrap().insert(device_id.clone(), conn.clone());
        eprintln!("DEBUG: client_streams lock completed!");
    } else if device_type == "connector" {
        eprintln!("DEBUG: Processing as connector...");
        eprintln!("DEBUG: About to lock connector_sessions...");
        connector_sessions.lock().unwrap().insert(device_id.clone(), info);
        eprintln!("DEBUG: connector_sessions lock completed!");
        eprintln!("DEBUG: About to lock connector_streams...");
        connector_streams.lock().unwrap().insert(device_id.clone(), conn.clone());
        eprintln!("DEBUG: connector_streams lock completed!");
    }

    // Respond success
    eprintln!("DEBUG: About to send success response...");
    let response = serde_json::json!({"status":"success"});
    eprintln!("DEBUG: JSON response created!");
    let data = serde_json::to_vec(&response)?;
    eprintln!("DEBUG: Response serialized to bytes!");
    eprintln!("DEBUG: About to write length header...");
    stream.write_all(&(data.len() as u32).to_be_bytes()).await?;
    eprintln!("DEBUG: Length header written!");
    eprintln!("DEBUG: About to write response data...");
    stream.write_all(&data).await?;
    eprintln!("DEBUG: Response data written!");
    eprintln!("DEBUG: Handshake completed successfully!");
    Ok(())
}

/// T1.3 — route a ver=2 binary frame to the target device.
/// The relay forwards `raw_body` byte-for-byte (zero-knowledge: only the 38-byte header is read).
async fn handle_binary_relay(
    sender_device_id: &str,
    target_device_id: &str,
    msg_type_byte: u8,
    raw_body: Vec<u8>,
    conn: &Connection,
    client_sessions: &Arc<Mutex<HashMap<String, SessionInfo>>>,
    connector_sessions: &Arc<Mutex<HashMap<String, SessionInfo>>>,
    client_streams: &Arc<Mutex<HashMap<String, Connection>>>,
    connector_streams: &Arc<Mutex<HashMap<String, Connection>>>,
    send_streams: &StreamCache,
    rate_limiter: &RateLimiter,
    max_frames_per_sec: u32,
    ip: &str,
    port: &str,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    // Verify sender is registered and obtain its device type.
    let sender_device_type: Option<String> = {
        let clients = client_sessions.lock().unwrap();
        if let Some(s) = clients.get(sender_device_id) {
            Some(s.device_type.clone())
        } else {
            drop(clients);
            let connectors = connector_sessions.lock().unwrap();
            connectors.get(sender_device_id).map(|s| s.device_type.clone())
        }
    };

    if sender_device_type.is_none() {
        eprintln!("[RELAY-V2] Unknown sender device: {}", sender_device_id);
        return Ok(());
    }

    // Connection binding. `sender_device_id` above was READ OUT OF THE FRAME HEADER, so on its
    // own "is it registered" only proves the id names some registered device, not that this
    // peer is that device. Any peer holding an open connection could put another registered
    // device's id in the header and have the frame forwarded under it, and would also consume
    // that device's rate budget and overwrite its last_seen/ip/port below.
    //
    // The handshake stored the connection each device registered on, so the check is a
    // comparison of `stable_id`, which is unique per QUIC connection and shared by clones.
    // A device that re-handshakes on a new connection overwrites the stored one, so frames
    // still in flight on the old connection are dropped here, which is the intended outcome.
    //
    // This runs BEFORE the rate limiter deliberately: a spoofed id must not be able to spend
    // the impersonated device's budget on the way to being rejected.
    let bound_conn_id: Option<usize> = {
        let clients = client_streams.lock().unwrap();
        if let Some(c) = clients.get(sender_device_id) {
            Some(c.stable_id())
        } else {
            drop(clients);
            let connectors = connector_streams.lock().unwrap();
            connectors.get(sender_device_id).map(|c| c.stable_id())
        }
    };
    if bound_conn_id != Some(conn.stable_id()) {
        eprintln!(
            "[RELAY-V2] ✗ sender {} claimed on a connection it is not bound to (from {}:{}) — dropping frame, fail-closed",
            sender_device_id, ip, port
        );
        return Ok(());
    }

    // Flood/DoS guard: caps forwarded frames per sender per second, applied uniformly to
    // DATA and control frames (E2E_INIT etc.) — a forced-handshake flood is exactly as
    // costly to the receiver as a raw DATA flood. See check_rate_limit doc comment.
    if !check_rate_limit(rate_limiter, sender_device_id, max_frames_per_sec) {
        eprintln!("[RELAY-V2] ✗ Rate limit exceeded for sender {} — frame dropped (fail-closed against flood)", sender_device_id);
        return Ok(());
    }

    // Find target QUIC connection.
    let target_conn: Option<Connection> = {
        let clients = client_streams.lock().unwrap();
        if let Some(c) = clients.get(target_device_id) {
            Some(c.clone())
        } else {
            drop(clients);
            let connectors = connector_streams.lock().unwrap();
            connectors.get(target_device_id).cloned()
        }
    };

    if let Some(conn) = target_conn {
        // Reuse one persistent uni-stream per (target, category) instead of opening a new
        // stream per frame. Category split (control vs bulk DATA) avoids reintroducing
        // head-of-line blocking: QUIC guarantees in-order delivery WITHIN one stream, so a
        // single stream carrying both a stalled bulk video frame and a time-sensitive
        // E2E_INIT/PING would hold the latter hostage behind retransmission of the former.
        // Splitting by category keeps DATA's ordering guarantee (the original fix) while
        // no longer coupling control-frame latency to bulk-frame loss. This does not solve
        // priority WITHIN the DATA category itself (e.g. urgent command vs bulk video both
        // being msg_type=DATA) — the relay is zero-knowledge and cannot see inside DATA's
        // encrypted payload to tell them apart; that needs a wire-format priority field,
        // out of scope for this pass.
        // 0x01 == MSG_DATA (client/connector utils.rs); relay has no shared crate with them,
        // so the constant is duplicated here as a literal rather than invented as a fake import.
        const MSG_DATA_BYTE: u8 = 0x01;
        // The key includes the target's connection id. Keyed by device alone, a device that
        // reconnected kept receiving frames on a stream that belonged to its old, dead
        // connection, so replies were lost until a write happened to fail (found in the
        // live run of 16 Oct 2026). Old entries are dropped in get_or_open_stream.
        let stream_key = format!("{}#{}#{}", target_device_id, conn.stable_id(), if msg_type_byte == MSG_DATA_BYTE { "data" } else { "ctrl" });
        match get_or_open_stream(send_streams, &stream_key, &conn).await {
            Ok(stream_lock) => {
                let mut send_stream = stream_lock.lock().await;
                let len = (raw_body.len() as u32).to_be_bytes();
                if let Err(e) = send_stream.write_all(&len).await {
                    eprintln!("[RELAY-V2] write length prefix failed: {}", e);
                    drop(send_stream);
                    send_streams.lock().await.remove(&stream_key);
                    return Ok(());
                }
                if let Err(e) = send_stream.write_all(&raw_body).await {
                    eprintln!("[RELAY-V2] write body failed: {}", e);
                    drop(send_stream);
                    send_streams.lock().await.remove(&stream_key);
                    return Ok(());
                }
                drop(send_stream);
                // Per-frame success trace omitted (hot path — see read_message comment).
            }
            Err(e) => {
                eprintln!("[RELAY-V2] Failed to open/reuse stream to {}: {}", target_device_id, e);
            }
        }
    } else {
        eprintln!("[RELAY-V2] ✗ target {} not connected", target_device_id);
    }

    // Update sender last-seen timestamp.
    let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
    match sender_device_type.as_deref() {
        Some("client") => {
            if let Some(s) = client_sessions.lock().unwrap().get_mut(sender_device_id) {
                s.last_seen = now;
                s.ip = ip.to_string();
                s.port = port.to_string();
            }
        }
        Some("connector") => {
            if let Some(s) = connector_sessions.lock().unwrap().get_mut(sender_device_id) {
                s.last_seen = now;
                s.ip = ip.to_string();
                s.port = port.to_string();
            }
        }
        _ => {}
    }
    Ok(())
}

async fn handle_ping(
    msg: Message,
    stream: &mut SendStream,
    _client_sessions: &Arc<Mutex<HashMap<String, SessionInfo>>>,
    _connector_sessions: &Arc<Mutex<HashMap<String, SessionInfo>>>,
    _ip: &str,
    _port: &str,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    // Ping now requires device-id or we can infer from context if we had connection tracking
    // For now, let's assume the ping message might still have some ID or we just respond
    
    // In the new model, we should probably require device-id in ping too, 
    // but the current struct definition has it as optional.
    // Let's just respond with pong for now.
    
    let data = msg.data.unwrap_or(serde_json::Value::Null);
    
    let response = serde_json::json!({
        "type": "pong",
        "data": data
    });
    
    let data = serde_json::to_vec(&response)?;
    let len = data.len() as u32;
    stream.write_all(&len.to_be_bytes()).await?;
    stream.write_all(&data).await?;
    
    Ok(())
}

// Helper functions
fn configure_server() -> Result<quinn::ServerConfig, Box<dyn std::error::Error + Send + Sync>> {
    let cert = fs::read("server.crt")?;
    let key = fs::read("server.key")?;
    
    let certs = rustls_pemfile::certs(&mut &cert[..])?;
    let cert_chain = certs.into_iter()
        .map(rustls::Certificate)
        .collect();
    
    let mut keys = rustls_pemfile::pkcs8_private_keys(&mut &key[..])?;
        
    let mut server_config = RustlsServerConfig::builder()
        .with_safe_defaults()
        .with_no_client_auth()
        .with_single_cert(cert_chain, rustls::PrivateKey(keys.remove(0)))?;
    
    // Configure ALPN protocol to match clients/connectors
    server_config.alpn_protocols = vec![b"sect-v1".to_vec()];
        
    Ok(quinn::ServerConfig::with_crypto(Arc::new(server_config)))
}

fn load_rsa_keys() -> Result<(RsaPrivateKey, RsaPublicKey), Box<dyn std::error::Error + Send + Sync>> {
    let priv_pem = fs::read_to_string("private_key.pem")?;
    let pub_pem = fs::read_to_string("public_key.pem")?;
    let private_key = RsaPrivateKey::from_pkcs8_pem(&priv_pem)?;
    let public_key = RsaPublicKey::from_public_key_pem(&pub_pem)?;
    Ok((private_key, public_key))
}

fn parse_socket_addr(addr: SocketAddr) -> (String, String) {
    (addr.ip().to_string(), addr.port().to_string())
}

fn encrypt_aes_to_hex(data: &[u8], key: &[u8]) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
    let iv = [0u8; 16]; // Fixed IV for now (should be random in prod)
    let mut buf = vec![0u8; data.len() + 16];
    let len = data.len();
    buf[..len].copy_from_slice(data);
    let ct = cbc::Encryptor::<aes::Aes256>::new(key.into(), &iv.into())
        .encrypt_padded_mut::<block_padding::Pkcs7>(&mut buf, len)
        .map_err(|e| format!("Encryption error: {:?}", e))?;
    Ok(hex::encode(ct))
}

fn decrypt_aes_from_hex(hex_data: &str, key: &[u8]) -> Result<Vec<u8>, Box<dyn std::error::Error + Send + Sync>> {
    let ct = hex::decode(hex_data)?;
    let iv = [0u8; 16];
    let mut buf = ct.clone();
    let pt = cbc::Decryptor::<aes::Aes256>::new(key.into(), &iv.into())
        .decrypt_padded_mut::<block_padding::Pkcs7>(&mut buf)
        .map_err(|e| format!("Decryption error: {:?}", e))?;
    Ok(pt.to_vec())
}
#[cfg(test)]
mod proof_tests {
    use super::*;

    /// A device that reconnects leaves only its current connection's streams in the cache;
    /// other devices' entries are untouched.
    #[test]
    fn proof_stream_cache_drops_old_connections_of_same_device() {
        let mut cache: HashMap<String, u8> = HashMap::new();
        for k in ["devA#1#data", "devA#1#ctrl", "devA#2#data", "devB#7#data"] {
            cache.insert(k.to_string(), 0);
        }
        evict_stale_streams(&mut cache, "devA#3#data");
        let mut left: Vec<_> = cache.keys().cloned().collect();
        left.sort();
        assert_eq!(left, vec!["devB#7#data".to_string()]);

        cache.insert("devA#3#data".to_string(), 0);
        evict_stale_streams(&mut cache, "devA#3#ctrl");
        assert!(cache.contains_key("devA#3#data"), "same connection, other category is kept");
        assert!(cache.contains_key("devB#7#data"));
    }

    /// V7 fix: the relay caps forwarded frames per sender per second. The first
    /// `max` frames in a window are accepted; the next is rejected (flood absorbed);
    /// a different sender keeps its own independent budget.
    #[test]
    fn proof_rate_limit_caps_flood_per_sender() {
        let limiter: RateLimiter = Arc::new(Mutex::new(HashMap::new()));
        let max = 5u32;
        for i in 0..max {
            assert!(check_rate_limit(&limiter, "attacker", max),
                "frame {} under the limit must be accepted", i);
        }
        assert!(!check_rate_limit(&limiter, "attacker", max),
            "the frame over the limit must be rejected (flood capped)");
        assert!(check_rate_limit(&limiter, "honest-device", max),
            "a different sender has its own independent budget");
    }
}
