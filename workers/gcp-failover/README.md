# GCP Auto-Failover Worker (`workers/gcp-failover/`)

Zero-dependency Cloudflare Worker (`torii-chan-failover`) that monitors heartbeats from the primary SBC gateway (`torii-chan`), acts as the single DDNS updater for the SBC and production domains (replacing `ddclient`), starts the standby GCE VM (`torii-chan-gcp`) and switches Cloudflare DNS on outage, and stops GCE before restoring DNS (STONITH) once the SBC remains healthy for the recovery window.

## Endpoints

All HTTP routes require `Authorization: Bearer <HEARTBEAT_TOKEN>` (verified via constant-time SHA-256 digest comparison).

| Route | Purpose |
| :--- | :--- |
| `POST /ping` | Records SBC heartbeat timestamp and `CF-Connecting-IP` in KV (`FAILOVER_STATE`). When the IPv4 address changes, updates `SBC_DNS_HOST` (`torii-chan-sbc.t3u.uk`) always and `PROD_DOMAINS` while `mode` is `"NORMAL"` (replacing `ddclient` without split-brain). Skips Cloudflare DNS API calls when the IP is unchanged. |
| `GET /status` | Returns current KV state (`mode`, `paused`, heartbeat metadata) alongside live GCE instance status and external IP |
| `POST /mode` | Updates KV `mode` (`"NORMAL"` / `"FAILOVER"`) and/or `paused` (`boolean`) for CLI sync and maintenance |
| `POST /trigger` | Runs failover/failback evaluation immediately (supports `?dry_run=1`) |

A cron trigger (`*/2 * * * *`) runs the same evaluation automatically, respecting `AUTO_ENABLED` (`"false"` runs in dry-run mode) and skipping actions with `reason: "paused"` while `paused` is `true`.

## Secrets and State

Non-sensitive defaults live in [wrangler.toml](wrangler.toml) (`[vars]`), including `SBC_DNS_HOST` (`torii-chan-sbc.t3u.uk`) and `PROD_DOMAINS`. Configure the KV namespace ID and Worker secrets before deploying:

| Binding / Secret | Description |
| :--- | :--- |
| `FAILOVER_STATE` (KV) | Single JSON key `"state"` tracking failover mode, `paused` flag, last ping, and SBC IP |
| `GCP_PROJECT_ID` | Google Cloud project ID hosting `torii-chan-gcp` |
| `GCP_SA_KEY` | JSON key for `torii-chan-watcher` (created out-of-band via `gcloud`) |
| `CF_API_TOKEN` | Cloudflare API token with `Zone:Read` and `DNS:Edit` on `t3u.uk` |
| `HEARTBEAT_TOKEN` | Shared Bearer token used by the SBC heartbeat timer and operators |

## Deployment

```sh
wrangler kv namespace create FAILOVER_STATE
# Update the KV namespace id in wrangler.toml

wrangler secret put GCP_PROJECT_ID
wrangler secret put GCP_SA_KEY
wrangler secret put CF_API_TOKEN
wrangler secret put HEARTBEAT_TOKEN

wrangler deploy
```

## References

- GCP failover runbook: [docs/operations/gcp-failover.md](../../docs/operations/gcp-failover.md)
- GCP infrastructure: [terraform/README.md](../../terraform/README.md)
