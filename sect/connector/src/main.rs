//! Main entry point for the Rust connector

mod telemetry;
mod mtls;
mod tuntap;
mod utils;
mod websocket;

use anyhow::Result;
use websocket::{ConnectorWebSocket, ControllerEvent};
use std::collections::HashMap;
use std::env;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::sync::Mutex;
use utils::{Resource, Policy, User};
use tuntap::{TunManager, enable_ip_forwarding};

use rustls_native_certs::load_native_certs;
use rustls::client::ServerCertVerifier;
use rustls::{Certificate, ServerName};
use std::time::SystemTime;
use std::sync::mpsc::{Sender, Receiver, channel};
use std::time::Instant;
use serde_json::Value;
use base64::engine::general_purpose::URL_SAFE;
use base64::Engine;
use utils::set_refresh_token;
use tokio::sync::mpsc as tokio_mpsc;
use std::sync::Mutex as StdMutex;
use std::path::Path;
use std::fs;
use uuid::Uuid;

/// Get or create persistent device ID
fn get_or_create_device_id() -> Result<String> {
    let device_id_path = "device_id.txt";
    
    // Try to load existing device ID
    if Path::new(device_id_path).exists() {
        let device_id = fs::read_to_string(device_id_path)?
            .trim()
            .to_string();
        
        if !device_id.is_empty() {
            println!("[DEVICE] Loaded existing device ID: {}", device_id);
            return Ok(device_id);
        }
    }
    
    // Generate new device ID
    let device_id = Uuid::new_v4().to_string();
    fs::write(device_id_path, &device_id)?;
    println!("[DEVICE] Generated new device ID: {}", device_id);
    
    Ok(device_id)
}

// Define update messages for channel
#[derive(Debug)]
enum UpdateMessage {
    InitResources(HashMap<String, Resource>),
    InitUsers(HashMap<String, User>, HashMap<String, String>, std::collections::HashSet<String>),
    InitPolicies(HashMap<String, Policy>),
    // Add more as needed (update/insert/delete)
}

// --- State update helper functions ---
fn update_resource_mappings(resources: &HashMap<String, Resource>, resource_address_to_id: &mut HashMap<String, String>) {
    resource_address_to_id.clear();
    for (id, resource) in resources.iter() {
        resource_address_to_id.insert(resource.address.clone(), id.clone());
    }
}

fn update_user_mappings(users: &HashMap<String, User>, ip_to_user: &mut HashMap<String, String>, groups: &mut std::collections::HashSet<String>) {
    ip_to_user.clear();
    groups.clear();
    for (id, user) in users.iter() {
        ip_to_user.insert(user.ip.clone(), id.clone());
        for group in &user.groups {
            groups.insert(group.clone());
        }
    }
}

fn remove_resource(resource_id: &str, resources: &mut HashMap<String, Resource>, resource_address_to_id: &mut HashMap<String, String>, policies: &mut HashMap<String, Policy>) {
    resources.remove(resource_id);
    resource_address_to_id.retain(|_, v| v != resource_id);
    for policy in policies.values_mut() {
        policy.resource_ids.retain(|rid| rid != resource_id);
    }
}

fn remove_user(user_id: &str, users: &mut HashMap<String, User>, ip_to_user: &mut HashMap<String, String>, groups: &mut std::collections::HashSet<String>, policies: &mut HashMap<String, Policy>) {
    users.remove(user_id);
    ip_to_user.retain(|_, v| v != user_id);
    for policy in policies.values_mut() {
        if policy.policy_type == "user" {
            policy.ids.retain(|id| id != user_id);
        }
    }
    // Rebuild groups set
    groups.clear();
    for user in users.values() {
        for group in &user.groups {
            groups.insert(group.clone());
        }
    }
}

fn remove_policy(policy_id: &str, policies: &mut HashMap<String, Policy>) {
    policies.remove(policy_id);
}

fn check_and_log_missing_users_groups(policy: &Policy, users: &HashMap<String, User>, groups: &std::collections::HashSet<String>) {
    if policy.policy_type == "user" {
        let missing: Vec<_> = policy.ids.iter().filter(|id| !users.contains_key(*id)).collect();
        if !missing.is_empty() {
            log::warn!("Missing users for policy: {:?}", missing);
            // Placeholder: emit fetch event for users
        }
    } else if policy.policy_type == "group" {
        let missing: Vec<_> = policy.ids.iter().filter(|id| !groups.contains(*id)).collect();
        if !missing.is_empty() {
            log::warn!("Missing groups for policy: {:?}", missing);
            // Placeholder: emit fetch event for groups
        }
    }
}

// --- Hoisted to true module scope (previously nested inside main()'s reconnection
// loop). A real rustc scoping quirk meant items declared inside that loop block were
// invisible from sibling closures in main() (e.g. the WS-event-handler task) even
// though item order doesn't normally matter in Rust -- items are only visible within
// their own enclosing block and its descendants, and that loop was a sibling block,
// not an ancestor, of the WS-event-handler closure. DENIED_DEVICES/STEP_UP_PENDING
// below used to be Arc<Mutex<HashSet>> params threaded through every call site to
// work around exactly this; now they're ordinary statics, visible everywhere. ---

/// Per-sender E2E session held by the connector (responder).
/// HKDF-SHA256 + ChaCha20-Poly1305, direction-split keys. There is one wire version now:
/// the ver=1 SHA-256 + AES-CBC session and its symmetric `legacy_key` went with P-29.
///   Connector is the responder: sends on k_s2c / iv_s2c, receives on k_c2s / iv_c2s.
struct E2eSession {
    send_key:     [u8; 32],
    send_iv:      [u8; 12],
    recv_key:     [u8; 32],
    recv_iv:      [u8; 12],
    send_counter: u64,
    recv_window:  utils::ReplayWindow,
}

impl E2eSession {
    fn v2_responder(keys: &utils::E2eKeys) -> Self {
        E2eSession {
            send_key: keys.k_s2c, send_iv: keys.iv_s2c,
            recv_key: keys.k_c2s, recv_iv: keys.iv_c2s,
            send_counter: 0, recv_window: utils::ReplayWindow::new(),
        }
    }
}

// Global E2E sessions map: Sender Device ID -> E2eSession
lazy_static::lazy_static! {
    static ref E2E_SESSIONS: Mutex<HashMap<String, E2eSession>> = Mutex::new(HashMap::new());
    // Learned client IP -> device ID for routing response packets (when user.device_id not in init_users)
    static ref CLIENT_IP_MAP: std::sync::Mutex<HashMap<String, String>> = std::sync::Mutex::new(HashMap::new());
    // CTE enforcement: device_ids pushed live via "revoke_device" after a REVOKE trust decision.
    // Checked before anything else in handle_binary_relay_message.
    static ref DENIED_DEVICES: Mutex<std::collections::HashSet<String>> = Mutex::new(std::collections::HashSet::new());
    // CTE STEP_UP enforcement: device_ids awaiting a forced E2E session eviction. Populated by
    // the WS-event-handler task, drained by handle_binary_relay_message on next contact.
    static ref STEP_UP_PENDING: Mutex<std::collections::HashSet<String>> = Mutex::new(std::collections::HashSet::new());
    // P-10: device_id -> (token_iat, token_exp), pushed by the Controller over the same
    // control-plane channel that carries policies and revocations. Read only when building a
    // telemetry record; it never gates a frame, so a device with no known window keeps
    // working and the Identity world's freshness sub-signal stays neutral for it.
    static ref SESSION_WINDOWS: Mutex<HashMap<String, (u64, u64)>> = Mutex::new(HashMap::new());
    // P-28: bounded per-sender history of session_ids already accepted in an E2E_INIT.
    static ref SEEN_SESSION_IDS: Mutex<HashMap<String, std::collections::VecDeque<[u8; 32]>>> =
        Mutex::new(HashMap::new());
}

/// P-28: reject a replayed E2E_INIT.
///
/// The initiator signs (session_id, ephemeral_pub) and nothing in that tuple is fresh from
/// the CONNECTOR's point of view, so a recorded E2E_INIT stays valid forever. Because
/// E2E_SESSIONS.insert OVERWRITES, replaying one destroys the live session of the
/// legitimate client, whose next data frame then has no key and fails closed. The attacker
/// learns nothing -- it cannot compute either shared secret -- but it can do this as often
/// as it likes. ProVerif found it: injective agreement on certus_e2e.pv failed while the
/// non-injective form held, which is the signature of a replay.
///
/// Same idea as the sliding ReplayWindow in utils.rs, one level up: there it is frame
/// counters within a session, here it is session ids within a sender.
///
/// ponytail: 64 ids per sender, so an attacker holding an E2E_INIT older than the last 64
/// from that device can still replay it once. Closing that properly means the connector
/// contributing a nonce before the client commits, which costs a round trip on every
/// session setup; this costs a comparison.
const SESSION_ID_HISTORY: usize = 64;

/// At most one E2E_RESET per sender in this interval: a sender streaming into a dropped session
/// sends many frames, and one reset is enough.
const RESET_MIN_INTERVAL: std::time::Duration = std::time::Duration::from_secs(2);

lazy_static::lazy_static! {
    static ref LAST_RESET_SENT: Mutex<HashMap<String, std::time::Instant>> = Mutex::new(HashMap::new());
}

