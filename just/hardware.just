set positional-arguments
set working-directory := '..'

[private]
default:
    @just --list hardware

# Recover and rebind the AMD I2C touchpad controller (HP Victus 16).
restart-touchpad *args:
    @ysh scripts/hardware/restart-touchpad.ysh "$@"

# Build the x86_64-linux NixOS rescue and provisioning ISO image.
build-rescue-iso:
    nix build .#rescue-iso
    @set -eu; \
    iso=""; \
    count=0; \
    for f in ./result/iso/*.iso; do \
        if [ -f "$f" ]; then \
            iso="$f"; \
            count=$((count + 1)); \
        fi; \
    done; \
    if [ "$count" -ne 1 ]; then \
        echo "Error: expected exactly 1 ISO under ./result/iso/, found $count" >&2; \
        exit 1; \
    fi; \
    iso="$(realpath "$iso")"; \
    echo "Built ISO: $iso"; \
    echo "Write to USB (verify /dev/sdX first with lsblk): sudo dd if=$iso of=/dev/sdX bs=4M status=progress oflag=sync"; \
    echo "Connect via SSH: ssh root@nixos-rescue.local"
