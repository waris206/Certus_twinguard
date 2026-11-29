//! WebSocket client for Controller communication (replaces Socket.IO middleware + pipes)

use anyhow::Result;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use std::collections::HashMap;
use tokio::sync::mpsc;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_tungstenite::{connect_async, tungstenite::protocol::Message, WebSocketStream};

use crate::utils;

/// WebSocket message format matching Socket.IO emit pattern
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WsMessage {
    pub event: String,
    pub data: JsonValue,
}

/// Events sent from controller to connector
#[derive(Debug, Clone)]
pub enum ControllerEvent {
    RegistrationAck { connector_id: String, network_id: String },
    DeviceRegistered { device_id: String, device_name: String, device_type: String },
    /// CTE enforcement: the Controller pushed a live REVOKE for this device_id. Add it to the
    /// local deny-list immediately — do not wait for a policy re-sync or a reconnect.
    RevokeDevice { device_id: String },
    /// CTE enforcement: the Controller pushed a live STEP_UP for this device_id. Evict its
    /// current E2E session so the next data frame fails and the device is forced to
    /// re-run the signed E2E_INIT handshake — that handshake is the re-authentication.
    StepUpDevice { device_id: String },
    /// Admin "Restore Access" action: clears device_id from the local deny-list. The
    /// device still has no live E2E session — it must complete a fresh signed
    /// E2E_INIT to actually resume (same identity key, no re-pairing needed).
    RestoreDevice { device_id: String },
    /// P-10: the validity window of the authorisation token this device registered with.
    /// The Controller issues those tokens and is the only component that knows iat/exp —
    /// the client presents its token to the RELAY, never here — so the window has to
    /// arrive over this channel for the CTE's Identity world to score credential
    /// freshness at all. Carried on telemetry, never used to admit or drop a frame.
    SessionWindow { device_id: String, iat: u64, exp: u64 },
    InitResources { resources: Vec<JsonValue> },
    InitPolicies { policies: Vec<JsonValue> },
    InitUsers { users: HashMap<String, JsonValue> },
    UpdateResource { resource: HashMap<String, JsonValue> },
    InsertResource { resource: HashMap<String, JsonValue> },
    DeleteResource { resource_id: String },
    UpdatePolicy { policy: HashMap<String, JsonValue> },
    InsertPolicy { policy: HashMap<String, JsonValue> },
    DeletePolicy { policy_id: String },
    InsertUser { user: HashMap<String, JsonValue> },
    UpdateUser { user: HashMap<String, JsonValue> },
    DeleteUser { user_id: String },
    /// Response to get_users / get_groups (legacy event name "recieve_users")
    ReceiveUsers { users: HashMap<String, JsonValue> },
    TokenExpired,
    Error { message: String },
}

pub struct ConnectorWebSocket {
    tx: mpsc::UnboundedSender<Message>,
    event_rx: mpsc::UnboundedReceiver<ControllerEvent>,
}

impl ConnectorWebSocket {
    /// Connect to controller WebSocket server and register connector
    pub async fn connect(
        ws_url: &str,
        access_token: String,
        device_id: String,
    ) -> Result<Self> {
        println!("========================================");
        println!("[ConnectorWS] DEBUG: Starting WebSocket connection");
        println!("[ConnectorWS] DEBUG: WS URL: {}", ws_url);
        println!("[ConnectorWS] DEBUG: Device ID: {}", device_id);
        println!("========================================");

        // Mutual TLS (src/mtls.rs): with CERTUS_TLS_* set, the channel that carries this home's
        // policies and revocations is wss:// with the connector certificate, and the Controller
        // is verified against the home CA only.
        match crate::mtls::from_env()? {
            Some(files) => {
                let uri: tokio_tungstenite::tungstenite::http::Uri = ws_url.parse()?;
                if uri.scheme_str() != Some("wss") {
                    anyhow::bail!("CERTUS_TLS_* is set, so CONTROLLER_WS_URL must be wss://, not {}", ws_url);
                }
                let host = uri.host().ok_or_else(|| anyhow::anyhow!("no host in {}", ws_url))?;
                let port = uri.port_u16().unwrap_or(443);
                let tls = crate::mtls::connect(crate::mtls::rustls_client_config(&files)?, host, port).await?;
                let (ws_stream, response) = tokio_tungstenite::client_async(ws_url, tls).await?;
                println!("[ConnectorWS] ✓ Connected to controller over mutual TLS ({:?})", response.status());
                Self::start(ws_stream, access_token, device_id).await
            }
            None => {
                let (ws_stream, response) = connect_async(ws_url).await?;
                println!("[ConnectorWS] ✓ Connected to controller ({:?})", response.status());
                Self::start(ws_stream, access_token, device_id).await
            }
        }
    }

