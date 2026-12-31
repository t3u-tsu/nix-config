set positional-arguments
set working-directory := '..'

[private]
default:
    @just --list gcp

# Show GCE failover instance status and current production DNS resolution.
status:
    @ysh scripts/gcp/failover.ysh status

# Start the GCE failover instance and switch production DNS to it.
up *args:
    @ysh scripts/gcp/failover.ysh up "$@"

# Stop the GCE failover instance and restore production DNS to the SBC.
down *args:
    @ysh scripts/gcp/failover.ysh down "$@"

# Build, upload, and apply a fresh NixOS GCE image via OpenTofu.
deploy-image *args:
    @ysh scripts/gcp/deploy-image.ysh "$@"

# Inspect or toggle the Cloudflare Worker auto-failover state (status | on | off).
auto *args:
    @ysh scripts/gcp/failover.ysh auto "$@"

# Rotate the GCP watcher service account key and update the Worker secret.
rotate-watcher-key *args:
    @ysh scripts/gcp/rotate-watcher-key.ysh "$@"
