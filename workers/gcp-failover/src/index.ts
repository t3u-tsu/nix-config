import { loadConfig } from "./config.ts";
import { handleDiscord, handleDiscordSync } from "./discord/index.ts";
import { evaluateFailover } from "./failover.ts";
import { isAuthorized, JSON_RESPONSE_HEADERS, jsonResponse } from "./lib/auth.ts";
import { formatDuration, isIpv4 } from "./lib/format.ts";
import { getFailoverStub } from "./state.ts";
import { collectLiveStatus, computeServiceHealth } from "./status.ts";
import type {
  FailoverMode,
  FailoverPatch,
  FailoverSnapshot,
  GcpHostHealth,
  HealthModeCurrent,
  HealthResponseBody,
  SbcHostHealth,
  SbcLivenessStatus,
  ServiceHealthState,
  WorkerEnv,
} from "./types.ts";
import { isRecord } from "./types.ts";

export { FailoverState } from "./state.ts";

const MAX_AUTO_RESUME_SEC = 31_536_000;

function normalizePathname(pathname: string): string {
  if (pathname === "/torii-chan") return "/";
  if (pathname.startsWith("/torii-chan/")) return pathname.slice("/torii-chan".length);
  return pathname;
}

function toHealthModeCurrent(mode: FailoverMode): HealthModeCurrent {
  return mode === "FAILOVER" ? "failover" : "normal";
}

function formatNonOnlineSbcHealth(
  health: Extract<ServiceHealthState, { sbcStatus: Exclude<SbcLivenessStatus, "online"> }>,
): Exclude<SbcHostHealth, { status: "online" }> {
  const inTransition = health.transition !== null;
  switch (health.sbcStatus) {
    case "disconnected":
      return {
        status: "disconnected",
        ...(health.lastSeenAgoSec !== null ? { last_seen_ago: formatDuration(health.lastSeenAgoSec) } : {}),
        ...(!inTransition && health.failoverInSec !== null
          ? { failover_in: formatDuration(health.failoverInSec) }
          : {}),
      };
    case "offline":
      return {
        status: "offline",
        ...(health.lastSeenAgoSec !== null ? { last_seen_ago: formatDuration(health.lastSeenAgoSec) } : {}),
      };
    case "recovering":
      return {
        status: "recovering",
        stable_for: formatDuration(health.recoverStableSec),
        ...(!inTransition && health.failbackInSec !== null
          ? { failback_in: formatDuration(health.failbackInSec) }
          : {}),
      };
    case "unknown":
      return { status: "unknown" };
  }
}

function formatOnlineSbcHealth(health: ServiceHealthState): { status: "online"; connected_for?: string } {
  return {
    status: "online",
    ...(health.sbcConnectedForSec !== null ? { connected_for: formatDuration(health.sbcConnectedForSec) } : {}),
  };
}

function formatOnlineGcpHealth(health: ServiceHealthState): { status: "online"; connected_for?: string } {
  return {
    status: "online",
    ...(health.gcpConnectedForSec !== null ? { connected_for: formatDuration(health.gcpConnectedForSec) } : {}),
  };
}

function formatOfflineGcpHealth(health: ServiceHealthState): { status: "offline"; last_seen_ago?: string } {
  return {
    status: "offline",
    ...(health.gcpLastSeenAgoSec !== null ? { last_seen_ago: formatDuration(health.gcpLastSeenAgoSec) } : {}),
  };
}

function formatSbcHostHealth(health: ServiceHealthState): SbcHostHealth {
  return health.sbcStatus === "online" ? formatOnlineSbcHealth(health) : formatNonOnlineSbcHealth(health);
}

function formatGcpHostHealth(health: ServiceHealthState): GcpHostHealth {
  return health.gcpStatus === "online" ? formatOnlineGcpHealth(health) : formatOfflineGcpHealth(health);
}

