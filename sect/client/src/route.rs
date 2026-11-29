// Add/delete routes for a resource via the TUN interface
use std::process::Command;

/// Adds a route to the specified network via the TUN interface.
pub fn add_resource_route(if_name: &str, address: &str, my_ip: &str) {
    let (addr, subnet) = match address.find('/') {
        Some(idx) => (&address[..idx], &address[idx+1..]),
        None => (address, "32"),
    };
    // ip route add <addr>/<subnet> via <my_ip> dev <if_name> (follow old SecT order)
    let status = Command::new("ip")
        .args(["route", "add", &format!("{}/{}", addr, subnet), "via", my_ip, "dev", if_name])
        .status();
    if let Err(e) = status {
        eprintln!("[ROUTE] Failed to add route: {}", e);
    }
}

/// Deletes a route to the specified network via the TUN interface.
pub fn del_resource_route(if_name: &str, address: &str, my_ip: &str) {
    let (addr, subnet) = match address.find('/') {
        Some(idx) => (&address[..idx], &address[idx+1..]),
        None => (address, "32"),
    };
    // ip route del <addr>/<subnet> via <my_ip> dev <if_name> (follow old SecT order)
    let status = Command::new("ip")
        .args(["route", "del", &format!("{}/{}", addr, subnet), "via", my_ip, "dev", if_name])
        .status();
    if let Err(e) = status {
        eprintln!("[ROUTE] Failed to delete route: {}", e);
    }
}
