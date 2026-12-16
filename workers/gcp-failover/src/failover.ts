import { getGcpAccessToken, getGceInstance, postGceAction, waitForGce } from "./clients/gcp.ts";
import { prodDomains, updateDnsRecords } from "./clients/cloudflare.ts";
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

export interface SbcDdnsSyncResult {
  dnsSynced: string[];
  dnsSyncError: string | null;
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
): Promise<SbcDdnsSyncResult> {
  if (connectingIp === null || (!needSbcSync && !needProdSync)) {
    return { dnsSynced: [], dnsSyncError: null };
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
    return { dnsSynced, dnsSyncError: null };
  } catch (err) {
    // Leave sbcSyncedIp/prodSyncedIp unchanged so the next heartbeat retries DDNS automatically.
    const dnsSyncError = err instanceof Error ? err.message : String(err);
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
          { name: "Domains", value: domainsToSync.join(", ") || "none", inline: false },
        ],
      });
      if (schedule !== undefined) {
        schedule(notification);
      } else {
        await notification;
      }
    }
    return { dnsSynced: [], dnsSyncError };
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
  try {
    const token = await getGcpAccessToken(env);
    let gce = await getGceInstance(env, token);
    if (gce.status !== "RUNNING" && gce.status !== "PROVISIONING" && gce.status !== "STAGING") {
      await postGceAction(env, token, "start");
    }
    gce = await waitForGce(env, token, (i) => i.status === "RUNNING" && Boolean(i.externalIp));
    if (gce.status !== "RUNNING" || !gce.externalIp) {
      await stub.patchState({ transitionLockUntilMs: null });
      // Keep transition="failing_over" so /health and /status reflect in-progress boot until next cron.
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
      await stub.patchState({ transition: null, transitionLockUntilMs: null, gcpMetrics: null });
      await stub.syncAlarm();
      await stub
        .appendEvent("abort_failover", "SBC recovered before DNS cutover; stopped GCE")
        .catch(() => {});
      return { action: "abort_failover", dryRun: false };
    }

    await updateDnsRecords(env, prodDomains(env), gce.externalIp);
    await stub.patchState({
      mode: "FAILOVER",
      modeChangedAtMs: Date.now(),
      transition: null,
      transitionLockUntilMs: null,
      gceIp: gce.externalIp,
      prodSyncedIp: null,
      recoveredSinceMs: null,
      lastAction: "failover",
      lastActionAt: new Date().toISOString(),
    });
    await stub.syncAlarm();
    await stub.appendEvent("failover", `SBC -> GCP · ${gce.externalIp}`).catch(() => {});

    await notifyDiscord(env, {
      title: "Failover Activated",
      description: "Switched to GCP after SBC heartbeat timeout.",
      color: COLOR_RED,
      fields: [
        { name: "GCP IP", value: gce.externalIp, inline: true },
        { name: "Last Ping", value: `${formatDuration(pingAgeSec)} ago`, inline: true },
      ],
    });
    return { action: "failover", dryRun: false, gceIp: gce.externalIp };
  } catch (err) {
    await stub.patchState({ transition: null, transitionLockUntilMs: null }).catch(() => {});
    throw err;
  }
}

export async function performFailback(
  env: WorkerEnv,
  stub: FailoverStateMachine,
  state: FailoverSnapshot,
  now: number,
  { dryRun }: { dryRun: boolean },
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

    await updateDnsRecords(env, prodDomains(env), state.sbcIp);
    await stub.patchState({
      mode: "NORMAL",
      modeChangedAtMs: Date.now(),
      transition: null,
      transitionLockUntilMs: null,
      gceIp: null,
      gcpMetrics: null,
      prodSyncedIp: state.sbcIp,
      recoveredSinceMs: null,
      lastAction: "failback",
      lastActionAt: new Date().toISOString(),
    });
    await stub.syncAlarm();
    await stub.appendEvent("failback", `GCP -> SBC · ${state.sbcIp}`).catch(() => {});

    await notifyDiscord(env, {
      title: "Failback Completed",
      description: "Stopped GCP and restored traffic to SBC.",
      color: COLOR_GREEN,
      fields: [
        { name: "SBC IP", value: state.sbcIp, inline: true },
        { name: "Stable For", value: formatDuration(stableSec), inline: true },
      ],
    });
    return { action: "failback", dryRun: false, sbcIp: state.sbcIp };
  } catch (err) {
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
        await stub.patchState({ transition: null, transitionLockUntilMs: null, gcpMetrics: null });
        await stub.syncAlarm();
        await stub.appendEvent("abort_failover", "SBC recovered before GCE ready; stopped GCE").catch(() => {});
      }
      return { action: "abort_failover", dryRun, pingAgeSec: Math.floor(pingAgeMs / 1000) };
    }
  }

  if (state.mode === "FAILOVER") {
    if (pingAgeMs >= failoverAfterMs) {
      if (state.transition === "failing_back" || state.recoveredSinceMs !== null) {
        await stub.patchState({ transition: null, transitionLockUntilMs: null, recoveredSinceMs: null });
      }
      return { action: "noop", reason: "sbc_still_down", mode: state.mode, dryRun };
    }
    if (state.recoveredSinceMs !== null && now - state.recoveredSinceMs >= failbackStableMs) {
      return performFailback(env, stub, state, now, { dryRun });
    }
    return { action: "noop", reason: "awaiting_stable_recovery", mode: state.mode, dryRun };
  }

  return { action: "noop", reason: "healthy", mode: state.mode, pingAgeSec: Math.floor(pingAgeMs / 1000), dryRun };
}
