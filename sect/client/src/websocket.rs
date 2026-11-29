//! WebSocket client for Controller communication (replaces Socket.IO middleware + pipes)

use anyhow::Result;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use std::collections::HashMap;
use tokio::sync::mpsc;
use std::sync::Arc;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_tungstenite::{connect_async, tungstenite::protocol::Message, WebSocketStream};

use crate::utils;

/// TLS to the Controller trusting only the home CA in CERTUS_TLS_CA (PEM).
fn home_ca_config() -> Result<Arc<rustls::ClientConfig>> {
    let path = std::env::var("CERTUS_TLS_CA")
        .map_err(|_| anyhow::anyhow!("CONTROLLER_WS_URL is wss:// but CERTUS_TLS_CA (the home CA) is not set"))?;
    let pem_bytes = std::fs::read(&path).map_err(|e| anyhow::anyhow!("CERTUS_TLS_CA {}: {}", path, e))?;
    let mut roots = rustls::RootCertStore::empty();
    for block in pem::parse_many(&pem_bytes).map_err(|e| anyhow::anyhow!("CERTUS_TLS_CA: {}", e))? {
        if block.tag == "CERTIFICATE" {
            roots.add(&rustls::Certificate(block.contents)).map_err(|e| anyhow::anyhow!("home CA: {}", e))?;
        }
    }
    if roots.is_empty() {
        anyhow::bail!("no certificate in CERTUS_TLS_CA {}", path);
    }
    Ok(Arc::new(rustls::ClientConfig::builder().with_safe_defaults().with_root_certificates(roots).with_no_client_auth()))
}

/// WebSocket message format matching Socket.IO emit pattern
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WsMessage {
    pub event: String,
    pub data: JsonValue,
}

/// Events sent from controller to client
#[derive(Debug, Clone)]
pub enum ControllerEvent {
    SetClientIp { ip: String },
    DeviceRegistered { device_id: String, device_name: String, device_type: String },
    DeviceRegistrationFailed { error: String },
    RegistrationAckClient { client_id: String },
    InitResources { resources: Vec<JsonValue> },
    UpdateResource { resource: HashMap<String, JsonValue> },
    InsertResources { resources: Vec<JsonValue> },
    DeleteResources { resources: HashMap<String, bool> },
    DeleteUser { user_id: String },
    UpdateStatus { id: String, status: bool },
    TokenExpired,
    ReceiveUsers { users: HashMap<String, JsonValue> },
    ReceiveGroups { groups: HashMap<String, JsonValue> },
    Error { message: String },
}

pub struct ClientWebSocket {
    tx: mpsc::UnboundedSender<Message>,
    event_rx: mpsc::UnboundedReceiver<ControllerEvent>,
}

impl ClientWebSocket {
    /// Connect to controller WebSocket server and register client
    pub async fn connect(
        ws_url: &str,
        access_token: String,
        code_verifier: String,
        device_id: String,
    ) -> Result<Self> {
        println!("========================================");
        println!("[ClientWS] DEBUG: Starting WebSocket connection");
        println!("[ClientWS] DEBUG: WS URL: {}", ws_url);
        println!("[ClientWS] DEBUG: Device ID: {}", device_id);
        println!("========================================");

        if ws_url.starts_with("wss://") {
            // The Controller's WebSocket over TLS (secure mode, infra/secure/). A resident's app holds
            // no client certificate: it verifies the Controller against the home CA (CERTUS_TLS_CA),
            // never the system roots, and signs in with its token as before.
            let uri: tokio_tungstenite::tungstenite::http::Uri = ws_url.parse()?;
            let host = uri.host().ok_or_else(|| anyhow::anyhow!("no host in {}", ws_url))?.to_string();
            let port = uri.port_u16().unwrap_or(443);
            let config = home_ca_config()?;
            let tcp = tokio::net::TcpStream::connect((host.as_str(), port)).await?;
            let name = rustls::ServerName::try_from(host.as_str())
                .map_err(|_| anyhow::anyhow!("bad server name {}", host))?;
            let tls = tokio_rustls::TlsConnector::from(config).connect(name, tcp).await?;
            let (ws_stream, response) = tokio_tungstenite::client_async(ws_url, tls).await?;
            println!("[ClientWS] ✓ Connected to controller over TLS ({:?})", response.status());
            Self::start(ws_stream, access_token, code_verifier, device_id).await
        } else {
            let (ws_stream, response) = connect_async(ws_url).await?;
            println!("[ClientWS] ✓ Connected to controller ({:?})", response.status());
            Self::start(ws_stream, access_token, code_verifier, device_id).await
        }
    }

