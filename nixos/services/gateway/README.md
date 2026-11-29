# Gateway Services (`nixos/services/gateway/`)

Network routing and gateway services for the `torii-chan` role.

## Modules

| File | Description | Options |
| :--- | :--- | :--- |
| [default.nix](default.nix) | Service aggregator importing gateway firewall, hardening, Nebula, SSH, and heartbeat modules. | `my.services.gateway.enable` |
| [firewall.nix](firewall.nix) | WAN firewall restricting exposed traffic to TCP 25565 (Minecraft DNAT) with iptables/nftables NAT MASQUERADE rules. | Enabled via `my.services.gateway.enable` |
| [hardening.nix](hardening.nix) | Linux kernel sysctl hardening (`kptr_restrict`, `dmesg_restrict`, BPF JIT, `rp_filter`, ICMP redirects). | Enabled via `my.services.gateway.enable` |
| [nebula.nix](nebula.nix) | Nebula Lighthouse & Relay configuration (`10.0.0.1:4242`) with inbound rules for management and application traffic. | Enabled via `my.services.gateway.enable` |
| [ssh.nix](ssh.nix) | Key-only OpenSSH daemon; [firewall.nix](firewall.nix) blocks WAN input, and `nebula0` is trusted, so operator access is mesh-only. | Enabled via `my.services.gateway.enable` |
| [heartbeat.nix](heartbeat.nix) | Periodic SBC liveness heartbeat timer posting to the Cloudflare failover Worker (which also updates DDNS records from the ping source IP). | `my.services.gateway.heartbeat.enable` (SBC only) |

## Network Forwarding & Port Map

| Port / Protocol | Inbound Interface | Destination | Description |
| :--- | :--- | :--- | :--- |
| **UDP 4242** | WAN (`end0`) | Localhost (`torii-chan`) | Nebula Lighthouse discovery and relay traffic |
| **TCP 25565** | WAN (`end0`) | `10.0.0.4:25565` (`shosoin-tan`) | Public Minecraft DNAT forwarding |
| **TCP 22** | Mesh (`nebula0`) | Localhost (`torii-chan`) | Administrative SSH access (blocked on WAN) |

Default WAN interface is `end0` (Orange Pi Zero 3); `torii-chan-gcp` overrides `my.services.gateway.wanInterface = "eth0"`.

## References

- Hardware guide (Orange Pi Zero 3): [docs/hardware/orange-pi-zero3.md](../../../docs/hardware/orange-pi-zero3.md)
- Network topology: [docs/architecture/network-topology.md](../../../docs/architecture/network-topology.md)
- Host configuration: [hosts/torii-chan/](../../../hosts/torii-chan/README.md)
