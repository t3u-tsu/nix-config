set positional-arguments
set working-directory := '..'

[private]
default:
    @just --list update

# Update all or specified flake inputs.
flake *inputs:
    nix flake update "$@"

# Update nvfetcher managed package sources.
nvfetcher *pkgs:
    nvfetcher -c nvfetcher.toml -o _sources "$@"

# Update Cloudflare Worker pnpm dependencies and run typecheck and unit tests.
worker:
    pnpm --dir workers/gcp-failover update --ignore-scripts
    pnpm --dir workers/gcp-failover run types
    pnpm --dir workers/gcp-failover run typecheck
    pnpm --dir workers/gcp-failover test

# Backward-compatibility alias for nvfetcher.
[private]
sources *pkgs:
    @just update nvfetcher "$@"