    /// Register on an open WebSocket and start the reader and writer tasks.
    async fn start<S>(ws_stream: WebSocketStream<S>, access_token: String, device_id: String) -> Result<Self>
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

        // Send register_device event first (before register_connector)
        let register_device_msg = WsMessage {
            event: "register_device".to_string(),
            data: serde_json::json!({
                "deviceId": device_id,
                "deviceType": "connector",
                "deviceName": format!("Connector-{}", &device_id[..8]),
                "platform": std::env::consts::OS,
                "version": env!("CARGO_PKG_VERSION"),
                "access_token": access_token,
                "identityPubKey": identity_pub_hex,
                "identitySig": identity_sig_hex,
            }),
        };
        let register_device_json = serde_json::to_string(&register_device_msg)?;
        println!("[ConnectorWS] DEBUG: Sending register_device event");
        write.send(Message::Text(register_device_json)).await?;
        println!("[ConnectorWS] ✓ Sent register_device event successfully");
        
        // Small delay to ensure server can respond
        tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;
        
        // Send register_connector event for backward compatibility
        let register_msg = WsMessage {
            event: "register_connector".to_string(),
            data: serde_json::json!({
                "access_token": access_token,
            }),
        };
        let register_json = serde_json::to_string(&register_msg)?;
        println!("[ConnectorWS] DEBUG: Sending register_connector event");
        write.send(Message::Text(register_json)).await?;
        println!("[ConnectorWS] ✓ Sent register_connector event successfully");
        
        // Spawn writer task
        tokio::spawn(async move {
            println!("[ConnectorWS] Writer task started");
            while let Some(msg) = rx.recv().await {
                println!("[ConnectorWS] DEBUG: Sending message to controller");
                if let Err(e) = write.send(msg).await {
                    eprintln!("[ConnectorWS] ✗ Write error: {}", e);
                    break;
                }
            }
            println!("[ConnectorWS] Writer task ended");
        });
        
        // Spawn reader task
        tokio::spawn(async move {
            println!("[ConnectorWS] Reader task started");
            while let Some(msg_result) = read.next().await {
                match msg_result {
                    Ok(Message::Text(text)) => {
                        println!("[ConnectorWS] DEBUG: Received raw message: {}", text);
                        match serde_json::from_str::<WsMessage>(&text) {
                            Ok(ws_msg) => {
                                println!("========================================");
                                println!("[ConnectorWS] ✓ Received event: '{}'", ws_msg.event);
                                println!("[ConnectorWS] DEBUG: Event data: {:?}", ws_msg.data);
                                println!("========================================");
                                if let Some(event) = Self::parse_event(ws_msg) {
                                    let _ = event_tx.send(event);
                                } else {
                                    println!("[ConnectorWS] WARNING: Failed to parse event into ControllerEvent");
                                }
                            }
                            Err(e) => {
                                eprintln!("[ConnectorWS] ✗ JSON parse error: {}", e);
                                eprintln!("[ConnectorWS] DEBUG: Failed message: {}", text);
                            }
                        }
                    }
                    Ok(Message::Close(frame)) => {
                        println!("[ConnectorWS] ✗ Connection closed by server: {:?}", frame);
                        break;
                    }
                    Ok(msg_type) => {
                        println!("[ConnectorWS] DEBUG: Received non-text message: {:?}", msg_type);
                    }
                    Err(e) => {
                        eprintln!("[ConnectorWS] Read error: {}", e);
                        break;
                    }
                }
            }
            println!("[ConnectorWS] Reader task exiting");
        });
        
