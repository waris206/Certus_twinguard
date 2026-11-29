//! TUN/TAP device management for the connector

use anyhow::Result;
use std::io;
use tokio::io::{split, AsyncReadExt, AsyncWriteExt, ReadHalf, WriteHalf};
use tokio::sync::Mutex;
use tun::{Configuration, create_as_async, r#async::AsyncDevice};
use tun::Device;

pub struct TunManager {
    // `tun`'s own AsyncDevice wraps the fd in AsyncFd + set_nonblock(), which is the
    // correct way to drive a TUN char device asynchronously. The previous implementation
    // hand-wrapped the raw fd in tokio::fs::File — built for regular seekable files, not
    // char devices — which surfaced as intermittent "seek on unseekable file" errors that
    // silently dropped every packet after the first on a given stream, since the failed
    // write left the accept loop stuck without ever reading the next queued frame.
    //
    // The device is split into a read half and a write half, each behind its own lock. With
    // one lock around the whole device, the TUN reader held it while it waited (up to 100 ms)
    // for the next packet, so every reply written toward the home waited for that timeout:
    // about four such waits per HTTP request, a steady ~400 ms per request through the tunnel
    // on an otherwise idle gateway.
    reader: Mutex<ReadHalf<AsyncDevice>>,
    writer: Mutex<WriteHalf<AsyncDevice>>,
    name: String,
}

impl TunManager {
    /// Create a new TUN device with the given IP address
    pub fn new(ip: &str) -> Result<Self> {
        let mut config = Configuration::default();
        // Mirror old SecT: L3 device, no PI header, deterministic name
        config
            .address(ip.parse::<std::net::Ipv4Addr>().unwrap())
            .netmask("255.255.255.255".parse::<std::net::Ipv4Addr>().unwrap())
            .up();

        // Platform-specific device naming
        #[cfg(target_os = "linux")]
        config.name("tun0");

        #[cfg(target_os = "macos")]
        config.name("utun3");  // macOS uses utun naming

        // Disable the 4-byte TUN PI header so reads/writes are raw IP (use tun_setup instead)
        #[cfg(target_os = "linux")]
        config.platform(|p| {
            p.packet_information(false);
        });
        let dev = create_as_async(&config)?;
        let name = dev.get_ref().name().unwrap();
        let (reader, writer) = split(dev);
        Ok(TunManager { reader: Mutex::new(reader), writer: Mutex::new(writer), name })
    }

    /// Get the name of the TUN device
    pub fn name(&self) -> &str {
        &self.name
    }

    /// Async read from the TUN device. Only the read half is locked, so a reader waiting for
    /// the next packet never delays a write.
    pub async fn read(&self, buf: &mut [u8]) -> io::Result<usize> {
        self.reader.lock().await.read(buf).await
    }

    /// Async write to the TUN device.
    pub async fn write(&self, buf: &[u8]) -> io::Result<usize> {
        self.writer.lock().await.write(buf).await
    }

    #[allow(dead_code)]
    pub fn delete(&self) -> Result<()> {
        std::process::Command::new("ip")
            .args(["link", "delete", &self.name])
            .status()?;
        Ok(())
    }
}

/// Enable IP forwarding and set up routing/NAT as needed.
/// `outbound_interface`: physical interface toward resources (e.g. "eth0", "ens33").
/// If None or empty, defaults to "eth0". Set OUTBOUND_INTERFACE env var to match your machine.
pub fn enable_ip_forwarding(my_ip: &str, outbound_interface: Option<&str>) -> Result<()> {
    let out = outbound_interface
        .filter(|s| !s.is_empty())
        .unwrap_or("eth0");
    println!("[TUN] Setting up IP forwarding and NAT for connector IP: {}, outbound interface: {}", my_ip, out);
    
    // Enable forwarding and relax rp_filter similar to old SecT
    std::process::Command::new("sh").arg("-c").arg("echo 1 > /proc/sys/net/ipv4/ip_forward").status()?;
    let _ = std::process::Command::new("sysctl").args(["-w", "net.ipv4.conf.all.rp_filter=0"]).status();
    let _ = std::process::Command::new("sysctl").args(["-w", "net.ipv4.conf.default.rp_filter=0"]).status();
    let _ = std::process::Command::new("sysctl").args(["-w", "net.ipv4.conf.tun0.rp_filter=0"]).status();
    let _ = std::process::Command::new("sysctl").args(["-w", &format!("net.ipv4.conf.{}.rp_filter=0", out)]).status();
    // A Resource can legitimately be the connector's own host (e.g. a gateway fronting a
    // service co-located with it). Traffic for such a Resource takes the kernel's "local"
    // route (`ip route get <addr>` shows `dev lo`) rather than FORWARD, and by default Linux
    // treats a locally-addressed packet arriving on a non-loopback interface as martian and
    // drops it — so both the request and, separately, ICMP/TCP replies routed back out via
    // tun0 need accept_local/route_localnet, not just rp_filter=0.
    let _ = std::process::Command::new("sysctl").args(["-w", "net.ipv4.conf.all.accept_local=1"]).status();
    let _ = std::process::Command::new("sysctl").args(["-w", "net.ipv4.conf.tun0.accept_local=1"]).status();
    let _ = std::process::Command::new("sysctl").args(["-w", "net.ipv4.conf.all.route_localnet=1"]).status();
    let _ = std::process::Command::new("sysctl").args(["-w", "net.ipv4.conf.tun0.route_localnet=1"]).status();

    // Clear existing rules
    std::process::Command::new("iptables").args(["-F"]).status()?;
    std::process::Command::new("iptables").args(["-t", "nat", "-F"]).status()?;
    
    // Allow forwarding between TUN and physical interface (use actual interface name)
    std::process::Command::new("iptables").args(["-A", "FORWARD", "-i", "tun0", "-o", out, "-j", "ACCEPT"]).status()?;
    std::process::Command::new("iptables").args(["-A", "FORWARD", "-i", out, "-o", "tun0", "-m", "state", "--state", "ESTABLISHED,RELATED", "-j", "ACCEPT"]).status()?;
    
    // CRITICAL: NAT packets from TUN to use connector's IP as source
    // This ensures responses have the connector's IP, not the client's private IP
    let nat_result = std::process::Command::new("iptables")
        .args(["-t", "nat", "-A", "POSTROUTING", "-o", out, "-j", "MASQUERADE"])
        .status();
    
    match nat_result {
        Ok(status) => {
            if status.success() {
                println!("[TUN] NAT MASQUERADE rule added successfully");
            } else {
                println!("[TUN] Failed to add NAT MASQUERADE rule, exit code: {:?}", status.code());
            }
        }
        Err(e) => {
            println!("[TUN] Error adding NAT MASQUERADE rule: {}", e);
        }
    }

    // Route client IP space back to TUN (no gateway for point-to-point)
    // Old SecT used `via my_ip`, but for TUN it's cleaner without gateway
    let _ = std::process::Command::new("ip").args(["route", "replace", "100.64.0.0/10", "dev", "tun0"]).status();
    
    // Debug: Show current iptables rules
    println!("[TUN] Current NAT rules:");
    let _ = std::process::Command::new("iptables").args(["-t", "nat", "-L", "-n", "-v"]).status();
    
    Ok(())
}
