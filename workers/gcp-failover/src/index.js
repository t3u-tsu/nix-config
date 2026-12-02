import { prodDomains, updateDnsRecords } from "./clients/cloudflare.js";
import { getGcpAccessToken, getGceInstance } from "./clients/gcp.js";
import { loadConfig, PING_MIN_INTERVAL_MS } from "./config.js";
import { COLOR_AMBER, COLOR_RED, notifyDiscord } from "./discord/embeds.js";
import { handleDiscord, handleDiscordSync } from "./discord/index.js";
import { evaluateFailover } from "./failover.js";
import { isAuthorized, jsonResponse } from "./lib/auth.js";
import { formatDuration, isIpv4 } from "./lib/format.js";
import { getFailoverStub, parseOptionalPingMetrics } from "./state.js";

export { FailoverState } from "./state.js";

const DNS_ERROR_NOTIFY_COOLDOWN_MS = 1800_000;

function normalizePathname(pathname) {
  if (pathname === "/torii-chan") return "/";
  if (pathname.startsWith("/torii-chan/")) return pathname.slice("/torii-chan".length);
  return pathname;
}

async function handleHealth(env) {
  const state = await getFailoverStub(env).getState();
  const pingAgeSec = state.lastPingMs !== null ? Math.floor((Date.now() - state.lastPingMs) / 1000) : null;
  const { failoverAfterSec } = loadConfig(env);
  const healthy =
    state.transition === null &&
    state.mode === "NORMAL" &&
    state.lastPingMs !== null &&
    pingAgeSec < failoverAfterSec;

  const status =
    state.transition === "failing_over"
      ? "switching_to_gcp"
      : state.transition === "failing_back"
        ? "switching_to_sbc"
        : state.mode === "FAILOVER"
          ? "failover"
          : healthy
            ? "healthy"
            : "degraded";

  const activeHost =
    state.transition === "failing_over"
      ? "sbc->gcp"
      : state.transition === "failing_back"
        ? "gcp->sbc"
        : state.mode === "FAILOVER"
          ? "gcp"
          : "sbc";

  const uptime =
    state.modeChangedAtMs !== null
      ? formatDuration(Math.max(0, Math.floor((Date.now() - state.modeChangedAtMs) / 1000)))
      : null;

  const body = {
    status,
    active_host: activeHost,
    uptime,
    last_heartbeat_ago: pingAgeSec !== null ? formatDuration(pingAgeSec) : null,
    auto_failover: Boolean(state.autoFailover),
  };
  return new Response(`${JSON.stringify(body, null, 2)}\n`, {
    status: healthy ? 200 : 503,
    headers: { "Content-Type": "application/json" },
  });
}