/// Ask `target` to drop its end-to-end session and handshake again (utils::MSG_E2E_RESET), signed
/// with this connector's identity key. Best effort: a failure to send only means the sender's next
/// frame fails again, and the reset is retried then.
async fn send_e2e_reset(relay_tx: &tokio_mpsc::Sender<Vec<u8>>, my_device_id: &str, target: &str) {
    {
        let mut last = LAST_RESET_SENT.lock().await;
        let now = std::time::Instant::now();
        if last.get(target).is_some_and(|t| now.duration_since(*t) < RESET_MIN_INTERVAL) {
            return;
        }
        last.insert(target.to_string(), now);
    }
    let (Ok(me), Ok(them)) = (utils::uuid_to_bytes(my_device_id), utils::uuid_to_bytes(target)) else { return };
    let sk = match utils::load_or_create_identity_key("identity_key.bin") {
        Ok(sk) => sk,
        Err(e) => { log::error!("[E2E] reset to {} not signed, identity key: {}", target, e); return; }
    };
    let ts = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let mut opaque = Vec::with_capacity(72);
    opaque.extend_from_slice(&ts.to_be_bytes());
    opaque.extend_from_slice(&utils::sign_reset(&sk, &them, ts));
    let body = utils::encode_outer_frame(utils::MSG_E2E_RESET, &me, &them, &opaque);
    let mut framed = (body.len() as u32).to_be_bytes().to_vec();
    framed.extend_from_slice(&body);
    if relay_tx.send(framed).await.is_ok() {
        log::warn!("[E2E] asked {} to handshake again (signed reset)", target);
    }
}

/// A held packet with no engine decision (engine down, slow, or not configured) is dropped
/// unless the operator sets CTE_HOLD_FAIL_OPEN=1, trading the lock's safety for its availability.
fn hold_fails_open() -> bool {
    static OPEN: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *OPEN.get_or_init(|| std::env::var("CTE_HOLD_FAIL_OPEN").map(|v| v == "1").unwrap_or(false))
}

async fn session_id_is_fresh(sender_id: &str, session_id: &[u8; 32]) -> bool {
    let mut map = SEEN_SESSION_IDS.lock().await;
    let hist = map.entry(sender_id.to_string()).or_default();
    if hist.contains(session_id) {
        return false;
    }
    if hist.len() >= SESSION_ID_HISTORY {
        hist.pop_front();
    }
    hist.push_back(*session_id);
    true
}

/// Flush pending (target, packet) into relay: group by target, send one message per target (single "data" or batched "packets").
async fn flush_tun_batch(
    pending: &mut Vec<(String, Vec<u8>)>,
    relay_tx: &tokio_mpsc::Sender<Vec<u8>>,
    device_id: &str,
) {
    if pending.is_empty() { return; }
    use std::collections::HashMap;
    let mut by_target: HashMap<String, Vec<Vec<u8>>> = HashMap::new();
    for (target, packet) in pending.drain(..) {
        by_target.entry(target).or_default().push(packet);
    }
    for (target_device_id, packets) in by_target {
        // Extract crypto material into owned values, then release the lock.
        // P-31: the ver=1 branch that used to live here put the connector's OWN
        // ACCESS_TOKEN -- the credential it authenticates its control-plane WebSocket
        // with -- inside the inner JSON of every data frame. The peer never needed it,
        // the relay already verified it at handshake, and on a ver=1 session (which
        // needed no signature at all) the peer could be anyone. Gone with the path.
        let op: Option<([u8; 32], [u8; 12], u64, Vec<u8>)> = {
            let mut sessions = E2E_SESSIONS.lock().await;
            sessions.get_mut(&target_device_id).map(|session| {
                let refs: Vec<&[u8]> = packets.iter().map(|p| p.as_slice()).collect();
                let inner_binary = utils::encode_inner_packet(&refs);
                session.send_counter += 1;
                (session.send_key, session.send_iv, session.send_counter, inner_binary)
            })
        }; // MutexGuard + session borrow both dropped here

        let (send_key, send_iv, counter, inner_binary) = match op {
            Some(v) => v,
            None => {
                // T1.3: fail-closed -- L2 relay-key data fallback removed.
                log::warn!("[tun_to_relay] No E2E session for {} -- dropping (fail-closed)", target_device_id);
                continue;
            }
        };

        // T1.3: ChaCha20 -> binary outer frame (opaque = counter_be8 || ciphertext).
        let ciphertext = match utils::chacha20_seal(&send_key, &send_iv, counter, &inner_binary) {
            Ok(c) => c,
            Err(e) => { log::error!("[tun_to_relay] chacha20_seal failed: {}", e); continue; }
        };
        let mut opaque = Vec::with_capacity(8 + ciphertext.len());
        opaque.extend_from_slice(&counter.to_be_bytes());
        opaque.extend_from_slice(&ciphertext);
        let sender_bytes = match utils::uuid_to_bytes(device_id) {
            Ok(b) => b,
            Err(e) => { log::error!("[tun_to_relay] sender UUID: {}", e); continue; }
        };
        let target_bytes = match utils::uuid_to_bytes(&target_device_id) {
            Ok(b) => b,
            Err(e) => { log::error!("[tun_to_relay] target UUID: {}", e); continue; }
        };
        let body = utils::encode_outer_frame(utils::MSG_DATA, &sender_bytes, &target_bytes, &opaque);
        let len = (body.len() as u32).to_be_bytes();
        let mut framed = len.to_vec();
        framed.extend_from_slice(&body);
        if let Err(e) = relay_tx.send(framed).await {
            log::error!("[tun_to_relay] send failed: {}", e);
        }
    }
}

