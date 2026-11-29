// Rust port of Go's TunTap.go
// Handles TUN interface creation, setup, and deletion

use std::process::Command;
use std::io;
use tun_tap::{Iface, Mode};

/// Creates a TUN interface, sets its IP and subnet, and brings it up.
pub fn create_tun_interface_with_subnet(ip: &str, subnet: &str) -> io::Result<(Iface, String)> {
    let iface = Iface::new("secttun", Mode::Tun)?;
    let if_name = iface.name().to_string();
    println!("[TUN] Creating interface {} with IP {}/{}", if_name, ip, subnet);
    // Set IP and bring up
    let ip_addr = format!("{}/{}", ip, subnet);
    let cmds = vec![
        vec!["ip", "addr", "add", &ip_addr, "dev", &if_name],
        vec!["ip", "link", "set", "dev", &if_name, "up"],
    ];
    for cmd in cmds {
        let status = Command::new(cmd[0]).args(&cmd[1..]).status()?;
        if !status.success() {
            println!("[TUN] Failed: {:?}", cmd);
            return Err(io::Error::new(io::ErrorKind::Other, format!("Failed: {:?}", cmd)));
        }
    }
    Ok((iface, if_name))
}

/// Creates a TUN interface with a default /32 subnet.
pub fn create_tun_interface(ip: &str) -> io::Result<(Iface, String)> {
    create_tun_interface_with_subnet(ip, "32")
}

/// Deletes the TUN interface by name.
pub fn delete_tun_interface(if_name: &str) {
    println!("[TUN] Deleting interface {}", if_name);
    let _ = Command::new("ip").args(["link", "delete", if_name]).status();
}
