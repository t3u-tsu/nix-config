import { GCP_PARKED_IP, gcpDnsHost, prodDomains, readDnsARecords } from "./clients/cloudflare.ts";
import { getGceInstance, getGcpAccessToken } from "./clients/gcp.ts";
import { loadConfig } from "./config.ts";
import { getFailoverStub } from "./state.ts";
import type {
  FailoverConfig,
  FailoverSnapshot,
  GceInstance,
  GcpLivenessStatus,
  LiveAgentReport,
  LiveDnsRecord,
  LiveDnsStatus,
  LiveGcpStatus,
  LiveSbcStatus,
  LiveStatusReport,
  NextAction,
  ServiceHealthState,
  WorkerEnv,
} from "./types.ts";

export type SbcLivenessComputation =
  | {
      status: "online";
      ageSec: number | null;
      failoverInSec: null;
      recoverStableSec: null;
      failbackInSec: null;
    }
  | {
      status: "disconnected" | "offline" | "unknown";
      ageSec: number | null;
      failoverInSec: number | null;
      recoverStableSec: null;
      failbackInSec: null;
    }
  | {
      status: "recovering";
      ageSec: number | null;
      failoverInSec: null;
      recoverStableSec: number;
      failbackInSec: number | null;
    };

function toSbcHealthFields(liveness: SbcLivenessComputation) {
  if (liveness.status === "recovering") {
    return {
      sbcStatus: "recovering" as const,
      recoverStableSec: liveness.recoverStableSec,
      failbackInSec: liveness.failbackInSec,
    };
  }
  if (liveness.status === "online") {
    return {
      sbcStatus: "online" as const,
      recoverStableSec: null,
      failbackInSec: null,
    };
  }
  return {
    sbcStatus: liveness.status,
    recoverStableSec: null,
    failbackInSec: null,
  };
}

function computeServiceHealthFromLiveness(
  state: FailoverSnapshot,
  liveness: SbcLivenessComputation,
  gcpConnected: boolean,
  now: number,
  sbcConnectedAtMs: number | null = null,
  gcpConnectedAtMs: number | null = null,
): ServiceHealthState {
  const gcpStatus: GcpLivenessStatus = gcpConnected ? "online" : "offline";
  const modeDurationSec =
    state.modeChangedAtMs !== null
      ? Math.max(0, Math.floor((now - state.modeChangedAtMs) / 1000))
      : null;
  const transitionDurationSec =
    state.transition !== null && state.transitionStartedAtMs !== null
      ? Math.max(0, Math.floor((now - state.transitionStartedAtMs) / 1000))
      : null;
  const sbcConnectedForSec =
    liveness.status === "online" && sbcConnectedAtMs !== null
      ? Math.max(0, Math.floor((now - sbcConnectedAtMs) / 1000))
      : null;
  const gcpConnectedForSec =
    gcpStatus === "online" && gcpConnectedAtMs !== null
      ? Math.max(0, Math.floor((now - gcpConnectedAtMs) / 1000))
      : null;
  const lastSeenAgoSec =
    (liveness.status === "disconnected" || liveness.status === "offline") && liveness.ageSec !== null
      ? liveness.ageSec
      : null;
  const gcpLastSeenAgoSec =
    state.mode === "FAILOVER" && gcpStatus === "offline" && state.gcpLastSeenMs !== null
      ? Math.max(0, Math.floor((now - state.gcpLastSeenMs) / 1000))
      : null;
  const autoFailover = Boolean(state.autoFailover);
  const sbcFields = toSbcHealthFields(liveness);

  if (state.transition === "failing_over") {
    return {
      status: "switching_to_gcp",
      httpStatus: 503,
      mode: state.mode,
      transition: "failing_over",
      activeHost: null,
      ...sbcFields,
      gcpStatus,
      modeDurationSec,
      transitionDurationSec,
      sbcConnectedForSec,
      gcpConnectedForSec,
      autoFailover,
      failoverInSec: liveness.failoverInSec,
      lastSeenAgoSec,
      gcpLastSeenAgoSec,
    };
  }

  if (state.transition === "failing_back") {
    return {
      status: "switching_to_sbc",
      httpStatus: 503,
      mode: state.mode,
      transition: "failing_back",
      activeHost: null,
      ...sbcFields,
      gcpStatus,
      modeDurationSec,
      transitionDurationSec,
      sbcConnectedForSec,
      gcpConnectedForSec,
      autoFailover,
      failoverInSec: null,
      lastSeenAgoSec,
      gcpLastSeenAgoSec,
    };
  }

  if (state.mode === "FAILOVER") {
    if (gcpStatus === "online") {
      return {
        status: "failover",
        httpStatus: 200,
        mode: "FAILOVER",
        transition: null,
        activeHost: "gcp",
        ...sbcFields,
        gcpStatus: "online",
        modeDurationSec,
        transitionDurationSec: null,
        sbcConnectedForSec,
        gcpConnectedForSec,
        autoFailover,
        failoverInSec: null,
        lastSeenAgoSec,
        gcpLastSeenAgoSec: null,
      };
    }
    return {
      status: "down",
      httpStatus: 503,
      mode: "FAILOVER",
      transition: null,
      activeHost: null,
      ...sbcFields,
      gcpStatus: "offline",
      modeDurationSec,
      transitionDurationSec: null,
      sbcConnectedForSec,
      gcpConnectedForSec: null,
      autoFailover,
      failoverInSec: null,
      lastSeenAgoSec,
      gcpLastSeenAgoSec,
    };
  }

  if (liveness.status === "online") {
    return {
      status: "healthy",
      httpStatus: 200,
      mode: "NORMAL",
      transition: null,
      activeHost: "sbc",
      sbcStatus: "online",
      gcpStatus,
      modeDurationSec,
      transitionDurationSec: null,
      sbcConnectedForSec,
      gcpConnectedForSec,
      autoFailover,
      failoverInSec: null,
      recoverStableSec: null,
      failbackInSec: null,
      lastSeenAgoSec: null,
      gcpLastSeenAgoSec: null,
    };
  }

  // computeSbcLiveness only emits "recovering" in FAILOVER mode, which is handled above.
  if (liveness.status === "recovering") {
    throw new Error("Invalid health state: recovering SBC in NORMAL mode");
  }

  return {
    status: "down",
    httpStatus: 503,
    mode: "NORMAL",
    transition: null,
    activeHost: null,
    sbcStatus: liveness.status,
    gcpStatus,
    modeDurationSec,
    transitionDurationSec: null,
    sbcConnectedForSec: null,
    gcpConnectedForSec,
    autoFailover,
    failoverInSec: liveness.failoverInSec,
    recoverStableSec: null,
    failbackInSec: null,
    lastSeenAgoSec,
    gcpLastSeenAgoSec: null,
  };
}

