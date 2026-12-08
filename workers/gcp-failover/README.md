# GCP Auto-Failover Worker (`workers/gcp-failover/`)

Zero-runtime-dependency Cloudflare Worker (`torii-chan-failover`) backed by a SQLite Durable Object (`FailoverState`). It monitors heartbeats and optional system metrics from the primary SBC gateway (`torii-chan`), acts as the single DDNS updater with automatic retry on failure, manages GCE failover/failback, exposes a public health endpoint for UptimeFlare, and provides a Discord Interactions slash-command bot and event notifier.

Build and deploy tooling is managed with pnpm. `vite`, `@cloudflare/vite-plugin`, `cf` CLI, and `typescript` are devDependencies ([package.json](package.json)); worker configuration lives in [cloudflare.config.ts](cloudflare.config.ts) (entrypoint, routes, cron trigger, env bindings), [vite.config.ts](vite.config.ts) (`@cloudflare/vite-plugin`), and [tsconfig.json](tsconfig.json).

## Routing and Endpoints

The Worker is bound to `099102.xyz` (canonical `/torii-chan/*` prefix). Incoming paths strip an optional leading `/torii-chan` prefix; `/` returns `404`.

| Route | Auth | Purpose |
| :--- | :--- | :--- |
| `GET /torii-chan/health` | None | UptimeFlare probe (`200` in healthy `NORMAL` mode, else `503`); returns status metadata only (no IPs or secrets). |
| `POST /torii-chan/ping` | `HEARTBEAT_TOKEN` | Records SBC heartbeat, caller IP, and optional metrics (min 5s interval), and syncs DNS records with automatic retry on error. |
| `POST /torii-chan/metrics` | `METRICS_TOKEN` (fallback: `HEARTBEAT_TOKEN` while unset) | Stores sanitized GCP JSON metrics (max 8 KiB) without altering heartbeat or failover state. |
| `GET /torii-chan/status` | `ADMIN_TOKEN` | Returns `FailoverState` snapshot (mode, sync IPs, metrics, events) and live GCE instance status/IP. |
| `POST /torii-chan/mode` | `ADMIN_TOKEN` | Updates `mode`, `autoFailover`, `autoResumeSec`, and `gceIp` for CLI sync and maintenance. |
| `POST /torii-chan/trigger` | `ADMIN_TOKEN` | Runs failover/failback evaluation immediately (supports `?dry_run=1`). |
| `POST /torii-chan/discord` | Discord Ed25519 signature | Handles Discord Interactions (`PING`, `/torii` subcommands, confirmation buttons) for `DISCORD_ALLOWED_USER_IDS`. |
| `POST /torii-chan/discord/sync` | `ADMIN_TOKEN` | Registers or updates the `/torii` slash command via the Discord API (`{ applicationId, guildId? }`). |

A cron trigger (`* * * * *`) runs failover evaluation automatically when `autoFailover` is `true` in `FailoverState` (or after an optional `autoResumeAtMs` TTL expires).

## Source Layout

- `src/index.ts`, `src/config.ts`, `src/types.ts`: Worker entrypoint (`fetch` router, `scheduled` cron), threshold defaults, and shared domain/env types.
- `src/state.ts`, `src/failover.ts`: `FailoverState` Durable Object and failover/failback state machine.
- `src/clients/`: GCE OAuth/instance control (`gcp.ts`) and Cloudflare DNS updater (`cloudflare.ts`).
- `src/discord/`, `src/lib/`: Discord Interactions bot/embeds and shared auth/formatting helpers.

## Discord Bot (`/torii`)

Supported subcommands:

- `/torii help`: Displays an ephemeral usage summary for all `/torii` subcommands.
- `/torii status`: Active host, auto-failover state, last ping age, SBC status/IP, and live GCE status/IP.
- `/torii sys [host]`: Shows system metrics and service status for `sbc` or `gcp` (defaults to the currently active host). For `sbc`, fetches live metrics from `${AGENT_URL}/sys` (`Authorization: Bearer ${AGENT_TOKEN}`, 2.5s timeout) when configured, falling back to `sbcMetrics`; for `gcp`, reads `gcpMetrics` from `FailoverState`.
- `/torii log`: Displays an ephemeral list of the 20 most recent failover, failback, DDNS, mode/auto, and error events stored in `FailoverState`.
- `/torii auto <enabled>`: Enables or disables automatic failover and failback (requires ephemeral button confirmation).
- `/torii failover [dry_run]`: Runs `evaluateFailover` (`dry_run` defaults to `true` and runs immediately; pass `false` to require button confirmation before modifying GCE or DNS).

