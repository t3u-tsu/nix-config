set positional-arguments
set working-directory := '..'

_with_gcloud := 'if command -v gcloud >/dev/null 2>&1; then exec "$@"; else exec nix shell nixpkgs#google-cloud-sdk --command "$@"; fi'

[private]
default:
    @just --list gcp

# Show GCE failover instance status and current production DNS resolution.
status:
    @sh -c '{{_with_gcloud}}' _ ysh scripts/gcp/failover.ysh status

# Start the GCE failover instance and switch production DNS to it.
up *args:
    @sh -c '{{_with_gcloud}}' _ ysh scripts/gcp/failover.ysh up "$@"

# Stop the GCE failover instance and restore production DNS to the SBC.
down *args:
    @sh -c '{{_with_gcloud}}' _ ysh scripts/gcp/failover.ysh down "$@"

# Build, upload, and apply a fresh NixOS GCE image via OpenTofu.
deploy-image *args:
    @sh -c '{{_with_gcloud}}' _ ysh scripts/gcp/deploy-image.ysh "$@"
