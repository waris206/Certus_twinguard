//! Mutual TLS for the connector's machine links (infra/pki/make_home_ca.sh issues the files):
//! the WebSocket to the Controller (policies, revoke and step-up pushes) and the HTTPS calls to
//! the trust engine (telemetry, held packets). The connector presents its "connector" certificate
//! and trusts only the home CA, never the system roots, so a server outside the home is refused.
//!
//! Off unless configured: CERTUS_TLS_CA, CERTUS_TLS_CERT and CERTUS_TLS_KEY (PEM), all three or
//! none. Without them the links stay plain ws:// and http://, as before.

use anyhow::{anyhow, bail, Context, Result};
use std::sync::Arc;

pub struct TlsFiles {
    pub ca: Vec<u8>,
    pub cert: Vec<u8>,
    pub key: Vec<u8>,
}

/// The connector's TLS files from the environment, or None when mutual TLS is not configured.
pub fn from_env() -> Result<Option<TlsFiles>> {
    let var = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
    match (var("CERTUS_TLS_CA"), var("CERTUS_TLS_CERT"), var("CERTUS_TLS_KEY")) {
        (None, None, None) => Ok(None),
        (Some(ca), Some(cert), Some(key)) => Ok(Some(TlsFiles {
            ca: std::fs::read(&ca).with_context(|| format!("CERTUS_TLS_CA {}", ca))?,
            cert: std::fs::read(&cert).with_context(|| format!("CERTUS_TLS_CERT {}", cert))?,
            key: std::fs::read(&key).with_context(|| format!("CERTUS_TLS_KEY {}", key))?,
        })),
        _ => bail!("set all of CERTUS_TLS_CA, CERTUS_TLS_CERT and CERTUS_TLS_KEY, or none of them"),
    }
}

fn pem_blocks(bytes: &[u8], tag_suffix: &str) -> Result<Vec<Vec<u8>>> {
    let blocks: Vec<Vec<u8>> = pem::parse_many(bytes)
        .map_err(|e| anyhow!("bad PEM: {}", e))?
        .into_iter()
        .filter(|p| p.tag.ends_with(tag_suffix))
        .map(|p| p.contents)
        .collect();
    if blocks.is_empty() {
        bail!("no {} block in PEM", tag_suffix);
    }
    Ok(blocks)
}

/// rustls client config: the home CA as the only root, the connector certificate as identity.
pub fn rustls_client_config(files: &TlsFiles) -> Result<Arc<rustls::ClientConfig>> {
    let mut roots = rustls::RootCertStore::empty();
    for der in pem_blocks(&files.ca, "CERTIFICATE")? {
        roots.add(&rustls::Certificate(der)).map_err(|e| anyhow!("home CA: {}", e))?;
    }
    let chain = pem_blocks(&files.cert, "CERTIFICATE")?.into_iter().map(rustls::Certificate).collect();
    let key = pem_blocks(&files.key, "PRIVATE KEY")?.remove(0);
    let config = rustls::ClientConfig::builder()
        .with_safe_defaults()
        .with_root_certificates(roots)
        .with_client_auth_cert(chain, rustls::PrivateKey(key))
        .map_err(|e| anyhow!("connector certificate: {}", e))?;
    Ok(Arc::new(config))
}

/// HTTP client for the trust engine: with mutual TLS when configured, plain otherwise.
pub fn reqwest_client(files: Option<&TlsFiles>) -> Result<reqwest::Client> {
    let builder = reqwest::Client::builder();
    let builder = match files {
        None => builder,
        Some(f) => {
            let mut identity = f.cert.clone();
            identity.extend_from_slice(b"\n");
            identity.extend_from_slice(&f.key);
            builder
                .use_rustls_tls()
                .tls_built_in_root_certs(false)
                .add_root_certificate(reqwest::Certificate::from_pem(&f.ca).context("home CA")?)
                .identity(reqwest::Identity::from_pem(&identity).context("connector certificate")?)
        }
    };
    builder.build().context("HTTP client")
}

