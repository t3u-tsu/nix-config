import { getGcpAccessToken, getGceInstance, postGceAction, waitForGce } from "./clients/gcp.ts";
import {
  GCP_PARKED_IP,
  gcpDnsHost,
  prodDomains,
  readDnsARecords,
  updateDnsRecords,
} from "./clients/cloudflare.ts";
import { loadConfig } from "./config.ts";
import { COLOR_AMBER, COLOR_GREEN, COLOR_RED, notifyDiscord } from "./discord/embeds.ts";
import { formatDuration, isIpv4 } from "./lib/format.ts";
import { getFailoverStub } from "./state.ts";
import type {
  FailoverOutcome,
  FailoverPatch,
  FailoverSnapshot,
  FailoverStateMachine,
  WorkerEnv,
} from "./types.ts";

const DNS_ERROR_NOTIFY_COOLDOWN_MS = 1800_000;

async function rollbackDnsRecords(
  env: WorkerEnv,
  domains: string[],
  previousIp: string | null,
): Promise<void> {
  if (domains.length === 0 || previousIp === null) return;
  try {
    await updateDnsRecords(env, domains, previousIp);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error(`Failed to roll back DNS records: ${reason}`);
  }
}

async function updateDnsRecordsWithRollback(
  env: WorkerEnv,
  domains: string[],
  targetIp: string,
  rollbackIp: string | null,
): Promise<string[]> {
  const updated: string[] = [];
  try {
    for (const domain of domains) {
      await updateDnsRecords(env, [domain], targetIp);
      updated.push(domain);
    }
    return updated;
  } catch (err) {
    await rollbackDnsRecords(env, updated, rollbackIp);
    throw err;
  }
}

async function restoreProdDnsIfChanged(
  env: WorkerEnv,
  stub: FailoverStateMachine,
  source: string,
  sbcIp: string | null,
): Promise<void> {
  const domains = prodDomains(env);
  if (domains.length === 0 || sbcIp === null || !isIpv4(sbcIp)) return;
  try {
    const current = await readDnsARecords(env, domains);
    const mismatched = domains.filter((domain) => {
      const ip = current[domain] ?? null;
      return ip !== null && ip !== sbcIp;
    });
    if (mismatched.length === 0) return;
    await updateDnsRecords(env, mismatched, sbcIp);
    await stub.appendEvent("ddns", `${mismatched.join(", ")} -> ${sbcIp} (restored, ${source})`).catch(() => {});
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error(`Failed to restore PROD_DOMAINS (${source}): ${reason}`);
    await stub.appendEvent("dns_error", `restore_prod_dns: ${reason}`).catch(() => {});
  }
}

async function parkGcpDnsAfterAbortedSync(
  env: WorkerEnv,
  stub: FailoverStateMachine,
  host: string,
  label: string,
): Promise<void> {
  try {
    await updateDnsRecords(env, [host], GCP_PARKED_IP);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error(`Failed to park GCP DDNS (${label}): ${reason}`);
    await stub.appendEvent("dns_error", `park_gcp_ddns: ${reason}`).catch(() => {});
  }
  await stub.patchState({ gcpSyncedIp: null });
}

async function abortFailbackToNormal(
  env: WorkerEnv,
  stub: FailoverStateMachine,
  { source, detail }: { source: string; detail: string },
): Promise<void> {
  await stub.patchState({
    mode: "NORMAL",
    transition: null,
    transitionLockUntilMs: null,
    gceIp: null,
    gcpSyncedIp: null,
    recoveredSinceMs: null,
  });
  await clearGcpDdnsBestEffort(env, stub, "abort_failback");
  await stub.syncAlarm();
  await stub.appendEvent("abort_failback", detail).catch(() => {});
  await notifyDiscord(env, {
    title: "Failback Aborted",
    description: detail,
    color: COLOR_AMBER,
    fields: [{ name: "Source", value: source, inline: true }],
  });
}

export interface DdnsSyncResult {
  ok: boolean;
  error?: string;
  dnsSynced: string[];
  dnsSyncError: string | null;
}

