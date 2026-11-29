# Host: torii-chan (Nebula Gateway / Lighthouse & Relay)

Edge gateway deployed at Site T on an Orange Pi Zero 3 SBC (`192.168.0.128`).

## Hardware Specifications

| Component | Specification | Details |
| :--- | :--- | :--- |
| **SoC** | Allwinner H618 | Quad-core ARM Cortex-A53 up to 1.5 GHz |
| **RAM** | 1 GB LPDDR4 | Shared memory |
| **Storage (Production)** | 2.5" SATA HDD via USB bridge | Root filesystem (`/dev/disk/by-label/NIXOS_HDD`) |
| **Storage (Bootloader)** | MicroSD Card | U-Boot SPL and boot partition |
| **Network** | Gigabit Ethernet (1000BASE-T) | Static local IP: `192.168.0.128` |

## Roles & Network Architecture

- Serves as the central discovery lighthouse and mesh traffic relay for Nebula (`10.0.0.1:4242`).
- Sends periodic liveness heartbeats to the Cloudflare failover Worker, which updates `torii-chan.t3u.uk`, `mc.t3u.uk`, `*.mc.t3u.uk`, and `torii-chan-sbc.t3u.uk` from the ping source IP.
- Forwards public `tcp/25565` traffic (DNAT) to `shosoin-tan` (`10.0.0.4:25565`) across the Nebula overlay.
- Restricts SSH access (port 22) to `nebula0` while publicly exposing UDP `4242` (Nebula) and TCP `25565` (Minecraft).

## Configuration Summary

| Property | Value |
| :--- | :--- |
| **Profile** | `gateway` |
| **Bootloader** | U-Boot SPL on MicroSD, root on USB SATA HDD or MicroSD |
| **Nebula Mesh** | `10.0.0.1` (lighthouse & relay, groups: `mgmt`) |
| **Key Services** | Nebula lighthouse & relay, SBC liveness heartbeat (Worker-driven DDNS), `tcp/25565` DNAT forwarding to `shosoin-tan` |

## Host Services & Modules

| File | Description | Options / Notes |
| :--- | :--- | :--- |
| [default.nix](default.nix) | Shared gateway host definition (host key, emergency SSH); platform wiring comes from the modules selected in [flake/hosts.nix](../../flake/hosts.nix). | Shared by all `torii-chan` variants |
| [sbc.nix](sbc.nix) | Hardware platform layer for Orange Pi Zero 3 (U-Boot, static LAN IP, liveness heartbeat). | `torii-chan-hdd`, `torii-chan-sd` |
| [gcp.nix](gcp.nix) | GCP Compute Engine platform layer (`e2-micro`, UEFI, 2 GiB swapfile, Secret Manager host-key bootstrap, isolated `age.rekey` key). | `torii-chan-gcp` |
| [fs-hdd.nix](fs-hdd.nix) | Filesystem declarations for USB SATA HDD root deployment. | `torii-chan-hdd` |
| [fs-sd.nix](fs-sd.nix) | Filesystem declarations for MicroSD root deployment. | `torii-chan-sd` |
| [sd-installer.nix](sd-installer.nix) | Minimal bootstrap installer definition for Orange Pi Zero 3. | `torii-chan-sd-installer` |
| [installer-common.nix](installer-common.nix) | Common SSH keys and networking setup for bootstrap installers. | Used by `sd-installer.nix` |
| [build-sd-image.ysh](build-sd-image.ysh) | Builds `torii-chan-sd-installer` with a generated temporary password (`TORII_INSTALLER_TEMP_PASSWORD_HASH`). | Outputs `result-sd-image` and `result-sd-temp-password.txt` |

## Flake Targets

| Target | Architecture | Target Medium / Purpose |
| :--- | :--- | :--- |
| `torii-chan-hdd` | `aarch64-linux` | Production SBC deployment (Root on USB SATA HDD) |
| `torii-chan-sd` | `aarch64-linux` | Production SBC deployment (Root on MicroSD) |
| `torii-chan-sd-installer` | `aarch64-linux` | Minimal SD installer image (nixosConfiguration) |
| `torii-chan-gcp` | `x86_64-linux` | On-demand GCP failover VM image (`asia-northeast2-a`, `e2-micro`) |

## Quick Operations

```bash
# Rebuild SBC remotely (disabling sandbox on 1GB RAM)
nixos-rebuild switch \
  --flake .#torii-chan-hdd \
  --target-host t3u@10.0.0.1 \
  --sudo --ask-sudo-password \
  --option sandbox false \
  --option filter-syscalls false

# Build and deploy an updated GCP failover image
just gcp deploy-image
just gcp status
```

## References

- Hardware architecture, U-Boot, and storage: [docs/hardware/orange-pi-zero3.md](../../docs/hardware/orange-pi-zero3.md)
- GCP failover runbook: [docs/operations/gcp-failover.md](../../docs/operations/gcp-failover.md)
- OpenTofu infrastructure: [terraform/README.md](../../terraform/README.md)
- Network topology: [docs/architecture/network-topology.md](../../docs/architecture/network-topology.md)
- Host addition runbook: [docs/operations/adding-a-host.md](../../docs/operations/adding-a-host.md)
