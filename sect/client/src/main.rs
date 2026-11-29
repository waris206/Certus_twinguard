//! sect client: Rust port of Go client-main

mod get_token;
mod tuntap;
mod route;
mod utils;
mod websocket;

use rustls::client::{ServerCertVerifier, ServerCertVerified};
use websocket::{ClientWebSocket, ControllerEvent};

use tokio::sync::mpsc;
use std::sync::Arc;
use std::collections::HashMap;
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex as TokioMutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::future;
use std::env;
use std::fs;
use std::path::Path;
use uuid::Uuid;

/// Get or create persistent device ID
fn get_or_create_device_id() -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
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

// Pending E2E handshake secrets: target_device_id -> (secret_bytes, session_id)
use lazy_static::lazy_static;
lazy_static! {
    static ref PENDING_E2E_SECRETS: Arc<TokioMutex<HashMap<String, (Vec<u8>, [u8; 32])>>> =
        Arc::new(TokioMutex::new(HashMap::new()));
    // connector device id -> time of the last E2E_RESET accepted from it (a replay is never newer)
    static ref LAST_RESET_TS: TokioMutex<HashMap<String, u64>> = TokioMutex::new(HashMap::new());
}

/// Per-target E2E session: HKDF-SHA256 + ChaCha20-Poly1305 with per-direction keys and a
/// replay window. The ver=1 SHA-256 + AES-CBC session went with P-29; there is one wire
/// version now, so there is no `version` field to branch on and no `legacy_key` to fall
/// back to.
struct E2eSession {
    // split keys (initiator sends on c2s, receives on s2c; responder is the reverse)
    send_key:     [u8; 32],
    send_iv:      [u8; 12],
    recv_key:     [u8; 32],
    recv_iv:      [u8; 12],
    send_counter: u64,
    recv_window:  utils::ReplayWindow,
}

