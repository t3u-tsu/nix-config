import { prodDomains, updateDnsRecords } from "./clients/cloudflare.ts";
import { getGcpAccessToken, getGceInstance } from "./clients/gcp.ts";
import { loadConfig, PING_MIN_INTERVAL_MS } from "./config.ts";
import { COLOR_AMBER, COLOR_RED, notifyDiscord } from "./discord/embeds.ts";
import { handleDiscord, handleDiscordSync } from "./discord/index.ts";
import { evaluateFailover } from "./failover.ts";
import { isAuthorized, jsonResponse } from "./lib/auth.ts";
import { formatDuration, isIpv4 } from "./lib/format.ts";
import { getFailoverStub, parseOptionalPingMetrics } from "./state.ts";
import type {
  FailoverMode,
  FailoverPatch,
  FailoverSnapshot,
  WorkerEnv,
} from "./types.ts";
import { isRecord } from "./types.ts";

export { FailoverState } from "./state.ts";

const DNS_ERROR_NOTIFY_COOLDOWN_MS = 1800_000;
const MAX_AUTO_RESUME_SEC = 31_536_000;

function normalizePathname(pathname: string): string {
  if (pathname === "/torii-chan") return "/";
  if (pathname.startsWith("/torii-chan/")) return pathname.slice("/torii-chan".length);
  return pathname;
}

async function handleHealth(env: WorkerEnv): Promise<Response> {
  const state = await getFailoverStub(env).getState();
  const pingAgeSec = state.lastPingMs !== null ? Math.floor((Date.now() - state.lastPingMs) / 1000) : null;
  const { failoverAfterSec } = loadConfig(env);
  const healthy =
    state.transition === null &&
    state.mode === "NORMAL" &&
    pingAgeSec !== null &&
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

async function handlePing(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
  const stub = getFailoverStub(env);
  const now = Date.now();
  const current = await stub.getState();
  if (current.lastPingMs !== null && now - current.lastPingMs < PING_MIN_INTERVAL_MS) {
    return jsonResponse({ error: "rate_limited" }, 429);
  }
  const connectingIp = request.headers.get("CF-Connecting-IP");
  const metrics = await parseOptionalPingMetrics(request, now);
  const { state, needSbcSync, needProdSync } = await stub.recordPing({ now, connectingIp, metrics });

  let dnsSynced: string[] = [];
  let dnsSyncError: string | null = null;
  if (connectingIp !== null && (needSbcSync || needProdSync)) {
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
        const syncPatch: FailoverPatch = { lastDnsErrorNotifyMs: null };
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
              { name: "Target IP", value: connectingIp, inline: true },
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

async function handleMetrics(request: Request, env: WorkerEnv): Promise<Response> {
  const metrics = await parseOptionalPingMetrics(request, Date.now());
  if (metrics !== null) {
    await getFailoverStub(env).recordGcpMetrics({ ...metrics, host: "gcp" });
  }
  return jsonResponse({ ok: true });
}

async function handleStatus(env: WorkerEnv): Promise<Response> {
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

interface ModeRequestBody {
  mode?: FailoverMode;
  autoFailover?: boolean;
  paused?: boolean;
  autoResumeSec?: number | null;
  gceIp?: string | null;
}

type ModeBodyParse =
  | { ok: true; body: ModeRequestBody }
  | { ok: false; error: "invalid_body" | "invalid_mode" | "invalid_auto_failover" | "invalid_paused" | "invalid_auto_resume_sec" | "invalid_gce_ip" };

function parseModeRequestBody(raw: unknown): ModeBodyParse {
  if (!isRecord(raw)) return { ok: false, error: "invalid_body" };
  if (raw["mode"] !== undefined && raw["mode"] !== "NORMAL" && raw["mode"] !== "FAILOVER") {
    return { ok: false, error: "invalid_mode" };
  }
  if (raw["autoFailover"] !== undefined && typeof raw["autoFailover"] !== "boolean") {
    return { ok: false, error: "invalid_auto_failover" };
  }
  if (raw["paused"] !== undefined && typeof raw["paused"] !== "boolean") {
    return { ok: false, error: "invalid_paused" };
  }
  if (raw["autoResumeSec"] !== undefined && raw["autoResumeSec"] !== null) {
    const sec = raw["autoResumeSec"];
    if (
      typeof sec !== "number" ||
      !Number.isFinite(sec) ||
      sec <= 0 ||
      sec > MAX_AUTO_RESUME_SEC
    ) {
      return { ok: false, error: "invalid_auto_resume_sec" };
    }
  }

  let gceIp: string | null | undefined;
  if (Object.hasOwn(raw, "gceIp")) {
    if (raw["gceIp"] === null) {
      gceIp = null;
    } else if (isIpv4(raw["gceIp"])) {
      gceIp = raw["gceIp"];
    } else {
      return { ok: false, error: "invalid_gce_ip" };
    }
  }

  return {
    ok: true,
    body: {
      mode: raw["mode"] === "NORMAL" || raw["mode"] === "FAILOVER" ? raw["mode"] : undefined,
      autoFailover: typeof raw["autoFailover"] === "boolean" ? raw["autoFailover"] : undefined,
      paused: typeof raw["paused"] === "boolean" ? raw["paused"] : undefined,
      autoResumeSec:
        raw["autoResumeSec"] === null
          ? null
          : typeof raw["autoResumeSec"] === "number"
            ? raw["autoResumeSec"]
            : undefined,
      gceIp,
    },
  };
}

async function handleMode(request: Request, env: WorkerEnv): Promise<Response> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return jsonResponse({ error: "invalid_json" }, 400);
  }
  const parsed = parseModeRequestBody(raw);
  if (!parsed.ok) {
    return jsonResponse({ error: parsed.error }, 400);
  }
  const body = parsed.body;

  const stub = getFailoverStub(env);
  const state: FailoverSnapshot = await stub.getState();
  const mode = body.mode ?? state.mode;
  const requestedAutoFailover: boolean | undefined =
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
  const patch: FailoverPatch = {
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
  if (body.mode === "FAILOVER" && body.gceIp !== undefined) {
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

async function handleTrigger(url: URL, env: WorkerEnv): Promise<Response> {
  const dryRun = url.searchParams.get("dry_run") === "1" || url.searchParams.get("dry_run") === "true";
  return jsonResponse(await evaluateFailover(env, { dryRun }));
}

const worker: ExportedHandler<WorkerEnv> = {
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
      evaluateFailover(env, { dryRun: false }).catch(async (err: unknown) => {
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

export default worker;