/// T1.3 — handle a ver=2 binary frame from the relay (DATA or E2E_INIT).
async fn handle_binary_relay_message(
    buf: &[u8],
    tun: &Arc<tuntap::TunManager>,
    ws_sender: &tokio_mpsc::Sender<Vec<u8>>,
    my_device_id: &str,
    users: &Arc<Mutex<HashMap<String, User>>>,
    policies: &Arc<Mutex<HashMap<String, Policy>>>,
    resource_address_to_id: &Arc<Mutex<HashMap<String, String>>>,
    resources: &Arc<Mutex<HashMap<String, Resource>>>,
) -> anyhow::Result<()> {
    let (msg_type, sender_bytes, _target_bytes, opaque) = utils::parse_outer_frame(buf)?;
    let sender_id = utils::bytes_to_uuid(sender_bytes);

    // CTE enforcement: a REVOKE decision drops this device_id here, before ANY frame type is
    // processed — a revoked device cannot open a new E2E session and cannot send DATA, not just
    // have data frames silently dropped while the handshake still succeeds.
    if DENIED_DEVICES.lock().await.contains(&sender_id) {
        log::warn!("[CONNECTOR] ✗ Device {} is REVOKED (CTE enforcement) — dropping frame, fail-closed", sender_id);
        anyhow::bail!("device {} revoked", sender_id);
    }

    // CTE enforcement: a STEP_UP decision queued an eviction for this device_id. Drain it here
    // (one-shot) and drop its current E2E session, if any. A MSG_E2E_INIT frame arriving right
    // now proceeds normally afterward and establishes a fresh session; any other frame type
    // now has no session to decrypt/verify against and fails via the existing fail-closed path.
    if STEP_UP_PENDING.lock().await.remove(&sender_id) {
        E2E_SESSIONS.lock().await.remove(&sender_id);
        log::warn!("[CONNECTOR] ⚠ Evicted E2E session for {} (CTE STEP_UP enforcement) — re-handshake required", sender_id);
    }

    match msg_type {
        utils::MSG_E2E_INIT => {
            // opaque = session_id(32B) ‖ pub_A(32B) ‖ sig_A(64B)  [T1b/T10 Phase 3]
            println!("[E2E] Binary e2e_init from {}", sender_id);
            if opaque.len() != 128 {
                anyhow::bail!("binary E2E_INIT bad opaque length: {} (expected 128)", opaque.len());
            }
            let mut session_id = [0u8; 32];
            session_id.copy_from_slice(&opaque[..32]);
            let mut peer_pub_arr = [0u8; 32];
            peer_pub_arr.copy_from_slice(&opaque[32..64]);
            let mut sig_a = [0u8; 64];
            sig_a.copy_from_slice(&opaque[64..128]);

            // T1b/T10: fail-closed identity check BEFORE any key derivation. The
            // ephemeral pubkey must be signed by the identity key the Controller
            // registered for sender_id at pairing — never a key asserted inline here.
            let peer_identity_pub = {
                let users_guard = users.lock().await;
                utils::find_identity_pub_key(&users_guard, &sender_id)
            };
            let peer_identity_pub = match peer_identity_pub {
                Some(k) => k,
                None => {
                    eprintln!("[E2E] ✗ No registered identity key for {} — dropping E2E_INIT (fail-closed)", sender_id);
                    anyhow::bail!("no registered identity key for {}", sender_id);
                }
            };
            // The INIT's signature must cover this sender's id and THIS connector's id, so a
            // handshake signed for another device or another connector is refused here.
            let sender_uuid_bytes = utils::uuid_to_bytes(&sender_id)
                .map_err(|e| anyhow::anyhow!("sender UUID parse: {}", e))?;
            let my_uuid_bytes = utils::uuid_to_bytes(my_device_id)
                .map_err(|e| anyhow::anyhow!("my_device_id UUID parse: {}", e))?;
            if !utils::verify_init(&peer_identity_pub, &sender_uuid_bytes, &my_uuid_bytes, &session_id, &peer_pub_arr, &sig_a) {
                eprintln!("[E2E] ✗ E2E_INIT signature verification FAILED for {} — dropping (fail-closed)", sender_id);
                anyhow::bail!("E2E_INIT signature verification failed for {}", sender_id);
            }
            println!("[E2E] ✓ E2E_INIT signature verified for {}", sender_id);

            // P-28: a valid signature is not freshness. Runs after verification so a forged
            // frame cannot push entries into the history, and before the DH so a replay
            // costs the connector one comparison rather than a key exchange.
            if !session_id_is_fresh(&sender_id, &session_id).await {
                eprintln!("[E2E] ✗ replayed E2E_INIT from {} (session_id already used) — dropping, live session kept", sender_id);
                anyhow::bail!("replayed E2E_INIT session_id from {}", sender_id);
            }

            use x25519_dalek::{StaticSecret, PublicKey};
            use rand::rngs::OsRng;
            let my_secret = StaticSecret::random_from_rng(OsRng);
            let my_public = PublicKey::from(&my_secret);
            let shared = my_secret.diffie_hellman(&PublicKey::from(peer_pub_arr));
            let mut shared_arr = [0u8; 32];
            shared_arr.copy_from_slice(shared.as_bytes());

            let keys = utils::derive_e2e_keys(&session_id, &shared_arr);
            let session = E2eSession::v2_responder(&keys);
            E2E_SESSIONS.lock().await.insert(sender_id.clone(), session);

            // Send binary E2E_RESPONSE: opaque = session_id(32B) ‖ pub_B(32B) ‖ sig_B(64B)
            let my_identity_sk = utils::load_or_create_identity_key("identity_key.bin")
                .map_err(|e| anyhow::anyhow!("failed to load identity key for E2E_RESPONSE signing: {}", e))?;
            let sig_b = utils::sign_resp(&my_identity_sk, &my_uuid_bytes, &sender_uuid_bytes, &session_id,
                                         &peer_pub_arr, my_public.as_bytes());

            let mut resp_opaque = Vec::with_capacity(128);
            resp_opaque.extend_from_slice(&session_id);
            resp_opaque.extend_from_slice(my_public.as_bytes());
            resp_opaque.extend_from_slice(&sig_b);

            let body = utils::encode_outer_frame(utils::MSG_E2E_RESPONSE, &my_uuid_bytes, &sender_uuid_bytes, &resp_opaque);
            let len = (body.len() as u32).to_be_bytes();
            let mut framed = len.to_vec();
            framed.extend_from_slice(&body);
            let _ = ws_sender.send(framed).await;
            println!("[E2E] Sent signed binary e2e_response to {}", sender_id);
        }
        utils::MSG_DATA => {
            // opaque = counter_be8(8B) ‖ ChaCha20-Poly1305 ciphertext(InnerPacket)
            if opaque.len() < 8 {
                anyhow::bail!("binary DATA opaque too short: {}", opaque.len());
            }
            let counter = u64::from_be_bytes(opaque[..8].try_into().unwrap());
            let ciphertext = &opaque[8..];

            let plaintext = {
                let mut sessions = E2E_SESSIONS.lock().await;
                if !sessions.contains_key(&sender_id) {
                    // Evicted by a step-up, or lost in a restart: tell the sender, so it handshakes
                    // again instead of sending into a session that no longer exists.
                    drop(sessions);
                    send_e2e_reset(ws_sender, my_device_id, &sender_id).await;
                    anyhow::bail!("No E2E session for {} (fail-closed, reset sent)", sender_id);
                }
                let session = sessions.get_mut(&sender_id).expect("checked above");
                if !session.recv_window.would_accept(counter) {
                    anyhow::bail!("Replay/duplicate counter {} from {}", counter, sender_id);
                }
                // A frame that fails the tag leaves the window untouched; only a verified one marks it.
                let plaintext = utils::chacha20_open(&session.recv_key, &session.recv_iv, counter, ciphertext)?;
                session.recv_window.check_and_set(counter);
                plaintext
            };

            let packets = utils::decode_inner_packet(&plaintext)?;

            // Resolve the sending client's user_id from its device_id. No match = fail-closed
            // below (policy_check has no user to authorize).
            let (sender_user_id, sender_ip): (Option<String>, Option<String>) = {
                let users_map = users.lock().await;
                let uid = utils::find_user_id_for_device(&users_map, &sender_id);
                let ip = uid.as_ref().and_then(|u| users_map.get(u)).map(|u| u.ip.clone());
                (uid, ip)
            };

            // Learn source IP → sender device ID mapping, and enforce least-privilege policy
            // per packet before it is ever written to tun0 (NIST SP 800-207: PEP must
            // authorize per-request, not just authenticate the session).
            let mut authorized_packets: Vec<Vec<u8>> = Vec::with_capacity(packets.len());
            for raw_packet in packets {
                if raw_packet.len() < 20 {
                    log::warn!("[CONNECTOR-RX] Packet too short for IPv4 header from {} — dropped", sender_id);
                    continue;
                }
                let (dst_ip, l4_protocol, l4_port, src_port) = match etherparse::Ipv4HeaderSlice::from_slice(&raw_packet) {
                    Ok(ip) => {
                        let src_ip = ip.source_addr().to_string();
                        // Replies to a tunnel address go to the device that last sent from it, so
                        // a user's new device takes over at once (it keeps the user's address).
                        // Learning the first device only, as before, sent a reinstalled app's
                        // replies to the old one until a restart. Only the address the controller
                        // gave the sender's own user is learned: no device can redirect another
                        // user's replies.
                        if sender_ip.as_deref() == Some(src_ip.as_str()) {
                            CLIENT_IP_MAP.lock().unwrap().insert(src_ip, sender_id.clone());
                        }
                        let (protocol, port) = utils::parse_l4(&raw_packet, &ip);
                        (ip.destination_addr().to_string(), protocol, port, utils::parse_src_port(&raw_packet, &ip))
                    }
                    Err(_) => {
                        log::warn!("[CONNECTOR-RX] Malformed IPv4 header from {} — dropped", sender_id);
                        continue;
                    }
                };

                let resource_id = {
                    let addr_map = resource_address_to_id.lock().await;
                    addr_map.get(&dst_ip).cloned()
                };

                // L3 (is this user allowed to reach this resource at all) AND L4 (is this
                // specific protocol/port allowed on that resource) — both must pass.
                // `held`: the resource is high-criticality, so an allowed packet also waits
                // for the trust engine's decision before it reaches the resource.
                let (allowed, held) = match (&sender_user_id, &resource_id) {
                    (Some(uid), Some(rid)) => {
                        let l3_ok = {
                            let users_map = users.lock().await;
                            let policies_map = policies.lock().await;
                            utils::policy_check(uid, rid, &users_map, &policies_map)
                        };
                        if !l3_ok {
                            (false, false)
                        } else {
                            let resources_map = resources.lock().await;
                            match resources_map.get(rid) {
                                Some(resource) => (utils::port_check(resource, l4_protocol, l4_port), resource.hold),
                                None => (false, false), // resource_id resolved but no Resource object — fail closed
                            }
                        }
                    }
                    _ => (false, false),
                };

                // P-10: the sender's authorisation-token window, if the Controller has
                // pushed one. Absent is a real answer here — no window means the Identity
                // world scores freshness as neutral rather than guessing at staleness.
                let (token_iat, token_exp) = match SESSION_WINDOWS.lock().await.get(&sender_id) {
                    Some(&(iat, exp)) => (Some(iat), Some(exp)),
                    None => (None, None),
                };

                // Fire-and-forget to the local CTE. Empty user/resource means the
                // connector could not resolve them, which is exactly when the
                // packet is denied; nothing is invented to fill the gap.
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default();
                let event = telemetry::TelemetryEvent {
                    ts: now.as_secs(),
                    ts_ms: now.as_millis() as u64,
                    src_port,
                    dst_port: l4_port,
                    l4_protocol: utils::protocol_name(l4_protocol),
                    sender_device_id: sender_id.clone(),
                    user_id: sender_user_id.clone().unwrap_or_default(),
                    resource_id: resource_id.clone().unwrap_or_default(),
                    dst_ip: dst_ip.clone(),
                    msg_type: utils::MSG_DATA,
                    payload_bytes: raw_packet.len(),
                    policy_status: if allowed { "ALLOW".to_string() } else { "DENY".to_string() },
                    token_iat,
                    token_exp,
                };

                if allowed && held {
                    // Hold-until-decide. The packet waits here, and the decision is enforced on
                    // it, not on the next one: the first unlock of an attack never reaches the
                    // lock. Only ALLOW forwards it.
                    match telemetry::decide(event).await {
                        telemetry::Verdict::Allow => authorized_packets.push(raw_packet),
                        telemetry::Verdict::StepUp => {
                            E2E_SESSIONS.lock().await.remove(&sender_id);
                            send_e2e_reset(ws_sender, my_device_id, &sender_id).await;
                            log::warn!("[CONNECTOR-HOLD] STEP_UP on a held packet: sender={} resource={:?} — dropped, session evicted", sender_id, resource_id);
                            break; // no session left: the rest of this frame goes nowhere either
                        }
                        telemetry::Verdict::Revoke => {
                            DENIED_DEVICES.lock().await.insert(sender_id.clone());
                            E2E_SESSIONS.lock().await.remove(&sender_id);
                            log::warn!("[CONNECTOR-HOLD] REVOKE on a held packet: sender={} resource={:?} — dropped, device denied", sender_id, resource_id);
                            break;
                        }
                        telemetry::Verdict::Unavailable if hold_fails_open() => {
                            log::warn!("[CONNECTOR-HOLD] no engine decision for {} — forwarded (CTE_HOLD_FAIL_OPEN)", sender_id);
                            authorized_packets.push(raw_packet);
                        }
                        telemetry::Verdict::Unavailable => {
                            log::warn!("[CONNECTOR-HOLD] no engine decision for sender={} resource={:?} — dropped (fail-closed)", sender_id, resource_id);
                        }
                    }
                    continue;
                }
                telemetry::emit(event);

                if allowed {
                    authorized_packets.push(raw_packet);
                } else {
                    log::warn!(
                        "[CONNECTOR-RX] Policy check FAILED (fail-closed): sender={} user={:?} dst_ip={} resource={:?} — packet dropped",
                        sender_id, sender_user_id, dst_ip, resource_id
                    );
                }
            }

            for raw_packet in authorized_packets {
                tun.write(&raw_packet).await?;
            }
        }
        _ => {
            eprintln!("[CONNECTOR] Unknown binary msg_type: 0x{:02x}", msg_type);
        }
    }
    Ok(())
}

