import { prodDomains, readDnsARecords } from "./clients/cloudflare.ts";
import { getGceInstance, getGcpAccessToken } from "./clients/gcp.ts";
import { LEGACY_PING_ONLINE_SEC, loadConfig } from "./config.ts";
import { getFailoverStub } from "./state.ts";
import type {
  ActiveHost,
  FailoverConfig,
  FailoverSnapshot,
  GceInstance,
  LiveAgentReport,
  LiveDnsRecord,
  LiveDnsStatus,
  LiveGcpStatus,
  LiveSbcStatus,
  LiveStatusReport,
  NextAction,
  SbcLivenessStatus,
  WorkerEnv,
} from "./types.ts";

export interface SbcLivenessComputation {
  status: SbcLivenessStatus;
  ageSec: number | null;
  failoverInSec: number | null;
  recoverStableSec: number | null;
  failbackInSec: number | null;
}

export function resolveActiveHost(state: FailoverSnapshot): ActiveHost {
  if (state.transition === "failing_over") return "sbc->gcp";
  if (state.transition === "failing_back") return "gcp->sbc";
  return state.mode === "FAILOVER" ? "gcp" : "sbc";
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
        failbackInSec: Math.max(0, config.failbackStableSec - recoverStableSec),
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

  if (state.sbcDisconnectedAtMs !== null) {
    return {
      status: "disconnected",
      ageSec,
      failoverInSec: state.mode === "NORMAL" ? Math.max(0, config.failoverAfterSec - ageSec) : null,
      recoverStableSec: null,
      failbackInSec: null,
    };
  }

  if (ageSec <= LEGACY_PING_ONLINE_SEC) {
    if (state.mode === "FAILOVER" && state.recoveredSinceMs !== null) {
      const recoverStableSec = Math.max(0, Math.floor((now - state.recoveredSinceMs) / 1000));
      return {
        status: "recovering",
        ageSec,
        failoverInSec: null,
        recoverStableSec,
        failbackInSec: Math.max(0, config.failbackStableSec - recoverStableSec),
      };
    }
    return { status: "online", ageSec, failoverInSec: null, recoverStableSec: null, failbackInSec: null };
  }

  return {
    status: "disconnected",
    ageSec,
    failoverInSec: state.mode === "NORMAL" ? Math.max(0, config.failoverAfterSec - ageSec) : null,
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

function computeNextAction(state: FailoverSnapshot, sbc: LiveSbcStatus, now: number): NextAction {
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
    return { kind: "failover", inSec, atIso: new Date(now + inSec * 1000).toISOString() };
  }
  if (state.mode === "FAILOVER" && sbc.status === "recovering" && sbc.failbackInSec !== null) {
    const inSec = sbc.failbackInSec;
    return { kind: "failback", inSec, atIso: new Date(now + inSec * 1000).toISOString() };
  }
  return { kind: "none" };
}

function buildDnsStatus(
  env: WorkerEnv,
  state: FailoverSnapshot,
  sbcIp: string | null,
  gceIp: string | null,
  dnsResult: PromiseSettledResult<Record<string, string | null>>,
): LiveDnsStatus {
  const prod = prodDomains(env);
  const sbcHost = env.SBC_DNS_HOST?.trim() || null;
  const expectedProdIp = state.mode === "FAILOVER" ? (gceIp ?? state.gceIp) : sbcIp;

  if (dnsResult.status === "rejected") {
    return {
      records: [],
      prodSynced: false,
      sbcSynced: false,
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

  const prodRecords = records.filter((r) => prod.includes(r.name));
  const prodSynced = prodRecords.length > 0 && prodRecords.every((r) => r.synced);
  const sbcRecord = sbcHost !== null ? records.find((r) => r.name === sbcHost) : undefined;
  const sbcSynced = sbcHost === null ? true : Boolean(sbcRecord?.synced);

  return { records, prodSynced, sbcSynced, error: null };
}

export async function collectLiveStatus(
  env: WorkerEnv,
): Promise<{ report: LiveStatusReport; state: FailoverSnapshot }> {
  const stub = getFailoverStub(env);
  const config = loadConfig(env);
  const dnsHostnames = [...prodDomains(env), ...(env.SBC_DNS_HOST ? [env.SBC_DNS_HOST] : [])];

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
    lastSeenIso: toIso(gcpAgent.lastSeenMs),
    metrics: gcpAgent.metrics,
    metricsTimedOut: Boolean(gcpAgent.timedOut),
    error: gceError,
  };

  const dns = buildDnsStatus(
    env,
    state,
    sbcIp,
    gce.externalIp,
    dnsRes ?? { status: "rejected", reason: new Error("DNS query did not run") },
  );

  const report: LiveStatusReport = {
    nowIso: new Date(now).toISOString(),
    mode: state.mode,
    activeHost: resolveActiveHost(state),
    transition: state.transition,
    autoFailover: Boolean(state.autoFailover),
    autoResumeAtIso: toIso(state.autoResumeAtMs),
    nextAction: computeNextAction(state, sbc, now),
    thresholds: config,
    sbc,
    gcp,
    dns,
    events: state.events,
  };

  return { report, state };
}