impl E2eSession {
    /// Client is always the initiator: sends on k_c2s / iv_c2s, receives on k_s2c / iv_s2c.
    fn v2_initiator(keys: &utils::E2eKeys) -> Self {
        E2eSession {
            send_key: keys.k_c2s, send_iv: keys.iv_c2s,
            recv_key: keys.k_s2c, recv_iv: keys.iv_s2c,
            send_counter: 0, recv_window: utils::ReplayWindow::new(),
        }
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    // Load environment variables from .env.local
    dotenvy::from_filename(".env.local").ok();
    
    // Linux-only guard
    if cfg!(not(target_os = "linux")) {
        eprintln!("sect client: This program only runs on Linux (matches Go client). Exiting.");
        std::process::exit(1);
    }
    
    // Get or create device ID (persistent across restarts)
    let device_id = match get_or_create_device_id() {
        Ok(id) => id,
        Err(e) => {
            eprintln!("[CLIENT] Failed to get/create device ID: {}", e);
            return Err(e);
        }
    };
    
    println!("[CLIENT] Before getting token");
    let (_access_token, _refresh_token, code_verifier) = match get_token::get_token().await {
        Ok(t) => {
            println!("[CLIENT] Got tokens: access_token={} refresh_token=***", t.0);
            
            // Write tokens to file for middleware to read (use /opt with sudo-safe permissions)
            let token_file_path = "/opt/client_tokens.json";
            let token_data = serde_json::json!({
                "access_token": t.0,
                "refresh_token": t.1,
                "code_verifier": t.2
            });
            match fs::write(&token_file_path, token_data.to_string()) {
                Ok(_) => println!("[CLIENT] Tokens written to {}", token_file_path),
                Err(e) => eprintln!("[CLIENT] Failed to write tokens: {}", e),
            }
            
            t
        },
        Err(e) => {
            eprintln!("[CLIENT] Failed to get tokens: {}", e);
            return Err(e.into());
        }
    };
    let my_id = match get_token::decode_jwt_id(&_access_token) {
        Ok(id) => id,
        Err(e) => {
            eprintln!("[CLIENT] Failed to decode JWT: {}", e);
            return Err(e.into());
        }
    };
    
    // Connect to controller via WebSocket (replaces pipe + middleware)
    let ws_url = env::var("CONTROLLER_WS_URL")
        .unwrap_or_else(|_| "ws://192.168.10.1:3001/ws".to_string());
    
    println!("[CLIENT] Connecting to controller WebSocket at {}", ws_url);
    let mut ws_client = ClientWebSocket::connect(&ws_url, _access_token.clone(), code_verifier.clone(), device_id.clone())
        .await
        .expect("Failed to connect to controller WebSocket");
    
    println!("[CLIENT] WebSocket connected, waiting for initialization events...");
    
    // Wait for both device_registered and set_client_ip events (can arrive in any order)
    let mut device_registered = false;
    let mut my_ip: Option<String> = None;
    
    loop {
        match ws_client.recv_event().await {
            Some(ControllerEvent::DeviceRegistered { device_id: registered_id, device_name, device_type }) => {
                println!("[CLIENT] ✓ Device registered successfully:");
                println!("[CLIENT]   - Device ID: {}", registered_id);
                println!("[CLIENT]   - Device Name: {}", device_name);
                println!("[CLIENT]   - Device Type: {}", device_type);
                device_registered = true;
                if my_ip.is_some() {
                    break;
                }
            }
            Some(ControllerEvent::SetClientIp { ip }) => {
                println!("[CLIENT] Received client IP: {}", ip);
                my_ip = Some(ip);
                break; // We have the IP needed for TUN; proceed
            }
            Some(ControllerEvent::DeviceRegistrationFailed { error }) => {
                eprintln!("[CLIENT] Device registration failed (controller): {}", error);
                // Keep waiting for set_client_ip; controller may still send it
            }
            Some(ControllerEvent::RegistrationAckClient { client_id }) => {
                println!("[CLIENT] Registration ack: client_id={}", client_id);
            }
            Some(event) => {
                println!("[CLIENT] Waiting for initialization, received: {:?}", event);
            }
            None => {
                eprintln!("[CLIENT] WebSocket connection closed before initialization complete");
                return Err("WebSocket closed before initialization".into());
            }
        }
    }
    
    let my_ip = my_ip.ok_or("Failed to receive client IP from controller")?;
    println!("[CLIENT] ✓ Initialization complete with IP: {}", my_ip);

    
    // Shared resource collection
    let resources: Arc<TokioMutex<HashMap<String, Resource>>> = Arc::new(TokioMutex::new(HashMap::new()));
    let resources_address_to_id: Arc<TokioMutex<HashMap<String, String>>> = Arc::new(TokioMutex::new(HashMap::new()));
    // TUN readiness flag and pending routes queue
    let tun_ready = Arc::new(AtomicBool::new(false));
    let pending_routes: Arc<TokioMutex<Vec<String>>> = Arc::new(TokioMutex::new(Vec::new()));

    // Optional fallback connector IP (if controller doesn't provide connectorIp in resources)
    let connector_ip_fallback = Arc::new(env::var("CONNECTOR_IP").unwrap_or_default());

    // 2. Create TUN interface
    println!("[TUN] Creating TUN interface...");
    let (tun, if_name) = match tuntap::create_tun_interface(&my_ip) {
        Ok((iface, name)) => {
            println!("[TUN] TUN interface created: {}", name);
            (iface, name)
        },
        Err(e) => {
            eprintln!("[TUN] Failed to create TUN: {}", e);
            return Err(e.into());
        }
    };
    // No lock around the TUN device. The reader used to hold a mutex across a blocking
    // recv(), so the writer could only deliver replies after the next outgoing packet;
    // replies arrived seconds late, in bursts (found in the live run of 16 Oct 2026).
    // Reads and writes on a TUN file descriptor are independent, and Iface takes &self.
    let tun = Arc::new(tun);
    let if_name = Arc::new(if_name);
    let my_ip = Arc::new(my_ip.to_string());
    // Mark TUN ready and process any pending routes now that the link is up
    tun_ready.store(true, Ordering::SeqCst);
    {
        let mut pend = pending_routes.lock().await;
        if !pend.is_empty() {
            println!("[ROUTE] Adding {} pending routes now that TUN is up", pend.len());
        }
        for addr in pend.drain(..) {
            println!("[ROUTE] Adding pending route for {} via {}", addr, my_ip);
            route::add_resource_route(&if_name, &addr, &my_ip);
        }
    }
    // Ensure TUN interface is deleted at the end (mimic Go's defer)
    struct TunGuard(String);
    impl Drop for TunGuard {
        fn drop(&mut self) {
            tuntap::delete_tun_interface(&self.0);
        }
    }
    let _tun_guard = TunGuard((*if_name).clone());

    // Single TUN writer: one task drains channel and writes to TUN (no spawn per packet)
    let (tun_frame_tx, mut tun_frame_rx) = mpsc::unbounded_channel::<Vec<u8>>();
    let tun_writer_handle = tun.clone();
    tokio::spawn(async move {
        let mut write_count: u64 = 0;
        while let Some(frame) = tun_frame_rx.recv().await {
            write_count += 1;
            if let Err(e) = tun_writer_handle.send(&frame) {
                eprintln!("[CLIENT-RX] TUN write error: {}", e);
            }
            if write_count % 50 == 0 {
                println!("[CLIENT-RX] TUN writes: {} packets", write_count);
            }
        }
    });

    // Spawn WebSocket event handler to process controller events
    let resources_ws = resources.clone();
    let resources_address_to_id_ws = resources_address_to_id.clone();
    let tun_ready_ws = tun_ready.clone();
    let pending_routes_ws = pending_routes.clone();
    let connector_ip_fallback_ws = connector_ip_fallback.clone();
    let my_ip_ws = my_ip.clone();
    let if_name_ws = if_name.clone();
    let my_id_ws = my_id.clone();

    tokio::spawn(async move {
        println!("[CLIENT-WS] Starting WebSocket event handler");
        while let Some(event) = ws_client.recv_event().await {
            match event {
                ControllerEvent::InitResources { resources: resources_array } => {
                    println!("[CLIENT-WS] Received init_resources: {} resources", resources_array.len());
                    for resource_obj in resources_array {
                        if let Some(addr) = resource_obj.get("address").and_then(|x| x.as_str()) {
                            let resource_id = resource_obj.get("_id")
                                .and_then(|x| x.as_str())
                                .unwrap_or("unknown");
                            
                            // Add route (or defer if TUN not ready)
                            if tun_ready_ws.load(std::sync::atomic::Ordering::SeqCst) {
                                println!("[CLIENT-WS] Adding route for {} via {}", addr, my_ip_ws);
                                route::add_resource_route(&if_name_ws, addr, &my_ip_ws);
                                println!("[CLIENT-WS] To reach {} use: ping -I {} {}", addr, if_name_ws, addr);
                            } else {
                                let mut pend = pending_routes_ws.lock().await;
                                pend.push(addr.to_string());
                            }
                            
                            // Populate QUIC resource maps
                            let mut res_map = resources_ws.lock().await;
                            let mut addr_map = resources_address_to_id_ws.lock().await;
                            
                            let mut resource_data = resource_obj.clone();
                            if let Some(obj) = resource_data.as_object_mut() {
                                obj.remove("_id");
                            }
                            
                            if let Ok(mut resource) = serde_json::from_value::<Resource>(resource_data) {
                                if resource.connector_ip.is_none() || resource.connector_ip.as_deref() == Some("") {
                                    let fallback = (*connector_ip_fallback_ws).clone();
                                    if !fallback.is_empty() {
                                        resource.connector_ip = Some(fallback);
                                    }
                                }
                                res_map.insert(resource_id.to_string(), resource);
                            }
                            addr_map.insert(addr.to_string(), resource_id.to_string());
                        }
                    }
                }
                ControllerEvent::InsertResources { resources: resources_array } => {
                    println!("[CLIENT-WS] Received insert_resources: {} resources", resources_array.len());
                    for resource_obj in resources_array {
                        if let Some(addr) = resource_obj.get("address").and_then(|x| x.as_str()) {
                            let resource_id = resource_obj.get("_id")
                                .and_then(|x| x.as_str())
                                .unwrap_or("unknown");
                            if tun_ready_ws.load(std::sync::atomic::Ordering::SeqCst) {
                                route::add_resource_route(&if_name_ws, addr, &my_ip_ws);
                            } else {
                                let mut pend = pending_routes_ws.lock().await;
                                pend.push(addr.to_string());
                            }
                            let mut res_map = resources_ws.lock().await;
                            let mut addr_map = resources_address_to_id_ws.lock().await;
                            let mut resource_data = resource_obj.clone();
                            if let Some(obj) = resource_data.as_object_mut() {
                                obj.remove("_id");
                            }
                            if let Ok(mut resource) = serde_json::from_value::<Resource>(resource_data) {
                                if resource.connector_ip.is_none() || resource.connector_ip.as_deref() == Some("") {
                                    let fallback = (*connector_ip_fallback_ws).clone();
                                    if !fallback.is_empty() {
                                        resource.connector_ip = Some(fallback);
                                    }
                                }
                                res_map.insert(resource_id.to_string(), resource);
                            }
                            addr_map.insert(addr.to_string(), resource_id.to_string());
                        }
                    }
                }
                ControllerEvent::UpdateResource { resource: resource_map } => {
                    println!("[CLIENT-WS] Received update_resource: {} items", resource_map.len());
                    for (resource_id, resource_obj) in resource_map {
                        let mut res_map = resources_ws.lock().await;
                        let mut addr_map = resources_address_to_id_ws.lock().await;
                        if let Some(old_res) = res_map.remove(&resource_id) {
                            if let Some(old_addr) = old_res.address {
                                route::del_resource_route(&if_name_ws, &old_addr, &my_ip_ws);
                                addr_map.remove(&old_addr);
                            }
                        }
                        drop(res_map);
                        drop(addr_map);
                        let mut resource_data = resource_obj.clone();
                        if let Some(obj) = resource_data.as_object_mut() {
                            obj.insert("_id".to_string(), serde_json::json!(resource_id));
                        }
                        if let Ok(mut resource) = serde_json::from_value::<Resource>(resource_data) {
                            if resource.connector_ip.is_none() || resource.connector_ip.as_deref() == Some("") {
                                let fallback = (*connector_ip_fallback_ws).clone();
                                if !fallback.is_empty() {
                                    resource.connector_ip = Some(fallback);
                                }
                            }
                            if let Some(addr) = resource.address.clone() {
                                if tun_ready_ws.load(std::sync::atomic::Ordering::SeqCst) {
                                    route::add_resource_route(&if_name_ws, &addr, &my_ip_ws);
                                } else {
                                    let mut pend = pending_routes_ws.lock().await;
                                    pend.push(addr.clone());
                                }
                                let mut res_map = resources_ws.lock().await;
                                let mut addr_map = resources_address_to_id_ws.lock().await;
                                res_map.insert(resource_id.clone(), resource);
                                addr_map.insert(addr, resource_id);
                            }
                        }
                    }
                }
                ControllerEvent::DeleteResources { resources: resources_to_delete } => {
                    println!("[CLIENT-WS] Received delete_resources");
                    for (resource_id, _) in resources_to_delete {
                        let mut res_map = resources_ws.lock().await;
                        let mut addr_map = resources_address_to_id_ws.lock().await;
                        if let Some(res) = res_map.remove(&resource_id) {
                            if let Some(addr) = res.address {
                                addr_map.remove(&addr);
                                route::del_resource_route(&if_name_ws, &addr, &my_ip_ws);
                            }
                        }
                    }
                }
                ControllerEvent::UpdateStatus { id, status } => {
                    if id != *my_id_ws {
                        continue;
                    }
                    if !status {
                        let mut res_map = resources_ws.lock().await;
                        let mut addr_map = resources_address_to_id_ws.lock().await;
                        for (_, res) in res_map.drain() {
                            if let Some(addr) = res.address {
                                route::del_resource_route(&if_name_ws, &addr, &my_ip_ws);
                            }
                        }
                        addr_map.clear();
                        println!("[CLIENT-WS] update_status(false): cleared all routes and resources");
                    }
                }
                ControllerEvent::DeleteUser { user_id } => {
                    if user_id != *my_id_ws {
                        continue;
                    }
                    let mut res_map = resources_ws.lock().await;
                    let mut addr_map = resources_address_to_id_ws.lock().await;
                    for (_, res) in res_map.drain() {
                        if let Some(addr) = res.address {
                            route::del_resource_route(&if_name_ws, &addr, &my_ip_ws);
                        }
                    }
                    addr_map.clear();
                    println!("[CLIENT-WS] delete_user: cleared all routes and resources");
                }
                ControllerEvent::TokenExpired => {
                    eprintln!("[CLIENT-WS] Token expired, need to re-authenticate");
                    // TODO: Implement token refresh
                }
                other => {
                    println!("[CLIENT-WS] Received event: {:?}", other);
                }
            }
        }
        println!("[CLIENT-WS] WebSocket event handler exiting");
    });

    // 3. QUIC connection and stream
    use quinn::{ClientConfig, Endpoint};
    use std::net::SocketAddr;
    use rustls::{ClientConfig as RustlsConfig, RootCertStore};
    use hex;
    use serde_json::json;
    use rsa::RsaPublicKey;
    use utils::{generate_session_key, load_rsa_public_key, encrypt_rsa};

    // T1.2: load relay cert DER fingerprint and build a pinned verifier.
    // Obtain the fingerprint once on the relay host:
    //   openssl x509 -in server.crt -outform DER | sha256sum
    // Then set RELAY_CERT_SHA256=<64 hex chars> in .env.local.
    let relay_cert_sha256: [u8; 32] = {
        let hex_str = env::var("RELAY_CERT_SHA256").expect(
            "[CLIENT] RELAY_CERT_SHA256 not set in .env.local — \
             run `openssl x509 -in server.crt -outform DER | sha256sum` on the relay \
             and add the result to .env.local"
        );
        let bytes = hex::decode(hex_str.trim())
            .expect("[CLIENT] RELAY_CERT_SHA256 must be valid hex");
        assert!(bytes.len() == 32,
            "[CLIENT] RELAY_CERT_SHA256 must be 32 bytes (64 hex chars), got {}",
            bytes.len());
        let mut arr = [0u8; 32];
        arr.copy_from_slice(&bytes);
        arr
    };
    let roots = RootCertStore::empty();
    let mut rustls_config = RustlsConfig::builder()
        .with_safe_defaults()
        .with_root_certificates(roots)
        .with_no_client_auth();
    rustls_config.enable_sni = false;
    rustls_config.alpn_protocols = vec![b"sect-v1".to_vec()];
    rustls_config.dangerous().set_certificate_verifier(
        Arc::new(CertDerPinningVerifier { expected_cert_sha256: relay_cert_sha256 })
    );
    let client_config = ClientConfig::new(Arc::new(rustls_config));

    // Bind to a local UDP socket
    let endpoint = Endpoint::client("0.0.0.0:0".parse::<SocketAddr>().unwrap())?;
    let relay_server = env::var("RELAY_SERVER").unwrap_or_else(|_| "192.168.10.141:4242".to_string());
    // Ensure port is included
    let relay_server = if relay_server.contains(':') {
        relay_server
    } else {
        format!("{}:4242", relay_server)
    };
    let server_addr = relay_server.parse::<SocketAddr>().unwrap();
    let server_name = server_addr.ip().to_string();
    println!("[QUIC] Connecting to QUIC server at {}", server_addr);
    let quinn_conn = endpoint.connect_with(client_config, server_addr, &server_name)
        .expect("connect failed").await?;
    println!("[QUIC] Connected to QUIC server");
    let mut quic_stream = quinn_conn.open_bi().await?;
    // quic_stream.0 = send, quic_stream.1 = recv

    // 4. QUIC handshake
    println!("[QUIC] Performing QUIC handshake...");
    // Generate session key
    let session_key = generate_session_key();
    // Encrypt session key with server's RSA public key
    let server_pubkey_path = "public_key.pem";
    let server_pubkey: RsaPublicKey = match load_rsa_public_key(server_pubkey_path) {
        Ok(pk) => pk,
        Err(e) => {
            eprintln!("Failed to load server public key: {}", e);
            return Err(e.into());
        }
    };
    let enc_session_key = match encrypt_rsa(&server_pubkey, &session_key) {
        Ok(data) => data,
        Err(e) => {
            eprintln!("Failed to encrypt session key: {}", e);
            return Err(e.into());
        }
    };
    let enc_session_key_hex = hex::encode(&enc_session_key);
    let session_key_hash = {
        use sha2::{Digest, Sha256};
        let hash = Sha256::digest(&session_key);
        hex::encode(hash)
    };
    // Build handshake JSON with device-id (new device-based routing)
    let handshake_msg = json!({
        "type": "handshake",
        "device-id": &device_id,  // NEW: Device UUID for routing
        "access_token": &_access_token,
        "session-key": hex::decode(&enc_session_key_hex).unwrap(),
        "session-key-hash": &session_key_hash,
    });
    let handshake_bytes = serde_json::to_vec(&handshake_msg).unwrap();
    // Send handshake (with length prefix as in Go)
    let len = handshake_bytes.len() as u32;
    let len_buf = len.to_be_bytes();
    quic_stream.0.write_all(&len_buf).await.unwrap();
    quic_stream.0.write_all(&handshake_bytes).await.unwrap();
    // Wait for handshake response
    let mut resp_len_buf = [0u8; 4];
    if let Err(e) = quic_stream.1.read_exact(&mut resp_len_buf).await {
        eprintln!("[QUIC] Failed to read handshake response length: {}", e);
        return Err(e.into());
    }
    let resp_len = u32::from_be_bytes(resp_len_buf);
    let mut resp_buf = vec![0u8; resp_len as usize];
    if let Err(e) = quic_stream.1.read_exact(&mut resp_buf).await {
        eprintln!("[QUIC] Failed to read handshake response payload: {}", e);
        return Err(e.into());
    }
    let resp_json: serde_json::Value = serde_json::from_slice(&resp_buf).unwrap();
    println!("[QUIC] Handshake response: {}", resp_json);
    
    if resp_json.get("status").and_then(|s| s.as_str()) == Some("failed") {
        eprintln!("[QUIC] Handshake failed: {}", resp_json.get("message").and_then(|m| m.as_str()).unwrap_or("Unknown error"));
        return Err("Handshake failed".into());
    }
    
    // --- E2E KEY EXCHANGE START ---
    println!("[E2E] Starting End-to-End Key Exchange...");
    
    // 1. Generate ephemeral X25519 key pair
    use x25519_dalek::{EphemeralSecret, PublicKey};
    use rand::rngs::OsRng;
    
    let client_secret = EphemeralSecret::random_from_rng(OsRng);
    let client_public = PublicKey::from(&client_secret);
    let client_public_bytes = client_public.as_bytes();
    
    // Unused initial EphemeralSecret (legacy placeholder — per-target secrets use PENDING_E2E_SECRETS)
    let _e2e_secret = Arc::new(TokioMutex::new(Some(client_secret)));
    let e2e_sessions: Arc<TokioMutex<HashMap<String, E2eSession>>> = Arc::new(TokioMutex::new(HashMap::new()));
    
    // We'll perform E2E handshake lazily when sending first packet to a target,
    // OR we can do it proactively if we know the target.
    // For this implementation, we'll modify the packet sending logic to check for E2E session.
    
    // SHARED E2E STATE - Clone for each task that needs it
    let e2e_sessions_for_tun = e2e_sessions.clone();
    let e2e_sessions_for_rx = e2e_sessions.clone();
    
    // session_key is now ready for further use (Relay session key)
    // We will use this ONLY for signaling messages to Relay (ping, etc.)
    // Data packets will use E2E keys.
    let relay_session_key = session_key.clone();

    let _my_id_ping = my_id.clone();
    let _my_id_relay = my_id.clone();
    let my_id_tun = Arc::new(my_id.clone());
    // Channel for outgoing messages
    let (msg_tx, mut msg_rx) = mpsc::unbounded_channel::<Vec<u8>>();
    // 5. Start ping task and a reconnect-safe writer
    let my_id_ping = my_id.clone();
    let msg_tx_ping = msg_tx.clone();
    let pending_pings: Arc<TokioMutex<HashMap<i64, ()>>> = Arc::new(TokioMutex::new(HashMap::new()));
    tokio::spawn(async move {
        use tokio::time::{sleep, Duration};
        loop {
            sleep(Duration::from_secs(7)).await;
            let payload = chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0) % 1000;
            // Track pending ping
            {
                let mut pings = pending_pings.lock().await;
                pings.insert(payload, ());
            }
            // P-31: the token used to be re-sent, encrypted under the RELAY session key,
            // on every ping. handle_ping never reads it -- the relay verified the JWT once
            // at handshake and stored the claims it needs. Re-offering a bearer credential
            // every seven seconds to a party the paper models as fully malicious buys
            // nothing, so it is gone. "Sent once" is now true on this path too.
            let ping_msg = json!({
                "type": "ping",
                "data": payload,
            });
            let ping_bytes = serde_json::to_vec(&ping_msg).unwrap();
            let len = ping_bytes.len() as u32;
            let mut msg = len.to_be_bytes().to_vec();
            msg.extend_from_slice(&ping_bytes);
            let _ = msg_tx_ping.send(msg);
        }
    });
    // Resources now defined above ^^
    
