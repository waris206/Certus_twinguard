//! Utility functions for encryption, session key, message encoding, and policy check

use anyhow::Result;
use std::collections::{HashMap, HashSet};
use rand::RngCore;
use rsa::{RsaPublicKey, Oaep, pkcs8::DecodePublicKey};
use sha2::Sha256;
use serde::Deserialize;
use serde::Serialize;
use aes::Aes256;
use block_modes::{BlockMode, Cbc};
use block_modes::block_padding::Pkcs7;
use rand::Rng;
use std::sync::Mutex as StdMutex;
use lazy_static::lazy_static;
use std::path::{Path, PathBuf};

// Type alias for AES-256 CBC
// Key size: 32 bytes, IV size: 16 bytes
type Aes256Cbc = Cbc<Aes256, Pkcs7>;

// Data structures for Resource, Policy, User
// For unused fields in Resource and User, prefix with _
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Resource {
    pub address: String,
    #[serde(rename = "icmpStatus", default)]
    pub icmp_status: String,
    #[serde(rename = "tcpStatus", default)]
    pub tcp_status: String,
    #[serde(rename = "udpStatus", default)]
    pub udp_status: String,
    #[serde(rename = "tcpPorts", default)]
    pub tcp_ports: Vec<String>,
    #[serde(rename = "udpPorts", default)]
    pub udp_ports: Vec<String>,
    /// High criticality (a lock, a garage door): every allowed packet to this resource is held
    /// until the trust engine has scored it (telemetry::decide). Absent = false, so a Controller
    /// that predates the flag changes nothing.
    #[serde(default)]
    pub hold: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Policy {
    #[serde(rename = "type")]
    pub policy_type: String, // "user" or "group"
    // HashSet, not Vec: policy_check() is now called once per data packet (T1.3.1), and a
    // Vec<String>::contains() here would be an O(n) scan per lookup, per packet. HashSet
    // gives O(1) membership checks; order was never semantically meaningful for a set of ids.
    pub ids: HashSet<String>,
    #[serde(rename = "resourceIds", default)]
    pub resource_ids: HashSet<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct User {
    pub ip: String,
    #[serde(rename = "deviceId")]
    pub device_id: Option<String>,  // NEW: Client's device UUID for routing
    pub status: bool,
    pub groups: Vec<String>,
    // T1b/T10 Phase 2: this user's paired client devices, keyed by device_id, each with
    // its registered Ed25519 identity public key (hex). The controller sends this over
    // the wire as `device_id` (snake_case), not `deviceId`, so the field above is
    // always None in practice — user resolution goes through `find_user_id_for_device`,
    // which searches this list instead. Phase 3 verifies a signed E2E_INIT against the
    // matching entry's identity_pub_key via `find_identity_pub_key`.
    #[serde(rename = "identityDevices", default)]
    pub identity_devices: Vec<IdentityDevice>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IdentityDevice {
    #[serde(rename = "deviceId")]
    pub device_id: String,
    #[serde(rename = "identityPubKey")]
    pub identity_pub_key: String,
}

/// T1b/T10 Phase 3: look up a client's registered Ed25519 identity public key by
/// device_id, searching every user's `identity_devices`. Returns `None` on any
/// malformed/missing key so the caller fails closed rather than trusting a partial match.
pub fn find_identity_pub_key(users: &HashMap<String, User>, device_id: &str) -> Option<[u8; 32]> {
    for user in users.values() {
        for dev in &user.identity_devices {
            if dev.device_id == device_id {
                if let Ok(bytes) = hex::decode(&dev.identity_pub_key) {
                    if bytes.len() == 32 {
                        let mut arr = [0u8; 32];
                        arr.copy_from_slice(&bytes);
                        return Some(arr);
                    }
                }
            }
        }
    }
    None
}

/// Resolve which user a data-plane sender_device_id belongs to, for per-packet policy_check.
/// The controller's top-level `User.device_id` (see field comment above) is never actually
/// populated over the wire, so this searches `identity_devices` instead — the same list
/// `find_identity_pub_key` already trusts for E2E signature verification. Falls back to the
/// legacy top-level field in case some future caller does populate it.
pub fn find_user_id_for_device(users: &HashMap<String, User>, device_id: &str) -> Option<String> {
    for (user_id, user) in users {
        if user.identity_devices.iter().any(|d| d.device_id == device_id) {
            return Some(user_id.clone());
        }
    }
    users.iter()
        .find(|(_, u)| u.device_id.as_deref() == Some(device_id))
        .map(|(uid, _)| uid.clone())
}

/// Generate a session key (32 random bytes for AES-256)
pub fn generate_session_key() -> Vec<u8> {
    let mut key = vec![0u8; 32];
    rand::thread_rng().fill_bytes(&mut key);
    key
}

/// Encrypt session key with RSA public key (OAEP, SHA256), output as hex string
pub fn encrypt_session_key(session_key: &[u8], public_key_pem: &str) -> Result<String> {
    let pub_key = RsaPublicKey::from_public_key_pem(public_key_pem)?;
    let padding = Oaep::new::<Sha256>();
    let encrypted = pub_key.encrypt(&mut rand::thread_rng(), padding, session_key)?;
    Ok(hex::encode(encrypted))
}

/// Policy check: does user have access to resource?
pub fn policy_check(
    user_id: &str,
    resource_id: &str,
    users: &HashMap<String, User>,
    policies: &HashMap<String, Policy>,
) -> bool {
    // Check user policies
    for policy in policies.values() {
        if policy.policy_type == "user" {
            if policy.ids.contains(&user_id.to_string()) && policy.resource_ids.contains(&resource_id.to_string()) {
                return true;
            }
        }
    }
    // Check group policies
    if let Some(user) = users.get(user_id) {
        for policy in policies.values() {
            if policy.policy_type == "group" && policy.resource_ids.contains(&resource_id.to_string()) {
                for group in &policy.ids {
                    if user.groups.contains(group) {
                        return true;
                    }
                }
            }
        }
    }
    false
}

/// L4 policy enforcement: does this resource's protocol/port configuration allow this
/// specific packet? `policy_check` above only answers "is this user allowed to reach this
/// resource at all" — it never looked at protocol or port, so a user granted access to a
/// resource could reach it on *any* port. This is the missing per-request check, matching
/// exactly the three states the Resource form offers (Resourceform.tsx): "allowed" (all
/// ports), "blocked" (none), "custom" (only the listed ports). Fails closed on anything
/// else (unset/unrecognized status, or a TCP/UDP packet too short to carry a port).
pub fn port_check(resource: &Resource, protocol: u8, dst_port: Option<u16>) -> bool {
    const PROTO_ICMP: u8 = 1;
    const PROTO_TCP: u8 = 6;
    const PROTO_UDP: u8 = 17;

    fn ports_allowed(status: &str, ports: &[String], dst_port: Option<u16>) -> bool {
        match status {
            "allowed" => true,
            "blocked" => false,
            "custom" => match dst_port {
                Some(p) => ports.iter().any(|s| s.trim() == p.to_string()),
                None => false, // couldn't parse a port for a "custom" resource — fail closed
            },
            _ => false, // status not configured — fail closed, not open
        }
    }

    match protocol {
        PROTO_ICMP => resource.icmp_status == "allowed",
        PROTO_TCP => ports_allowed(&resource.tcp_status, &resource.tcp_ports, dst_port),
        PROTO_UDP => ports_allowed(&resource.udp_status, &resource.udp_ports, dst_port),
        _ => false, // any other IP protocol — fail closed
    }
}

/// Parses just enough of a raw IPv4 packet to get the L4 protocol number and, for TCP/UDP,
/// the destination port. Deliberately not a full TcpHeaderSlice/UdpHeaderSlice parse: both
/// protocols place the destination port at bytes 2..4 of their header (which starts right
/// after the IP header, whose real byte length — accounting for IP options — is
/// `ip.slice().len()`), so reading it directly avoids depending on either transport type.
pub fn parse_l4(raw_packet: &[u8], ip: &etherparse::Ipv4HeaderSlice) -> (u8, Option<u16>) {
    let protocol: u8 = ip.protocol();
    let ip_header_len = ip.slice().len();
    let port = match protocol {
        6 | 17 if raw_packet.len() >= ip_header_len + 4 => {
            let transport = &raw_packet[ip_header_len..];
            Some(u16::from_be_bytes([transport[2], transport[3]]))
        }
        _ => None,
    };
    (protocol, port)
}

/// The TCP or UDP source port (bytes 0..2 of either header), for the trust engine's per-socket
/// traffic statistics. `None` for other protocols or a truncated packet.
pub fn parse_src_port(raw_packet: &[u8], ip: &etherparse::Ipv4HeaderSlice) -> Option<u16> {
    let ip_header_len = ip.slice().len();
    match ip.protocol() {
        6 | 17 if raw_packet.len() >= ip_header_len + 2 => {
            let transport = &raw_packet[ip_header_len..];
            Some(u16::from_be_bytes([transport[0], transport[1]]))
        }
        _ => None,
    }
}

/// The IP protocol number as the trust engine names it.
pub fn protocol_name(protocol: u8) -> String {
    match protocol {
        1 => "icmp".to_string(),
        6 => "tcp".to_string(),
        17 => "udp".to_string(),
        n => n.to_string(),
    }
}

/// Encrypt data with AES-256-CBC. Returns IV + ciphertext.
pub fn encrypt_data(data: &[u8], key: &[u8]) -> Result<Vec<u8>> {
    let iv: [u8; 16] = rand::thread_rng().gen();
    let cipher = Aes256Cbc::new_from_slices(key, &iv)?;
    let ciphertext = cipher.encrypt_vec(data);
    let mut out = iv.to_vec();
    out.extend_from_slice(&ciphertext);
    Ok(out)
}

/// Decrypt data with AES-256-CBC. Expects IV + ciphertext.
pub fn decrypt_data(data: &[u8], key: &[u8]) -> Result<Vec<u8>> {
    if data.len() < 16 {
        anyhow::bail!("Data too short for IV");
    }
    let (iv, ciphertext) = data.split_at(16);
    let cipher = Aes256Cbc::new_from_slices(key, iv)?;
    let plaintext = cipher.decrypt_vec(ciphertext)?;
    Ok(plaintext)
}

// Refresh token logic
lazy_static! {
    static ref REFRESH_TOKEN: StdMutex<Option<String>> = StdMutex::new(None);
}

pub fn set_refresh_token(token: String) {
    let mut t = REFRESH_TOKEN.lock().unwrap();
    *t = Some(token);
}

pub fn get_refresh_token() -> Option<String> {
    let t = REFRESH_TOKEN.lock().unwrap();
    t.clone()
}

// Event handler structure for resource/user/policy updates (to be implemented in main.rs)
pub trait EventHandler {
    fn on_init_resources(&self, resources: serde_json::Value);
    fn on_update_resource(&self, resource: serde_json::Value);
    fn on_insert_resource(&self, resource: serde_json::Value);
    fn on_delete_resource(&self, resource: serde_json::Value);
    fn on_init_users(&self, users: serde_json::Value);
    fn on_update_user(&self, user: serde_json::Value);
    fn on_delete_user(&self, user: serde_json::Value);
    fn on_init_policies(&self, policies: serde_json::Value);
    fn on_update_policy(&self, policy: serde_json::Value);
    fn on_delete_policy(&self, policy: serde_json::Value);
    fn on_insert_policy(&self, policy: serde_json::Value);
    fn on_recieve_users(&self, users: serde_json::Value);
}

/// Robustly decode possibly double-encoded JSON (e.g., from jsonpickle)
pub fn robust_json_decode(data: &[u8]) -> Result<serde_json::Value> {
    let mut val: serde_json::Value = serde_json::from_slice(data)?;
    // If the result is a string, try to parse again (possibly multiple times)
    let mut tries = 0;
    while let serde_json::Value::String(s) = &val {
        if let Ok(inner) = serde_json::from_str::<serde_json::Value>(s) {
            val = inner;
            tries += 1;
            if tries > 3 { break; }
        } else {
            break;
        }
    }
    Ok(val)
}

// Load an RSA public key from a PEM file
pub fn load_rsa_public_key(path: &str) -> anyhow::Result<RsaPublicKey> {
    let pem = std::fs::read_to_string(path)?;
    let pubkey = RsaPublicKey::from_public_key_pem(&pem)?;
    Ok(pubkey)
}

// Encrypt data with RSA-OAEP-SHA256
pub fn encrypt_rsa(pubkey: &RsaPublicKey, data: &[u8]) -> anyhow::Result<Vec<u8>> {
    let mut rng = rand::thread_rng();
    let enc = pubkey.encrypt(&mut rng, Oaep::new::<Sha256>(), data)?;
    Ok(enc)
}

// ─── T1.1 — ChaCha20-Poly1305 + HKDF-SHA256 ─────────────────────────────

/// Derived keys for one E2E session (both directions).
pub struct E2eKeys {
    pub k_c2s:  [u8; 32],
    pub iv_c2s: [u8; 12],
    pub k_s2c:  [u8; 32],
    pub iv_s2c: [u8; 12],
}

/// HKDF-SHA256: derive direction-split keys from X25519 shared secret.
/// `session_id` (32 random bytes generated by the initiator) is the HKDF salt.
pub fn derive_e2e_keys(session_id: &[u8; 32], shared_secret: &[u8; 32]) -> E2eKeys {
    use hkdf::Hkdf;
    let hk = Hkdf::<Sha256>::new(Some(session_id.as_ref()), shared_secret.as_ref());
    let mut k_c2s  = [0u8; 32];
    let mut iv_c2s = [0u8; 12];
    let mut k_s2c  = [0u8; 32];
    let mut iv_s2c = [0u8; 12];
    hk.expand(b"sect-c2s-key", &mut k_c2s).expect("hkdf expand k_c2s");
    hk.expand(b"sect-c2s-iv",  &mut iv_c2s).expect("hkdf expand iv_c2s");
    hk.expand(b"sect-s2c-key", &mut k_s2c).expect("hkdf expand k_s2c");
    hk.expand(b"sect-s2c-iv",  &mut iv_s2c).expect("hkdf expand iv_s2c");
    E2eKeys { k_c2s, iv_c2s, k_s2c, iv_s2c }
}

/// TLS 1.3 §5.3 nonce: IV XOR (0x00000000 ‖ counter_be8) = 12 bytes.
fn make_nonce(iv: &[u8; 12], counter: u64) -> [u8; 12] {
    let mut n = *iv;
    let cb = counter.to_be_bytes();
    for i in 0..8 { n[4 + i] ^= cb[i]; }
    n
}

/// ChaCha20-Poly1305 seal. Returns ciphertext ‖ 16-byte Poly1305 tag.
pub fn chacha20_seal(
    key:      &[u8; 32],
    iv:       &[u8; 12],
    counter:  u64,
    plaintext: &[u8],
) -> anyhow::Result<Vec<u8>> {
    use chacha20poly1305::{ChaCha20Poly1305, Key, Nonce, aead::{Aead, KeyInit}};
    let nonce_bytes = make_nonce(iv, counter);
    let cipher = ChaCha20Poly1305::new(Key::from_slice(key));
    cipher
        .encrypt(Nonce::from_slice(&nonce_bytes), plaintext)
        .map_err(|e| anyhow::anyhow!("chacha20_seal: {:?}", e))
}

/// ChaCha20-Poly1305 open. Verifies the Poly1305 tag before returning plaintext.
pub fn chacha20_open(
    key:        &[u8; 32],
    iv:         &[u8; 12],
    counter:    u64,
    ciphertext: &[u8],
) -> anyhow::Result<Vec<u8>> {
    use chacha20poly1305::{ChaCha20Poly1305, Key, Nonce, aead::{Aead, KeyInit}};
    let nonce_bytes = make_nonce(iv, counter);
    let cipher = ChaCha20Poly1305::new(Key::from_slice(key));
    cipher
        .decrypt(Nonce::from_slice(&nonce_bytes), ciphertext)
        .map_err(|e| anyhow::anyhow!("chacha20_open: {:?}", e))
}

/// Per-direction send counter with lease-based disk persistence.
/// LEASE = 1,000,000 frames — raised from the original 100,000 to cut disk-write frequency
/// 10x for high-throughput sessions (e.g. video streams) on wear-sensitive flash storage
/// (SD/eMMC) in embedded home hubs. The crash-recovery cost of a larger lease is the number
/// of skipped nonces after an unclean restart, which stays negligible against a 64-bit counter.
pub const COUNTER_LEASE: u64 = 1_000_000;

pub struct CounterState {
    pub counter:           u64,
    pub persisted_ceiling: u64,
    pub persist_path:      PathBuf,
}

impl CounterState {
    /// Load from disk (starts at 0 when file is absent or unparseable).
    pub fn load(path: impl AsRef<Path>) -> Self {
        let path = path.as_ref().to_path_buf();
        let p: u64 = std::fs::read_to_string(&path)
            .ok()
            .and_then(|s| s.trim().parse().ok())
            .unwrap_or(0);
        CounterState { counter: p, persisted_ceiling: p, persist_path: path }
    }

    /// Increment before each send. Returns `Err` if the disk write fails (FAIL-CLOSED).
    pub fn increment(&mut self) -> anyhow::Result<u64> {
        self.counter += 1;
        if self.counter >= self.persisted_ceiling {
            let new_ceiling = self.counter + COUNTER_LEASE;
            self.write_ceiling(new_ceiling)?;
            self.persisted_ceiling = new_ceiling;
        }
        Ok(self.counter)
    }

    fn write_ceiling(&self, ceiling: u64) -> anyhow::Result<()> {
        let tmp = self.persist_path.with_extension("tmp");
        std::fs::write(&tmp, ceiling.to_string())?;
        std::fs::rename(&tmp, &self.persist_path)?;
        Ok(())
    }
}

// ─── T1.3 — binary frame encoding / decoding ─────────────────────────────────

pub const BINARY_VER: u8 = 0x02;
pub const MSG_DATA: u8 = 0x01;
pub const MSG_E2E_INIT: u8 = 0x02;
pub const MSG_E2E_RESPONSE: u8 = 0x03;
/// The connector has no end-to-end session for the sender (a step-up evicted it, or the connector
/// restarted): the sender should drop its own and handshake again. opaque = ts_be8 ‖ sig(64), the
/// signature by the connector's registered identity key over reset_message(target, ts). It carries
/// no key material; a relay can drop it but cannot forge it, and a replay is refused by the time.
pub const MSG_E2E_RESET: u8 = 0x04;
const RESET_DOMAIN: &[u8] = b"certus-e2e-reset-v1";

/// What a reset signs: a domain tag (so it can never be read as a 64-byte handshake transcript),
/// the device told to re-handshake, and the time.
pub fn reset_message(target: &[u8; 16], ts: u64) -> Vec<u8> {
    let mut m = Vec::with_capacity(RESET_DOMAIN.len() + 24);
    m.extend_from_slice(RESET_DOMAIN);
    m.extend_from_slice(target);
    m.extend_from_slice(&ts.to_be_bytes());
    m
}

pub fn sign_reset(sk: &ed25519_dalek::SigningKey, target: &[u8; 16], ts: u64) -> [u8; 64] {
    use ed25519_dalek::Signer;
    sk.sign(&reset_message(target, ts)).to_bytes()
}

/// Encode a ver=2 outer-frame body (WITHOUT the leading 4-byte length prefix).
/// Layout: [1B 0x02][4B payload_len BE][1B msg_type][16B sender][16B target][opaque…]
/// payload_len = 33 + len(opaque).
pub fn encode_outer_frame(
    msg_type: u8,
    sender: &[u8; 16],
    target: &[u8; 16],
    opaque: &[u8],
) -> Vec<u8> {
    let payload_len = (33u32 + opaque.len() as u32).to_be_bytes();
    let mut out = Vec::with_capacity(38 + opaque.len());
    out.push(BINARY_VER);
    out.extend_from_slice(&payload_len);
    out.push(msg_type);
    out.extend_from_slice(sender);
    out.extend_from_slice(target);
    out.extend_from_slice(opaque);
    out
}

/// Parse a ver=2 outer-frame body (caller has already confirmed buf[0] == 0x02).
/// Returns (msg_type, sender_bytes, target_bytes, opaque_payload_bytes).
pub fn parse_outer_frame(buf: &[u8]) -> anyhow::Result<(u8, [u8; 16], [u8; 16], Vec<u8>)> {
    if buf.len() < 38 {
        anyhow::bail!("binary frame too short: {} < 38", buf.len());
    }
    let msg_type = buf[5];
    let sender: [u8; 16] = buf[6..22]
        .try_into()
        .map_err(|_| anyhow::anyhow!("sender UUID slice error"))?;
    let target: [u8; 16] = buf[22..38]
        .try_into()
        .map_err(|_| anyhow::anyhow!("target UUID slice error"))?;
    Ok((msg_type, sender, target, buf[38..].to_vec()))
}

/// Encode raw IPv4 packets as a binary InnerPacket.
/// Format: [u16 count][u16 len_0][bytes_0]…[u16 len_n][bytes_n]
pub fn encode_inner_packet(packets: &[&[u8]]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&(packets.len() as u16).to_be_bytes());
    for pkt in packets {
        out.extend_from_slice(&(pkt.len() as u16).to_be_bytes());
        out.extend_from_slice(pkt);
    }
    out
}

/// Decode a binary InnerPacket into individual raw IPv4 packet buffers.
pub fn decode_inner_packet(data: &[u8]) -> anyhow::Result<Vec<Vec<u8>>> {
    if data.len() < 2 {
        anyhow::bail!("InnerPacket too short");
    }
    let count = u16::from_be_bytes([data[0], data[1]]) as usize;
    let mut packets = Vec::with_capacity(count);
    let mut pos = 2;
    for _ in 0..count {
        if pos + 2 > data.len() {
            anyhow::bail!("InnerPacket truncated (no pkt_len field)");
        }
        let pkt_len = u16::from_be_bytes([data[pos], data[pos + 1]]) as usize;
        pos += 2;
        if pos + pkt_len > data.len() {
            anyhow::bail!("InnerPacket pkt_len {} overruns buffer at pos {}", pkt_len, pos);
        }
        packets.push(data[pos..pos + pkt_len].to_vec());
        pos += pkt_len;
    }
    Ok(packets)
}

/// Parse a UUID hyphenated-lowercase string into 16 raw bytes.
pub fn uuid_to_bytes(s: &str) -> anyhow::Result<[u8; 16]> {
    use uuid::Uuid;
    let u = Uuid::parse_str(s).map_err(|e| anyhow::anyhow!("invalid UUID '{}': {}", s, e))?;
    Ok(*u.as_bytes())
}

/// Convert 16 raw UUID bytes to a hyphenated lowercase string.
pub fn bytes_to_uuid(b: [u8; 16]) -> String {
    use uuid::Uuid;
    Uuid::from_bytes(b).to_string()
}

// ─── T1b / T10 fix — Ed25519 device identity + authenticated handshake ───────
//
// This is the cryptographic core that closes T1b (unauthenticated E2E handshake)
// and T10 (device-ID squatting). The device holds a long-term Ed25519 identity key
// (private key never leaves the device); it SIGNS the binding `session_id ‖ ephemeral_pub`
// in E2E_INIT/E2E_RESPONSE, and the peer VERIFIES that signature against the sender's
// registered identity public key before doing the X25519 DH — fail-closed on any failure.
// A man-in-the-middle cannot forge the signature without the device's private key, so it
// can no longer substitute its own ephemeral key (T1b). Binding device_id ↔ identity key
// at registration closes the squatting path (T10).
//
// Wiring into the live handshake frames and the Controller-side key distribution/pairing
// is specified in `docs/EXPLANATION.md` and integrated as a coordinated step; the
// functions below are the verified primitives that integration builds on.

/// Load the device's long-term Ed25519 identity signing key from `path`, generating and
/// persisting a new one on first run. Mirrors the existing `device_id.txt` persistence
/// pattern. The 32-byte private seed never leaves the device.
pub fn load_or_create_identity_key(path: impl AsRef<Path>) -> anyhow::Result<ed25519_dalek::SigningKey> {
    use ed25519_dalek::SigningKey;
    if let Ok(bytes) = std::fs::read(path.as_ref()) {
        if bytes.len() == 32 {
            let seed: [u8; 32] = bytes[..32].try_into().unwrap();
            return Ok(SigningKey::from_bytes(&seed));
        }
    }
    use rand::rngs::OsRng;
    let sk = SigningKey::generate(&mut OsRng);
    std::fs::write(path.as_ref(), sk.to_bytes())?;
    Ok(sk)
}

// Handshake transcripts (formal/cte_protocol.pv). Each side signs the identifiers of both ends and,
// for the response, both ephemeral keys, under a domain tag and a role byte, so an INIT transcript can
// never be read as a RESPONSE or as a reset. Signing only `session_id || own ephemeral` let an attacker
// with a paired device of its own re-sign a victim's E2E_INIT under its own identifier: the connector
// derived the victim's session key but filed the session, and every packet in it, under the
// attacker's device (identity misbinding, found with ProVerif). The wire format is unchanged: the
// signature is still 64 bytes; only what it covers changed.
const HS_DOMAIN: &[u8] = b"certus-e2e-hs-v2";
const HS_INIT: u8 = 0x01;
const HS_RESP: u8 = 0x02;

/// What an E2E_INIT signs: tag, role, client id, connector id, session_id, the client's ephemeral key.
pub fn init_transcript(client_id: &[u8; 16], connector_id: &[u8; 16], session_id: &[u8; 32],
                       client_eph: &[u8; 32]) -> Vec<u8> {
    let mut m = Vec::with_capacity(HS_DOMAIN.len() + 1 + 16 + 16 + 32 + 32);
    m.extend_from_slice(HS_DOMAIN);
    m.push(HS_INIT);
    m.extend_from_slice(client_id);
    m.extend_from_slice(connector_id);
    m.extend_from_slice(session_id);
    m.extend_from_slice(client_eph);
    m
}

/// What an E2E_RESPONSE signs: tag, role, connector id, client id, session_id, both ephemeral keys.
pub fn resp_transcript(connector_id: &[u8; 16], client_id: &[u8; 16], session_id: &[u8; 32],
                       client_eph: &[u8; 32], connector_eph: &[u8; 32]) -> Vec<u8> {
    let mut m = Vec::with_capacity(HS_DOMAIN.len() + 1 + 16 + 16 + 32 + 32 + 32);
    m.extend_from_slice(HS_DOMAIN);
    m.push(HS_RESP);
    m.extend_from_slice(connector_id);
    m.extend_from_slice(client_id);
    m.extend_from_slice(session_id);
    m.extend_from_slice(client_eph);
    m.extend_from_slice(connector_eph);
    m
}

fn sign_transcript(sk: &ed25519_dalek::SigningKey, transcript: &[u8]) -> [u8; 64] {
    use ed25519_dalek::Signer;
    sk.sign(transcript).to_bytes()
}

/// FAIL-CLOSED: `false` on any error (malformed key, forged or tampered signature, other transcript).
fn verify_transcript(peer_identity_pub: &[u8; 32], transcript: &[u8], sig: &[u8; 64]) -> bool {
    use ed25519_dalek::{Signature, Verifier, VerifyingKey};
    match VerifyingKey::from_bytes(peer_identity_pub) {
        Ok(vk) => vk.verify(transcript, &Signature::from_bytes(sig)).is_ok(),
        Err(_) => false,
    }
}

/// The client signs its E2E_INIT with its long-term identity key.
pub fn sign_init(sk: &ed25519_dalek::SigningKey, client_id: &[u8; 16], connector_id: &[u8; 16],
                 session_id: &[u8; 32], client_eph: &[u8; 32]) -> [u8; 64] {
    sign_transcript(sk, &init_transcript(client_id, connector_id, session_id, client_eph))
}

/// The connector checks an E2E_INIT against the identity key REGISTERED for the sender's id.
pub fn verify_init(client_identity_pub: &[u8; 32], client_id: &[u8; 16], connector_id: &[u8; 16],
                   session_id: &[u8; 32], client_eph: &[u8; 32], sig: &[u8; 64]) -> bool {
    verify_transcript(client_identity_pub, &init_transcript(client_id, connector_id, session_id, client_eph), sig)
}

/// The connector signs its E2E_RESPONSE, binding the client it answers and the client's ephemeral key.
pub fn sign_resp(sk: &ed25519_dalek::SigningKey, connector_id: &[u8; 16], client_id: &[u8; 16],
                 session_id: &[u8; 32], client_eph: &[u8; 32], connector_eph: &[u8; 32]) -> [u8; 64] {
    sign_transcript(sk, &resp_transcript(connector_id, client_id, session_id, client_eph, connector_eph))
}

/// The client checks an E2E_RESPONSE against the connector's REGISTERED identity key, for its own id
/// and the ephemeral key it sent.
pub fn verify_resp(connector_identity_pub: &[u8; 32], connector_id: &[u8; 16], client_id: &[u8; 16],
                   session_id: &[u8; 32], client_eph: &[u8; 32], connector_eph: &[u8; 32],
                   sig: &[u8; 64]) -> bool {
    verify_transcript(connector_identity_pub,
                      &resp_transcript(connector_id, client_id, session_id, client_eph, connector_eph), sig)
}

/// 4096-slot sliding-window duplicate/replay detector.
pub struct ReplayWindow {
    bits:    [u64; 64],  // 64 × 64 = 4096 bits
    highest: u64,
}

impl ReplayWindow {
    pub fn new() -> Self {
        ReplayWindow { bits: [0u64; 64], highest: 0 }
    }

    /// True if `counter` is new and inside the window, without marking it. Check this before the
    /// AEAD tag is verified and mark with `check_and_set` only after it verified: marking first let
    /// a forged frame with a high counter slide the window forward, so genuine frames that followed
    /// were rejected as old (only someone on the path, such as the relay, can send one).
    pub fn would_accept(&self, counter: u64) -> bool {
        const W: u64 = 4096;
        if counter > self.highest {
            return true;
        }
        if self.highest >= W && counter < self.highest - W + 1 {
            return false;
        }
        let pos = (counter % W) as usize;
        self.bits[pos / 64] & (1u64 << (pos % 64)) == 0
    }

    /// Returns `true` if `counter` is new and within the window (marks it seen).
    /// Returns `false` if `counter` is a duplicate or more than 4095 below `highest`.
    pub fn check_and_set(&mut self, counter: u64) -> bool {
        const W: u64 = 4096;
        if counter > self.highest {
            let shift = counter - self.highest;
            if shift >= W {
                self.bits = [0u64; 64];
            } else {
                for n in (self.highest + 1)..=counter {
                    let pos = (n % W) as usize;
                    self.bits[pos / 64] &= !(1u64 << (pos % 64));
                }
            }
            self.highest = counter;
        } else if self.highest >= W && counter < self.highest - W + 1 {
            return false;
        }
        let pos = (counter % W) as usize;
        let w = pos / 64;
        let b = pos % 64;
        if self.bits[w] & (1u64 << b) != 0 {
            return false;
        }
        self.bits[w] |= 1u64 << b;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json;

    /// The bytes a reset signs are pinned: sect/client/src/utils.rs verifies the same layout.
    #[test]
    fn reset_signs_domain_target_and_time() {
        let target = [7u8; 16];
        let m = reset_message(&target, 0x0102030405060708);
        assert_eq!(&m[..19], b"certus-e2e-reset-v1");
        assert_eq!(&m[19..35], &target);
        assert_eq!(&m[35..], &[1, 2, 3, 4, 5, 6, 7, 8]);
        assert_ne!(m.len(), 64, "never the length of a handshake transcript");
        let sk = ed25519_dalek::SigningKey::from_bytes(&[3u8; 32]);
        let sig = sign_reset(&sk, &target, 42);
        use ed25519_dalek::Verifier;
        assert!(sk.verifying_key().verify(&reset_message(&target, 42), &ed25519_dalek::Signature::from_bytes(&sig)).is_ok());
        assert!(sk.verifying_key().verify(&reset_message(&[8u8; 16], 42), &ed25519_dalek::Signature::from_bytes(&sig)).is_err());
    }

    #[test]
    fn test_resource_deserialize() {
        let json = r#"{
            "address": "1.2.3.4",
            "icmpStatus": "allowed",
            "tcpStatus": "allowed",
            "udpStatus": "allowed",
            "tcpPorts": [],
            "udpPorts": []
        }"#;
        let res: Resource = serde_json::from_str(json).unwrap();
        assert_eq!(res.address, "1.2.3.4");
        assert_eq!(res.tcp_status, "allowed");
    }

    #[test]
    fn test_robust_json_decode_double_encoded() {
        // Simulate double-encoded JSON (as string inside a string)
        let inner = serde_json::json!({"foo": "bar", "num": 42});
        let inner_str = serde_json::to_string(&inner).unwrap();
        let outer = serde_json::to_string(&inner_str).unwrap();
        let decoded = robust_json_decode(outer.as_bytes()).unwrap();
        assert_eq!(decoded["foo"], "bar");
        assert_eq!(decoded["num"], 42);
    }

    // ─────────────────────────────────────────────────────────────────────────
    // PROOF TESTS (added 2026-07-05) — executed evidence that each core security
    // property works, calling the REAL project functions (not reimplementations).
    // Run with:  cargo test -p connector
    // ─────────────────────────────────────────────────────────────────────────
    use std::collections::{HashMap, HashSet};

    /// T2 fix: AEAD hides data AND detects tampering. Round-trips, and any single
    /// flipped byte (or wrong nonce/counter) makes decryption fail closed.
    #[test]
    fn proof_aead_roundtrip_and_tamper_rejected() {
        let key = [7u8; 32];
        let iv = [3u8; 12];
        let counter = 42u64;
        let plaintext = b"unlock=front_door";
        let ct = chacha20_seal(&key, &iv, counter, plaintext).unwrap();
        assert_eq!(chacha20_open(&key, &iv, counter, &ct).unwrap(), plaintext);
        let mut tampered = ct.clone();
        tampered[0] ^= 0x01;
        assert!(chacha20_open(&key, &iv, counter, &tampered).is_err(),
            "tampered ciphertext must be rejected");
        assert!(chacha20_open(&key, &iv, counter + 1, &ct).is_err(),
            "wrong counter/nonce must not decrypt");
    }

    /// T3 fix: replay window accepts a fresh counter once, rejects duplicates.
    #[test]
    fn proof_replay_window_rejects_duplicates() {
        let mut w = ReplayWindow::new();
        assert!(w.check_and_set(1), "first sight of 1 accepted");
        assert!(!w.check_and_set(1), "duplicate 1 rejected");
        assert!(w.check_and_set(2), "new 2 accepted");
        assert!(w.check_and_set(5000), "forward jump accepted");
        assert!(!w.check_and_set(5000), "duplicate 5000 rejected");
        assert!(!w.check_and_set(1), "counter now outside window rejected");
    }

    #[test]
    fn test_parse_src_port_tcp_and_icmp() {
        // 20-byte IPv4 header (IHL 5), protocol TCP, then source port 40000, destination port 8000
        let mut pkt = vec![0x45u8, 0, 0, 40, 0, 0, 0, 0, 64, 6, 0, 0, 10, 0, 0, 1, 10, 0, 0, 2];
        pkt.extend_from_slice(&40000u16.to_be_bytes());
        pkt.extend_from_slice(&8000u16.to_be_bytes());
        pkt.resize(40, 0);
        let ip = etherparse::Ipv4HeaderSlice::from_slice(&pkt).unwrap();
        assert_eq!(parse_src_port(&pkt, &ip), Some(40000));
        assert_eq!(parse_l4(&pkt, &ip), (6, Some(8000)));
        assert_eq!(protocol_name(6), "tcp");
        pkt[9] = 1; // ICMP: no ports
        let ip = etherparse::Ipv4HeaderSlice::from_slice(&pkt).unwrap();
        assert_eq!(parse_src_port(&pkt, &ip), None);
    }

    #[test]
    fn test_replay_window_would_accept_does_not_mark() {
        // A forged frame is checked with would_accept and fails its tag, so it is never marked:
        // the genuine frames after it must still be accepted.
        let mut w = ReplayWindow::new();
        assert!(w.check_and_set(10));
        assert!(w.would_accept(1_000_000), "a far-ahead counter would be accepted");
        assert!(w.would_accept(1_000_000), "checking twice changes nothing");
        assert!(w.check_and_set(11), "the next genuine frame is still inside the window");
        assert!(!w.would_accept(11), "a duplicate is refused without marking");
        assert!(!w.would_accept(10));
    }

    /// T1.1: HKDF is deterministic (both endpoints derive the same keys) AND the
    /// two directions use DIFFERENT keys, so one direction's compromise is contained.
    #[test]
    fn proof_hkdf_direction_split_keys() {
        let session_id = [9u8; 32];
        let shared = [11u8; 32];
        let k1 = derive_e2e_keys(&session_id, &shared);
        let k2 = derive_e2e_keys(&session_id, &shared);
        assert_eq!(k1.k_c2s, k2.k_c2s, "deterministic: same inputs -> same keys");
        assert_eq!(k1.k_s2c, k2.k_s2c);
        assert_ne!(k1.k_c2s, k1.k_s2c, "direction keys must differ");
        assert_ne!(k1.iv_c2s, k1.iv_s2c, "direction IVs must differ");
        assert_ne!(k1.k_c2s, derive_e2e_keys(&session_id, &[12u8; 32]).k_c2s,
            "different shared secret -> different keys");
    }

    /// T1.3: binary outer frame encodes/parses losslessly; header is exactly 38 bytes.
    #[test]
    fn proof_binary_frame_roundtrip() {
        let sender = [0xAAu8; 16];
        let target = [0xBBu8; 16];
        let opaque = b"opaque-sealed-bytes";
        let frame = encode_outer_frame(MSG_DATA, &sender, &target, opaque);
        assert_eq!(frame[0], BINARY_VER);
        assert_eq!(frame[5], MSG_DATA);
        let (mt, s, t, op) = parse_outer_frame(&frame).unwrap();
        assert_eq!((mt, s, t, op), (MSG_DATA, sender, target, opaque.to_vec()));
    }

    /// T1.3: binary InnerPacket packs/unpacks multiple raw packets losslessly.
    #[test]
    fn proof_inner_packet_roundtrip() {
        let p1 = vec![1u8, 2, 3, 4];
        let p2 = vec![9u8; 40];
        let decoded = decode_inner_packet(&encode_inner_packet(&[p1.as_slice(), p2.as_slice()])).unwrap();
        assert_eq!(decoded, vec![p1, p2]);
    }

    #[test]
    fn proof_uuid_roundtrip() {
        let s = "550e8400-e29b-41d4-a716-446655440000";
        assert_eq!(bytes_to_uuid(uuid_to_bytes(s).unwrap()), s);
    }

    /// V5 fix: per-packet authorisation. Authorised pair allowed; everything else denied.
    #[test]
    fn proof_policy_check_user_and_group() {
        let mut users = HashMap::new();
        users.insert("alice".to_string(), User {
            ip: "10.0.0.5".to_string(), device_id: Some("dev-1".to_string()),
            status: true, groups: vec!["family".to_string()], identity_devices: vec![],
        });
        users.insert("bob".to_string(), User {
            ip: "10.0.0.6".to_string(), device_id: None,
            status: true, groups: vec!["admins".to_string()], identity_devices: vec![],
        });
        let mut policies = HashMap::new();
        policies.insert("p1".to_string(), Policy {
            policy_type: "user".to_string(),
            ids: HashSet::from(["alice".to_string()]),
            resource_ids: HashSet::from(["r_lock".to_string()]),
        });
        policies.insert("g1".to_string(), Policy {
            policy_type: "group".to_string(),
            ids: HashSet::from(["admins".to_string()]),
            resource_ids: HashSet::from(["r_router".to_string()]),
        });
        assert!(policy_check("alice", "r_lock", &users, &policies), "user policy allows");
        assert!(policy_check("bob", "r_router", &users, &policies), "group policy allows");
        assert!(!policy_check("alice", "r_safe", &users, &policies), "no policy -> deny");
        assert!(!policy_check("mallory", "r_lock", &users, &policies), "unknown user -> deny");
        assert!(!policy_check("bob", "r_lock", &users, &policies), "wrong resource -> deny");
    }

    /// T9 fix: after a restart, the counter resumes at the persisted ceiling and
    /// never resets to 0 — so a nonce is never reused under the same key.
    #[test]
    fn proof_counter_persistence_survives_restart() {
        let path = std::env::temp_dir().join(format!("sect_counter_proof_{}.bin", std::process::id()));
        let _ = std::fs::remove_file(&path);
        {
            let mut cs = CounterState::load(&path);
            assert_eq!(cs.increment().unwrap(), 1);
            assert!(cs.persisted_ceiling >= 1);
        }
        let cs2 = CounterState::load(&path); // simulate process restart
        assert!(cs2.counter >= 1, "reload must NOT reset counter to 0");
        assert_eq!(cs2.counter, cs2.persisted_ceiling);
        let _ = std::fs::remove_file(&path);
    }

    /// End-to-end data-plane transform (everything except the QUIC hop, which is
    /// quinn's job): client encode+seal -> relay header-only routing -> connector
    /// parse+open+decode recovers the EXACT original packet; any tamper fails closed.
    #[test]
    fn proof_full_dataplane_transform_roundtrip() {
        let keys = derive_e2e_keys(&[1u8; 32], &[2u8; 32]);
        let sender = uuid_to_bytes("550e8400-e29b-41d4-a716-446655440000").unwrap();
        let target = uuid_to_bytes("650e8400-e29b-41d4-a716-446655440111").unwrap();
        let raw_ip: Vec<u8> = (0..64u8).collect();
        let counter = 7u64;

        // CLIENT: raw -> InnerPacket -> seal -> opaque(counter‖ct) -> outer frame
        let inner = encode_inner_packet(&[raw_ip.as_slice()]);
        let ct = chacha20_seal(&keys.k_c2s, &keys.iv_c2s, counter, &inner).unwrap();
        let mut opaque = counter.to_be_bytes().to_vec();
        opaque.extend_from_slice(&ct);
        let frame = encode_outer_frame(MSG_DATA, &sender, &target, &opaque);

        // RELAY: reads only the 38-byte header to route; never decrypts.
        let (mt, _s, t, _op) = parse_outer_frame(&frame).unwrap();
        assert_eq!(mt, MSG_DATA);
        assert_eq!(bytes_to_uuid(t), "650e8400-e29b-41d4-a716-446655440111");

        // CONNECTOR: parse -> open -> decode -> exact original packet.
        let (_mt, _s2, _t2, op2) = parse_outer_frame(&frame).unwrap();
        let recv_counter = u64::from_be_bytes(op2[..8].try_into().unwrap());
        assert_eq!(recv_counter, counter);
        let recovered = chacha20_open(&keys.k_c2s, &keys.iv_c2s, recv_counter, &op2[8..]).unwrap();
        let packets = decode_inner_packet(&recovered).unwrap();
        assert_eq!(packets[0], raw_ip, "full transform recovers the exact original packet");

        // Tamper the sealed body -> connector integrity check fails closed.
        let mut bad = frame.clone();
        let n = bad.len();
        bad[n - 1] ^= 0x01;
        let (_a, _b, _c, top) = parse_outer_frame(&bad).unwrap();
        assert!(chacha20_open(&keys.k_c2s, &keys.iv_c2s, counter, &top[8..]).is_err(),
            "tampered frame must fail integrity at the connector");
    }

    /// T1b fix proof, with the identities bound (formal/cte_protocol.pv): a signed E2E_INIT verifies
    /// for the real device and is REJECTED for every MITM or forgery variant: swapped ephemeral key,
    /// altered session id, tampered signature, another identity key, and, the misbinding ProVerif
    /// found, the same INIT presented under another device's id or to another connector.
    #[test]
    fn proof_identity_signed_handshake_rejects_mitm() {
        let sk = ed25519_dalek::SigningKey::from_bytes(&[5u8; 32]);
        let id_pub = sk.verifying_key().to_bytes();
        let (client, connector, other) = ([0xA1u8; 16], [0xC1u8; 16], [0xE1u8; 16]);
        let session_id = [1u8; 32];
        let eph = [2u8; 32];
        let sig = sign_init(&sk, &client, &connector, &session_id, &eph);

        assert!(verify_init(&id_pub, &client, &connector, &session_id, &eph, &sig),
            "the device's own signed handshake must verify");
        assert!(!verify_init(&id_pub, &client, &connector, &session_id, &[9u8; 32], &sig),
            "MITM swapping the ephemeral key must be rejected (this is the T1b close)");
        assert!(!verify_init(&id_pub, &client, &connector, &[8u8; 32], &eph, &sig),
            "a different session id must be rejected");
        let mut bad = sig; bad[0] ^= 0x01;
        assert!(!verify_init(&id_pub, &client, &connector, &session_id, &eph, &bad),
            "a tampered signature must be rejected");
        let attacker = ed25519_dalek::SigningKey::from_bytes(&[6u8; 32]);
        assert!(!verify_init(&attacker.verifying_key().to_bytes(), &client, &connector, &session_id, &eph, &sig),
            "an attacker's identity key must not validate the real device's signature");
        assert!(!verify_init(&id_pub, &other, &connector, &session_id, &eph, &sig),
            "the INIT must not verify under another device's id");
        assert!(!verify_init(&id_pub, &client, &other, &session_id, &eph, &sig),
            "the INIT must not verify at another connector");
    }

    /// The misbinding ProVerif found, end to end: an attacker device E takes the victim A's
    /// session_id and ephemeral key and re-signs them with E's own (registered) key. The old
    /// transcript (session_id || ephemeral) accepted that as E's handshake; now E can only sign a
    /// transcript naming E, the connector's response names E, and A refuses a response that is not
    /// bound to A and to A's ephemeral key.
    #[test]
    fn proof_handshake_cannot_be_rebound_to_another_device() {
        let a_sk = ed25519_dalek::SigningKey::from_bytes(&[31u8; 32]);
        let e_sk = ed25519_dalek::SigningKey::from_bytes(&[32u8; 32]);
        let c_sk = ed25519_dalek::SigningKey::from_bytes(&[33u8; 32]);
        let (a, e, c) = ([0xA2u8; 16], [0xE2u8; 16], [0xC2u8; 16]);
        let (session_id, ea, eb) = ([3u8; 32], [4u8; 32], [5u8; 32]);

        // A's real INIT, and E's re-signed copy of A's session_id and ephemeral key
        let sig_a = sign_init(&a_sk, &a, &c, &session_id, &ea);
        let sig_e = sign_init(&e_sk, &e, &c, &session_id, &ea);
        // A's signature does not verify as E's, so E cannot simply relabel A's frame
        assert!(!verify_init(&e_sk.verifying_key().to_bytes(), &e, &c, &session_id, &ea, &sig_a));
        // E's own signature does verify as E's: the connector answers E, binding E and ea
        assert!(verify_init(&e_sk.verifying_key().to_bytes(), &e, &c, &session_id, &ea, &sig_e));
        let resp_for_e = sign_resp(&c_sk, &c, &e, &session_id, &ea, &eb);
        // ... and A refuses that response, although session_id and its own ephemeral key match
        assert!(!verify_resp(&c_sk.verifying_key().to_bytes(), &c, &a, &session_id, &ea, &eb, &resp_for_e),
            "a response made for another device's handshake must be refused");
        // a response bound to A, but for another ephemeral key of A, is refused too
        let resp_other_eph = sign_resp(&c_sk, &c, &a, &session_id, &[6u8; 32], &eb);
        assert!(!verify_resp(&c_sk.verifying_key().to_bytes(), &c, &a, &session_id, &ea, &eb, &resp_other_eph));
        // the genuine response for A verifies
        let resp_for_a = sign_resp(&c_sk, &c, &a, &session_id, &ea, &eb);
        assert!(verify_resp(&c_sk.verifying_key().to_bytes(), &c, &a, &session_id, &ea, &eb, &resp_for_a));
        // an INIT signature can never be read as a response, nor a response as an INIT
        assert!(!verify_resp(&a_sk.verifying_key().to_bytes(), &a, &c, &session_id, &ea, &eb, &sig_a));
        assert!(!verify_init(&c_sk.verifying_key().to_bytes(), &c, &a, &session_id, &ea, &resp_for_a));
    }

    /// The handshake transcripts, byte for byte. The client and the connector each build them (two
    /// crates), and this same test in both pins them to one literal layout, so they cannot drift.
    #[test]
    fn handshake_transcripts_have_the_pinned_layout() {
        let (cl, co, sid, ea, eb) = ([1u8; 16], [2u8; 16], [3u8; 32], [4u8; 32], [5u8; 32]);
        let mut init = b"certus-e2e-hs-v2".to_vec();
        init.push(0x01); init.extend_from_slice(&cl); init.extend_from_slice(&co);
        init.extend_from_slice(&sid); init.extend_from_slice(&ea);
        assert_eq!(init_transcript(&cl, &co, &sid, &ea), init);
        let mut resp = b"certus-e2e-hs-v2".to_vec();
        resp.push(0x02); resp.extend_from_slice(&co); resp.extend_from_slice(&cl);
        resp.extend_from_slice(&sid); resp.extend_from_slice(&ea); resp.extend_from_slice(&eb);
        assert_eq!(resp_transcript(&co, &cl, &sid, &ea, &eb), resp);
    }

    /// The device identity key persists across restarts (loaded, not regenerated).
    #[test]
    fn proof_identity_key_persists_across_restart() {
        let path = std::env::temp_dir().join(format!("sect_id_key_proof_{}.bin", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let k1 = load_or_create_identity_key(&path).unwrap();
        let k2 = load_or_create_identity_key(&path).unwrap(); // simulate restart
        assert_eq!(k1.to_bytes(), k2.to_bytes(), "identity key must persist, not regenerate");
        let _ = std::fs::remove_file(&path);
    }

    /// End-to-end proof of the actual Phase-3 wire sequence, not just the primitives in
    /// isolation: a client builds the real 128-byte signed E2E_INIT opaque payload, a
    /// connector parses + verifies it against the client's registered identity key,
    /// derives session keys, and replies with a real 128-byte signed E2E_RESPONSE; the
    /// client verifies that and derives keys itself. Both sides must land on the exact
    /// same K_c2s/K_s2c. A connector checking against the WRONG registered key must fail
    /// closed and never reach key derivation at all.
    #[test]
    fn proof_e2e_handshake_wire_sequence_matches_and_fails_closed() {
        use x25519_dalek::{StaticSecret, PublicKey};
        use rand::rngs::OsRng;

        // --- Client side: build the real E2E_INIT opaque exactly as client/src/main.rs does ---
        let client_identity_sk = ed25519_dalek::SigningKey::from_bytes(&[11u8; 32]);
        let client_identity_pub = client_identity_sk.verifying_key().to_bytes();
        let client_ephemeral_secret = StaticSecret::random_from_rng(OsRng);
        let client_ephemeral_pub = PublicKey::from(&client_ephemeral_secret);
        let session_id: [u8; 32] = [7u8; 32];
        let (client_id, connector_id) = ([0xA7u8; 16], [0xC7u8; 16]);
        let sig_a = sign_init(&client_identity_sk, &client_id, &connector_id, &session_id, client_ephemeral_pub.as_bytes());

        let mut e2e_init_opaque = Vec::with_capacity(128);
        e2e_init_opaque.extend_from_slice(&session_id);
        e2e_init_opaque.extend_from_slice(client_ephemeral_pub.as_bytes());
        e2e_init_opaque.extend_from_slice(&sig_a);
        assert_eq!(e2e_init_opaque.len(), 128, "E2E_INIT opaque must be exactly 128 bytes");

        // --- Connector side: parse + verify against the client's REGISTERED key, exactly
        //     as connector/src/main.rs's MSG_E2E_INIT branch does ---
        let mut parsed_session_id = [0u8; 32];
        parsed_session_id.copy_from_slice(&e2e_init_opaque[..32]);
        let mut parsed_client_eph = [0u8; 32];
        parsed_client_eph.copy_from_slice(&e2e_init_opaque[32..64]);
        let mut parsed_sig_a = [0u8; 64];
        parsed_sig_a.copy_from_slice(&e2e_init_opaque[64..128]);

        assert!(
            verify_init(&client_identity_pub, &client_id, &connector_id, &parsed_session_id, &parsed_client_eph, &parsed_sig_a),
            "connector must accept a genuinely signed E2E_INIT"
        );

        let connector_ephemeral_secret = StaticSecret::random_from_rng(OsRng);
        let connector_ephemeral_pub = PublicKey::from(&connector_ephemeral_secret);
        let connector_shared = connector_ephemeral_secret.diffie_hellman(&PublicKey::from(parsed_client_eph));
        let mut connector_shared_arr = [0u8; 32];
        connector_shared_arr.copy_from_slice(connector_shared.as_bytes());
        let connector_keys = derive_e2e_keys(&parsed_session_id, &connector_shared_arr);

        // Connector signs and builds the real E2E_RESPONSE opaque, exactly as main.rs does.
        let connector_identity_sk = ed25519_dalek::SigningKey::from_bytes(&[22u8; 32]);
        let connector_identity_pub = connector_identity_sk.verifying_key().to_bytes();
        let sig_b = sign_resp(&connector_identity_sk, &connector_id, &client_id, &parsed_session_id,
                              &parsed_client_eph, connector_ephemeral_pub.as_bytes());
        let mut e2e_response_opaque = Vec::with_capacity(128);
        e2e_response_opaque.extend_from_slice(&parsed_session_id);
        e2e_response_opaque.extend_from_slice(connector_ephemeral_pub.as_bytes());
        e2e_response_opaque.extend_from_slice(&sig_b);
        assert_eq!(e2e_response_opaque.len(), 128, "E2E_RESPONSE opaque must be exactly 128 bytes");

        // --- Client side: parse + verify the response against the connector's REGISTERED
        //     key, exactly as client/src/main.rs's MSG_E2E_RESPONSE branch does ---
        let mut resp_session_id = [0u8; 32];
        resp_session_id.copy_from_slice(&e2e_response_opaque[..32]);
        let mut resp_connector_eph = [0u8; 32];
        resp_connector_eph.copy_from_slice(&e2e_response_opaque[32..64]);
        let mut resp_sig_b = [0u8; 64];
        resp_sig_b.copy_from_slice(&e2e_response_opaque[64..128]);

        assert!(
            verify_resp(&connector_identity_pub, &connector_id, &client_id, &resp_session_id,
                        client_ephemeral_pub.as_bytes(), &resp_connector_eph, &resp_sig_b),
            "client must accept a genuinely signed E2E_RESPONSE"
        );
        assert_eq!(resp_session_id, session_id, "session_id must round-trip unchanged");

        let client_shared = client_ephemeral_secret.diffie_hellman(&PublicKey::from(resp_connector_eph));
        let mut client_shared_arr = [0u8; 32];
        client_shared_arr.copy_from_slice(client_shared.as_bytes());
        let client_keys = derive_e2e_keys(&session_id, &client_shared_arr);

        // The whole point of the handshake: both sides must land on identical session keys.
        assert_eq!(client_keys.k_c2s, connector_keys.k_c2s, "client and connector must derive the same K_c2s");
        assert_eq!(client_keys.k_s2c, connector_keys.k_s2c, "client and connector must derive the same K_s2c");

        // --- Fail-closed proof: if the connector has the WRONG key registered for this
        //     device_id (impersonation / squatting scenario), verification must fail and
        //     the connector must never reach key derivation. ---
        let wrong_identity_pub = ed25519_dalek::SigningKey::from_bytes(&[99u8; 32]).verifying_key().to_bytes();
        assert!(
            !verify_init(&wrong_identity_pub, &client_id, &connector_id, &parsed_session_id, &parsed_client_eph, &parsed_sig_a),
            "a connector checking against the WRONG registered key must reject the E2E_INIT (fail-closed)"
        );
    }

    /// Performance measurement (not a pass/fail test — prints ns/op for the real
    /// per-packet functions). #[ignore]d so it never runs in the normal suite; run with:
    ///   cargo test --release measure_perf -- --ignored --nocapture
    #[test]
    #[ignore]
    fn measure_perf() {
        use std::time::Instant;
        use std::hint::black_box;

        fn bench<F: FnMut()>(name: &str, iters: u32, mut f: F) {
            for _ in 0..2000 { f(); }               // warm up
            let t = Instant::now();
            for _ in 0..iters { f(); }
            let per = t.elapsed().as_nanos() as f64 / iters as f64;
            println!("{:<40} {:>9.1} ns/op   ({:>12.0} ops/sec)", name, per, 1e9 / per);
        }

        let keys = derive_e2e_keys(&[1u8; 32], &[2u8; 32]);
        let sender = [0xAAu8; 16];
        let target = [0xBBu8; 16];

        for &size in &[64usize, 1400usize] {
            let payload = vec![7u8; size];
            let inner = encode_inner_packet(&[payload.as_slice()]);
            let ct = chacha20_seal(&keys.k_c2s, &keys.iv_c2s, 1, &inner).unwrap();
            bench(&format!("chacha20_seal   ({}B payload)", size), 200_000, || {
                black_box(chacha20_seal(&keys.k_c2s, &keys.iv_c2s, 1, black_box(&inner)).unwrap());
            });
            bench(&format!("chacha20_open   ({}B payload)", size), 200_000, || {
                black_box(chacha20_open(&keys.k_c2s, &keys.iv_c2s, 1, black_box(&ct)).unwrap());
            });
        }

        let opaque = vec![9u8; 80];
        bench("encode_outer_frame", 1_000_000, || {
            black_box(encode_outer_frame(MSG_DATA, &sender, &target, black_box(&opaque)));
        });
        let frame = encode_outer_frame(MSG_DATA, &sender, &target, &opaque);
        bench("parse_outer_frame", 1_000_000, || {
            black_box(parse_outer_frame(black_box(&frame)).unwrap());
        });

        let mut w = ReplayWindow::new();
        let mut ctr = 0u64;
        bench("ReplayWindow::check_and_set", 1_000_000, || {
            ctr += 1;
            black_box(w.check_and_set(ctr));
        });

        let mut users = HashMap::new();
        users.insert("alice".to_string(), User {
            ip: "10.0.0.5".to_string(), device_id: Some("d1".to_string()),
            status: true, groups: vec!["family".to_string()], identity_devices: vec![],
        });
        let mut policies = HashMap::new();
        policies.insert("p1".to_string(), Policy {
            policy_type: "user".to_string(),
            ids: HashSet::from(["alice".to_string()]),
            resource_ids: HashSet::from(["r_lock".to_string()]),
        });
        bench("policy_check (HashSet, O(1))", 1_000_000, || {
            black_box(policy_check("alice", "r_lock", &users, &policies));
        });

        bench("derive_e2e_keys (per-session, one-time)", 100_000, || {
            black_box(derive_e2e_keys(black_box(&[1u8; 32]), black_box(&[2u8; 32])));
        });
    }
}