async function handlePing(request, env, ctx) {
  const stub = getFailoverStub(env);
  const now = Date.now();
  const current = await stub.getState();
  if (current.lastPingMs !== null && now - current.lastPingMs < PING_MIN_INTERVAL_MS) {
    return jsonResponse({ error: "rate_limited" }, 429);
  }
  const connectingIp = request.headers.get("CF-Connecting-IP");
  const metrics = await parseOptionalPingMetrics(request, now);
  const { state, needSbcSync, needProdSync } = await stub.recordPing({ now, connectingIp, metrics });

  let dnsSynced = [];
  let dnsSyncError = null;
  if (needSbcSync || needProdSync) {
    const domainsToSync = [
      ...(needSbcSync && env.SBC_DNS_HOST ? [env.SBC_DNS_HOST] : []),
      ...(needProdSync ? prodDomains(env) : []),
    ];
    try {
      dnsSynced = await updateDnsRecords(env, domainsToSync, connectingIp);
      const latest = await stub.getState();
      if (needProdSync && latest.mode === "FAILOVER") {
        // Cron failover won the race while DDNS was in flight; restore prod DNS to GCE.
        if (latest.gceIp) {
          await updateDnsRecords(env, prodDomains(env), latest.gceIp);
        }
        if (needSbcSync) {
          await stub.patchState({ sbcSyncedIp: connectingIp });
        }
      } else {
        const syncPatch = { lastDnsErrorNotifyMs: null };
        if (needSbcSync) syncPatch.sbcSyncedIp = connectingIp;
        if (needProdSync) syncPatch.prodSyncedIp = connectingIp;
        await stub.patchState(syncPatch);
        if (dnsSynced.length > 0) {
          await stub.appendEvent("ddns", `${dnsSynced.join(", ")} -> ${connectingIp}`).catch(() => {});
        }
      }
    } catch (err) {
      // Leave sbcSyncedIp/prodSyncedIp unchanged so the next heartbeat retries DDNS automatically.
      dnsSyncError = err instanceof Error ? err.message : String(err);
      await stub.appendEvent("dns_error", dnsSyncError).catch(() => {});
      const shouldNotify =
        current.lastDnsErrorNotifyMs === null || now - current.lastDnsErrorNotifyMs >= DNS_ERROR_NOTIFY_COOLDOWN_MS;
      if (shouldNotify) {
        await stub.patchState({ lastDnsErrorNotifyMs: now });
        ctx.waitUntil(
          notifyDiscord(env, {
            title: "DDNS Sync Failed",
            description: dnsSyncError,
            color: COLOR_AMBER,
            fields: [
              { name: "Target IP", value: connectingIp ?? "unknown", inline: true },
              { name: "Domains", value: domainsToSync.join(", ") || "none", inline: false },
            ],
          }),
        );
      }
    }
  }

  return jsonResponse({
    ok: true,
    mode: state.mode,
    sbcIp: state.sbcIp,
    lastPingMs: now,
    recoveredSinceMs: state.recoveredSinceMs,
    dnsSynced,
    ...(dnsSyncError ? { dnsSyncError } : {}),
  });
}

async function handleMetrics(request, env) {
  const metrics = await parseOptionalPingMetrics(request, Date.now());
  if (metrics !== null) {
    await getFailoverStub(env).recordGcpMetrics({ ...metrics, host: "gcp" });
  }
  return jsonResponse({ ok: true });
}

async function handleStatus(env) {
  const state = await getFailoverStub(env).getState();
  const token = await getGcpAccessToken(env);
  const gce = await getGceInstance(env, token);
  const ageSec = state.lastPingMs !== null ? Math.floor((Date.now() - state.lastPingMs) / 1000) : null;
  return jsonResponse({
    mode: state.mode,
    autoFailover: Boolean(state.autoFailover),
    autoResumeAtIso: state.autoResumeAtMs !== null ? new Date(state.autoResumeAtMs).toISOString() : null,
    lastPingIso: state.lastPingMs !== null ? new Date(state.lastPingMs).toISOString() : null,
    ageSec,
    sbcIp: state.sbcIp,
    sbcSyncedIp: state.sbcSyncedIp,
    prodSyncedIp: state.prodSyncedIp,
    gceStatus: gce.status,
    gceIp: gce.externalIp,
    sbcMetrics: state.sbcMetrics,
    gcpMetrics: state.gcpMetrics,
    metrics: state.mode === "FAILOVER" ? state.gcpMetrics : state.sbcMetrics,
    metricsTokenDedicated: Boolean(env.METRICS_TOKEN),
    lastAction: state.lastAction,
    lastActionAt: state.lastActionAt,
    events: state.events,
  });
}