async function reportDnsSyncFailure(
  env: WorkerEnv,
  stub: FailoverStateMachine,
  {
    connectingIp,
    domains,
    error,
    now,
    lastDnsErrorNotifyMs,
    schedule,
  }: {
    connectingIp: string;
    domains: string[];
    error: unknown;
    now: number;
    lastDnsErrorNotifyMs: number | null;
    schedule?: (promise: Promise<unknown>) => void;
  },
): Promise<string> {
  const dnsSyncError = error instanceof Error ? error.message : String(error);
  await stub.appendEvent("dns_error", dnsSyncError).catch(() => {});
  const shouldNotify =
    lastDnsErrorNotifyMs === null || now - lastDnsErrorNotifyMs >= DNS_ERROR_NOTIFY_COOLDOWN_MS;
  if (shouldNotify) {
    await stub.patchState({ lastDnsErrorNotifyMs: now });
    const notification = notifyDiscord(env, {
      title: "DDNS Sync Failed",
      description: dnsSyncError,
      color: COLOR_AMBER,
      fields: [
        { name: "Target IP", value: connectingIp, inline: true },
        { name: "Domains", value: domains.join(", ") || "none", inline: false },
      ],
    });
    if (schedule !== undefined) {
      schedule(notification);
    } else {
      await notification;
    }
  }
  return dnsSyncError;
}