        Ok(Self { tx, event_rx })
    }
    
    /// Parse WebSocket message into typed ControllerEvent
    fn parse_event(msg: WsMessage) -> Option<ControllerEvent> {
        println!("[ConnectorWS] DEBUG: Parsing event '{}'", msg.event);
        let result = match msg.event.as_str() {
            "device_registered" => {
                let device_id = msg.data.get("deviceId")?.as_str()?.to_string();
                let device_name = msg.data.get("deviceName")?.as_str()?.to_string();
                let device_type = msg.data.get("deviceType")?.as_str()?.to_string();
                println!("[ConnectorWS] ✓ Parsed DeviceRegistered: deviceId={}, deviceName={}, deviceType={}", 
                         device_id, device_name, device_type);
                Some(ControllerEvent::DeviceRegistered { device_id, device_name, device_type })
            }
            "registration_ack" => {
                let connector_id = msg.data.get("connector_id")?.as_str()?.to_string();
                let network_id = msg.data.get("network_id")?.as_str()?.to_string();
                println!("[ConnectorWS] ✓ Parsed RegistrationAck: connector_id={}, network_id={}", connector_id, network_id);
                Some(ControllerEvent::RegistrationAck { connector_id, network_id })
            }
            "init_resources" => {
                let resources = msg.data.get("resources")?.as_array()?.clone();
                println!("[ConnectorWS] ✓ Parsed InitResources: {} resources", resources.len());
                Some(ControllerEvent::InitResources { resources })
            }
            "init_policies" => {
                let policies = msg.data.get("policies")?.as_array()?.clone();
                println!("[ConnectorWS] ✓ Parsed InitPolicies: {} policies", policies.len());
                Some(ControllerEvent::InitPolicies { policies })
            }
            "init_users" => {
                let users: HashMap<String, JsonValue> = 
                    serde_json::from_value(msg.data.get("users")?.clone()).ok()?;
                println!("[ConnectorWS] ✓ Parsed InitUsers: {} users", users.len());
                Some(ControllerEvent::InitUsers { users })
            }
            "update_resource" => {
                let resource: HashMap<String, JsonValue> = 
                    serde_json::from_value(msg.data.get("resource")?.clone()).ok()?;
                println!("[ConnectorWS] ✓ Parsed UpdateResource: {} items", resource.len());
                Some(ControllerEvent::UpdateResource { resource })
            }
            "insert_resource" => {
                let resource: HashMap<String, JsonValue> = 
                    serde_json::from_value(msg.data.get("resource")?.clone()).ok()?;
                println!("[ConnectorWS] ✓ Parsed InsertResource: {} items", resource.len());
                Some(ControllerEvent::InsertResource { resource })
            }
            "delete_resource" => {
                // Legacy uses "resource" (string id), new uses "resourceId"
                let resource_id = msg.data.get("resource").and_then(|v| v.as_str())
                    .or_else(|| msg.data.get("resourceId").and_then(|v| v.as_str()))
                    .map(|s| s.to_string());
                let resource_id = resource_id?;
                println!("[ConnectorWS] ✓ Parsed DeleteResource: resource_id={}", resource_id);
                Some(ControllerEvent::DeleteResource { resource_id })
            }
            "update_policy" => {
                let policy: HashMap<String, JsonValue> = 
                    serde_json::from_value(msg.data.get("policy")?.clone()).ok()?;
                println!("[ConnectorWS] ✓ Parsed UpdatePolicy: {} items", policy.len());
                Some(ControllerEvent::UpdatePolicy { policy })
            }
            "insert_policy" => {
                let policy: HashMap<String, JsonValue> = 
                    serde_json::from_value(msg.data.get("policy")?.clone()).ok()?;
                println!("[ConnectorWS] ✓ Parsed InsertPolicy: {} items", policy.len());
                Some(ControllerEvent::InsertPolicy { policy })
            }
            "delete_policy" => {
                // Legacy uses "policy" (string id), new may use "policyId"
                let policy_id = msg.data.get("policy").and_then(|v| v.as_str())
                    .or_else(|| msg.data.get("policyId").and_then(|v| v.as_str()))
                    .map(|s| s.to_string());
                let policy_id = policy_id?;
                println!("[ConnectorWS] ✓ Parsed DeletePolicy: policy_id={}", policy_id);
                Some(ControllerEvent::DeletePolicy { policy_id })
            }
            "insert_user" => {
                let user: HashMap<String, JsonValue> = 
                    serde_json::from_value(msg.data.get("user")?.clone()).ok()?;
                println!("[ConnectorWS] ✓ Parsed InsertUser: {} items", user.len());
                Some(ControllerEvent::InsertUser { user })
            }
            "update_user" => {
                let user: HashMap<String, JsonValue> = 
                    serde_json::from_value(msg.data.get("user")?.clone()).ok()?;
                println!("[ConnectorWS] ✓ Parsed UpdateUser: {} items", user.len());
                Some(ControllerEvent::UpdateUser { user })
            }
            "delete_user" => {
                // Legacy sends "user" (id string), new may use "userId"
                let user_id = msg.data.get("user").and_then(|v| v.as_str())
                    .or_else(|| msg.data.get("userId").and_then(|v| v.as_str()))
                    .map(|s| s.to_string());
                let user_id = user_id?;
                println!("[ConnectorWS] ✓ Parsed DeleteUser: user_id={}", user_id);
                Some(ControllerEvent::DeleteUser { user_id })
            }
            "recieve_users" => {
                let users: HashMap<String, JsonValue> =
                    serde_json::from_value(msg.data.get("users")?.clone()).ok()?;
                println!("[ConnectorWS] ✓ Parsed ReceiveUsers: {} users", users.len());
                Some(ControllerEvent::ReceiveUsers { users })
            }
            "token_expired" => {
                println!("[ConnectorWS] ✓ Parsed TokenExpired");
                Some(ControllerEvent::TokenExpired)
            }
            "error" => {
                let message = msg.data.get("message")?.as_str()?.to_string();
                println!("[ConnectorWS] ✓ Parsed Error: {}", message);
                Some(ControllerEvent::Error { message })
            }
            "revoke_device" => {
                let device_id = msg.data.get("deviceId")?.as_str()?.to_string();
                println!("[ConnectorWS] ✓ Parsed RevokeDevice: deviceId={}", device_id);
                Some(ControllerEvent::RevokeDevice { device_id })
            }
            "step_up_device" => {
                let device_id = msg.data.get("deviceId")?.as_str()?.to_string();
                println!("[ConnectorWS] ✓ Parsed StepUpDevice: deviceId={}", device_id);
                Some(ControllerEvent::StepUpDevice { device_id })
            }
            "restore_device" => {
                let device_id = msg.data.get("deviceId")?.as_str()?.to_string();
                println!("[ConnectorWS] ✓ Parsed RestoreDevice: deviceId={}", device_id);
                Some(ControllerEvent::RestoreDevice { device_id })
            }
            "session_window" => {
                let device_id = msg.data.get("deviceId")?.as_str()?.to_string();
                let iat = msg.data.get("iat")?.as_u64()?;
                let exp = msg.data.get("exp")?.as_u64()?;
                println!("[ConnectorWS] ✓ Parsed SessionWindow: deviceId={} iat={} exp={}", device_id, iat, exp);
                Some(ControllerEvent::SessionWindow { device_id, iat, exp })
            }
            _ => {
                println!("[ConnectorWS] ✗ Unknown event: {}", msg.event);
                None
            }
        };
        if result.is_none() {
            println!("[ConnectorWS] ✗ Failed to parse event '{}'", msg.event);
        }
        result
    }
    
    /// Receive next event from controller
    pub async fn recv_event(&mut self) -> Option<ControllerEvent> {
        self.event_rx.recv().await
    }

    /// Send get_users request (legacy: controller responds with recieve_users)
    pub fn send_get_users(&self, ids: &[String]) -> Result<()> {
        let msg = WsMessage {
            event: "get_users".to_string(),
            data: serde_json::json!({ "ids": ids }),
        };
        self.tx
            .send(Message::Text(serde_json::to_string(&msg)?))
            .map_err(|e| anyhow::anyhow!("send get_users: {}", e))?;
        Ok(())
    }

    /// Send get_groups request (legacy: controller responds with recieve_users + recieve_groups)
    pub fn send_get_groups(&self, ids: &[String]) -> Result<()> {
        let msg = WsMessage {
            event: "get_groups".to_string(),
            data: serde_json::json!({ "ids": ids }),
        };
        self.tx
            .send(Message::Text(serde_json::to_string(&msg)?))
            .map_err(|e| anyhow::anyhow!("send get_groups: {}", e))?;
        Ok(())
    }
}