    // TUN -> QUIC (send to channel)
    let tun_read = tun.clone();
    let my_id_tun_tun = my_id_tun.clone();
    let msg_tx_tun = msg_tx.clone();
    let resources_tun = resources.clone();
    let resources_address_to_id_tun = resources_address_to_id.clone();
    let connector_ip_fallback_tun = connector_ip_fallback.clone();
    let device_id_tun = device_id.clone();  // NEW: Clone device_id for TUN task
    let e2e_sessions_clone = e2e_sessions_for_tun;  // Use the clone for this task
    tokio::spawn(async move {
        loop {
            let tun_read = tun_read.clone();
            let _n = match tokio::task::spawn_blocking(move || {
                let mut buf = [0u8; 15000];
                let n = tun_read.recv(&mut buf)?;
                Ok::<(usize, [u8; 15000]), std::io::Error>((n, buf))
            }).await {
                Ok(Ok((n, buf))) => {
                    if n == 0 { continue; }
                    // Use buf after the spawn
                    // Parse destination IP
                    let dst_ip = get_dst_ip(&buf[..n]);
                    if dst_ip.is_empty() { continue; }
                    // Check if destination is in resources_address_to_id
                    let addr_map = resources_address_to_id_tun.lock().await;
                    if let Some(id) = addr_map.get(&dst_ip) {
                        let res_map = resources_tun.lock().await;
                        if let Some(resource) = res_map.get(id) {
                            // NEW: Get connector device ID for device-based routing
                            let target_device_id = if let Some(connector_dev_id) = &resource.connector_device_id {
                                connector_dev_id.clone()
                            } else {
                                // Legacy fallback: use connector IP (will trigger legacy routing on relay)
                                eprintln!("[TUN] Warning: Resource {} missing connectorDeviceId, using legacy IP routing", id);
                                resource.connector_ip.as_ref().unwrap_or(&String::from("")).clone()
                            };
                            
                            // Strip 4-byte TUN PI header before sending (raw IPv4 packet only)
                            let raw_packet_data = &buf[4..n];
                            
                            // Check if we have an E2E session for this target
                            let target_device_id_clone = target_device_id.clone();
                            let mut sessions = e2e_sessions_clone.lock().await;

                            // Initiate E2E handshake if no session exists yet
                            if !sessions.contains_key(&target_device_id_clone) {
                                drop(sessions);
                                println!("[E2E] Initiating handshake with target: {}", target_device_id_clone);
                                use x25519_dalek::StaticSecret;
                                use rand::rngs::OsRng;
                                let client_secret = StaticSecret::random_from_rng(OsRng);
                                let client_public = x25519_dalek::PublicKey::from(&client_secret);
                                let secret_bytes = client_secret.to_bytes().to_vec();
                                let session_id: [u8; 32] = rand::random();
                                {
                                    let mut pending = PENDING_E2E_SECRETS.lock().await;
                                    pending.insert(target_device_id_clone.clone(), (secret_bytes, session_id));
                                }
                                let sender_bytes = match utils::uuid_to_bytes(&device_id_tun) {
                                    Ok(b) => b,
                                    Err(e) => { eprintln!("[E2E] sender UUID parse: {}", e); continue; }
                                };
                                let target_bytes = match utils::uuid_to_bytes(&target_device_id_clone) {
                                    Ok(b) => b,
                                    Err(e) => { eprintln!("[E2E] target UUID parse: {}", e); continue; }
                                };
                                // Sign our id, the connector's id, session_id and pub_A with our long-term
                                // identity key: the connector verifies this ephemeral key came from us, for
                                // this connector, and cannot be re-signed under another device's id.
                                let identity_sig: [u8; 64] = match utils::load_or_create_identity_key("identity_key.bin") {
                                    Ok(sk) => utils::sign_init(&sk, &sender_bytes, &target_bytes, &session_id, client_public.as_bytes()),
                                    Err(e) => { eprintln!("[E2E] identity key load failed: {}", e); continue; }
                                };
                                // T1.3/T1b: binary E2E_INIT — opaque = session_id(32B) ‖ pub_A(32B) ‖ sig_A(64B)
                                let mut opaque = Vec::with_capacity(128);
                                opaque.extend_from_slice(&session_id);
                                opaque.extend_from_slice(client_public.as_bytes());
                                opaque.extend_from_slice(&identity_sig);
                                let body = utils::encode_outer_frame(utils::MSG_E2E_INIT, &sender_bytes, &target_bytes, &opaque);
                                let len = (body.len() as u32).to_be_bytes();
                                let mut msg = len.to_vec();
                                msg.extend_from_slice(&body);
                                let _ = msg_tx_tun.send(msg);
                                println!("[E2E] Binary E2E_INIT sent (ver=2). Dropping packet until session established.");
                                continue;
                            }

                            // Session exists — extract crypto material, then release the lock.
                            let (send_key, send_iv, counter) = {
                                let session = sessions.get_mut(&target_device_id_clone).unwrap();
                                session.send_counter += 1;
                                (session.send_key, session.send_iv, session.send_counter)
                            }; // `session` reference dropped here
                            drop(sessions);

                            {
                                // T1.3: binary InnerPacket (no JWT) → ChaCha20 → binary outer frame.
                                let inner = utils::encode_inner_packet(&[raw_packet_data]);
                                match utils::chacha20_seal(&send_key, &send_iv, counter, &inner) {
                                    Ok(ciphertext) => {
                                        // opaque_payload = counter_be8(8B) ‖ ciphertext
                                        let mut opaque = Vec::with_capacity(8 + ciphertext.len());
                                        opaque.extend_from_slice(&counter.to_be_bytes());
                                        opaque.extend_from_slice(&ciphertext);
                                        let sender_bytes = match utils::uuid_to_bytes(&device_id_tun) {
                                            Ok(b) => b,
                                            Err(e) => { eprintln!("[E2E] sender UUID: {}", e); continue; }
                                        };
                                        let target_bytes = match utils::uuid_to_bytes(&target_device_id_clone) {
                                            Ok(b) => b,
                                            Err(e) => { eprintln!("[E2E] target UUID: {}", e); continue; }
                                        };
                                        let body = utils::encode_outer_frame(utils::MSG_DATA, &sender_bytes, &target_bytes, &opaque);
                                        let len = (body.len() as u32).to_be_bytes();
                                        let mut out = len.to_vec();
                                        out.extend_from_slice(&body);
                                        let _ = msg_tx_tun.send(out);
                                    }
                                    Err(e) => {
                                        eprintln!("[E2E] chacha20_seal failed: {}", e);
                                        continue;
                                    }
                                }
                            }
                        }
                    }
                    continue;
                }
                _ => {
                    eprintln!("TUN read error");
                    break;
                }
            };
        }
    });
    // Single send task: writes to QUIC send stream; on error, drop to allow higher-level reconnect (future enhancement)
    let mut quic_send = quic_stream.0;
    tokio::spawn(async move {
        while let Some(msg) = msg_rx.recv().await {
            if let Err(e) = quic_send.write_all(&msg).await {
                eprintln!("QUIC write error: {}", e);
                break;
            }
        }
    });
    