/// P-29 / P-32: what the connector is allowed to DO with a frame that came off the wire.
///
/// Every frame from the relay -- the bidi recv stream, an accepted uni stream, an accepted
/// bi stream -- is classified here and nowhere else, which is the point: the bug was three
/// entry points with three different ideas of what a frame was.
#[derive(Debug, PartialEq, Eq)]
enum Admit {
    /// Binary ver=2. Goes to handle_binary_relay_message, which is where the identity
    /// check, the deny-list, step-up eviction, the L3 policy check, the L4 port check and
    /// telemetry all live.
    BinaryV2,
    /// Control JSON the connector answers itself. Carries no user data and no keying material.
    Control,
    /// Legacy ver=1 data or handshake JSON. Dropped.
    RejectLegacy,
    /// Neither: unparseable, or a control type this build does not know. Dropped quietly.
    Ignore,
}

fn classify_frame(buf: &[u8]) -> Admit {
    if buf.first() == Some(&0x02) {
        return Admit::BinaryV2;
    }
    let msg: serde_json::Value = match serde_json::from_slice(buf) {
        Ok(v) => v,
        Err(_) => return Admit::Ignore,
    };
    match msg.get("type").and_then(|v| v.as_str()).unwrap_or("") {
        "pong" => Admit::Control,
        "e2e_init" | "e2e_response" | "message" => Admit::RejectLegacy,
        _ => Admit::Ignore,
    }
}

/// Frame entry point from the relay.
///
/// P-29: the connector used to dispatch on the first byte and send anything that was not
/// 0x02 down a JSON path that had NONE of the controls the binary path has: no identity
/// signature (the ver=1 key was plain SHA-256 of the X25519 shared secret, so a session
/// could be opened under any device id with no key at all), no DENIED_DEVICES check, no
/// step-up eviction, no L3 policy check, no L4 port check, no telemetry, and a fallback
/// that decrypted with the RELAY session key -- which the relay knows -- straight onto tun0.
/// It was a second way into the enforcement point that did not pass the enforcement point.
///
/// P-32: the bidi recv task did not even look at the first byte. It is routed here now too.
///
/// Both paths are deleted rather than repaired. Data and handshake frames are binary ver=2
/// only; JSON carries control messages the connector answers itself and nothing else.
async fn handle_relay_message(
    buf: &[u8],
    tun: &Arc<tuntap::TunManager>,
    pending_pings: &Arc<Mutex<HashMap<u32, Instant>>>,
    ws_sender: &tokio_mpsc::Sender<Vec<u8>>, // Need sender to reply
    my_device_id: &str,
    users: &Arc<Mutex<HashMap<String, User>>>,
    policies: &Arc<Mutex<HashMap<String, Policy>>>,
    resource_address_to_id: &Arc<Mutex<HashMap<String, String>>>,
    resources: &Arc<Mutex<HashMap<String, Resource>>>,
) -> anyhow::Result<()> {
    match classify_frame(buf) {
        Admit::BinaryV2 => {
            handle_binary_relay_message(buf, tun, ws_sender, my_device_id, users, policies, resource_address_to_id, resources).await
        }
        Admit::Control => {
            let msg: serde_json::Value = serde_json::from_slice(buf)?;
            if let Some(payload) = msg.get("data").and_then(|v| v.as_u64()) {
                let payload = payload as u32;
                let mut pings = pending_pings.lock().await;
                if let Some(sent) = pings.remove(&payload) {
                    println!("[accept_*] Pong {} RTT {:?}", payload, sent.elapsed());
                }
            }
            Ok(())
        }
        Admit::RejectLegacy => {
            // Fail closed and say so: a peer still speaking ver=1 is either an old build
            // that must be upgraded or someone probing for the removed path.
            let msg: serde_json::Value = serde_json::from_slice(buf).unwrap_or_default();
            log::warn!(
                "[E2E] X rejected legacy JSON '{}' frame from {} -- data and handshake frames must be binary ver=2 (first byte 0x02), fail-closed",
                msg.get("type").and_then(|v| v.as_str()).unwrap_or("?"),
                msg.get("sender-device-id").and_then(|v| v.as_str()).unwrap_or("unknown")
            );
            Ok(())
        }
        Admit::Ignore => Ok(()),
    }
}

/// One connect attempt: WS handshake + register_device/register_connector (both done
/// inside ConnectorWebSocket::connect), then waits for the controller's
/// `device_registered` ack before handing the connection back. Used for both the very
/// first boot and every reconnect after a drop, so a reconnect always redoes this whole
/// handshake — not just the raw TCP/WS layer — which is what makes the Controller's
/// register_connector handler resend a fresh init_resources/init_policies/init_users
/// snapshot on every successful (re)connect, not just the first one.
async fn connect_and_wait_registered(ws_url: &str, access_token: String, device_id: String) -> Result<ConnectorWebSocket> {
    let mut ws = ConnectorWebSocket::connect(ws_url, access_token, device_id).await?;
    loop {
        match ws.recv_event().await {
            Some(ControllerEvent::DeviceRegistered { device_id: registered_id, device_name, device_type }) => {
                println!("[Connector] ✓ Device registered successfully:");
                println!("[Connector]   - Device ID: {}", registered_id);
                println!("[Connector]   - Device Name: {}", device_name);
                println!("[Connector]   - Device Type: {}", device_type);
                return Ok(ws);
            }
            Some(event) => {
                println!("[Connector] Waiting for device registration, received: {:?}", event);
            }
            None => {
                return Err(anyhow::anyhow!("WebSocket closed before device registration"));
            }
        }
    }
}