    /// Register on an open WebSocket and start the reader and writer tasks.
    async fn start<S>(ws_stream: WebSocketStream<S>, access_token: String, code_verifier: String,
                      device_id: String) -> Result<Self>
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let (mut write, mut read) = ws_stream.split();
        
        // Channels for bidirectional communication
        let (tx, mut rx) = mpsc::unbounded_channel::<Message>();
        let (event_tx, event_rx) = mpsc::unbounded_channel::<ControllerEvent>();
        
        // T1b/T10 (Phase 1): long-term Ed25519 identity key, proven by signing the
        // device_id at registration. The Controller binds this key to the device on
        // first pairing and requires every future registration to re-prove it.
        let identity_sk = utils::load_or_create_identity_key("identity_key.bin")
            .map_err(|e| anyhow::anyhow!("failed to load/create identity key: {}", e))?;
        let identity_pub_hex = hex::encode(identity_sk.verifying_key().to_bytes());
        let identity_sig_hex = {
            use ed25519_dalek::Signer;
            hex::encode(identity_sk.sign(device_id.as_bytes()).to_bytes())
        };

        // Send register_device event first (before register_client)
        let register_device_msg = WsMessage {
            event: "register_device".to_string(),
            data: serde_json::json!({
                "deviceId": device_id,
                "deviceType": "client",
                "deviceName": format!("Client-{}", &device_id[..8]),
                "platform": std::env::consts::OS,
                "version": env!("CARGO_PKG_VERSION"),
                "access_token": access_token,
                "identityPubKey": identity_pub_hex,
                "identitySig": identity_sig_hex,
            }),
        };
        let register_device_json = serde_json::to_string(&register_device_msg)?;
        println!("[ClientWS] DEBUG: Sending register_device event");
        write.send(Message::Text(register_device_json)).await?;
        println!("[ClientWS] ✓ Sent register_device event successfully");
        
        // Small delay to ensure server can respond
        tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;
        
        // Send register_client event for backward compatibility
        let register_msg = WsMessage {
            event: "register_client".to_string(),
            data: serde_json::json!({
                "access_token": access_token,
                "code_verifier": code_verifier,
            }),
        };
        let register_json = serde_json::to_string(&register_msg)?;
        println!("[ClientWS] DEBUG: Sending register_client event");
        write.send(Message::Text(register_json)).await?;
        println!("[ClientWS] ✓ Sent register_client event successfully");
        
        // Small delay to ensure server can respond before starting reader
        tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;
        
        // Spawn writer task
        tokio::spawn(async move {
            println!("[ClientWS] Writer task started");
            while let Some(msg) = rx.recv().await {
                println!("[ClientWS] DEBUG: Sending message to controller");
                if let Err(e) = write.send(msg).await {
                    eprintln!("[ClientWS] ✗ Write error: {}", e);
                    break;
                }
            }
            println!("[ClientWS] Writer task ended");
        });
        
        // Spawn reader task
        tokio::spawn(async move {
            println!("[ClientWS] Reader task started");
            while let Some(msg_result) = read.next().await {
                match msg_result {
                    Ok(Message::Text(text)) => {
                        println!("[ClientWS] DEBUG: Received raw message: {}", text);
                        match serde_json::from_str::<WsMessage>(&text) {
                            Ok(ws_msg) => {
                                println!("========================================");
                                println!("[ClientWS] ✓ Received event: '{}'", ws_msg.event);
                                println!("[ClientWS] DEBUG: Event data: {:?}", ws_msg.data);
                                println!("========================================");
                                if let Some(event) = Self::parse_event(ws_msg) {
                                    let _ = event_tx.send(event);
                                } else {
                                    println!("[ClientWS] WARNING: Failed to parse event into ControllerEvent");
                                }
                            }
                            Err(e) => {
                                eprintln!("[ClientWS] ✗ JSON parse error: {}", e);
                                eprintln!("[ClientWS] DEBUG: Failed message: {}", text);
                            }
                        }
                    }
                    Ok(Message::Close(frame)) => {
                        println!("[ClientWS] ✗ Connection closed by server: {:?}", frame);
                        break;
                    }
                    Ok(msg_type) => {
                        println!("[ClientWS] DEBUG: Received non-text message: {:?}", msg_type);
                    }
                    Err(e) => {
                        eprintln!("[ClientWS] Read error: {}", e);
                        break;
                    }
                }
            }
            println!("[ClientWS] Reader task exiting");
        });
        
