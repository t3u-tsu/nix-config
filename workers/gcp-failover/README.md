# GCP Auto-Failover Worker (`workers/gcp-failover/`)

Zero-dependency Cloudflare Worker (`torii-chan-failover`) backed by a SQLite Durable Object (`FailoverState`). It monitors heartbeats and optional system metrics from the primary SBC gateway (`torii-chan`), acts as the single DDNS updater with automatic retry on failure, manages GCE failover/failback (STONITH), exposes a public health endpoint for UptimeFlare, and provides a Discord Interactions slash-command bot and event notifier.

## Routing and Endpoints

The Worker is bound to `099102.xyz` (canonical `/torii-chan/*` prefix) and temporarily also `hb.099102.xyz` for zero-downtime SBC migration. Incoming paths strip an optional leading `/torii-chan` prefix; `/` returns `404`.

| Route | Auth | Purpose |
| :--- | :--- | :--- |
| `GET /torii-chan/health` | None | UptimeFlare probe. Returns `200` when `mode === "NORMAL"` and the last heartbeat is within `FAILOVER_AFTER_SEC`, else `503`. Emits `{ ok, mode, paused, pingAgeSec }` only (no IPs or secrets). |
| `POST /torii-chan/ping` | `HEARTBEAT_TOKEN` | Atomically records heartbeat timestamp, `CF-Connecting-IP`, and optional JSON metrics (max 8 KiB) in `FailoverState`. Syncs `SBC_DNS_HOST` and (in `NORMAL` mode) `PROD_DOMAINS`; leaves sync checkpoints unchanged on Cloudflare API error so the next 2-minute ping retries automatically. |
| `GET /torii-chan/status` | `ADMIN_TOKEN` (fallback: `HEARTBEAT_TOKEN`) | Returns Durable Object state (`mode`, `paused`, `sbcSyncedIp`, `prodSyncedIp`, `metrics`, `events`, heartbeat metadata) and live GCE instance status/IP. |
| `POST /torii-chan/mode` | `ADMIN_TOKEN` (fallback: `HEARTBEAT_TOKEN`) | Updates `mode` (`"NORMAL"` / `"FAILOVER"`) and/or `paused` (`boolean`) for CLI sync and maintenance. |
| `POST /torii-chan/trigger` | `ADMIN_TOKEN` (fallback: `HEARTBEAT_TOKEN`) | Runs failover/failback evaluation immediately (supports `?dry_run=1`). |
| `POST /torii-chan/discord` | Discord Ed25519 signature | Handles Discord Interactions (`PING`, `/torii` slash subcommands, and confirmation button components) restricted to `DISCORD_ALLOWED_USER_IDS`. |
| `POST /torii-chan/discord/sync` | `ADMIN_TOKEN` (fallback: `HEARTBEAT_TOKEN`) | Registers or updates the `/torii` slash command via the Discord API using `DISCORD_BOT_TOKEN`. Accepts `{ applicationId, guildId? }`. |

A cron trigger (`* * * * *`) runs failover evaluation automatically, respecting `AUTO_ENABLED` and `paused` (auto-clearing `paused` after `MAX_PAUSE_SEC` seconds).

## Source Layout

- `src/index.js`: Worker entrypoint (`fetch` router, `scheduled` cron handler), HTTP route handlers, and `FailoverState` re-export.
- `src/state.js`: `FailoverState` Durable Object, `DEFAULT_STATE`, stub helper, and ping metrics sanitization.
- `src/failover.js`: Failover/failback state machine (`performFailover`, `performFailback`, `evaluateFailover`).
- `src/clients/gcp.js`: GCE OAuth JWT token exchange and instance control/polling.
- `src/clients/cloudflare.js`: Cloudflare DNS API client and A-record updater.
- `src/discord/index.js`: Ed25519 signature verification, `/torii` interaction router, and slash-command sync endpoint.
- `src/discord/commands.js`: `/torii` command schema, confirmation prompts, and button component handlers.
- `src/discord/embeds.js`: Discord embed builders and channel notification helper.
- `src/lib/auth.js`: Constant-time Bearer token check and JSON response helper.
- `src/lib/format.js`: IPv4 validation, duration/metric formatters, and `sleep`.

## Discord Bot (`/torii`)

Supported subcommands:

- `/torii help`: Displays an ephemeral usage summary for all `/torii` subcommands.
- `/torii status`: Failover mode, auto-failover state, GCE status/IP, last ping age, synced SBC IP, and latest metrics summary.
- `/torii sys`: Fetches live system metrics from `${AGENT_URL}/sys` (`Authorization: Bearer ${AGENT_TOKEN}`, 2.5s timeout) when configured, falling back to the latest heartbeat metrics snapshot stored in `FailoverState`.
- `/torii log`: Displays an ephemeral list of the 20 most recent failover, failback, DDNS, mode/pause, and error events stored in `FailoverState`.
- `/torii pause` / `/torii resume`: Pauses or resumes automatic failover/failback (requires ephemeral button confirmation).
- `/torii failover [dry_run]`: Runs `evaluateFailover` (`dry_run` defaults to `true` and runs immediately; pass `false` to require button confirmation before modifying GCE or DNS).

Event notifications (failover, failback, DDNS sync failure, and uncaught cron errors) are posted as embeds to `DISCORD_NOTIFY_CHANNEL_ID` when `DISCORD_BOT_TOKEN` is configured.

Register the `/torii` slash command either via `POST /torii-chan/discord/sync` (JSON `{ "applicationId": "...", "guildId": "..." }`, omitting `guildId` for global registration) or via the local script:

```sh
DISCORD_APPLICATION_ID=... DISCORD_BOT_TOKEN=... DISCORD_GUILD_ID=... \
  ./register-commands.ysh
```

Set the Discord Application's **Interactions Endpoint URL** to `https://099102.xyz/torii-chan/discord`.

## Secrets and State

State is stored in the SQLite-backed Durable Object binding `FAILOVER_DO` (`class_name = "FailoverState"`, `new_sqlite_classes` migration `v1`, Cloudflare Free Plan compatible). Non-sensitive defaults live in [wrangler.toml](wrangler.toml) (`[vars]`).

| Secret | Required | Description |
| :--- | :--- | :--- |
| `GCP_PROJECT_ID` | Yes | Google Cloud project ID hosting `torii-chan-gcp` |
| `GCP_SA_KEY` | Yes | JSON key for `torii-chan-watcher` (created out-of-band via `gcloud`) |
| `CF_API_TOKEN` | Yes | Cloudflare API token with `Zone:Read` and `DNS:Edit` on `t3u.uk` |
| `HEARTBEAT_TOKEN` | Yes | Bearer token for `POST /torii-chan/ping` (and management fallback when `ADMIN_TOKEN` is unset) |
| `ADMIN_TOKEN` | No | Dedicated Bearer token for `/status`, `/mode`, `/trigger`, `/discord/sync` |
| `DISCORD_PUBLIC_KEY` | No | Hex-encoded Ed25519 public key for verifying `POST /torii-chan/discord` |
| `DISCORD_BOT_TOKEN` | No | Discord Bot token for event notifications to `DISCORD_NOTIFY_CHANNEL_ID` and `POST /torii-chan/discord/sync` |
| `DISCORD_NOTIFY_CHANNEL_ID` | No | Target Discord channel ID for failover/failback/error notifications |
| `DISCORD_ALLOWED_USER_IDS` | No | Comma-separated Discord user IDs authorized to invoke `/torii` |
| `AGENT_URL` | No | Optional base URL of the SBC metrics agent (e.g., via Cloudflare Tunnel) for live `/torii sys` |
| `AGENT_TOKEN` | No | Bearer token sent to `${AGENT_URL}/sys` |

## Deployment

```sh
wrangler secret put GCP_PROJECT_ID
wrangler secret put GCP_SA_KEY
wrangler secret put CF_API_TOKEN
wrangler secret put HEARTBEAT_TOKEN
# Optional secrets:
# wrangler secret put ADMIN_TOKEN
# wrangler secret put DISCORD_PUBLIC_KEY
# wrangler secret put DISCORD_BOT_TOKEN
# wrangler secret put DISCORD_NOTIFY_CHANNEL_ID
# wrangler secret put DISCORD_ALLOWED_USER_IDS
# wrangler secret put AGENT_URL
# wrangler secret put AGENT_TOKEN

wrangler deploy
```

## References

- GCP failover runbook: [docs/operations/gcp-failover.md](../../docs/operations/gcp-failover.md)
- GCP infrastructure: [terraform/README.md](../../terraform/README.md)