    // Accept incoming unidirectional streams from Relay (for e2e_response and data messages)
    let tun_frame_tx_uni = tun_frame_tx.clone();
    let resources_uni = resources.clone();
    let resources_address_to_id_uni = resources_address_to_id.clone();
    let my_id_tun_uni = my_id_tun.clone();
    let if_name_uni = if_name.clone();
    let my_ip_uni = my_ip.clone();
    let e2e_sessions_uni = e2e_sessions_for_rx.clone();
    let device_id_uni = device_id.clone();
    let quinn_conn_clone = quinn_conn.clone();
    tokio::spawn(async move {
        loop {
            match quinn_conn_clone.accept_uni().await {
                Ok(mut recv_stream) => {
                    // The relay reuses ONE persistent uni-stream per (target, category) and writes
                    // many length-prefixed frames onto it. Each accepted stream must therefore be
                    // DRAINED in a loop (frame after frame until it closes), and each drained in its
                    // own task so concurrent streams (ctrl + data) run in parallel rather than the
                    // first accepted stream blocking the rest.
                    let tun_frame_tx_uni = tun_frame_tx_uni.clone();
                    let resources_uni = resources_uni.clone();
                    let e2e_sessions_uni = e2e_sessions_uni.clone();
                    let device_id_uni = device_id_uni.clone();
                    tokio::spawn(async move {
                      loop {
                        // Read length-prefixed message
                        let mut len_buf = [0u8; 4];
                        // A closed/reset stream (normal on disconnect) ends the drain loop.
                        if recv_stream.read_exact(&mut len_buf).await.is_err() { break; }
                        let len = u32::from_be_bytes(len_buf);
                        let mut buf = vec![0u8; len as usize];
                        if recv_stream.read_exact(&mut buf).await.is_err() { break; }

                    // T1.3 dual-stack: first byte 0x02 → binary ver=2 frame.
                    if buf.first() == Some(&0x02) {
                        match utils::parse_outer_frame(&buf) {
                            Ok((msg_type, sender_bytes, _target_bytes, opaque)) => {
                                let sender_id = utils::bytes_to_uuid(sender_bytes);
                                match msg_type {
                                    utils::MSG_E2E_RESPONSE => {
                                        // opaque = session_id(32B) ‖ pub_B(32B) ‖ sig_B(64B)  [T1b/T10 Phase 3]
                                        println!("[E2E-CLIENT] Binary e2e_response from {}", sender_id);
                                        if opaque.len() != 128 {
                                            eprintln!("[E2E-CLIENT] E2E_RESPONSE bad length: {} (expected 128)", opaque.len());
                                            continue;
                                        }
                                        let mut session_id = [0u8; 32];
                                        session_id.copy_from_slice(&opaque[..32]);
                                        let mut peer_pub_arr = [0u8; 32];
                                        peer_pub_arr.copy_from_slice(&opaque[32..64]);
                                        let mut sig_b = [0u8; 64];
                                        sig_b.copy_from_slice(&opaque[64..128]);

                                        // T1b/T10: verify against the connector's REGISTERED identity key
                                        // (learned via resource enrichment, Phase 2) before touching any
                                        // pending secret — fail-closed.
                                        let peer_identity_pub = {
                                            let res_guard = resources_uni.lock().await;
                                            find_connector_identity_pub_key(&res_guard, &sender_id)
                                        };
                                        let peer_identity_pub = match peer_identity_pub {
                                            Some(k) => k,
                                            None => {
                                                eprintln!("[E2E-CLIENT] ✗ No registered identity key for connector {} — dropping E2E_RESPONSE (fail-closed)", sender_id);
                                                continue;
                                            }
                                        };
                                        // The response must be signed for OUR id and the ephemeral key WE
                                        // sent (read from the pending secret, which stays until a valid
                                        // response arrives), so a response made for another device's
                                        // handshake is refused.
                                        let pending_entry = PENDING_E2E_SECRETS.lock().await.get(&sender_id).cloned();
                                        let Some((pending_secret, pending_sid)) = pending_entry else {
                                            eprintln!("[E2E-CLIENT] ✗ No pending secret for {}", sender_id);
                                            continue;
                                        };
                                        if pending_sid != session_id || pending_secret.len() != 32 {
                                            eprintln!("[E2E-CLIENT] ✗ session_id mismatch from {}", sender_id);
                                            continue;
                                        }
                                        let mut pending_arr = [0u8; 32];
                                        pending_arr.copy_from_slice(&pending_secret);
                                        let our_public = x25519_dalek::PublicKey::from(&x25519_dalek::StaticSecret::from(pending_arr));
                                        let (Ok(me_bytes), Ok(conn_bytes)) =
                                            (utils::uuid_to_bytes(&device_id_uni), utils::uuid_to_bytes(&sender_id)) else {
                                            eprintln!("[E2E-CLIENT] ✗ UUID parse failed for the response from {}", sender_id);
                                            continue;
                                        };
                                        if !utils::verify_resp(&peer_identity_pub, &conn_bytes, &me_bytes, &session_id,
                                                               our_public.as_bytes(), &peer_pub_arr, &sig_b) {
                                            eprintln!("[E2E-CLIENT] ✗ E2E_RESPONSE signature verification FAILED from {} — dropping (fail-closed)", sender_id);
                                            continue;
                                        }
                                        println!("[E2E-CLIENT] ✓ E2E_RESPONSE signature verified for {}", sender_id);

                                        let mut pending = PENDING_E2E_SECRETS.lock().await;
                                        if let Some((secret_bytes, stored_sid)) = pending.remove(&sender_id) {
                                            if stored_sid != session_id {
                                                eprintln!("[E2E-CLIENT] ✗ session_id mismatch from {}", sender_id);
                                                continue;
                                            }
                                            let mut secret_arr = [0u8; 32];
                                            secret_arr.copy_from_slice(&secret_bytes);
                                            let our_secret = x25519_dalek::StaticSecret::from(secret_arr);
                                            let peer_public = x25519_dalek::PublicKey::from(peer_pub_arr);
                                            let shared = our_secret.diffie_hellman(&peer_public);
                                            let mut shared_arr = [0u8; 32];
                                            shared_arr.copy_from_slice(shared.as_bytes());
                                            let keys = utils::derive_e2e_keys(&session_id, &shared_arr);
                                            let mut sessions = e2e_sessions_uni.lock().await;
                                            sessions.insert(sender_id.clone(), E2eSession::v2_initiator(&keys));
                                            drop(sessions);
                                            println!("[E2E-CLIENT] ✓ binary ver=2 handshake complete with {}", sender_id);
                                        } else {
                                            eprintln!("[E2E-CLIENT] ✗ No pending secret for {}", sender_id);
                                        }
                                    }
                                    utils::MSG_E2E_RESET => {
                                        // The connector has no session for us any more (a step-up
                                        // evicted it, or it restarted). Without this the client kept
                                        // sending under a session the connector had dropped, and every
                                        // frame failed until the app was restarted. Signed by the
                                        // connector's registered identity key, fresh, and newer than the
                                        // last one accepted; anything else is ignored (fail-closed: we
                                        // keep the session we have).
                                        if opaque.len() != 72 {
                                            eprintln!("[E2E-CLIENT] E2E_RESET bad length {} from {}", opaque.len(), sender_id);
                                            continue;
                                        }
                                        let ts = u64::from_be_bytes(opaque[..8].try_into().unwrap());
                                        let mut sig = [0u8; 64];
                                        sig.copy_from_slice(&opaque[8..72]);
                                        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
                                            .map(|d| d.as_secs()).unwrap_or(0);
                                        if now.abs_diff(ts) > utils::RESET_MAX_SKEW_S {
                                            eprintln!("[E2E-CLIENT] ✗ stale E2E_RESET from {} (ts {}, now {}) — ignored", sender_id, ts, now);
                                            continue;
                                        }
                                        let peer_identity_pub = {
                                            let res_guard = resources_uni.lock().await;
                                            find_connector_identity_pub_key(&res_guard, &sender_id)
                                        };
                                        let our_id = utils::uuid_to_bytes(&device_id_uni).ok();
                                        let valid = match (peer_identity_pub, our_id) {
                                            (Some(pk), Some(id)) => utils::verify_reset(&pk, &id, ts, &sig),
                                            _ => false,
                                        };
                                        if !valid {
                                            eprintln!("[E2E-CLIENT] ✗ E2E_RESET from {} did not verify — ignored", sender_id);
                                            continue;
                                        }
                                        {
                                            let mut last = LAST_RESET_TS.lock().await;
                                            if ts <= *last.get(&sender_id).unwrap_or(&0) {
                                                eprintln!("[E2E-CLIENT] ✗ replayed E2E_RESET from {} — ignored", sender_id);
                                                continue;
                                            }
                                            last.insert(sender_id.clone(), ts);
                                        }
                                        e2e_sessions_uni.lock().await.remove(&sender_id);
                                        PENDING_E2E_SECRETS.lock().await.remove(&sender_id);
                                        println!("[E2E-CLIENT] ⟳ connector {} asked for a new handshake (signed reset); the next packet starts it", sender_id);
                                    }
                                    utils::MSG_DATA => {
                                        // opaque = counter_be8(8B) ‖ ChaCha20-Poly1305 ciphertext(InnerPacket)
                                        if opaque.len() < 8 {
                                            eprintln!("[CLIENT-RX] DATA opaque too short from {}", sender_id);
                                            continue;
                                        }
                                        let counter = u64::from_be_bytes(opaque[..8].try_into().unwrap());
                                        let ciphertext = &opaque[8..];
                                        let decrypted_opt = {
                                            let mut sessions = e2e_sessions_uni.lock().await;
                                            if let Some(session) = sessions.get_mut(&sender_id) {
                                                if !session.recv_window.would_accept(counter) {
                                                    eprintln!("[CLIENT-RX] ✗ Replay counter {} from {}", counter, sender_id);
                                                    None
                                                } else {
                                                    // Only a frame whose tag verified marks the window.
                                                    let opened = utils::chacha20_open(&session.recv_key, &session.recv_iv, counter, ciphertext).ok();
                                                    if opened.is_some() {
                                                        session.recv_window.check_and_set(counter);
                                                    }
                                                    opened
                                                }
                                            } else {
                                                eprintln!("[CLIENT-RX] ✗ No ver=2 session for {}", sender_id);
                                                None
                                            }
                                        };
                                        if let Some(plaintext) = decrypted_opt {
                                            match utils::decode_inner_packet(&plaintext) {
                                                Ok(packets) => {
                                                    for packet_data in packets {
                                                        let mut frame = Vec::with_capacity(4 + packet_data.len());
                                                        frame.extend_from_slice(&[0x00, 0x00, 0x08, 0x00]);
                                                        frame.extend_from_slice(&packet_data);
                                                        let _ = tun_frame_tx_uni.send(frame);
                                                    }
                                                }
                                                Err(e) => {
                                                    eprintln!("[CLIENT-RX] ✗ InnerPacket decode from {}: {}", sender_id, e);
                                                }
                                            }
                                        } else {
                                            eprintln!("[CLIENT-RX] ✗ Decrypt DATA failed from {}", sender_id);
                                        }
                                    }
                                    _ => {
                                        eprintln!("[ACCEPT_UNI] Unknown binary msg_type: 0x{:02x}", msg_type);
                                    }
                                }
                            }
                            Err(e) => {
                                eprintln!("[ACCEPT_UNI] Binary frame parse error: {}", e);
                            }
                        }
                        continue; // handled as binary; skip JSON path
                    }

                    // JSON path (ver=1 legacy and control messages).
                    let msg: serde_json::Value = match serde_json::from_slice(&buf) {
                        Ok(m) => m,
                        Err(e) => {
                            eprintln!("[ACCEPT_UNI] JSON parse error: {}", e);
                            continue;
                        }
                    };
                    // P-29: the legacy JSON e2e_response / message branches are deleted.
                    // The ver=1 "message" branch fell back to decrypting with the RELAY
                    // session key when no E2E session existed, so the relay could encrypt
                    // any IP packet it liked and have the client write it to tun0. On this
                    // stream a JSON frame is now always an error.
                    eprintln!(
                        "[ACCEPT_UNI] X rejected legacy JSON '{}' frame -- data and handshake frames must be binary ver=2 (first byte 0x02), fail-closed",
                        msg["type"].as_str().unwrap_or("?")
                    );
                      } // end drain loop (one frame per iteration, until stream closes)
                    }); // end per-stream drain task
                }
                Err(e) => {
                    eprintln!("[ACCEPT_UNI] Error accepting unidirectional stream: {}", e);
                    break;
                }
            }
        }
    });
    