/**
 * Derives the discriminated service health state from persisted failover state
 * and live SBC/GCP WebSocket connectivity. `activeHost` is non-null only when
 * the host designated by `mode` is online and no transition is in progress.
 *
 * @example
 * const health = computeServiceHealth(state, sbcConn.connected, gcpConn.connected, Date.now(), config, sbcConn.connectedAtMs, gcpConn.connectedAtMs);
 */
export function computeServiceHealth(
  state: FailoverSnapshot,
  sbcConnected: boolean,
  gcpConnected: boolean,
  now: number,
  config: FailoverConfig,
  sbcConnectedAtMs: number | null = null,
  gcpConnectedAtMs: number | null = null,
): ServiceHealthState {
  const liveness = computeSbcLiveness(state, sbcConnected, now, config);
  return computeServiceHealthFromLiveness(state, liveness, gcpConnected, now, sbcConnectedAtMs, gcpConnectedAtMs);
}

export function computeSbcLiveness(
  state: FailoverSnapshot,
  sbcConnected: boolean,
  now: number,
  config: FailoverConfig,
): SbcLivenessComputation {
  const ageSec = state.lastPingMs !== null ? Math.max(0, Math.floor((now - state.lastPingMs) / 1000)) : null;

  if (sbcConnected) {
    if (state.mode === "FAILOVER" && state.recoveredSinceMs !== null) {
      const recoverStableSec = Math.max(0, Math.floor((now - state.recoveredSinceMs) / 1000));
      return {
        status: "recovering",
        ageSec,
        failoverInSec: null,
        recoverStableSec,
        failbackInSec: state.autoFailover ? Math.max(0, config.failbackStableSec - recoverStableSec) : null,
      };
    }
    return { status: "online", ageSec, failoverInSec: null, recoverStableSec: null, failbackInSec: null };
  }

  if (state.lastPingMs === null || ageSec === null) {
    return { status: "unknown", ageSec: null, failoverInSec: null, recoverStableSec: null, failbackInSec: null };
  }

  if (ageSec >= config.failoverAfterSec) {
    return { status: "offline", ageSec, failoverInSec: null, recoverStableSec: null, failbackInSec: null };
  }

  return {
    status: "disconnected",
    ageSec,
    failoverInSec: state.autoFailover && state.mode === "NORMAL" ? Math.max(0, config.failoverAfterSec - ageSec) : null,
    recoverStableSec: null,
    failbackInSec: null,
  };
}

