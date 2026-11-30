# Host: x1c7 (ThinkPad X1 Carbon Gen 7)

Lenovo ThinkPad X1 Carbon Gen 7 (20QES11500) running NixOS with Niri (Wayland), tuned for low latency, quiet thermals, and battery efficiency.

## Hardware Specifications

| Component | Specification | Details |
| :--- | :--- | :--- |
| **CPU** | Intel Core i7-8565U | Whiskey Lake-U, 4C/8T, 1.80 GHz - 4.60 GHz |
| **iGPU** | Intel UHD Graphics 620 | Primary display renderer |
| **RAM** | 16 GB LPDDR3-2133 | Soldered dual-channel |
| **Storage** | 256 GB NVMe SSD (`MZVLB256HBHQ`) | Samsung PM981 |
| **Display** | 14" FHD (1920x1080) IPS | BOE NE140FHM-N61 (`eDP-1`) |
| **Network** | Intel Wireless-AC 9560 | CNVi 802.11ac (`iwlwifi`), Bluetooth 5.0 |
| **Audio** | Intel HDA with SOF DSP | Sound Open Firmware |
| **Biometrics** | Synaptics Prometheus Fingerprint | USB ID `06cb:00bd` (`fprintd`) |

## Configuration Summary

| Property | Value |
| :--- | :--- |
| **Profile** | `desktop` |
| **Kernel** | `pkgs.linuxPackages_xanmod` (low latency, high interactive responsiveness) |
| **Nebula Mesh** | `10.0.0.101` (groups: `mgmt`, `app`) |
| **Compositor & Shell** | Niri Wayland compositor, Noctalia desktop shell & greeter |
| **Power Profile** | ACPI DYTC platform profile: `balanced` on AC, `low-power` on battery |
| **Pointing** | Niri/libinput: Elan TrackPoint (flat accel, middle-button scroll) and touchpad `dwtp` |
| **Printing & Scanning** | Brother DCP-750CN multifunction printer (LAN) via `my.services.printing.*` (`cups-brother-dcp750cn` CUPS driver) and `my.services.scanning.*` (`brscan2` SANE backend) |

## Host Services & Modules

| File | Description | Options / Notes |
| :--- | :--- | :--- |
| [services/default.nix](services/default.nix) | Host service aggregator importing audio routing, Nebula mesh, and power management modules. | Imported in [default.nix](default.nix) |
| [services/audio.nix](services/audio.nix) | PipeWire and ALSA UCM configuration ensuring internal speaker availability alongside external HDMI outputs. | Configures WirePlumber policy and UCM profile |
| [services/nebula.nix](services/nebula.nix) | Nebula encrypted overlay mesh node definition. | Node IP `10.0.0.101`, groups: `mgmt`, `app` |
| [services/power.nix](services/power.nix) | TLP power profiles, charge thresholds, thermald/throttled limits, and D-Bus power-profiles-daemon shim. | Integrates with Noctalia power widget |

## Key Optimizations

- Manages power and thermals via TLP battery thresholds (75/80%), ACPI DYTC platform profiles (`balanced` on AC, `low-power` on battery), `throttled` PL1/PL2 envelope limits, and a Noctalia power-profile D-Bus widget.
- Leaves fan control to the EC through `platform_profile`; `thinkfan` is omitted because manual `pwm1` control conflicts with the EC fan curve under PL2 bursts.
- Tunes the Elan TrackPoint (`ETPS/2 Elantech TrackPoint`) in Niri instead of `hardware.trackpoint`, which targets IBM/Synaptics serio attributes and X11 wheel emulation: flat acceleration, middle-button (274) scrolling, and touchpad `dwtp`.
- Combines zram (100% RAM) with a 16 GiB swapfile and sets `vm.watermark_scale_factor = 125` to prevent OOM kills during parallel Nix builds.
- Patches ALSA UCM and PipeWire in [services/audio.nix](services/audio.nix) to keep internal speakers active when external HDMI displays connect.
- Integrates `fprintd` fingerprint authentication across PAM services alongside the Noctalia greeter on `eDP-1`, with TLP `USB_DENYLIST` disabling autosuspend for `06cb:00bd`.

## Quick Operations

```bash
# Local system rebuild
sudo nixos-rebuild switch --flake .#x1c7

# Temporarily charge battery to 100%
sudo tlp fullcharge

# Enroll fingerprint
fprintd-enroll
```

## References

- ThinkPad X1C7 hardware guide: [docs/hardware/thinkpad-x1c7.md](../../docs/hardware/thinkpad-x1c7.md)
- Network topology: [docs/architecture/network-topology.md](../../docs/architecture/network-topology.md)
- Host addition runbook: [docs/operations/adding-a-host.md](../../docs/operations/adding-a-host.md)