    // Use the shared resource maps (defined above)
    // Pending pings map
    let pending_pings: Arc<TokioMutex<HashMap<i64, ()>>> = Arc::new(TokioMutex::new(HashMap::new()));
    // QUIC -> TUN (packets sent to single TUN writer via tun_frame_tx)
    let mut quic_recv = quic_stream.1;
    // Use the shared resource maps directly
    let my_id_tun_quic = my_id_tun.clone();
    let if_name_quic = if_name.clone();
    let my_ip_quic = my_ip.clone();
    let device_id_rx = device_id.clone();  // Clone device_id for RX task
    tokio::spawn(async move {
        while let Ok(_) = async {
            loop {
                let mut len_buf = [0u8; 4];
                if let Err(e) = quic_recv.read_exact(&mut len_buf).await {
                    // A dead stream fails again at once, so stop reading: a `break` here returned
                    // Ok, the outer `while let` read again, and the client logged this line in a
                    // tight loop (58 GB of log in one container) until the disk was full.
                    eprintln!("QUIC read error: {} - connection to the relay lost; restart the client", e);
                    return Err(());
                }
                let len = u32::from_be_bytes(len_buf);
                let mut buf = vec![0u8; len as usize];
                if let Err(e) = quic_recv.read_exact(&mut buf).await {
                    // A dead stream fails again at once, so stop reading: a `break` here returned
                    // Ok, the outer `while let` read again, and the client logged this line in a
                    // tight loop (58 GB of log in one container) until the disk was full.
                    eprintln!("QUIC read error: {} - connection to the relay lost; restart the client", e);
                    return Err(());
                }
                let msg: serde_json::Value = match serde_json::from_slice(&buf) {
                    Ok(m) => m,
                    Err(e) => {
                        eprintln!("JSON parse error: {}", e);
                        continue;
                    }
                };
                match msg["type"].as_str() {
                    Some("pong") => {
                        if let Some(data) = msg["data"].as_i64() {
                            let mut pings = pending_pings.lock().await;
                            pings.remove(&data);
                            println!("[PONG] Received pong for {}", data);
                        }
                    }
                    Some("init_resources") => {
                        // data.resources is a stringified JSON map
                        if let Some(resources_str) = msg["data"]["resources"].as_str() {
                            if let Ok(decoded) = serde_json::from_str::<HashMap<String, Resource>>(resources_str) {
                                let mut res_map = resources.lock().await;
                                let mut addr_map = resources_address_to_id.lock().await;
                                res_map.clear();
                                addr_map.clear();
                                for (id, res) in decoded.iter() {
                                    res_map.insert(id.clone(), res.clone());
                                    if let Some(addr) = &res.address {
                                        println!("[QUIC] Adding resource {} -> {} to address map", addr, id);
                                        addr_map.insert(addr.clone(), id.clone());
                                        // Add route
                                        route::add_resource_route(&if_name_quic, addr, &my_ip_quic);
                                    }
                                }
                                println!("[RESOURCE] init_resources: {} resources", res_map.len());
                            }
                        }
                    }
                    Some("init_resources") | Some("insert_resources") => {
                        // data.resources is an array of objects
                        if let Some(resources_arr) = msg["data"]["resources"].as_array() {
                            println!("[QUIC] Processing {} resources for QUIC mapping", resources_arr.len());
                            let mut res_map = resources.lock().await;
                            let mut addr_map = resources_address_to_id.lock().await;
                            for r in resources_arr {
                                if let Ok(res) = serde_json::from_value::<Resource>(r.clone()) {
                                    // Go: id = res["_id"].(string); delete(res, "_id")
                                    let id = r["_id"].as_str().unwrap_or("").to_string();
                                    res_map.insert(id.clone(), res.clone());
                                    if let Some(addr) = &res.address {
                                        println!("[QUIC] Adding resource {} -> {} to address map", addr, id);
                                        addr_map.insert(addr.clone(), id.clone());
                                        // Add route
                                        route::add_resource_route(&if_name_quic, addr, &my_ip_quic);
                                    }
                                }
                            }
                            println!("[RESOURCE] insert_resources: {} inserted", resources_arr.len());
                        }
                    }
                    Some("update_resource") => {
                        // data.resource is a stringified JSON map
                        if let Some(resource_str) = msg["data"]["resource"].as_str() {
                            if let Ok(decoded) = serde_json::from_str::<HashMap<String, Resource>>(resource_str) {
                                let mut res_map = resources.lock().await;
                                let mut addr_map = resources_address_to_id.lock().await;
                                for (id, res) in decoded.iter() {
                                    // Remove old address and route
                                    let old_addr = res_map.get(id).and_then(|r| r.address.clone());
                                    if let Some(addr) = old_addr {
                                        addr_map.remove(&addr);
                                        route::del_resource_route(&if_name_quic, &addr, &my_ip_quic);
                                    }
                                    res_map.insert(id.clone(), res.clone());
                                    if let Some(addr) = &res.address {
                                        addr_map.insert(addr.clone(), id.clone());
                                        // Add new route
                                        route::add_resource_route(&if_name_quic, addr, &my_ip_quic);
                                    }
                                }
                                println!("[RESOURCE] update_resource: {} updated", decoded.len());
                            }
                        }
                    }
                    Some("delete_resources") => {
                        // data.resources is an array of ids
                        if let Some(ids_arr) = msg["data"]["resources"].as_array() {
                            let mut res_map = resources.lock().await;
                            let mut addr_map = resources_address_to_id.lock().await;
                            for id_val in ids_arr {
                                if let Some(id) = id_val.as_str() {
                                    if let Some(res) = res_map.remove(id) {
                                        if let Some(addr) = res.address {
                                            addr_map.remove(&addr);
                                            // Delete route
                                            route::del_resource_route(&if_name_quic, &addr, &my_ip_quic);
                                        }
                                    }
                                }
                            }
                            println!("[RESOURCE] delete_resources: {} deleted", ids_arr.len());
                        }
                    }
                    Some("delete_user") => {
                        // data.id is the user id
                        if let Some(id) = msg["data"]["id"].as_str() {
                            // If this is our user, clear all resources
                            if id == &*my_id_tun_quic {
                                let mut res_map = resources.lock().await;
                                let mut addr_map = resources_address_to_id.lock().await;
                                for res in res_map.values() {
                                    if let Some(addr) = &res.address {
                                        route::del_resource_route(&if_name_quic, addr, &my_ip_quic);
                                    }
                                }
                                res_map.clear();
                                addr_map.clear();
                                println!("[RESOURCE] delete_user: cleared all resources for user {}", id);
                            }
                        }
                    }
                    Some("update_status") => {
                        // data.id is the user id, data.status is bool
                        if let Some(id) = msg["data"]["id"].as_str() {
                            if id == &*my_id_tun_quic {
                                if let Some(status) = msg["data"]["status"].as_bool() {
                                    if !status {
                                        let mut res_map = resources.lock().await;
                                        let mut addr_map = resources_address_to_id.lock().await;
                                        for res in res_map.values() {
                                            if let Some(addr) = &res.address {
                                                route::del_resource_route(&if_name_quic, addr, &my_ip_quic);
                                            }
                                        }
                                        res_map.clear();
                                        addr_map.clear();
                                        println!("[RESOURCE] update_status: cleared all resources for user {} (inactive)", id);
                                    }
                                }
                            }
                        }
                    }
                    // P-29: legacy JSON "e2e_response" and "message" branches deleted here
                    // too. This stream still carries the Controller's resource/user/policy
                    // events, which are control-plane JSON and stay; anything that carries
                    // user data or keying material must be a binary ver=2 frame.
                    Some(t @ ("e2e_response" | "message")) => {
                        eprintln!(
                            "[CLIENT-RX] X rejected legacy JSON '{}' frame from {} -- data and handshake frames must be binary ver=2, fail-closed",
                            t,
                            msg["sender-device-id"].as_str().unwrap_or("unknown")
                        );
                    }
                    _ => {
                        // Print all unhandled events
                        println!("[EVENT] {}: {}", msg["type"], msg);
                    }
                }
                // TODO: handle pong, etc.
            }
            Ok::<(), ()>(())
        }.await {}
    });
    // Prevent main from exiting so background tasks keep running
    future::pending::<()>().await;
    Ok(())
}