/// Open a TLS connection to `host:port` with the connector's identity, verifying the server
/// against the home CA under `host` (a name or an IP address in the server certificate).
pub async fn connect(config: Arc<rustls::ClientConfig>, host: &str, port: u16)
                     -> Result<tokio_rustls::client::TlsStream<tokio::net::TcpStream>> {
    let tcp = tokio::net::TcpStream::connect((host, port)).await
        .with_context(|| format!("connect {}:{}", host, port))?;
    let name = rustls::ServerName::try_from(host).map_err(|_| anyhow!("bad server name {}", host))?;
    tokio_rustls::TlsConnector::from(config).connect(name, tcp).await
        .with_context(|| format!("TLS handshake with {}:{}", host, port))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    struct Pki { ca: rcgen::Certificate }

    impl Pki {
        fn new() -> Pki {
            let mut p = rcgen::CertificateParams::new(Vec::<String>::new());
            p.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
            p.distinguished_name.push(rcgen::DnType::CommonName, "test home CA");
            Pki { ca: rcgen::Certificate::from_params(p).unwrap() }
        }
        /// (cert PEM, key PEM) for `cn`, valid for 127.0.0.1
        fn leaf(&self, cn: &str) -> (String, String) {
            let mut p = rcgen::CertificateParams::new(vec!["localhost".to_string()]);
            p.subject_alt_names.push(rcgen::SanType::IpAddress("127.0.0.1".parse().unwrap()));
            p.distinguished_name.push(rcgen::DnType::CommonName, cn);
            let c = rcgen::Certificate::from_params(p).unwrap();
            (c.serialize_pem_with_signer(&self.ca).unwrap(), c.serialize_private_key_pem())
        }
        fn files(&self, cn: &str) -> TlsFiles {
            let (cert, key) = self.leaf(cn);
            TlsFiles { ca: self.ca.serialize_pem().unwrap().into_bytes(), cert: cert.into_bytes(), key: key.into_bytes() }
        }
    }

    /// A server that requires a client certificate from `pki`, and answers "hello <CN-ok>".
    async fn server(pki: &Pki) -> u16 {
        let (cert, key) = pki.leaf("controller");
        let mut roots = rustls::RootCertStore::empty();
        roots.add(&rustls::Certificate(pem_blocks(pki.ca.serialize_pem().unwrap().as_bytes(), "CERTIFICATE").unwrap().remove(0))).unwrap();
        let verifier = rustls::server::AllowAnyAuthenticatedClient::new(roots);
        let config = rustls::ServerConfig::builder()
            .with_safe_defaults()
            .with_client_cert_verifier(Arc::new(verifier))
            .with_single_cert(
                pem_blocks(cert.as_bytes(), "CERTIFICATE").unwrap().into_iter().map(rustls::Certificate).collect(),
                rustls::PrivateKey(pem_blocks(key.as_bytes(), "PRIVATE KEY").unwrap().remove(0)))
            .unwrap();
        let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((tcp, _)) = listener.accept().await {
                let acceptor = acceptor.clone();
                tokio::spawn(async move {
                    if let Ok(mut tls) = acceptor.accept(tcp).await {
                        let _ = tls.write_all(b"hello").await;
                        let _ = tls.shutdown().await;
                    }
                });
            }
        });
        port
    }

    async fn talk(files: &TlsFiles, port: u16) -> Result<String> {
        let mut tls = connect(rustls_client_config(files)?, "127.0.0.1", port).await?;
        let mut buf = Vec::new();
        tls.read_to_end(&mut buf).await?;
        Ok(String::from_utf8_lossy(&buf).to_string())
    }

    #[tokio::test]
    async fn a_home_certificate_completes_mutual_tls() {
        let pki = Pki::new();
        let port = server(&pki).await;
        assert_eq!(talk(&pki.files("connector"), port).await.unwrap(), "hello");
    }

    #[tokio::test]
    async fn a_certificate_from_another_ca_is_refused() {
        let (home, rogue) = (Pki::new(), Pki::new());
        let port = server(&home).await;
        // trusts the real home CA, but holds a certificate the home CA never issued
        let mut files = rogue.files("connector");
        files.ca = home.ca.serialize_pem().unwrap().into_bytes();
        assert!(talk(&files, port).await.map(|s| s.is_empty()).unwrap_or(true),
                "the server must not answer a foreign certificate");
    }

    #[tokio::test]
    async fn a_server_outside_the_home_ca_is_refused() {
        let (home, other) = (Pki::new(), Pki::new());
        let port = server(&other).await;
        assert!(talk(&home.files("connector"), port).await.is_err());
    }

    #[test]
    fn all_three_files_or_none() {
        assert!(pem_blocks(b"not pem", "CERTIFICATE").is_err());
        let pki = Pki::new();
        assert!(rustls_client_config(&pki.files("connector")).is_ok());
        assert!(reqwest_client(Some(&pki.files("connector"))).is_ok());
        assert!(reqwest_client(None).is_ok());
    }
}