/// Retries connect_and_wait_registered indefinitely with capped exponential backoff
/// (1s, 2s, 4s, ... capped at 30s). Used at startup (Controller not up yet) and after
/// any later disconnect (Controller restart, network blip, etc.) — a Connector is a
/// Zero-Trust PEP for a live Edge; it should never permanently give up on the control
/// plane while the process itself is alive, and an operator should never have to notice
/// a drop and manually restart it.
async fn connect_with_backoff(ws_url: &str, access_token: &str, device_id: &str) -> ConnectorWebSocket {
    let mut backoff = std::time::Duration::from_secs(1);
    let max_backoff = std::time::Duration::from_secs(30);
    loop {
        match connect_and_wait_registered(ws_url, access_token.to_string(), device_id.to_string()).await {
            Ok(ws) => return ws,
            Err(e) => {
                eprintln!("[Connector] ✗ Controller WebSocket unreachable: {}", e);
                eprintln!("[Connector] Retrying in {:?}...", backoff);
                tokio::time::sleep(backoff).await;
                backoff = std::cmp::min(backoff * 2, max_backoff);
            }
        }
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    // 1. Load configuration and environment variables
    dotenvy::from_filename(".env.local").ok();
    let access_token = env::var("ACCESS_TOKEN").expect("ACCESS_TOKEN not set");
    println!("[DEBUG] Access token loaded ({} chars)", access_token.len());
    let connector_ip = env::var("CONNECTOR_IP").expect("CONNECTOR_IP not set");
    let relay_ip = env::var("RELAY_IP").unwrap_or_else(|_| "127.0.0.1".to_string());
    let relay_port = env::var("RELAY_PORT").unwrap_or_else(|_| "4242".to_string());
    let socket_server_addr = env::var("SOCKET_SERVER_ADDR").unwrap_or_else(|_| "http://localhost:3000".to_string());

    // 2. Set up logging
    env_logger::init();
    telemetry::init_from_env();

    // 3. Get or create device ID (persistent across restarts)
    let device_id = match get_or_create_device_id() {
        Ok(id) => id,
        Err(e) => {
            eprintln!("[Connector] Failed to get/create device ID: {}", e);
            return Err(e);
        }
    };

    // 4. Initialize TUN device
    let tun = TunManager::new(&connector_ip)?;
    println!("TUN device created: {}", tun.name());
    // No lock around the device: TunManager locks its read and write halves separately.
    let tun = Arc::new(tun);

    // 4. Enable IP forwarding and NAT. OUTBOUND_INTERFACE = physical iface toward resources
    //    (e.g. ens33). Required if your interface is not eth0 so return traffic reaches the TUN.
    let outbound_if = env::var("OUTBOUND_INTERFACE").ok().filter(|s| !s.is_empty());
    enable_ip_forwarding(&connector_ip, outbound_if.as_deref())?;

    let refresh_token = env::var("REFRESH_TOKEN").unwrap_or_default();
    set_refresh_token(refresh_token);

    // Channel for updates from Socket.IO thread
    let (update_tx, update_rx): (Sender<UpdateMessage>, Receiver<UpdateMessage>) = channel();
    let update_tx = Arc::new(StdMutex::new(update_tx));

    // In-memory state for resources, users, policies, and mappings
    let resources: Arc<Mutex<HashMap<String, Resource>>> = Arc::new(Mutex::new(HashMap::new()));
    let policies: Arc<Mutex<HashMap<String, Policy>>> = Arc::new(Mutex::new(HashMap::new()));
    let users: Arc<Mutex<HashMap<String, User>>> = Arc::new(Mutex::new(HashMap::new()));
    let resource_address_to_id: Arc<Mutex<HashMap<String, String>>> = Arc::new(Mutex::new(HashMap::new()));
    // CTE REVOKE/STEP_UP enforcement state lives in the module-level DENIED_DEVICES /
    // STEP_UP_PENDING statics (near E2E_SESSIONS) — no local Arc needed.
    let ip_to_user: Arc<Mutex<HashMap<String, String>>> = Arc::new(Mutex::new(HashMap::new()));
    let groups: Arc<Mutex<std::collections::HashSet<String>>> = Arc::new(Mutex::new(std::collections::HashSet::new()));
    let session_key: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(vec![0u8; 16]));
    let pending_pings: Arc<Mutex<HashMap<u32, Instant>>> = Arc::new(Mutex::new(HashMap::new()));

    // Extract connector ID from JWT access token
    let my_id = match decode_jwt_id(&access_token) {
        Some(id) => id,
        None => {
            eprintln!("Failed to extract connector ID from access token.");
            "68e0e8ea2b6cc49f5badcb02".to_string()  // Hardcoded connector ID
        }
    };

    // Connect to controller WebSocket. Retries indefinitely with capped backoff — both
    // here (Controller not up yet at boot) and on every later disconnect inside the
    // event-handler task below; see connect_with_backoff.
    let ws_url = env::var("CONTROLLER_WS_URL")
        .unwrap_or_else(|_| "ws://192.168.189.1:3001/ws".to_string());

    println!("[Connector] Connecting to controller WebSocket at {}", ws_url);
    let mut ws = connect_with_backoff(&ws_url, &access_token, &device_id).await;
    println!("[Connector] WebSocket connection established");
    println!("[Connector] Device registered, proceeding with connector setup");

    // Spawn task to handle WebSocket events from controller
    let resources_clone = resources.clone();
    let users_clone = users.clone();
    let policies_clone = policies.clone();
    let resource_address_to_id_clone = resource_address_to_id.clone();
    let ip_to_user_clone = ip_to_user.clone();
    let groups_clone = groups.clone();
    let ws_url_clone = ws_url.clone();
    let access_token_clone = access_token.clone();
    let device_id_clone = device_id.clone();

    tokio::spawn(async move {
        println!("[Connector] Starting WebSocket event handler");
        // Outer loop: on disconnect, reconnect with backoff and resume. A reconnect
        // redoes the full register_device/register_connector handshake, so the
        // Controller resends a fresh init_resources/init_policies/init_users snapshot
        // (register_connector's handler in webSocketServer.ts is unconditional, not
        // first-connect-only) — nothing missed while disconnected goes unsynced.
        loop {
        loop {
            match ws.recv_event().await {
                Some(event) => {
                    println!("[Connector] Received event: {:?}", event);
                    match event {
                        ControllerEvent::RegistrationAck { connector_id, network_id } => {
                            println!("[Connector] ✓ Registration acknowledged by controller");
                            println!("[Connector] Connector ID: {}", connector_id);
                            println!("[Connector] Network ID: {}", network_id);
                        }
                        ControllerEvent::Error { message } => {
                            eprintln!("[Connector] ✗ Error from controller: {}", message);
                        }
                        ControllerEvent::InitResources { resources: resource_vec } => {
                            // Convert Vec<JsonValue> to HashMap<String, Resource>
                            let mut res_map: HashMap<String, Resource> = HashMap::new();
                            for resource_obj in resource_vec {
                                if let Some(id) = resource_obj.get("_id").and_then(|v| v.as_str()) {
                                    if let Ok(resource) = serde_json::from_value::<Resource>(resource_obj.clone()) {
                                        res_map.insert(id.to_string(), resource);
                                    }
                                }
                            }
                            let mut res = resources_clone.lock().await;
                            *res = res_map.clone();
                            let mut addr_map = resource_address_to_id_clone.lock().await;
                            update_resource_mappings(&res_map, &mut addr_map);
                            println!("[Connector] Initialized resources: {} items", res_map.len());
                        }
                        ControllerEvent::InitPolicies { policies: policy_vec } => {
                            // Convert Vec<JsonValue> to HashMap<String, Policy>
                            let mut pol_map: HashMap<String, Policy> = HashMap::new();
                            for policy_obj in policy_vec {
                                if let Some(id) = policy_obj.get("_id").and_then(|v| v.as_str()) {
                                    if let Ok(policy) = serde_json::from_value::<Policy>(policy_obj.clone()) {
                                        pol_map.insert(id.to_string(), policy);
                                    }
                                }
                            }
                            let mut pol = policies_clone.lock().await;
                            *pol = pol_map.clone();
                            println!("[Connector] Initialized policies: {} items", pol_map.len());
                        }
                        ControllerEvent::InitUsers { users: user_map } => {
                            // Convert HashMap<String, JsonValue> to HashMap<String, User>
                            let mut user_result_map: HashMap<String, User> = HashMap::new();
                            for (id, user_obj) in user_map {
                                if let Ok(user) = serde_json::from_value::<User>(user_obj) {
                                    user_result_map.insert(id, user);
                                }
                            }
                            let mut us = users_clone.lock().await;
                            *us = user_result_map.clone();
                            let mut ip_map_lock = ip_to_user_clone.lock().await;
                            let mut group_set_lock = groups_clone.lock().await;
                            update_user_mappings(&user_result_map, &mut ip_map_lock, &mut group_set_lock);
                            println!("[Connector] Initialized users: {} items", user_result_map.len());
                        }
                        ControllerEvent::UpdateResource { resource: resource_map } 
                        | ControllerEvent::InsertResource { resource: resource_map } => {
                            // Convert HashMap<String, JsonValue> to HashMap<String, Resource>
                            let mut res_result_map: HashMap<String, Resource> = HashMap::new();
                            for (id, resource_obj) in resource_map {
                                if let Ok(resource) = serde_json::from_value::<Resource>(resource_obj) {
                                    res_result_map.insert(id, resource);
                                }
                            }
                            let mut res = resources_clone.lock().await;
                            res.extend(res_result_map.clone());
                            let mut addr_map = resource_address_to_id_clone.lock().await;
                            update_resource_mappings(&res, &mut addr_map);
                            println!("[Connector] Updated/Inserted resource(s)");
                        }
                        ControllerEvent::DeleteResource { resource_id } => {
                            let mut res = resources_clone.lock().await;
                            let mut addr_map = resource_address_to_id_clone.lock().await;
                            let mut pol = policies_clone.lock().await;
                            remove_resource(&resource_id, &mut res, &mut addr_map, &mut pol);
                            println!("[Connector] Deleted resource: {}", resource_id);
                        }
                        ControllerEvent::UpdatePolicy { policy: policy_map } 
                        | ControllerEvent::InsertPolicy { policy: policy_map } => {
                            // Convert HashMap<String, JsonValue> to HashMap<String, Policy>
                            let mut pol_result_map: HashMap<String, Policy> = HashMap::new();
                            for (id, policy_obj) in policy_map {
                                if let Ok(policy) = serde_json::from_value::<Policy>(policy_obj.clone()) {
                                    pol_result_map.insert(id, policy);
                                }
                            }
                            let mut pol = policies_clone.lock().await;
                            pol.extend(pol_result_map.clone());
                            // Legacy: request missing users/groups (controller responds with recieve_users)
                            let (missing_users, missing_groups) = {
                                let us = users_clone.lock().await;
                                let gr = groups_clone.lock().await;
                                let mut mu: Vec<String> = Vec::new();
                                let mut mg: Vec<String> = Vec::new();
                                for policy in pol_result_map.values() {
                                    if policy.policy_type == "user" {
                                        for id in &policy.ids {
                                            if !us.contains_key(id) {
                                                mu.push(id.clone());
                                            }
                                        }
                                    } else if policy.policy_type == "group" {
                                        for id in &policy.ids {
                                            if !gr.contains(id) {
                                                mg.push(id.clone());
                                            }
                                        }
                                    }
                                }
                                mu.sort();
                                mu.dedup();
                                mg.sort();
                                mg.dedup();
                                (mu, mg)
                            };
                            if !missing_users.is_empty() {
                                let _ = ws.send_get_users(&missing_users);
                                println!("[Connector] Requested missing users: {} ids", missing_users.len());
                            }
                            if !missing_groups.is_empty() {
                                let _ = ws.send_get_groups(&missing_groups);
                                println!("[Connector] Requested missing groups: {} ids", missing_groups.len());
                            }
                            println!("[Connector] Updated/Inserted policy(s)");
                        }
                        ControllerEvent::DeletePolicy { policy_id } => {
                            let mut pol = policies_clone.lock().await;
                            remove_policy(&policy_id, &mut pol);
                            println!("[Connector] Deleted policy: {}", policy_id);
                        }
                        ControllerEvent::InsertUser { user: user_map } 
                        | ControllerEvent::UpdateUser { user: user_map } => {
                            // Convert HashMap<String, JsonValue> to HashMap<String, User>
                            let mut user_result_map: HashMap<String, User> = HashMap::new();
                            for (id, user_obj) in user_map {
                                if let Ok(user) = serde_json::from_value::<User>(user_obj) {
                                    user_result_map.insert(id, user);
                                }
                            }
                            let mut us = users_clone.lock().await;
                            us.extend(user_result_map.clone());
                            let mut ip_map_lock = ip_to_user_clone.lock().await;
                            let mut group_set_lock = groups_clone.lock().await;
                            update_user_mappings(&us, &mut ip_map_lock, &mut group_set_lock);
                            println!("[Connector] Updated/Inserted user(s)");
                        }
                        ControllerEvent::DeleteUser { user_id } => {
                            let mut us = users_clone.lock().await;
                            let mut ip_map_lock = ip_to_user_clone.lock().await;
                            let mut group_set_lock = groups_clone.lock().await;
                            let mut pol = policies_clone.lock().await;
                            remove_user(&user_id, &mut us, &mut ip_map_lock, &mut group_set_lock, &mut pol);
                            println!("[Connector] Deleted user: {}", user_id);
                        }
                        ControllerEvent::ReceiveUsers { users: user_map } => {
                            // Response to get_users / get_groups: merge users, update ip_to_user and groups
                            let mut user_result_map: HashMap<String, User> = HashMap::new();
                            for (id, user_obj) in user_map {
                                if let Ok(user) = serde_json::from_value::<User>(user_obj) {
                                    user_result_map.insert(id, user);
                                }
                            }
                            let mut us = users_clone.lock().await;
                            us.extend(user_result_map.clone());
                            let mut ip_map_lock = ip_to_user_clone.lock().await;
                            let mut group_set_lock = groups_clone.lock().await;
                            update_user_mappings(&us, &mut ip_map_lock, &mut group_set_lock);
                            println!("[Connector] Received users (recieve_users): {} items", user_result_map.len());
                        }
                        ControllerEvent::TokenExpired => {
                            eprintln!("[Connector] Token expired, shutting down...");
                            std::process::exit(1);
                        }
                        ControllerEvent::DeviceRegistered { device_id, .. } => {
                            println!("[Connector] Device registered with ID: {}", device_id);
                        }
                        ControllerEvent::RevokeDevice { device_id } => {
                            // The deny-list check runs before E2E_SESSIONS is ever touched in
                            // handle_binary_relay_message, for every frame type — so this alone
                            // is sufficient; there is no live-session bypass to close.
                            DENIED_DEVICES.lock().await.insert(device_id.clone());
                            log::warn!("[Connector] ✗ CTE REVOKE enforced for device {} — denied (fail-closed)", device_id);
                        }
                        ControllerEvent::StepUpDevice { device_id } => {
                            // Record intent here; handle_binary_relay_message actually evicts
                            // the session the next time any frame from this device is processed,
                            // on either uni or bi streams.
                            STEP_UP_PENDING.lock().await.insert(device_id.clone());
                            log::warn!("[Connector] ⚠ CTE STEP_UP queued for device {} — session will be evicted on next contact", device_id);
                        }
                        ControllerEvent::RestoreDevice { device_id } => {
                            // Clears the deny-list entry only. No E2E session is restored (there
                            // isn't one to restore) — the device must send a fresh MSG_E2E_INIT,
                            // same as any other new/reconnecting device.
                            let was_denied = DENIED_DEVICES.lock().await.remove(&device_id);
                            log::info!("[Connector] ✓ Admin RESTORE for device {} — deny-list cleared (was_denied={})", device_id, was_denied);
                        }
                        ControllerEvent::SessionWindow { device_id, iat, exp } => {
                            // Last window wins: a device that re-authenticates gets a fresh one,
                            // which is precisely the event the freshness signal is meant to see.
                            SESSION_WINDOWS.lock().await.insert(device_id.clone(), (iat, exp));
                            log::info!("[Connector] ✓ Token window for device {}: iat={} exp={}", device_id, iat, exp);
                        }
                    }
                }
                None => {
                    eprintln!("[Connector] WebSocket connection closed");
                    break;
                }
            }
        }
        eprintln!("[Connector] Attempting to reconnect to controller...");
        ws = connect_with_backoff(&ws_url_clone, &access_token_clone, &device_id_clone).await;
        eprintln!("[Connector] ✓ Reconnected to controller — fresh policies/resources/users snapshot incoming");
        }
    });

    // 5. Main relay connection loop for reconnection
    println!("[DEBUG] About to start relay connection loop");
    loop {
        println!("[DEBUG] Entered relay connection loop");
        // Perform handshake (this will generate and set the session key used by relay and this connector)
        let relay_addr: SocketAddr = format!("{}:{}", relay_ip, relay_port).parse()?;
        println!("[DEBUG] Attempting QUIC handshake with relay-server at {}", relay_addr);
        let my_id_clone = my_id.clone();
        let (send, recv, conn) = match start_quic_handshake(&relay_addr, &access_token, &connector_ip, &my_id_clone, &device_id, session_key.clone()).await {
            Ok(s) => {
                println!("[DEBUG] QUIC handshake successful");
                s
            },
            Err(e) => {
                eprintln!("[Relay] QUIC handshake failed: {}. Retrying in 5 seconds...", e);
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                continue;
            }
        };
        println!("QUIC handshake successful");

        // Set up channel for outgoing relay packets
        let (relay_tx, mut relay_rx) = tokio_mpsc::channel::<Vec<u8>>(100);

        // TUN-to-relay task: batch reads (2ms / 32 packets), encrypt and send to channel
        const BATCH_MAX_PACKETS: usize = 32;
        const BATCH_TIMEOUT_MS: u64 = 2;
        let relay_tx_tun = relay_tx.clone();
        let tun_clone2 = tun.clone();
        let device_id_clone = device_id.clone();
        let ip_to_user_clone = ip_to_user.clone();
        let users_clone = users.clone();
        let tun_to_relay = tokio::spawn(async move {
            use tokio::time::{timeout, Duration};
            let mut buf = [0u8; 1500];
            let mut pending: Vec<(String, Vec<u8>)> = Vec::with_capacity(BATCH_MAX_PACKETS);
            loop {
                let timeout_dur = if pending.is_empty() {
                    Duration::from_millis(100)
                } else {
                    Duration::from_millis(BATCH_TIMEOUT_MS)
                };
                let read_fut = tun_clone2.read(&mut buf);
                match timeout(timeout_dur, read_fut).await {
                    Ok(Ok(n)) => {
                        if n == 0 { continue; }
                        let packet = buf[..n].to_vec();
                        let (src_ip, dst_ip) = match etherparse::Ipv4HeaderSlice::from_slice(&packet) {
                            Ok(ip) => (ip.source_addr().to_string(), ip.destination_addr().to_string()),
                            Err(_) => continue,
                        };
                        let target_device_id = {
                            let ip_to_user_map = ip_to_user_clone.lock().await;
                            let users_map = users_clone.lock().await;
                            let learned = CLIENT_IP_MAP.lock().unwrap();
                            if let Some(user_id) = ip_to_user_map.get(&dst_ip) {
                                users_map.get(user_id).and_then(|u| u.device_id.clone()).or_else(|| learned.get(&dst_ip).cloned())
                            } else if let Some(dev_id) = learned.get(&dst_ip) {
                                Some(dev_id.clone())
                            } else if let Some(user_id) = ip_to_user_map.get(&src_ip) {
                                users_map.get(user_id).and_then(|u| u.device_id.clone()).or_else(|| learned.get(&src_ip).cloned())
                            } else if let Some(dev_id) = learned.get(&src_ip) {
                                Some(dev_id.clone())
                            } else {
                                None
                            }
                        };
                        let target_device_id = match target_device_id {
                            Some(id) => id,
                            None => {
                                eprintln!("[tun_to_relay] No device ID for {} -> {}, skipping", src_ip, dst_ip);
                                continue;
                            }
                        };
                        pending.push((target_device_id, packet));
                        if pending.len() >= BATCH_MAX_PACKETS {
                            flush_tun_batch(&mut pending, &relay_tx_tun, &device_id_clone).await;
                        }
                    }
                    Ok(Err(e)) => {
                        log::error!("[tun_to_relay] Error reading from TUN: {}", e);
                        break;
                    }
                    Err(_) => {
                        if !pending.is_empty() {
                            flush_tun_batch(&mut pending, &relay_tx_tun, &device_id_clone).await;
                        }
                    }
                }
            }
        });

        // Ping/pong heartbeat background task: send to channel
        let relay_tx_ping = relay_tx.clone();
        let pending_pings_for_ping = pending_pings.clone();
        let ping_task = tokio::spawn(async move {
            use rand::Rng;
            use serde_json::json;
            use tokio::time::{sleep, Duration};
            loop {
                sleep(Duration::from_secs(7)).await;
                let payload: u32 = rand::thread_rng().gen();
                {
                    let mut pings = pending_pings_for_ping.lock().await;
                    pings.insert(payload, Instant::now());
                }
                // P-31: ping no longer carries the connector's ACCESS_TOKEN. The relay's
                // handle_ping ignores the field, and the token here is the connector's
                // control-plane credential.
                let ping_msg = json!({
                    "type": "ping",
                    "data": payload,
                });
                let encoded = match serde_json::to_vec(&ping_msg) {
                    Ok(e) => e,
                    Err(e) => {
                        log::error!("[ping_task] Failed to encode ping message: {}", e);
                        sleep(Duration::from_secs(7)).await;
                        continue;
                    }
                };
                
                let len = encoded.len() as u32;
                let mut framed_msg = len.to_be_bytes().to_vec();
                framed_msg.extend_from_slice(&encoded);

                if let Err(e) = relay_tx_ping.send(framed_msg).await {
                    log::error!("[ping_task] Failed to send ping to relay channel: {}", e);
                } else {
                    println!("[Heartbeat] Ping sent to relay (payload: {})", payload);
                }
            }
        });

        // Relay writer task: only this task writes to the QUIC send stream
        let mut send_for_writer = send;
        let relay_writer = tokio::spawn(async move {
            while let Some(packet) = relay_rx.recv().await {
                if let Err(e) = send_for_writer.write_all(&packet).await {
                    log::error!("[relay_writer] Error writing to QUIC: {}", e);
                    break;
                }
            }
        });

        // Relay-to-TUN task: drains the QUIC BIDI recv stream.
        //
        // P-32: this loop used to be a fourth, undocumented way into tun0, and the worst of
        // them. It did not look at the first byte at all -- it parsed every frame as JSON,
        // accepted type="message", decrypted the payload with `session_key`, which is the
        // key negotiated with the RELAY in start_quic_handshake and therefore known to the
        // relay by construction, and wrote the result to tun0. No sender identity, no
        // signature, no deny-list, no L3/L4 check, no telemetry; if the plaintext was not
        // JSON it was written as a raw IP packet. A malicious relay -- which the paper's
        // threat model assumes outright -- could inject any packet it liked into the home
        // network through it. It now shares the single entry point with the two stream
        // tasks below, so a frame arriving here passes exactly the checks a frame arriving
        // anywhere else does.
        let users_clone = users.clone();
        let policies_clone = policies.clone();
        let resources_clone = resources.clone();
        let resource_map_for_tun = resource_address_to_id.clone();
        let ws_sender_for_tun = relay_tx.clone();
        let my_device_id_for_tun = device_id.clone();
        let tun_clone1 = tun.clone();
        let pending_pings_for_tun = pending_pings.clone();
        let mut quic_recv_for_tun = recv;
        let relay_to_tun = tokio::spawn(async move {
            loop {
                // Read QUIC message length (4 bytes)
                let mut len_buf = [0u8; 4];
                if let Err(e) = quic_recv_for_tun.read_exact(&mut len_buf).await {
                    log::error!("[relay_to_tun] QUIC read length error: {}", e);
                    break;
                }
                let len = u32::from_be_bytes(len_buf);
                println!("[relay_to_tun][DEBUG] Incoming QUIC frame length: {}", len);
                
                // Read QUIC message payload
                let mut buf = vec![0u8; len as usize];
                if let Err(e) = quic_recv_for_tun.read_exact(&mut buf).await {
                    log::error!("[relay_to_tun] QUIC read payload error: {}", e);
                    break;
                }

                if let Err(e) = handle_relay_message(
                    &buf,
                    &tun_clone1,
                    &pending_pings_for_tun,
                    &ws_sender_for_tun,
                    &my_device_id_for_tun,
                    &users_clone,
                    &policies_clone,
                    &resource_map_for_tun,
                    &resources_clone,
                ).await {
                    log::error!("[relay_to_tun] handle error: {}", e);
                }
            }
        });






        // Accept server-initiated unidirectional streams and handle messages
        let tun_for_uni = tun.clone();
        let pending_pings_for_uni = pending_pings.clone();
        let ws_sender_for_uni = relay_tx.clone();
        let my_device_id_for_uni = device_id.clone();
        let users_for_uni = users.clone();
        let policies_for_uni = policies.clone();
        let resource_map_for_uni = resource_address_to_id.clone();
        let resources_for_uni = resources.clone();
        let mut conn_uni = conn.clone();
        let accept_uni_task = tokio::spawn(async move {
            loop {
                match conn_uni.accept_uni().await {
                    Ok(mut uni) => {
                        // The relay reuses ONE persistent uni-stream per (target, category) and
                        // writes many length-prefixed frames onto it. Each accepted stream must
                        // therefore be DRAINED in a loop (read frame after frame until it closes),
                        // and each drained in its own task so concurrent streams (ctrl + data)
                        // are serviced in parallel instead of the first one blocking the others.
                        let tun_for_uni = tun_for_uni.clone();
                        let pending_pings_for_uni = pending_pings_for_uni.clone();
                        let ws_sender_for_uni = ws_sender_for_uni.clone();
                        let my_device_id_for_uni = my_device_id_for_uni.clone();
                        let users_for_uni = users_for_uni.clone();
                        let policies_for_uni = policies_for_uni.clone();
                        let resource_map_for_uni = resource_map_for_uni.clone();
                        let resources_for_uni = resources_for_uni.clone();
                        tokio::spawn(async move {
                            loop {
                                let mut len_buf = [0u8; 4];
                                // A closed/reset stream (normal on disconnect) ends the drain loop.
                                if uni.read_exact(&mut len_buf).await.is_err() { break; }
                                let len = u32::from_be_bytes(len_buf) as usize;
                                let mut buf = vec![0u8; len];
                                if uni.read_exact(&mut buf).await.is_err() { break; }
                                if let Err(e) = handle_relay_message(&buf, &tun_for_uni, &pending_pings_for_uni, &ws_sender_for_uni, &my_device_id_for_uni, &users_for_uni, &policies_for_uni, &resource_map_for_uni, &resources_for_uni).await { log::error!("[accept_uni] handle error: {}", e); }
                            }
                        });
                    }
                    Err(e) => {
                        log::error!("[accept_uni] accept error: {}", e);
                        break;
                    }
                }
            }
        });

        // Accept server-initiated bidirectional streams and handle messages
        let tun_for_bi = tun.clone();
        let pending_pings_for_bi = pending_pings.clone();
        let ws_sender_for_bi = relay_tx.clone();
        let my_device_id_for_bi = device_id.clone();
        let users_for_bi = users.clone();
        let policies_for_bi = policies.clone();
        let resource_map_for_bi = resource_address_to_id.clone();
        let resources_for_bi = resources.clone();
        let mut conn_bi = conn.clone();
        let accept_bi_task = tokio::spawn(async move {
            loop {
                match conn_bi.accept_bi().await {
                    Ok((_send, mut recv_stream)) => {
                        // Same drain-per-stream pattern as accept_uni (see comment there):
                        // read every frame off the accepted stream, in its own task.
                        let tun_for_bi = tun_for_bi.clone();
                        let pending_pings_for_bi = pending_pings_for_bi.clone();
                        let ws_sender_for_bi = ws_sender_for_bi.clone();
                        let my_device_id_for_bi = my_device_id_for_bi.clone();
                        let users_for_bi = users_for_bi.clone();
                        let policies_for_bi = policies_for_bi.clone();
                        let resource_map_for_bi = resource_map_for_bi.clone();
                        let resources_for_bi = resources_for_bi.clone();
                        tokio::spawn(async move {
                            loop {
                                let mut len_buf = [0u8; 4];
                                if recv_stream.read_exact(&mut len_buf).await.is_err() { break; }
                                let len = u32::from_be_bytes(len_buf) as usize;
                                let mut buf = vec![0u8; len];
                                if recv_stream.read_exact(&mut buf).await.is_err() { break; }
                                if let Err(e) = handle_relay_message(&buf, &tun_for_bi, &pending_pings_for_bi, &ws_sender_for_bi, &my_device_id_for_bi, &users_for_bi, &policies_for_bi, &resource_map_for_bi, &resources_for_bi).await { log::error!("[accept_bi] handle error: {}", e); }
                            }
                        });
                    }
                    Err(e) => {
                        log::error!("[accept_bi] accept error: {}", e);
                        break;
                    }
                }
            }
        });

        // Wait for any of the relay tasks to finish (error or disconnect)
        let join_result = tokio::try_join!(relay_to_tun, tun_to_relay, relay_writer, ping_task, accept_uni_task, accept_bi_task);
        match join_result {
            Ok(_) => log::info!("[main] All relay tasks exited cleanly (unexpected)."),
            Err(e) => log::error!("[main] One of the relay tasks panicked: {:?}", e),
        }
        // Jittered backoff: a relay restart drops every connected device's session at once
        // (E2E_SESSIONS is in-memory only), so every device reconnecting on the same fixed
        // 5s delay re-handshakes in the same instant. Spread that out with random jitter.
        let jitter_ms: u64 = rand::random::<u64>() % 3000;
        let delay = std::time::Duration::from_secs(5) + std::time::Duration::from_millis(jitter_ms);
        log::warn!("[Relay] Connection lost. Reconnecting in {:?}...", delay);
        tokio::time::sleep(delay).await;
    }
}

