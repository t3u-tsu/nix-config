# nix-config

[![Nix Flake Check](https://github.com/t3u-tsu/nix-config/actions/workflows/nix-check.yml/badge.svg)](https://github.com/t3u-tsu/nix-config/actions/workflows/nix-check.yml)
[![Scheduled Auto Update](https://github.com/t3u-tsu/nix-config/actions/workflows/auto-update.yml/badge.svg)](https://github.com/t3u-tsu/nix-config/actions/workflows/auto-update.yml)
![NixOS](https://img.shields.io/badge/NixOS-26.11-blue.svg?logo=NixOS&logoColor=white)
![Nix Flakes](https://img.shields.io/badge/Nix%20Flakes-Enabled-blueviolet.svg?logo=NixOS&logoColor=white)
[![License](https://img.shields.io/github/license/t3u-tsu/nix-config)](https://github.com/t3u-tsu/nix-config/blob/main/LICENSE)

[日本語](README.ja.md)

Declarative NixOS configuration managing desktops, servers, and network gateways with Nix Flakes.

## Tech Stack

| Component | Technology |
| :--- | :--- |
| OS | NixOS 26.11 |
| WM / Compositor | niri (Wayland) |
| Desktop Shell / Bar | Noctalia |
| Shell | zsh + pure + Atuin |
| Terminal | Ghostty |
| Editor | Neovim |
| Browser | Zen Browser |
| Color Theme | Vesper |
| Secrets Management | agenix-rekey + agenix + age |
| Keyring | oo7 + systemd-creds |
| Mesh VPN | Nebula |
| Out-of-band SSH / Failover | Cloudflare Tunnel + Cloudflare Workers + GCP (Compute Engine) |
| Backup | Restic + ZFS Mirror |
| Operational Scripts | YSH (Oils) + just |
| IaC | OpenTofu |

## Directory Structure

- [flake.nix](flake.nix): flake-parts entrypoint
- [flake/](flake/): flake-parts modules
- [pkgs/](pkgs/): Custom Nix packages
- [lib/](lib/): Shared Nix library and fleet metadata
- [nixos/](nixos/): Shared system-level NixOS modules
- [home/](home/): Home Manager user-level configurations
- [hosts/](hosts/): Host definitions and hardware configurations
- [secrets/](secrets/): Encrypted secrets managed via agenix-rekey
- [scripts/](scripts/): Fleet management and maintenance scripts
- [just/](just/): Modular `just` recipes
- [terraform/](terraform/): Cloud failover infrastructure definitions (OpenTofu)
- [workers/](workers/): Cloudflare Worker for failover and DDNS
- [docs/](docs/): Design notes, operational runbooks, hardware notes, and emergency recovery

See [docs/architecture/design-notes.md](docs/architecture/design-notes.md) for architectural design notes and module conventions.

Sensitive data is isolated in a private repository ([nix-config-private](https://github.com/t3u-tsu/nix-config-private)) and imported as a flake input. For initial machine setup and authentication bootstrap, refer to [docs/operations/adding-a-host.md](docs/operations/adding-a-host.md).

## Quick Start

Available host configurations (defined in [lib/fleet.nix](lib/fleet.nix)):

| Configuration | Role / Target Environment |
| :--- | :--- |
| `x1c7` | Primary laptop (ThinkPad X1 Carbon Gen 7) |
| `BrokenPC` | Portable gaming laptop (HP Victus 16-e1065AX) |
| `shosoin-tan`, `kagutsuchi-sama`, `komainu-kun` | Tower server cluster |
| `torii-chan-sbc-sd` / `torii-chan-sbc-hdd` | Edge VPN gateway on Orange Pi Zero 3 SBC (SD / HDD boot) |
| `torii-chan-sbc-sd-installer` | SD card installer image ([hosts/torii-chan-sbc/build-sd-image.ysh](hosts/torii-chan-sbc/build-sd-image.ysh)) |
| `torii-chan-gcp` | On-demand GCP Osaka failover VM |

Separately from the host configurations, the standalone x86_64-linux rescue/provisioning ISO is defined in [nixos/images/rescue-iso.nix](nixos/images/rescue-iso.nix) and built with `just hardware build-rescue-iso` or `nix build .#rescue-iso`.

Apply configuration locally:
```bash
sudo nixos-rebuild switch --flake .#BrokenPC
```

Inside `nix develop`, the [justfile](justfile) wraps these operations: `just diff` previews changes, `just switch` / `just build` / `just system boot` drive `nh os`, and `just secret <recipe>` manages encrypted secrets.

Deploy to a remote machine over Nebula:
```bash
just deploy switch shosoin-tan
```

Deploy to SBC (`torii-chan-sbc`):
```bash
just deploy switch torii-chan-sbc-hdd
```

`just deploy <action> <host>` wraps `nixos-rebuild` with `--target-host`, `--sudo`, and `--ask-sudo-password` for an explicit allowlist of remote hosts; `just deploy list` prints the allowed targets. To deploy a worktree's flake from the main checkout, pass `--flake .worktrees/<topic>/main`. Pass `--cf` to deploy over the Cloudflare Tunnel (`just deploy <action> <host> --cf`) when the Nebula path is unavailable.

## CI/CD & Automation

| Workflow | Trigger & Details |
| :--- | :--- |
| [Nix Flake Check](.github/workflows/nix-check.yml) | Evaluates all hosts, runs pre-commit linters (`nixfmt`, `statix`, `ysh-check`, `shellcheck`, `ja-punctuation`, `no-em-dash`, `docs-check`), YSH tests (`just qa ysh-test`), Worker type generation, typecheck, and tests (`pnpm run types`, `typecheck`, `test`), and `convco` commit checks |
| [Scheduled Auto Update](.github/workflows/auto-update.yml) | Runs weekly on Sunday at 12:00 JST: synchronizes upstream sources via nvfetcher, updates [flake.lock](flake.lock) and Worker dependencies, runs Worker type generation, typecheck, and tests, validates in CI, and opens or updates a pull request |

## References

- https://github.com/ryan4yin/nix-config
- https://github.com/natsukium/dotfiles
- https://github.com/asa1984/dotfiles
- https://github.com/ms0503/dotfiles
- https://github.com/mkt3/dotfiles