Event notifications (failover, failback, DDNS sync failure, and uncaught cron errors) are posted as embeds to `DISCORD_NOTIFY_CHANNEL_ID` when `DISCORD_BOT_TOKEN` is configured.

Register or update the `/torii` slash command via `POST /torii-chan/discord/sync` (`Authorization: Bearer ${ADMIN_TOKEN}`):

```sh
curl -fsS -X POST https://099102.xyz/torii-chan/discord/sync \
  -H "Authorization: Bearer ${ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"applicationId":"<APP_ID>","guildId":"<GUILD_ID>"}'
```

Omit `guildId` for global registration. Set the Discord Application's **Interactions Endpoint URL** to `https://099102.xyz/torii-chan/discord`.

## Secrets and State

State is stored in the SQLite-backed Durable Object binding `FAILOVER_DO`, exported via `exports.durableObject({ storage: "sqlite" })` in [cloudflare.config.ts](cloudflare.config.ts) (Cloudflare Free Plan compatible). Non-sensitive defaults live in the `env` bindings of [cloudflare.config.ts](cloudflare.config.ts).

| Secret | Required | Description |
| :--- | :--- | :--- |
| `GCP_PROJECT_ID` | Yes | Google Cloud project ID hosting `torii-chan-gcp` |
| `GCP_SA_KEY` | Yes | JSON key for `torii-chan-watcher` (created out-of-band via `gcloud`) |
| `CF_API_TOKEN` | Yes | Cloudflare API token with `Zone:Read` and `DNS:Edit` on `t3u.uk` |
| `HEARTBEAT_TOKEN` | Yes | Bearer token for `POST /torii-chan/ping` (also used as fallback for `POST /torii-chan/metrics` only while `METRICS_TOKEN` is unset) |
| `METRICS_TOKEN` | No (recommended) | Dedicated Bearer token for `POST /torii-chan/metrics`; strictly enforced once set |
| `ADMIN_TOKEN` | Yes | Bearer token for management routes (`/status`, `/mode`, `/trigger`, `/discord/sync`) |
| `DISCORD_PUBLIC_KEY` | No | Hex-encoded Ed25519 public key for verifying `POST /torii-chan/discord` |
| `DISCORD_BOT_TOKEN` | No | Discord Bot token for event notifications to `DISCORD_NOTIFY_CHANNEL_ID` and `POST /torii-chan/discord/sync` |
| `DISCORD_NOTIFY_CHANNEL_ID` | No | Target Discord channel ID for failover/failback/error notifications |
| `DISCORD_ALLOWED_USER_IDS` | No | Comma-separated Discord user IDs authorized to invoke `/torii` |
| `AGENT_URL` | No | Optional base URL of the SBC metrics agent (e.g., via Cloudflare Tunnel) for live `/torii sys` |
| `AGENT_TOKEN` | No | Bearer token sent to `${AGENT_URL}/sys` |

## Deployment

```sh
pnpm install

# Register the required (and any optional) secrets listed above:
pnpm exec cf workers secrets update GCP_PROJECT_ID
pnpm exec cf workers secrets update CF_API_TOKEN

pnpm run deploy
```

- `pnpm run deploy:dry-run` validates the upload without deploying.
- `pnpm run build` builds the worker locally via the Vite pipeline.

## Testing and Typechecking

Run the strict TypeScript check and unit tests with Node's built-in test runner:

```sh
pnpm run types      # regenerate .cloudflare/types/index.d.ts from cloudflare.config.ts
pnpm run typecheck  # tsc --noEmit
pnpm test           # node --test test/failover.test.ts
```

## References

- GCP failover runbook: [docs/operations/gcp-failover.md](../../docs/operations/gcp-failover.md)
- GCP infrastructure: [terraform/README.md](../../terraform/README.md)