export async function syncSbcDdns(
  env: WorkerEnv,
  stub: FailoverStateMachine,
  {
    connectingIp,
    now,
    needSbcSync,
    needProdSync,
    lastDnsErrorNotifyMs,
    schedule,
  }: {
    connectingIp: string | null;
    now: number;
    needSbcSync: boolean;
    needProdSync: boolean;
    lastDnsErrorNotifyMs: number | null;
    schedule?: (promise: Promise<unknown>) => void;
  },
): Promise<DdnsSyncResult> {
  if (connectingIp === null || (!needSbcSync && !needProdSync)) {
    return { ok: true, dnsSynced: [], dnsSyncError: null };
  }

  const domainsToSync = [
    ...(needSbcSync && env.SBC_DNS_HOST ? [env.SBC_DNS_HOST] : []),
    ...(needProdSync ? prodDomains(env) : []),
  ];
  try {
    const dnsSynced = await updateDnsRecords(env, domainsToSync, connectingIp);
    const latest = await stub.getState();
    if (needProdSync && latest.mode === "FAILOVER") {
      // Failover won the race while DDNS was in flight; restore prod DNS to GCE.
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
    return { ok: true, dnsSynced, dnsSyncError: null };
  } catch (err) {
    // Leave sbcSyncedIp/prodSyncedIp unchanged so the next heartbeat retries DDNS automatically.
    const dnsSyncError = await reportDnsSyncFailure(env, stub, {
      connectingIp,
      domains: domainsToSync,
      error: err,
      now,
      lastDnsErrorNotifyMs,
      schedule,
    });
    return { ok: false, error: dnsSyncError, dnsSynced: [], dnsSyncError };
  }
}

export async function syncGcpDdns(
  env: WorkerEnv,
  stub: FailoverStateMachine,
  {
    connectingIp,
    now,
    lastDnsErrorNotifyMs,
    schedule,
  }: {
    connectingIp: string;
    now: number;
    lastDnsErrorNotifyMs: number | null;
    schedule?: (promise: Promise<unknown>) => void;
  },
): Promise<DdnsSyncResult> {
  const host = gcpDnsHost(env);
  const domains = [host];
  const initialState = await stub.getState();
  if (initialState.transition === "failing_back") {
    return { ok: false, error: "failing_back", dnsSynced: [], dnsSyncError: null };
  }
  try {
    const dnsSynced = await updateDnsRecords(env, domains, connectingIp);
    const latest = await stub.getState();
    if (latest.transition === "failing_back") {
      await parkGcpDnsAfterAbortedSync(env, stub, host, "failing_back");
      return { ok: false, error: "failing_back", dnsSynced: [], dnsSyncError: null };
    }
    if (latest.mode !== "FAILOVER" && latest.transition !== "failing_over") {
      await parkGcpDnsAfterAbortedSync(env, stub, host, "mode_changed");
      return { ok: false, error: "mode_changed", dnsSynced: [], dnsSyncError: null };
    }
    await stub.patchState({ gcpSyncedIp: connectingIp, lastDnsErrorNotifyMs: null });
    if (dnsSynced.length > 0) {
      await stub.appendEvent("ddns", `${dnsSynced.join(", ")} -> ${connectingIp}`).catch(() => {});
    }
    return { ok: true, dnsSynced, dnsSyncError: null };
  } catch (err) {
    const dnsSyncError = await reportDnsSyncFailure(env, stub, {
      connectingIp,
      domains,
      error: err,
      now,
      lastDnsErrorNotifyMs,
      schedule,
    });
    return { ok: false, error: dnsSyncError, dnsSynced: [], dnsSyncError };
  }
}

export async function clearGcpDdns(
  env: WorkerEnv,
  stub: FailoverStateMachine,
  source: string,
): Promise<void> {
  const host = gcpDnsHost(env);
  await updateDnsRecords(env, [host], GCP_PARKED_IP);
  await stub.patchState({ gcpSyncedIp: null });
  await stub.appendEvent("ddns", `${host} -> ${GCP_PARKED_IP} (parked, ${source})`).catch(() => {});
}

async function clearGcpDdnsBestEffort(
  env: WorkerEnv,
  stub: FailoverStateMachine,
  source: string,
): Promise<void> {
  try {
    await clearGcpDdns(env, stub, source);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error(`Failed to clear GCP DDNS (${source}): ${reason}`);
    await stub.appendEvent("dns_error", `clear_gcp_ddns: ${reason}`).catch(() => {});
    await notifyDiscord(env, {
      title: "GCP DNS Cleanup Failed",
      description: reason,
      color: COLOR_AMBER,
      fields: [{ name: "Source", value: source, inline: true }],
    });
  }
}

export async function performFailover(
  env: WorkerEnv,
  stub: FailoverStateMachine,
  pingAgeMs: number,
  { dryRun, failoverAfterMs }: { dryRun: boolean; failoverAfterMs: number },
): Promise<FailoverOutcome> {
  const pingAgeSec = Math.floor(pingAgeMs / 1000);
  if (dryRun) {
    return { action: "failover", dryRun: true, pingAgeSec };
  }

  const cas = await stub.tryStartTransition("NORMAL", "failing_over");
  if (!cas.ok) {
    return { action: "noop", reason: "transition_in_progress", mode: cas.state.mode, dryRun: false };
  }
  let updatedProdDomains: string[] = [];
  let prodRollbackIp: string | null = null;
  let gcpHostUpdated = false;
  try {
    const token = await getGcpAccessToken(env);
    let gce = await getGceInstance(env, token);
    if (gce.status !== "RUNNING" && gce.status !== "PROVISIONING" && gce.status !== "STAGING") {
      await postGceAction(env, token, "start");
    }
    gce = await waitForGce(env, token, (i) => i.status === "RUNNING" && Boolean(i.externalIp));
    if (gce.status !== "RUNNING" || !gce.externalIp) {
      await stub.patchState({ transitionLockUntilMs: null });
      // Keep transition="failing_over" so /health and /status reflect in-progress boot until next alarm.
      return { action: "failover_pending", dryRun: false, gceStatus: gce.status };
    }

    const current = await stub.getState();
    const currentPingAgeMs = current.lastPingMs !== null ? Date.now() - current.lastPingMs : Infinity;
    if (currentPingAgeMs < failoverAfterMs) {
      const gceNow = await getGceInstance(env, token);
      if (gceNow.status !== "TERMINATED" && gceNow.status !== "STOPPING") {
        try {
          await postGceAction(env, token, "stop");
        } catch (err) {
          await stub.patchState({ transitionLockUntilMs: null }).catch(() => {});
          const reason = err instanceof Error ? err.message : String(err);
          await stub
            .appendEvent("abort_failover", `SBC recovered; GCE stop failed: ${reason}`)
            .catch(() => {});
          return { action: "failover_pending", dryRun: false, gceStatus: gceNow.status };
        }
      }
      await restoreProdDnsIfChanged(env, stub, "abort_failover", current.sbcIp);
      await clearGcpDdnsBestEffort(env, stub, "abort_failover");
      await stub.patchState({ transition: null, transitionLockUntilMs: null, gcpSyncedIp: null });
      await stub.syncAlarm();
      await stub
        .appendEvent("abort_failover", "SBC recovered before DNS cutover; stopped GCE")
        .catch(() => {});
      return { action: "abort_failover", dryRun: false };
    }

    const gcpHost = gcpDnsHost(env);
    const prodTargets = prodDomains(env);
    prodRollbackIp = current.sbcIp;
    updatedProdDomains = await updateDnsRecordsWithRollback(
      env,
      prodTargets,
      gce.externalIp,
      prodRollbackIp,
    );
    if (current.gcpSyncedIp !== gce.externalIp) {
      await updateDnsRecords(env, [gcpHost], gce.externalIp);
      gcpHostUpdated = true;
    }
    await stub.patchState({
      mode: "FAILOVER",
      modeChangedAtMs: Date.now(),
      transition: null,
      transitionLockUntilMs: null,
      gceIp: gce.externalIp,
      gcpSyncedIp: gce.externalIp,
      prodSyncedIp: null,
      recoveredSinceMs: null,
      lastAction: "failover",
      lastActionAt: new Date().toISOString(),
    });
    updatedProdDomains = [];
    gcpHostUpdated = false;
    await stub.syncAlarm();
    await stub.appendEvent("failover", `SBC -> GCP · ${gce.externalIp}`).catch(() => {});

    await notifyDiscord(env, {
      title: "Failover Activated",
      description: "Switched to GCP after SBC disconnect.",
      color: COLOR_RED,
      fields: [
        { name: "GCP IP", value: gce.externalIp, inline: true },
        { name: "Last Seen", value: `${formatDuration(pingAgeSec)} ago`, inline: true },
      ],
    });
    return { action: "failover", dryRun: false, gceIp: gce.externalIp };
  } catch (err) {
    await rollbackDnsRecords(env, updatedProdDomains, prodRollbackIp);
    if (gcpHostUpdated) {
      await clearGcpDdnsBestEffort(env, stub, "abort_failover");
    }
    await stub.patchState({ transition: null, transitionLockUntilMs: null }).catch(() => {});
    throw err;
  }
}

export async function performFailback(
  env: WorkerEnv,
  stub: FailoverStateMachine,
  state: FailoverSnapshot,
  now: number,
  {
    dryRun,
    failoverAfterMs,
    failbackStableMs,
  }: { dryRun: boolean; failoverAfterMs?: number; failbackStableMs?: number },
): Promise<FailoverOutcome> {
  if (!state.sbcIp) {
    return { action: "noop", reason: "missing_sbc_ip", mode: state.mode, dryRun };
  }
  if (!isIpv4(state.sbcIp)) {
    return { action: "noop", reason: "invalid_sbc_ipv4", mode: state.mode, dryRun };
  }
  const stableSec = Math.floor((now - (state.recoveredSinceMs ?? 0)) / 1000);
  if (dryRun) {
    return { action: "failback", dryRun: true, sbcIp: state.sbcIp, stableSec };
  }

  const cas = await stub.tryStartTransition("FAILOVER", "failing_back");
  if (!cas.ok) {
    return { action: "noop", reason: "transition_in_progress", mode: cas.state.mode, dryRun: false };
  }
  const config = loadConfig(env);
  const attemptFailoverAfterMs = failoverAfterMs ?? config.failoverAfterSec * 1000;
  const attemptFailbackStableMs = failbackStableMs ?? config.failbackStableSec * 1000;
  let updatedProdDomains: string[] = [];
  let prodRollbackIp: string | null = state.gceIp;
  try {
    const token = await getGcpAccessToken(env);
    let gce = await getGceInstance(env, token);
    if (gce.status !== "TERMINATED" && gce.status !== "STOPPING") {
      await postGceAction(env, token, "stop");
    }
    // STONITH: confirm GCE is TERMINATED before restoring DNS to the SBC.
    gce = await waitForGce(env, token, (i) => i.status === "TERMINATED");
    if (gce.status !== "TERMINATED") {
      await stub.patchState({ transitionLockUntilMs: null });
      return { action: "failback_pending", dryRun: false, gceStatus: gce.status };
    }

    const latest = await stub.getState();
    const recheckNow = Date.now();
    const latestPingAgeMs = latest.lastPingMs !== null ? recheckNow - latest.lastPingMs : Infinity;
    const latestRecoveredAgeMs =
      latest.recoveredSinceMs !== null ? recheckNow - latest.recoveredSinceMs : null;
    const canFailback =
      latestRecoveredAgeMs !== null &&
      latestRecoveredAgeMs >= attemptFailbackStableMs &&
      latestPingAgeMs < attemptFailoverAfterMs;
    if (!canFailback) {
      await abortFailbackToNormal(env, stub, {
        source: "perform_failback",
        detail: "SBC dropped or became unstable during failback; reverting to NORMAL for failover",
      });
      return { action: "noop", reason: "sbc_dropped_during_failback", mode: "NORMAL", dryRun: false };
    }

    const targetSbcIp = latest.sbcIp ?? state.sbcIp;
    if (!isIpv4(targetSbcIp)) {
      await stub.patchState({ transition: null, transitionLockUntilMs: null });
      await stub.syncAlarm();
      return { action: "noop", reason: "invalid_sbc_ipv4", mode: "FAILOVER", dryRun: false };
    }
    await stub.closeSockets("gcp", "vm_stopped");
    prodRollbackIp = latest.gceIp ?? state.gceIp ?? gce.externalIp;
    updatedProdDomains = await updateDnsRecordsWithRollback(
      env,
      prodDomains(env),
      targetSbcIp,
      prodRollbackIp,
    );
    await clearGcpDdns(env, stub, "failback");
    await stub.patchState({
      mode: "NORMAL",
      modeChangedAtMs: Date.now(),
      transition: null,
      transitionLockUntilMs: null,
      gceIp: null,
      gcpSyncedIp: null,
      prodSyncedIp: targetSbcIp,
      recoveredSinceMs: null,
      lastAction: "failback",
      lastActionAt: new Date().toISOString(),
    });
    updatedProdDomains = [];
    await stub.syncAlarm();
    await stub.appendEvent("failback", `GCP -> SBC · ${targetSbcIp}`).catch(() => {});

    await notifyDiscord(env, {
      title: "Failback Completed",
      description: "Stopped GCP and restored traffic to SBC.",
      color: COLOR_GREEN,
      fields: [
        { name: "SBC IP", value: targetSbcIp, inline: true },
        { name: "Stable For", value: formatDuration(stableSec), inline: true },
      ],
    });
    return { action: "failback", dryRun: false, sbcIp: targetSbcIp };
  } catch (err) {
    await rollbackDnsRecords(env, updatedProdDomains, prodRollbackIp);
    await stub.patchState({ transition: null, transitionLockUntilMs: null }).catch(() => {});
    throw err;
  }
}

export async function evaluateFailover(
  env: WorkerEnv,
  { dryRun, stub: providedStub }: { dryRun: boolean; stub?: FailoverStateMachine },
): Promise<FailoverOutcome> {
  const { failoverAfterSec, failbackStableSec } = loadConfig(env);
  const failoverAfterMs = failoverAfterSec * 1000;
  const failbackStableMs = failbackStableSec * 1000;
  const stub = providedStub ?? getFailoverStub(env);
  let state = await stub.getState();
  const now = Date.now();
  if (!state.autoFailover) {
    if (state.autoResumeAtMs !== null && now >= state.autoResumeAtMs) {
      state = await stub.patchState({ autoFailover: true, autoResumeAtMs: null });
      await stub.appendEvent("auto", "Resumed (TTL expired)").catch(() => {});
    } else {
      return { action: "noop", reason: "auto_failover_disabled", mode: state.mode, autoFailover: false, dryRun };
    }
  }
  if (state.lastPingMs === null) {
    return { action: "noop", reason: "no_ping_received", mode: state.mode, dryRun };
  }

  const pingAgeMs = now - state.lastPingMs;

  if (state.mode === "NORMAL") {
    if (pingAgeMs >= failoverAfterMs) {
      return performFailover(env, stub, pingAgeMs, { dryRun, failoverAfterMs });
    }
    if (state.transition === "failing_over") {
      if (!dryRun) {
        const token = await getGcpAccessToken(env);
        const gce = await getGceInstance(env, token);
        if (gce.status !== "TERMINATED" && gce.status !== "STOPPING") {
          await postGceAction(env, token, "stop");
        }
        await restoreProdDnsIfChanged(env, stub, "abort_failover", state.sbcIp);
        await clearGcpDdnsBestEffort(env, stub, "abort_failover");
        await stub.patchState({ transition: null, transitionLockUntilMs: null, gcpSyncedIp: null });
        await stub.syncAlarm();
        await stub.appendEvent("abort_failover", "SBC recovered before GCE ready; stopped GCE").catch(() => {});
      }
      return { action: "abort_failover", dryRun, pingAgeSec: Math.floor(pingAgeMs / 1000) };
    }
  }

  if (state.mode === "FAILOVER") {
    const canFailback =
      pingAgeMs < failoverAfterMs &&
      state.recoveredSinceMs !== null &&
      now - state.recoveredSinceMs >= failbackStableMs;
    if (!canFailback && state.transition === "failing_back") {
      if (!dryRun) {
        await abortFailbackToNormal(env, stub, {
          source: "evaluate_failover",
          detail: "SBC dropped or became unstable during failback; reverting to NORMAL for failover",
        });
      }
      return {
        action: "noop",
        reason: pingAgeMs >= failoverAfterMs ? "sbc_still_down" : "awaiting_stable_recovery",
        mode: dryRun ? state.mode : "NORMAL",
        dryRun,
      };
    }
    if (pingAgeMs >= failoverAfterMs) {
      if (!dryRun && state.recoveredSinceMs !== null) {
        await stub.patchState({ transition: null, transitionLockUntilMs: null, recoveredSinceMs: null });
      }
      return { action: "noop", reason: "sbc_still_down", mode: state.mode, dryRun };
    }
    if (canFailback) {
      return performFailback(env, stub, state, now, { dryRun, failoverAfterMs, failbackStableMs });
    }
    return { action: "noop", reason: "awaiting_stable_recovery", mode: state.mode, dryRun };
  }

  return { action: "noop", reason: "healthy", mode: state.mode, pingAgeSec: Math.floor(pingAgeMs / 1000), dryRun };
}
