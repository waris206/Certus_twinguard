// Rust port of Go's GetToken.go
// Handles PKCE, HTTP server for /callback, and token retrieval

use rand::RngCore;
use sha2::{Digest, Sha256};
use base64::engine::general_purpose;
use base64::Engine;
use serde::{Deserialize};
use std::sync::Arc;
use tokio::sync::oneshot;
use warp::Filter;
use serde_json::Value;
use std::env;


// Struct for token result
#[derive(Debug, Deserialize)]
pub struct TokenResult {
    #[serde(rename = "accessToken")]
    pub access_token: String,
    #[serde(rename = "refreshToken")]
    pub refresh_token: String,
}

// Generate PKCE verifier and challenge
pub fn generate_pkce() -> (String, String) {
    let mut verifier_bytes = [0u8; 96];
    rand::thread_rng().fill_bytes(&mut verifier_bytes);
    let verifier = general_purpose::URL_SAFE_NO_PAD.encode(&verifier_bytes)[..128].to_string();
    let hash = Sha256::digest(verifier.as_bytes());
    let challenge = general_purpose::URL_SAFE_NO_PAD.encode(hash);
    (verifier, challenge)
}

/// Decodes a JWT and extracts the "id" field from the payload.
pub fn decode_jwt_id(token: &str) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
    let parts: Vec<&str> = token.split('.').collect();
    if parts.len() < 2 {
        return Err("invalid JWT format".into());
    }
    let payload = general_purpose::URL_SAFE_NO_PAD.decode(parts[1])?;
    let v: Value = serde_json::from_slice(&payload)?;
    if let Some(id) = v.get("id").and_then(|x| x.as_str()) {
        Ok(id.to_string())
    } else {
        Err("id not found in JWT payload".into())
    }
}

// Async function to get token via HTTP callback
pub async fn get_token() -> Result<(String, String, String), Box<dyn std::error::Error + Send + Sync>> {
    let (verifier, challenge) = generate_pkce();
    let (tx, rx) = oneshot::channel::<TokenResult>();
    let tx = Arc::new(tokio::sync::Mutex::new(Some(tx)));
    let shutdown = Arc::new(tokio::sync::Notify::new());
    let shutdown2 = shutdown.clone();

    // HTTP handler for /callback
    let tx_filter = warp::any().map(move || tx.clone());
    let shutdown_filter = warp::any().map(move || shutdown.clone());
    let callback = warp::post()
        .and(warp::path("callback"))
        .and(warp::body::json())
        .and(tx_filter)
        .and(shutdown_filter)
        .and_then(|body: TokenResult, tx: Arc<tokio::sync::Mutex<Option<oneshot::Sender<TokenResult>>>>, shutdown: Arc<tokio::sync::Notify>| async move {
            let mut tx = tx.lock().await;
            if let Some(sender) = tx.take() {
                let _ = sender.send(body);
            }
            // Notify shutdown in a new task, so the HTTP response is sent first
            let shutdown = shutdown.clone();
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                shutdown.notify_one();
            });
            Ok::<_, std::convert::Infallible>(warp::reply::json(&serde_json::json!({"status": "ok"})))
        });

    let options = warp::options()
        .and(warp::path("callback"))
        .map(|| warp::reply());

    let cors = warp::cors()
        .allow_any_origin()
        .allow_methods(vec!["POST", "OPTIONS"])
        .allow_headers(vec![
            "accept",
            "content-type",
            "content-length",
            "accept-encoding",
            "x-csrf-token",
            "authorization",
        ]);

    let routes = callback.or(options).with(cors);
    let (_addr, server) = warp::serve(routes)
        .bind_with_graceful_shutdown(([127, 0, 0, 1], 8080), async move {
            shutdown2.notified().await;
        });

    let controller_server = env::var("CONTROLLER_SERVER").unwrap_or_else(|_| "192.168.10.140:3000".to_string());
    println!("Goto http://{}/profile?challenge={}", controller_server, challenge);
    println!("Challenge given");
    tokio::spawn(server);

    // Wait for token result
    let token = rx.await?;
    println!("[TOKEN] Token received: {:?}", token);
    Ok((token.access_token, token.refresh_token, verifier))
}