// --- Relay cert-DER pinning verifier (T1.2) ---
// Pins SHA-256 of the relay's end-entity certificate DER bytes.
// Upgrade path: replace with SPKI-only hash using x509-parser (see ARCHITECTURE_TARGET.md §9.1).
struct CertDerPinningVerifier {
    expected_cert_sha256: [u8; 32],
}
impl ServerCertVerifier for CertDerPinningVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &rustls::Certificate,
        _intermediates: &[rustls::Certificate],
        _server_name: &rustls::ServerName,
        _scts: &mut dyn Iterator<Item = &[u8]>,
        _ocsp_response: &[u8],
        _now: std::time::SystemTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        use sha2::{Sha256, Digest};
        let got: [u8; 32] = Sha256::digest(&end_entity.0).into();
        if got == self.expected_cert_sha256 {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(rustls::Error::General(format!(
                "relay cert DER pin mismatch: expected {}, got {}",
                hex::encode(self.expected_cert_sha256),
                hex::encode(got),
            )))
        }
    }
}

// Resource struct (mirrors Go map structure, can be expanded as needed)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Resource {
    pub address: Option<String>,
    #[serde(rename = "connectorDeviceId")]
    pub connector_device_id: Option<String>,  // NEW: Device UUID for routing
    #[serde(rename = "connectorIp")]
    pub connector_ip: Option<String>,  // Legacy: kept for backward compatibility
    // T1b/T10 Phase 2: the connector's registered Ed25519 identity public key (hex),
    // pushed by the controller alongside connectorDeviceId. Phase 3 verifies a signed
    // E2E_RESPONSE against this instead of trusting the ephemeral key the connector
    // asserts inline at handshake time.
    #[serde(rename = "connectorIdentityPubKey", default)]
    pub connector_identity_pub_key: Option<String>,
    // Add other fields as needed
}

/// T1b/T10 Phase 3: look up a connector's registered Ed25519 identity public key by
/// device_id, searching every known resource's connectorIdentityPubKey. Returns `None`
/// on any malformed/missing key so the caller fails closed rather than trusting a
/// partial match.
fn find_connector_identity_pub_key(resources: &HashMap<String, Resource>, connector_device_id: &str) -> Option<[u8; 32]> {
    for r in resources.values() {
        if r.connector_device_id.as_deref() == Some(connector_device_id) {
            if let Some(hex_key) = &r.connector_identity_pub_key {
                if let Ok(bytes) = hex::decode(hex_key) {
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

// Helper: get destination IP from raw IPv4 packet (oldsect behavior)
fn get_dst_ip(packet: &[u8]) -> String {
    if packet.len() < 24 {
        return String::new();
    }
    // Skip 4-byte TUN PI header, then parse IPv4 only
    let ip_packet = &packet[4..];
    if ip_packet.len() < 20 { return String::new(); }
    let version = (ip_packet[0] >> 4) & 0x0F;
    if version != 4 { return String::new(); }
    let ip = &ip_packet[16..20];
    format!("{}.{}.{}.{}", ip[0], ip[1], ip[2], ip[3])
}