async function handleMode(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "invalid_json" }, 400);
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ error: "invalid_body" }, 400);
  }
  if (body.mode !== undefined && body.mode !== "NORMAL" && body.mode !== "FAILOVER") {
    return jsonResponse({ error: "invalid_mode" }, 400);
  }
  if (body.autoFailover !== undefined && typeof body.autoFailover !== "boolean") {
    return jsonResponse({ error: "invalid_auto_failover" }, 400);
  }
  if (body.paused !== undefined && typeof body.paused !== "boolean") {
    return jsonResponse({ error: "invalid_paused" }, 400);
  }
  if (body.autoResumeSec !== undefined && body.autoResumeSec !== null &&
    (typeof body.autoResumeSec !== "number" || !Number.isFinite(body.autoResumeSec) || body.autoResumeSec <= 0)
  ) {
    return jsonResponse({ error: "invalid_auto_resume_sec" }, 400);
  }
  const hasGceIp = Object.hasOwn(body, "gceIp");
  if (hasGceIp && body.gceIp !== null && !isIpv4(body.gceIp)) {
    return jsonResponse({ error: "invalid_gce_ip" }, 400);
  }

  const stub = getFailoverStub(env);
  const state = await stub.getState();
  const mode = body.mode ?? state.mode;
  const requestedAutoFailover =
    body.autoFailover !== undefined
      ? body.autoFailover
      : body.paused !== undefined
        ? !body.paused
        : undefined;
  const autoFailover = requestedAutoFailover ?? Boolean(state.autoFailover);

  let autoResumeAtMs = state.autoResumeAtMs;
  if (autoFailover) {
    autoResumeAtMs = null;
  } else if (requestedAutoFailover !== undefined || body.autoResumeSec !== undefined) {
    autoResumeAtMs = body.autoResumeSec ? Date.now() + body.autoResumeSec * 1000 : null;
  }

  const modeChanged = body.mode !== undefined && body.mode !== state.mode;
  const recoveredSinceMs = mode === "NORMAL" ? null : state.recoveredSinceMs;
  const patch = {
    mode,
    transition: null,
    transitionLockUntilMs: null,
    autoFailover,
    autoResumeAtMs,
    recoveredSinceMs,
    ...(modeChanged ? { prodSyncedIp: null, modeChangedAtMs: Date.now() } : {}),
  };
  if (body.mode === "NORMAL") {
    patch.gceIp = null;
    patch.gcpMetrics = null;
  }
  if (body.mode === "FAILOVER" && hasGceIp) {
    patch.gceIp = body.gceIp;
  }
  const next = await stub.patchState(patch);
  if (modeChanged) {
    await stub.appendEvent("mode", `${state.mode} -> ${mode}`).catch(() => {});
  }
  if (requestedAutoFailover !== undefined && autoFailover !== Boolean(state.autoFailover)) {
    await stub.appendEvent("auto", `${autoFailover ? "Enabled" : "Disabled"} (API)`).catch(() => {});
  }
  return jsonResponse({ ok: true, mode: next.mode, autoFailover: Boolean(next.autoFailover) });
}

async function handleTrigger(url, env) {
  const dryRun = url.searchParams.get("dry_run") === "1" || url.searchParams.get("dry_run") === "true";
  return jsonResponse(await evaluateFailover(env, { dryRun }));
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const route = `${request.method} ${normalizePathname(url.pathname)}`;

    try {
      if (route === "GET /health") {
        return await handleHealth(env);
      }
      if (route === "POST /discord") {
        return await handleDiscord(request, env, ctx);
      }

      if (
        route !== "POST /ping" &&
        route !== "POST /metrics" &&
        route !== "GET /status" &&
        route !== "POST /mode" &&
        route !== "POST /trigger" &&
        route !== "POST /discord/sync"
      ) {
        return jsonResponse({ error: "not_found" }, 404);
      }

      const expectedToken =
        route === "POST /ping"
          ? env.HEARTBEAT_TOKEN
          : route === "POST /metrics"
            ? (env.METRICS_TOKEN ?? env.HEARTBEAT_TOKEN)
            : env.ADMIN_TOKEN;
      if (!(await isAuthorized(request, expectedToken))) {
        return jsonResponse({ error: "unauthorized" }, 401);
      }

      switch (route) {
        case "POST /ping":
          return await handlePing(request, env, ctx);
        case "POST /metrics":
          return await handleMetrics(request, env);
        case "GET /status":
          return await handleStatus(env);
        case "POST /mode":
          return await handleMode(request, env);
        case "POST /trigger":
          return await handleTrigger(url, env);
        case "POST /discord/sync":
          return await handleDiscordSync(request, env);
        default:
          return jsonResponse({ error: "not_found" }, 404);
      }
    } catch (err) {
      console.error(err);
      return jsonResponse({ error: "internal_error" }, 500);
    }
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(
      evaluateFailover(env, { dryRun: false }).catch(async (err) => {
        console.error("Scheduled failover evaluation failed:", err);
        const message = err instanceof Error ? err.message : String(err);
        await getFailoverStub(env).appendEvent("cron_error", message).catch(() => {});
        await notifyDiscord(env, {
          title: "Cron Error",
          description: message,
          color: COLOR_RED,
        });
      }),
    );
  },
};
