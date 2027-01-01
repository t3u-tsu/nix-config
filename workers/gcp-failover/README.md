# GCP Auto-Failover Worker (`workers/gcp-failover/`)

Zero-runtime-dependency Cloudflare Worker (`torii-chan-failover`) backed by a SQLite Durable Object (`FailoverState`). It is 100% event-driven (zero cron triggers): it maintains Hibernatable WebSocket connections from the primary SBC gateway (`torii-chan-sbc`) and standby GCP VM (`torii-chan-gcp`), acts as the single DDNS updater for `SBC_DNS_HOST`, `GCP_DNS_HOST`, and `PROD_DOMAINS` with automatic retry on failure, manages GCE failover/failback via a Durable Object Alarm watchdog, exposes a public health endpoint for UptimeFlare, and provides a Discord Interactions slash-command bot and event notifier.

Build and deploy tooling is managed with pnpm. `vite`, `@cloudflare/vite-plugin`, `cf` CLI, and `typescript` are devDependencies ([package.json](package.json)); worker configuration lives in [cloudflare.config.ts](cloudflare.config.ts) (entrypoint, routes, env bindings), [vite.config.ts](vite.config.ts) (`@cloudflare/vite-plugin`), and [tsconfig.json](tsconfig.json).

## Routing and Endpoints

The Worker is bound to `099102.xyz` (canonical `/torii-chan/*` prefix). Incoming paths strip an optional leading `/torii-chan` prefix; `/` returns `404`.

| Route | Auth | Purpose |
| :--- | :--- | :--- |
| `GET /torii-chan/health` | None | UptimeFlare probe (`200` when `status` is `"healthy"` or `"failover"` (`active_host !== null`), `503` for `"switching_to_gcp"`, `"switching_to_sbc"`, and `"down"`). Returns a nested, discriminated JSON payload: top-level `status` (`healthy`, `failover`, `switching_to_gcp`, `switching_to_sbc`, `down`) and `active_host` (`"sbc" \| "gcp" \| null`, non-null only when the designated host is online), `mode` (`{ current, duration, auto_failover, transition?, transition_duration? }` where `current` is `"normal" \| "failover"`, `duration` is a formatted duration string or `null` before any mode change has been recorded, and `transition_duration` is a formatted duration string present while a transition start time is recorded), and `hosts` (`{ sbc: { status, connected_for?, last_seen_ago?, failover_in?, stable_for?, failback_in? }, gcp: { status, connected_for?, last_seen_ago? } }` where `hosts.sbc.status` is `"online" \| "disconnected" \| "offline" \| "recovering" \| "unknown"`, `hosts.gcp.status` is `"online" \| "offline"`, all duration fields use formatted duration strings, `stable_for` is present when `hosts.sbc.status === "recovering"`, countdown fields `failover_in` and `failback_in` are omitted during active transitions or when `auto_failover` is `false`, and `hosts.gcp.last_seen_ago` is emitted in `failover` mode when GCP is offline and has previously been seen). No IPs, secrets, or live agent metrics (`sys_req`), GCE, or DNS RPC calls. |
| `GET /torii-chan/ws?role=sbc\|gcp` | `HEARTBEAT_TOKEN` (`sbc`), `METRICS_TOKEN` (`gcp`; `503` when unset) | Hibernatable WebSocket endpoint for `torii-chan-agent.service`. Handles `"ping"`/`"pong"` keepalive, IPv4 DDNS sync on both `sbc` and `gcp` connect/ping, and on-demand `sys_req` -> `sys_res` live metrics RPC. The `GCP_DNS_HOST` A record is parked at 192.0.2.1 (RFC 5737 TEST-NET-1, TTL 60) on failback and aborted failovers to avoid 1800s SOA NXDOMAIN negative caching. |
| `GET /torii-chan/status` | `ADMIN_TOKEN` | Aggregates live SBC/GCP metrics over WebSocket (`sys_req` -> `sys_res`), live GCE instance status/IP, live Cloudflare DNS records, countdowns, and recent events without returning stale cached metrics. |
| `POST /torii-chan/mode` | `ADMIN_TOKEN` | Updates `mode`, `autoFailover`, `autoResumeSec`, and `gceIp` for CLI sync and maintenance. |
| `POST /torii-chan/trigger` | `ADMIN_TOKEN` | Runs failover/failback evaluation immediately (supports `?dry_run=1`). |
| `POST /torii-chan/discord` | Discord Ed25519 signature | Handles Discord Interactions (`PING`, `/torii` subcommands, confirmation buttons) for `DISCORD_ALLOWED_USER_IDS`. Interaction IDs are claimed in `FailoverState` for twice the signature max-skew window (10 minutes); replays return `409` (`replayed_interaction`). |
| `POST /torii-chan/discord/sync` | `ADMIN_TOKEN` | Registers or updates the `/torii` slash command via the Discord API (`{ applicationId, guildId? }`). |

Failover and failback are 100% event-driven via Hibernatable WebSockets and the Durable Object Alarm watchdog (`FailoverState.alarm()`), with zero cron triggers. The watchdog sweeps stale sockets, schedules exact threshold deadlines (`FAILOVER_AFTER_SEC` defaults to 30s; `FAILBACK_STABLE_SEC` defaults to 300s), retries pending transitions every 15s (`PENDING_ALARM_RETRY_MS`), and resumes automatic failover when an optional `autoResumeAtMs` TTL expires.

JSON API responses include `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`. `POST /torii-chan/discord` rejects bodies larger than 64 KiB with `413 Payload Too Large` (checked via both `Content-Length` and streamed bytes). The Worker is not served on `workers.dev` (`workersDev: false` in [cloudflare.config.ts](cloudflare.config.ts)).