/// Perform QUIC handshake with relay-server and return send/recv streams
async fn start_quic_handshake(
    relay_addr: &SocketAddr,
    access_token: &str,
    my_ip: &str,
    _my_id: &str,
    device_id: &str,  // NEW: Add device_id parameter
    session_key_store: Arc<Mutex<Vec<u8>>>,
) -> Result<(quinn::SendStream, quinn::RecvStream, quinn::Connection)> {
    use quinn::{Endpoint};
    use rustls::{ClientConfig as RustlsConfig, RootCertStore};
    use std::sync::Arc;
    use rsa::RsaPublicKey;
    use utils::{generate_session_key, load_rsa_public_key, encrypt_rsa};
    use sha2::Digest;
    use hex;

    // Load native root certificates (not used when skipping verification)
    let mut root_cert_store = RootCertStore::empty();
    for cert in load_native_certs().expect("could not load platform certs") {
        root_cert_store.add(&rustls::Certificate(cert.0)).unwrap();
    }
    let mut rustls_config = RustlsConfig::builder()
        .with_safe_defaults()
        .with_root_certificates(root_cert_store)
        .with_no_client_auth();

    // Set ALPN protocol to sect-v1
    rustls_config.alpn_protocols = vec![b"sect-v1".to_vec()];
    rustls_config.enable_sni = false;

    // T1.2: cert-DER pinning (replaces InsecureSkipVerify).
    // Set RELAY_CERT_SHA256 in .env.local:
    //   openssl x509 -in server.crt -outform DER | sha256sum  (run on the relay host)
    let relay_cert_sha256: [u8; 32] = {
        let hex_str = std::env::var("RELAY_CERT_SHA256").expect(
            "[CONNECTOR] RELAY_CERT_SHA256 not set in .env.local — \
             run `openssl x509 -in server.crt -outform DER | sha256sum` on the relay \
             and add the result to .env.local"
        );
        let bytes = hex::decode(hex_str.trim())
            .expect("[CONNECTOR] RELAY_CERT_SHA256 must be valid hex");
        assert!(bytes.len() == 32,
            "[CONNECTOR] RELAY_CERT_SHA256 must be 32 bytes (64 hex chars), got {}",
            bytes.len());
        let mut arr = [0u8; 32];
        arr.copy_from_slice(&bytes);
        arr
    };
    rustls_config
        .dangerous()
        .set_certificate_verifier(Arc::new(CertDerPinningVerifier { expected_cert_sha256: relay_cert_sha256 }));

    let client_config = quinn::ClientConfig::new(Arc::new(rustls_config));
    // Bind to 0.0.0.0:0 (IPv4, all interfaces, random port)
    let mut endpoint = Endpoint::client("0.0.0.0:0".parse()?)?;
    endpoint.set_default_client_config(client_config.clone());

    println!("[QUIC] Establishing connection to {}...", relay_addr);
    let conn = endpoint.connect_with(client_config, *relay_addr, relay_addr.ip().to_string().as_str())?
        .await?;
    println!("[QUIC] Connection established, opening streams...");
    let (mut send, mut recv) = conn.open_bi().await?;
    println!("[QUIC] Bidirectional streams opened successfully");

    // Load relay public key from file (pass path, not PEM string)
    let relay_pubkey: RsaPublicKey = load_rsa_public_key("public_key.pem")?;
    let session_key = generate_session_key();
    {
        // Store the exact session key we will use with the relay
        let mut store = session_key_store.lock().await;
        *store = session_key.clone();
    }
    let enc_session_key_vec = encrypt_rsa(&relay_pubkey, &session_key)?;
    let enc_session_key_hex = hex::encode(&enc_session_key_vec);
    let session_key_hash = hex::encode(sha2::Sha256::digest(&session_key));

    // Extract the connector ID from the JWT token (as expected by relay)
    let connector_id = _my_id.to_string();
    
    // Build handshake JSON with device-id (new device-based routing)
    let handshake_data = serde_json::json!({
        "type": "handshake",
        "device-id": device_id,  // NEW: Device UUID for routing
        "access_token": access_token,
        "session-key": hex::decode(&enc_session_key_hex).unwrap(),
        "session-key-hash": session_key_hash,
        // Legacy fields for backward compatibility
        "ip": my_ip,
        "client-type": "connector",
        "id": connector_id,
    });
    let handshake_bytes = serde_json::to_vec(&handshake_data)?;
    let len = handshake_bytes.len() as u32;
    let len_buf = len.to_be_bytes();
    // The handshake carries the access token: log its size, never its content.
    println!("[QUIC] Sending handshake ({} bytes)", handshake_bytes.len());
    send.write_all(&len_buf).await?;
    send.write_all(&handshake_bytes).await?;
    // Wait for handshake response
    let mut resp_len_buf = [0u8; 4];
    recv.read_exact(&mut resp_len_buf).await?;
    let resp_len = u32::from_be_bytes(resp_len_buf);
    let mut resp_buf = vec![0u8; resp_len as usize];
    recv.read_exact(&mut resp_buf).await?;
    let resp_json: serde_json::Value = serde_json::from_slice(&resp_buf)?;
    println!("[QUIC] Handshake response: {}", resp_json);
    if resp_json.get("status").and_then(|v| v.as_str()) != Some("success") {
        anyhow::bail!("Handshake failed: {:?}", resp_json);
    }
    Ok((send, recv, conn))
}