function toIso(ms: number | null): string | null {
  return ms !== null ? new Date(ms).toISOString() : null;
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function emptyAgentReport(): LiveAgentReport {
  return { connected: false, ip: null, connectedAtMs: null, lastSeenMs: null, metrics: null };
}

function computeNextAction(
  state: FailoverSnapshot,
  sbc: LiveSbcStatus,
  now: number,
  config: FailoverConfig,
): NextAction {
  if (state.transition !== null) {
    return { kind: "transition", transition: state.transition };
  }
  if (!state.autoFailover) {
    if (state.autoResumeAtMs !== null) {
      const inSec = Math.max(0, Math.ceil((state.autoResumeAtMs - now) / 1000));
      return { kind: "auto_resume", inSec, atIso: new Date(state.autoResumeAtMs).toISOString() };
    }
    return { kind: "none" };
  }
  if (state.mode === "NORMAL" && (sbc.status === "disconnected" || sbc.status === "offline")) {
    const inSec = sbc.failoverInSec ?? 0;
    const atMs = (state.lastPingMs ?? now) + config.failoverAfterSec * 1000;
    return { kind: "failover", inSec, atIso: new Date(atMs).toISOString() };
  }
  if (state.mode === "FAILOVER" && sbc.status === "recovering" && sbc.failbackInSec !== null) {
    const inSec = sbc.failbackInSec;
    const atMs = (state.recoveredSinceMs ?? now) + config.failbackStableSec * 1000;
    return { kind: "failback", inSec, atIso: new Date(atMs).toISOString() };
  }
  return { kind: "none" };
}

function buildDnsStatus(
  env: WorkerEnv,
  state: FailoverSnapshot,
  sbcIp: string | null,
  gceStatus: string,
  gceIp: string | null,
  dnsResult: PromiseSettledResult<Record<string, string | null>>,
): LiveDnsStatus {
  const prod = prodDomains(env);
  const sbcHost = env.SBC_DNS_HOST?.trim() || null;
  const gcpHost = gcpDnsHost(env);
  const expectedProdIp = state.mode === "FAILOVER" ? (gceIp ?? state.gceIp) : sbcIp;
  const expectedGcpIp =
    gceStatus === "TERMINATED"
      ? GCP_PARKED_IP
      : (gceIp ?? (state.mode === "FAILOVER" ? (state.gceIp ?? GCP_PARKED_IP) : GCP_PARKED_IP));

  if (dnsResult.status === "rejected") {
    return {
      records: [],
      prodSynced: false,
      sbcSynced: false,
      gcpSynced: false,
      error: errorMessage(dnsResult.reason),
    };
  }

  const liveMap = dnsResult.value;
  const records: LiveDnsRecord[] = [];
  for (const name of prod) {
    const ip = liveMap[name] ?? null;
    records.push({ name, ip, expectedIp: expectedProdIp, synced: expectedProdIp !== null && ip === expectedProdIp });
  }
  if (sbcHost !== null && !prod.includes(sbcHost)) {
    const ip = liveMap[sbcHost] ?? null;
    records.push({ name: sbcHost, ip, expectedIp: sbcIp, synced: sbcIp !== null && ip === sbcIp });
  }
  if (!prod.includes(gcpHost) && gcpHost !== sbcHost) {
    const ip = liveMap[gcpHost] ?? null;
    records.push({
      name: gcpHost,
      ip,
      expectedIp: expectedGcpIp,
      synced: ip === expectedGcpIp,
    });
  }

  const prodRecords = records.filter((r) => prod.includes(r.name));
  const prodSynced = prodRecords.length > 0 && prodRecords.every((r) => r.synced);
  const sbcRecord = sbcHost !== null ? records.find((r) => r.name === sbcHost) : undefined;
  const sbcSynced = sbcHost === null ? true : Boolean(sbcRecord?.synced);
  const gcpRecord = records.find((r) => r.name === gcpHost);
  const gcpSynced = Boolean(gcpRecord?.synced);

  return { records, prodSynced, sbcSynced, gcpSynced, error: null };
}

export async function collectLiveStatus(
  env: WorkerEnv,
): Promise<{ report: LiveStatusReport; state: FailoverSnapshot; health: ServiceHealthState }> {
  const stub = getFailoverStub(env);
  const config = loadConfig(env);
  const dnsHostnames = [
    ...prodDomains(env),
    ...(env.SBC_DNS_HOST ? [env.SBC_DNS_HOST] : []),
    gcpDnsHost(env),
  ];

  const [state, sbcRes, gcpRes, gceRes, dnsRes] = await Promise.all([
    stub.getState(),
    Promise.allSettled([stub.requestLiveMetrics("sbc")]).then(([r]) => r),
    Promise.allSettled([stub.requestLiveMetrics("gcp")]).then(([r]) => r),
    Promise.allSettled([getGcpAccessToken(env).then((token) => getGceInstance(env, token))]).then(([r]) => r),
    Promise.allSettled([readDnsARecords(env, dnsHostnames)]).then(([r]) => r),
  ]);

  const now = Date.now();
  const sbcAgent = sbcRes !== undefined && sbcRes.status === "fulfilled" ? sbcRes.value : emptyAgentReport();
  const gcpAgent = gcpRes !== undefined && gcpRes.status === "fulfilled" ? gcpRes.value : emptyAgentReport();

  let gce: GceInstance = { status: "UNKNOWN", externalIp: null };
  let gceError: string | null = null;
  if (gceRes !== undefined && gceRes.status === "fulfilled") {
    gce = gceRes.value;
  } else if (gceRes !== undefined && gceRes.status === "rejected") {
    gceError = errorMessage(gceRes.reason);
  }

  const liveness = computeSbcLiveness(state, sbcAgent.connected, now, config);
  const health = computeServiceHealthFromLiveness(
    state,
    liveness,
    gcpAgent.connected,
    now,
    sbcAgent.connectedAtMs,
    gcpAgent.connectedAtMs,
  );
  const sbcIp = sbcAgent.ip ?? state.sbcIp;
  const sbc: LiveSbcStatus = {
    status: liveness.status,
    connected: sbcAgent.connected,
    ip: sbcIp,
    connectedAtIso: toIso(sbcAgent.connectedAtMs),
    lastSeenIso: toIso(sbcAgent.lastSeenMs),
    lastPingIso: toIso(state.lastPingMs),
    disconnectedAtIso: toIso(state.sbcDisconnectedAtMs),
    ageSec: liveness.ageSec,
    failoverInSec: liveness.failoverInSec,
    recoverStableSec: liveness.recoverStableSec,
    failbackInSec: liveness.failbackInSec,
    metrics: sbcAgent.metrics,
    metricsTimedOut: Boolean(sbcAgent.timedOut),
  };

  const gcp: LiveGcpStatus = {
    gceStatus: gce.status,
    gceIp: gce.externalIp,
    connected: gcpAgent.connected,
    ip: gcpAgent.ip ?? gce.externalIp ?? state.gceIp,
    connectedAtIso: toIso(gcpAgent.connectedAtMs),
    lastSeenIso: toIso(gcpAgent.lastSeenMs ?? state.gcpLastSeenMs),
    metrics: gcpAgent.metrics,
    metricsTimedOut: Boolean(gcpAgent.timedOut),
    error: gceError,
  };

  const dns = buildDnsStatus(
    env,
    state,
    sbcIp,
    gce.status,
    gce.externalIp,
    dnsRes ?? { status: "rejected", reason: new Error("DNS query did not run") },
  );

  const hostUptimeSec =
    health.activeHost === "sbc"
      ? (sbc.metrics?.uptimeSec ?? null)
      : health.activeHost === "gcp"
        ? (gcp.metrics?.uptimeSec ?? null)
        : null;

  const report: LiveStatusReport = {
    nowIso: new Date(now).toISOString(),
    status: health.status,
    mode: health.mode,
    activeHost: health.activeHost,
    modeDurationSec: health.modeDurationSec,
    hostUptimeSec,
    transition: state.transition,
    autoFailover: health.autoFailover,
    autoResumeAtIso: toIso(state.autoResumeAtMs),
    nextAction: computeNextAction(state, sbc, now, config),
    thresholds: config,
    sbc,
    gcp,
    dns,
    events: state.events,
  };

  return { report, state, health };
}