        Ok(Self { tx, event_rx })
    }
    
    /// Parse WebSocket message into typed ControllerEvent
    fn parse_event(msg: WsMessage) -> Option<ControllerEvent> {
        println!("[ClientWS] DEBUG: Parsing event '{}'", msg.event);
        let result = match msg.event.as_str() {
            "device_registered" => {
                let device_id = msg.data.get("deviceId")?.as_str()?.to_string();
                let device_name = msg.data.get("deviceName")?.as_str()?.to_string();
                let device_type = msg.data.get("deviceType")?.as_str()?.to_string();
                println!("[ClientWS] ✓ Parsed DeviceRegistered: deviceId={}, deviceName={}, deviceType={}", 
                         device_id, device_name, device_type);
                Some(ControllerEvent::DeviceRegistered { device_id, device_name, device_type })
            }
            "registration_ack_client" => {
                let client_id = msg.data.get("client_id")?.as_str()?.to_string();
                println!("[ClientWS] ✓ Parsed RegistrationAckClient: client_id={}", client_id);
                Some(ControllerEvent::RegistrationAckClient { client_id })
            }
            "device_registration_failed" => {
                let error = msg.data.get("error").and_then(|v| v.as_str()).unwrap_or("Unknown").to_string();
                println!("[ClientWS] ✓ Parsed DeviceRegistrationFailed: {}", error);
                Some(ControllerEvent::DeviceRegistrationFailed { error })
            }
            "set_client_ip" => {
                let ip = msg.data.get("ip")?.as_str()?.to_string();
                println!("[ClientWS] ✓ Parsed SetClientIp: ip={}", ip);
                Some(ControllerEvent::SetClientIp { ip })
            }
            "init_resources" => {
                // Controller can send array (register_client) or keyed object (get_resources_client, legacy)
                let resources_val = msg.data.get("resources")?.clone();
                let resources: Vec<JsonValue> = if let Some(arr) = resources_val.as_array() {
                    arr.clone()
                } else if let Some(obj) = resources_val.as_object() {
                    obj.iter()
                        .map(|(id, v)| {
                            let mut o = v.clone();
                            if let Some(map) = o.as_object_mut() {
                                map.insert("_id".to_string(), JsonValue::String(id.clone()));
                            }
                            o
                        })
                        .collect()
                } else {
                    return None;
                };
                println!("[ClientWS] ✓ Parsed InitResources: {} resources", resources.len());
                Some(ControllerEvent::InitResources { resources })
            }
            "update_resource" => {
                let resource: HashMap<String, JsonValue> = 
                    serde_json::from_value(msg.data.get("resource")?.clone()).ok()?;
                println!("[ClientWS] ✓ Parsed UpdateResource: {} items", resource.len());
                Some(ControllerEvent::UpdateResource { resource })
            }
            "insert_resources" => {
                // Controller sends array of resource objects (same shape as init_resources)
                let resources_val = msg.data.get("resources")?.clone();
                let resources: Vec<JsonValue> = if let Some(arr) = resources_val.as_array() {
                    arr.clone()
                } else if let Some(obj) = resources_val.as_object() {
                    obj.iter()
                        .map(|(id, v)| {
                            let mut o = v.clone();
                            if let Some(map) = o.as_object_mut() {
                                map.insert("_id".to_string(), JsonValue::String(id.clone()));
                            }
                            o
                        })
                        .collect()
                } else {
                    return None;
                };
                println!("[ClientWS] ✓ Parsed InsertResources: {} resources", resources.len());
                Some(ControllerEvent::InsertResources { resources })
            }
            "delete_resources" => {
                // Legacy sends resources as array [id1, id2]; new may send object { id: true }
                let resources_val = msg.data.get("resources")?.clone();
                let resources: HashMap<String, bool> = if let Some(arr) = resources_val.as_array() {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(|s| (s.to_string(), true)))
                        .collect()
                } else {
                    serde_json::from_value(resources_val).ok()?
                };
                println!("[ClientWS] ✓ Parsed DeleteResources: {} resources", resources.len());
                Some(ControllerEvent::DeleteResources { resources })
            }
            "delete_user" => {
                // Legacy uses "id", new may use "userId"
                let user_id = msg.data.get("id").and_then(|v| v.as_str())
                    .or_else(|| msg.data.get("userId").and_then(|v| v.as_str()))
                    .map(|s| s.to_string());
                let user_id = user_id?;
                println!("[ClientWS] ✓ Parsed DeleteUser: user_id={}", user_id);
                Some(ControllerEvent::DeleteUser { user_id })
            }
            "update_status" => {
                let id = msg.data.get("id")?.as_str()?.to_string();
                let status = msg.data.get("status")?.as_bool()?;
                println!("[ClientWS] ✓ Parsed UpdateStatus: id={}, status={}", id, status);
                Some(ControllerEvent::UpdateStatus { id, status })
            }
            "token_expired" => {
                println!("[ClientWS] ✓ Parsed TokenExpired");
                Some(ControllerEvent::TokenExpired)
            }
            "error" => {
                let message = msg.data.get("message")?.as_str()?.to_string();
                println!("[ClientWS] ✓ Parsed Error: {}", message);
                Some(ControllerEvent::Error { message })
            }
            "recieve_users" => {
                let users: HashMap<String, JsonValue> = 
                    serde_json::from_value(msg.data.get("users")?.clone()).ok()?;
                println!("[ClientWS] ✓ Parsed ReceiveUsers: {} users", users.len());
                Some(ControllerEvent::ReceiveUsers { users })
            }
            "recieve_groups" => {
                let groups: HashMap<String, JsonValue> = 
                    serde_json::from_value(msg.data.get("groups")?.clone()).ok()?;
                println!("[ClientWS] ✓ Parsed ReceiveGroups: {} groups", groups.len());
                Some(ControllerEvent::ReceiveGroups { groups })
            }
            _ => {
                println!("[ClientWS] ✗ Unknown event: {}", msg.event);
                None
            }
        };
        if result.is_none() {
            println!("[ClientWS] ✗ Failed to parse event '{}'", msg.event);
        }
        result
    }
    
    /// Receive next event from controller
    pub async fn recv_event(&mut self) -> Option<ControllerEvent> {
        self.event_rx.recv().await
    }
    
    /// Send get_resources_client request
    pub async fn get_resources(&self, id: &str) -> Result<()> {
        println!("[ClientWS] DEBUG: Sending get_resources_client request for id={}", id);
        let msg = WsMessage {
            event: "get_resources_client".to_string(),
            data: serde_json::json!({ "id": id }),
        };
        self.send_message(msg).await
    }
    
    /// Send get_users request
    pub async fn get_users(&self, ids: Option<Vec<String>>) -> Result<()> {
        println!("[ClientWS] DEBUG: Sending get_users request");
        let data = if let Some(ids) = ids {
            serde_json::json!({ "ids": ids })
        } else {
            serde_json::json!({})
        };
        let msg = WsMessage {
            event: "get_users".to_string(),
            data,
        };
        self.send_message(msg).await
    }
    
    /// Send get_groups request
    pub async fn get_groups(&self, ids: Option<Vec<String>>) -> Result<()> {
        println!("[ClientWS] DEBUG: Sending get_groups request");
        let data = if let Some(ids) = ids {
            serde_json::json!({ "ids": ids })
        } else {
            serde_json::json!({})
        };
        let msg = WsMessage {
            event: "get_groups".to_string(),
            data,
        };
        self.send_message(msg).await
    }
    
    /// Generic send message helper
    async fn send_message(&self, msg: WsMessage) -> Result<()> {
        let json = serde_json::to_string(&msg)?;
        self.tx.send(Message::Text(json))?;
        Ok(())
    }
}