## Source Layout

- [src/index.ts](src/index.ts), [src/config.ts](src/config.ts), [src/types.ts](src/types.ts): Worker entrypoint (`fetch` router), threshold defaults, and shared domain/env types.
- [src/state.ts](src/state.ts), [src/failover.ts](src/failover.ts), [src/status.ts](src/status.ts): `FailoverState` Durable Object (Hibernatable WebSockets, `alarm()` watchdog, on-demand `sys_req` -> `sys_res` RPC), failover/failback state machine, and unified live status aggregator.
- `src/clients/`: GCE OAuth/instance control (`gcp.ts`) and Cloudflare DNS reader/updater (`cloudflare.ts`).
- `src/discord/`, `src/lib/`: Discord Interactions bot/embeds and shared auth/formatting helpers.

## Discord Bot (`/torii`)

Supported subcommands:

- `/torii help`: Displays an ephemeral usage summary for all `/torii` subcommands.
- `/torii status`: Active host, auto-failover state, SBC connection status/IP (with failover/failback countdown when applicable), live GCE status/IP, and live Cloudflare DNS sync status.
- `/torii sys [host]`: Requests live system metrics and service status for `sbc` or `gcp` (defaults to the currently active host) over WebSocket (`sys_req` -> `sys_res`, 2.5s timeout). Never returns stale cached metrics when an agent is disconnected or times out.
- `/torii log`: Displays an ephemeral list of the 20 most recent failover, failback, DDNS, mode/auto, and error events stored in `FailoverState`.
- `/torii auto <enabled>`: Enables or disables automatic failover and failback (requires ephemeral button confirmation).
- `/torii failover [dry_run]`: Runs `evaluateFailover` (`dry_run` defaults to `true` and runs immediately; pass `false` to require button confirmation before modifying GCE or DNS).

Event notifications (failover, failback, aborted failback, DDNS sync failure, and GCP DNS cleanup failure) are posted as embeds to `DISCORD_NOTIFY_CHANNEL_ID` when `DISCORD_BOT_TOKEN` is configured.

Register or update the `/torii` slash command via `POST /torii-chan/discord/sync` (`Authorization: Bearer ${ADMIN_TOKEN}`):

```sh
curl -fsS -X POST https://099102.xyz/torii-chan/discord/sync \
  -H "Authorization: Bearer ${ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"applicationId":"<APP_ID>","guildId":"<GUILD_ID>"}'
```

Omit `guildId` for global registration. Set the Discord Application's **Interactions Endpoint URL** to `https://099102.xyz/torii-chan/discord`.

## Secrets and State

State is stored in the SQLite-backed Durable Object binding `FAILOVER_DO`, exported via `exports.durableObject({ storage: "sqlite" })` in [cloudflare.config.ts](cloudflare.config.ts) (Cloudflare Free Plan compatible). Non-sensitive defaults live in the `env` bindings of [cloudflare.config.ts](cloudflare.config.ts), including `SBC_DNS_HOST` (`torii-chan-sbc.t3u.uk`), `GCP_DNS_HOST` (`torii-chan-gcp.t3u.uk`), and `PROD_DOMAINS`.

`SBC_DNS_HOST` tracks the SBC connecting IPv4 address on WebSocket connect and ping. `GCP_DNS_HOST` tracks the GCE external IP on failover and the GCP agent connecting IPv4 address on WebSocket connect and ping only while in `FAILOVER` mode or the `failing_over` transition (updates are blocked during `failing_back`). It is parked at 192.0.2.1 (RFC 5737 TEST-NET-1, TTL 60) on failback and aborted failovers when GCE stops, as well as when an in-flight GCP DDNS update completes after returning to NORMAL, to avoid 1800s SOA NXDOMAIN negative caching. `POST /torii-chan/mode` with `mode: "NORMAL"` clears `gcpSyncedIp`. `gcpSyncedIp` in `FailoverState` avoids redundant Cloudflare API writes when the target IP has not changed; the `GCP_DNS_HOST` binding falls back to `torii-chan-gcp.t3u.uk` when unset.

| Secret | Required | Description |
| :--- | :--- | :--- |
| `GCP_PROJECT_ID` | Yes | Google Cloud project ID hosting `torii-chan-gcp` |
| `GCP_SA_KEY` | Yes | JSON key for `torii-chan-watcher` (created out-of-band via `gcloud`; rotate annually or after suspected exposure with `just gcp rotate-watcher-key` in [scripts/gcp/rotate-watcher-key.ysh](../../scripts/gcp/rotate-watcher-key.ysh)) |
| `CF_API_TOKEN` | Yes | Cloudflare API token with `Zone:Read` and `DNS:Edit` on `t3u.uk` |
| `HEARTBEAT_TOKEN` | Yes | Bearer token for `GET /torii-chan/ws?role=sbc` |
| `METRICS_TOKEN` | Yes | Dedicated Bearer token for `GET /torii-chan/ws?role=gcp`; `role=gcp` fails closed with `503` when unset |
| `ADMIN_TOKEN` | Yes | Bearer token for management routes (`/status`, `/mode`, `/trigger`, `/discord/sync`) |
| `DISCORD_PUBLIC_KEY` | No | Hex-encoded Ed25519 public key for verifying `POST /torii-chan/discord` |
| `DISCORD_BOT_TOKEN` | No | Discord Bot token for event notifications to `DISCORD_NOTIFY_CHANNEL_ID` and `POST /torii-chan/discord/sync` |
| `DISCORD_NOTIFY_CHANNEL_ID` | No | Target Discord channel ID for failover/failback/error notifications |
| `DISCORD_ALLOWED_USER_IDS` | No | Comma-separated Discord user IDs authorized to invoke `/torii` |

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