function buildHealthResponseBody(health: ServiceHealthState): HealthResponseBody {
  const duration = health.modeDurationSec !== null ? formatDuration(health.modeDurationSec) : null;
  const gcp = formatGcpHostHealth(health);

  switch (health.status) {
    case "healthy":
      return {
        status: "healthy",
        active_host: "sbc",
        mode: { current: "normal", duration, auto_failover: health.autoFailover },
        hosts: { sbc: formatOnlineSbcHealth(health), gcp },
      };
    case "failover":
      return {
        status: "failover",
        active_host: "gcp",
        mode: { current: "failover", duration, auto_failover: health.autoFailover },
        hosts: { sbc: formatSbcHostHealth(health), gcp: formatOnlineGcpHealth(health) },
      };
    case "switching_to_gcp":
      return {
        status: "switching_to_gcp",
        active_host: null,
        mode: {
          current: toHealthModeCurrent(health.mode),
          duration,
          auto_failover: health.autoFailover,
          transition: "failing_over",
          ...(health.transitionDurationSec !== null
            ? { transition_duration: formatDuration(health.transitionDurationSec) }
            : {}),
        },
        hosts: { sbc: formatSbcHostHealth(health), gcp },
      };
    case "switching_to_sbc":
      return {
        status: "switching_to_sbc",
        active_host: null,
        mode: {
          current: toHealthModeCurrent(health.mode),
          duration,
          auto_failover: health.autoFailover,
          transition: "failing_back",
          ...(health.transitionDurationSec !== null
            ? { transition_duration: formatDuration(health.transitionDurationSec) }
            : {}),
        },
        hosts: { sbc: formatSbcHostHealth(health), gcp },
      };
    case "down":
      if (health.mode === "NORMAL") {
        return {
          status: "down",
          active_host: null,
          mode: { current: "normal", duration, auto_failover: health.autoFailover },
          hosts: { sbc: formatNonOnlineSbcHealth(health), gcp },
        };
      }
      return {
        status: "down",
        active_host: null,
        mode: { current: "failover", duration, auto_failover: health.autoFailover },
        hosts: { sbc: formatSbcHostHealth(health), gcp: formatOfflineGcpHealth(health) },
      };
  }
}

async function handleHealth(env: WorkerEnv): Promise<Response> {
  const stub = getFailoverStub(env);
  const [state, sbcConn, gcpConn] = await Promise.all([
    stub.getState(),
    stub.getAgentConnection("sbc"),
    stub.getAgentConnection("gcp"),
  ]);
  const health = computeServiceHealth(
    state,
    sbcConn.connected,
    gcpConn.connected,
    Date.now(),
    loadConfig(env),
    sbcConn.connectedAtMs,
    gcpConn.connectedAtMs,
  );
  const body = buildHealthResponseBody(health);
  return new Response(`${JSON.stringify(body, null, 2)}\n`, {
    status: health.httpStatus,
    headers: JSON_RESPONSE_HEADERS,
  });
}

async function handleWebSocketUpgrade(request: Request, url: URL, env: WorkerEnv): Promise<Response> {
  if ((request.headers.get("Upgrade") ?? "").toLowerCase() !== "websocket") {
    return jsonResponse({ error: "upgrade_required" }, 426);
  }
  const role = url.searchParams.get("role");
  if (role !== "sbc" && role !== "gcp") {
    return jsonResponse({ error: "invalid_role" }, 400);
  }
  const expectedToken = role === "sbc" ? env.HEARTBEAT_TOKEN : env.METRICS_TOKEN;
  if (role === "gcp" && !expectedToken) {
    return jsonResponse({ error: "metrics_token_not_configured" }, 503);
  }
  if (!(await isAuthorized(request, expectedToken))) {
    return jsonResponse({ error: "unauthorized" }, 401);
  }
  return await getFailoverStub(env).fetch(request);
}

async function handleStatus(env: WorkerEnv): Promise<Response> {
  const { report } = await collectLiveStatus(env);
  return jsonResponse(report);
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
    autoFailover,
    autoResumeAtMs,
    recoveredSinceMs,
    ...(body.mode !== undefined ? { transition: null, transitionLockUntilMs: null } : {}),
    ...(modeChanged ? { prodSyncedIp: null, modeChangedAtMs: Date.now() } : {}),
  };
  if (body.mode === "NORMAL") {
    patch.gceIp = null;
    patch.gcpSyncedIp = null;
  }
  if (mode === "FAILOVER" && body.gceIp !== undefined) {
    patch.gceIp = body.gceIp;
  }
  const next = await stub.patchState(patch);
  await stub.syncAlarm();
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
      if (route === "GET /ws") {
        return await handleWebSocketUpgrade(request, url, env);
      }
      if (route === "POST /discord") {
        return await handleDiscord(request, env, ctx);
      }

      if (
        route !== "GET /status" &&
        route !== "POST /mode" &&
        route !== "POST /trigger" &&
        route !== "POST /discord/sync"
      ) {
        return jsonResponse({ error: "not_found" }, 404);
      }

      if (!(await isAuthorized(request, env.ADMIN_TOKEN))) {
        return jsonResponse({ error: "unauthorized" }, 401);
      }

      switch (route) {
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
};

export default worker;