// --- Relay cert-DER pinning verifier (T1.2) ---
// Pins SHA-256 of the relay's end-entity certificate DER bytes.
// Upgrade path: replace with SPKI-only hash using x509-parser (see ARCHITECTURE_TARGET.md §9.1).
pub struct CertDerPinningVerifier {
    expected_cert_sha256: [u8; 32],
}
impl ServerCertVerifier for CertDerPinningVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &Certificate,
        _intermediates: &[Certificate],
        _server_name: &ServerName,
        _scts: &mut dyn Iterator<Item = &[u8]>,
        _ocsp_response: &[u8],
        _now: SystemTime,
    ) -> std::result::Result<rustls::client::ServerCertVerified, rustls::Error> {
        use sha2::{Sha256, Digest};
        let got: [u8; 32] = Sha256::digest(&end_entity.0).into();
        if got == self.expected_cert_sha256 {
            Ok(rustls::client::ServerCertVerified::assertion())
        } else {
            Err(rustls::Error::General(format!(
                "relay cert DER pin mismatch: expected {}, got {}",
                hex::encode(self.expected_cert_sha256),
                hex::encode(got),
            )))
        }
    }
}

fn decode_jwt_id(token: &str) -> Option<String> {
    let parts: Vec<&str> = token.split('.').collect();
    println!("[DEBUG] JWT parts count: {}", parts.len());
    if parts.len() != 3 {
        println!("[DEBUG] JWT does not have 3 parts");
        return None;
    }
    println!("[DEBUG] JWT payload part length: {}", parts[1].len());
    
    // Add padding to the base64 string if needed
    let mut padded = parts[1].to_string();
    while padded.len() % 4 != 0 {
        padded.push('=');
    }
    
    let decoded = match URL_SAFE.decode(&padded) {
        Ok(d) => {
            println!("[DEBUG] Base64 decode successful");
            d
        },
        Err(e) => {
            println!("[DEBUG] Base64 decode failed: {}", e);
            return None;
        }
    };
    println!("[DEBUG] Decoded payload: {}", String::from_utf8_lossy(&decoded));
    let v: Value = match serde_json::from_slice(&decoded) {
        Ok(j) => j,
        Err(e) => {
            println!("[DEBUG] JSON parse failed: {}", e);
            return None;
        }
    };
    println!("[DEBUG] Parsed JSON: {}", v);
    match v.get("id") {
        Some(id) => {
            if let Some(id_str) = id.as_str() {
                println!("[DEBUG] Found ID: {}", id_str);
                Some(id_str.to_string())
            } else {
                println!("[DEBUG] ID field is not a string");
                None
            }
        },
        None => {
            println!("[DEBUG] No ID field found in JWT");
            None
        }
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// PROOF TESTS for the two fixes that live in main.rs rather than utils.rs.
// Run with:  cargo test --bin connector
// ─────────────────────────────────────────────────────────────────────────────
#[cfg(test)]
mod tests {
    use super::*;

    /// P-29 / P-30 / P-31 / P-32. The exact frames the deleted path accepted are
    /// reconstructed here byte for byte and must now classify as RejectLegacy.
    ///
    /// The "message" case is the one that mattered: it used to be decrypted (with the E2E
    /// legacy key, or failing that with the RELAY session key) and written to tun0 with no
    /// policy check, no port check and no telemetry, and the connector's reply carried its
    /// own ACCESS_TOKEN in the inner JSON.
    #[test]
    fn proof_legacy_json_data_and_handshake_frames_are_rejected() {
        let legacy_data = serde_json::to_vec(&serde_json::json!({
            "type": "message",
            "sender-device-id": "11111111-1111-1111-1111-111111111111",
            "target-device-id": "22222222-2222-2222-2222-222222222222",
            "payload": "deadbeef",
        })).unwrap();
        let legacy_init = serde_json::to_vec(&serde_json::json!({
            "type": "e2e_init",
            "sender-device-id": "11111111-1111-1111-1111-111111111111",
            "data": { "public_key": "00".repeat(32) },
        })).unwrap();
        let legacy_resp = serde_json::to_vec(&serde_json::json!({
            "type": "e2e_response",
            "sender-device-id": "11111111-1111-1111-1111-111111111111",
            "data": { "public_key": "00".repeat(32) },
        })).unwrap();

        for (name, frame) in [("message", &legacy_data), ("e2e_init", &legacy_init), ("e2e_response", &legacy_resp)] {
            assert_eq!(classify_frame(frame), Admit::RejectLegacy, "legacy '{}' must be rejected", name);
            assert_ne!(classify_frame(frame), Admit::BinaryV2, "legacy '{}' must never reach the binary handler", name);
        }

        // A ver=2 declared INSIDE the JSON does not buy a frame anything: the wire version
        // is the first byte, not a field the sender picks.
        let claims_v2 = serde_json::to_vec(&serde_json::json!({
            "type": "message", "ver": 2, "counter": 1,
            "sender-device-id": "11111111-1111-1111-1111-111111111111",
            "payload": "deadbeef",
        })).unwrap();
        assert_eq!(classify_frame(&claims_v2), Admit::RejectLegacy);
    }

    /// The real binary frame the live path produces still classifies as BinaryV2, so the
    /// rejection above is not just "reject everything".
    #[test]
    fn proof_binary_v2_frame_still_admitted() {
        let keys = utils::derive_e2e_keys(&[9u8; 32], &[8u8; 32]);
        let inner = utils::encode_inner_packet(&[&[0x45u8, 0x00, 0x00, 0x14][..]]);
        let ct = utils::chacha20_seal(&keys.k_c2s, &keys.iv_c2s, 1, &inner).unwrap();
        let mut opaque = 1u64.to_be_bytes().to_vec();
        opaque.extend_from_slice(&ct);
        let frame = utils::encode_outer_frame(utils::MSG_DATA, &[0xAA; 16], &[0xBB; 16], &opaque);

        assert_eq!(frame[0], 0x02, "ver byte");
        assert_eq!(classify_frame(&frame), Admit::BinaryV2);

        // Control JSON the connector answers itself is untouched by the change.
        let pong = serde_json::to_vec(&serde_json::json!({ "type": "pong", "data": 7 })).unwrap();
        assert_eq!(classify_frame(&pong), Admit::Control);
        // Garbage is dropped, not guessed at.
        assert_eq!(classify_frame(b"not json at all"), Admit::Ignore);
        assert_eq!(classify_frame(&[]), Admit::Ignore);
    }

    /// P-28. A recorded E2E_INIT stays validly signed forever, and the insert into
    /// E2E_SESSIONS overwrites, so replaying one used to destroy the live session of the
    /// legitimate client. Replay is now refused on the session_id.
    #[tokio::test]
    async fn proof_replayed_e2e_init_session_id_is_rejected() {
        let dev = "dev-p28-a";
        let sid = [0x11u8; 32];

        assert!(session_id_is_fresh(dev, &sid).await, "first use of a session_id is accepted");
        assert!(!session_id_is_fresh(dev, &sid).await, "the SAME session_id replayed must be refused");
        assert!(!session_id_is_fresh(dev, &sid).await, "and stays refused");

        // A genuine new session from the same device is unaffected: this must not become a
        // one-session-per-device lockout.
        assert!(session_id_is_fresh(dev, &[0x22u8; 32]).await);

        // The history is per sender, so one device cannot burn another device's ids.
        assert!(session_id_is_fresh("dev-p28-b", &sid).await);
    }

    /// The ceiling, stated as a test rather than only as a comment: the history holds
    /// SESSION_ID_HISTORY ids per sender, so an E2E_INIT older than that is replayable
    /// again. Anyone who tightens this should change the assertion deliberately.
    #[tokio::test]
    async fn proof_session_id_history_is_bounded_and_evicts_oldest() {
        let dev = "dev-p28-c";
        let oldest = [0xF0u8; 32];
        assert!(session_id_is_fresh(dev, &oldest).await);
        for i in 0..SESSION_ID_HISTORY {
            let mut sid = [0u8; 32];
            sid[..8].copy_from_slice(&(i as u64).to_be_bytes());
            assert!(session_id_is_fresh(dev, &sid).await);
        }
        assert!(
            session_id_is_fresh(dev, &oldest).await,
            "documented ceiling: after {} newer ids the oldest is forgotten and replayable",
            SESSION_ID_HISTORY
        );
    }
}
