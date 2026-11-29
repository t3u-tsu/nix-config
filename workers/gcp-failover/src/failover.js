import { getGcpAccessToken, getGceInstance, postGceAction, waitForGce } from "./clients/gcp.js";
import { prodDomains, updateDnsRecords } from "./clients/cloudflare.js";
import { COLOR_GREEN, COLOR_RED, notifyDiscord } from "./discord/embeds.js";
import { formatDuration, isIpv4 } from "./lib/format.js";
import { getFailoverStub } from "./state.js";

export async function performFailover(env, stub, pingAgeMs, { dryRun }) {
  const pingAgeSec = Math.floor(pingAgeMs / 1000);
  if (dryRun) {
    return { action: "failover", dryRun: true, pingAgeSec };
  }

  await stub.patchState({ transition: "failing_over" });
  try {
    const token = await getGcpAccessToken(env);
    let gce = await getGceInstance(env, token);
    if (gce.status !== "RUNNING" && gce.status !== "PROVISIONING" && gce.status !== "STAGING") {
      await postGceAction(env, token, "start");
    }
    gce = await waitForGce(env, token, (i) => i.status === "RUNNING" && Boolean(i.externalIp));
    if (gce.status !== "RUNNING" || !gce.externalIp) {
      // Keep transition="failing_over" so /health and /status reflect in-progress boot until next cron.
      return { action: "failover_pending", dryRun: false, gceStatus: gce.status };
    }

    await updateDnsRecords(env, prodDomains(env), gce.externalIp);
    await stub.patchState({
      mode: "FAILOVER",
      modeChangedAtMs: Date.now(),
      transition: null,
      gceIp: gce.externalIp,
      prodSyncedIp: null,
      recoveredSinceMs: null,
      lastAction: "failover",
      lastActionAt: new Date().toISOString(),
    });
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
    await stub.patchState({ transition: null }).catch(() => {});
    throw err;
  }
}

export async function performFailback(env, stub, state, now, { dryRun }) {
  if (!state.sbcIp) {
    return { action: "noop", reason: "missing_sbc_ip", mode: state.mode, dryRun };
  }
  if (!isIpv4(state.sbcIp)) {
    return { action: "noop", reason: "invalid_sbc_ipv4", mode: state.mode, dryRun };
  }
  const stableSec = Math.floor((now - state.recoveredSinceMs) / 1000);
  if (dryRun) {
    return { action: "failback", dryRun: true, sbcIp: state.sbcIp, stableSec };
  }

  await stub.patchState({ transition: "failing_back" });
  try {
    const token = await getGcpAccessToken(env);
    let gce = await getGceInstance(env, token);
    if (gce.status !== "TERMINATED" && gce.status !== "STOPPING") {
      await postGceAction(env, token, "stop");
    }
    // STONITH: confirm GCE is TERMINATED before restoring DNS to the SBC.
    gce = await waitForGce(env, token, (i) => i.status === "TERMINATED");
    if (gce.status !== "TERMINATED") {
      return { action: "failback_pending", dryRun: false, gceStatus: gce.status };
    }

    await updateDnsRecords(env, prodDomains(env), state.sbcIp);
    await stub.patchState({
      mode: "NORMAL",
      modeChangedAtMs: Date.now(),
      transition: null,
      gceIp: null,
      gcpMetrics: null,
      prodSyncedIp: state.sbcIp,
      recoveredSinceMs: null,
      lastAction: "failback",
      lastActionAt: new Date().toISOString(),
    });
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
    await stub.patchState({ transition: null }).catch(() => {});
    throw err;
  }
}

export async function evaluateFailover(env, { dryRun }) {
  const stub = getFailoverStub(env);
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
  const failoverAfterMs = Number(env.FAILOVER_AFTER_SEC || 180) * 1000;
  const failbackStableMs = Number(env.FAILBACK_STABLE_SEC || 300) * 1000;

  if (state.mode === "NORMAL") {
    if (pingAgeMs >= failoverAfterMs) {
      return performFailover(env, stub, pingAgeMs, { dryRun });
    }
    if (state.transition === "failing_over") {
      if (!dryRun) {
        const token = await getGcpAccessToken(env);
        const gce = await getGceInstance(env, token);
        if (gce.status !== "TERMINATED" && gce.status !== "STOPPING") {
          await postGceAction(env, token, "stop");
        }
        await stub.patchState({ transition: null, gcpMetrics: null });
        await stub.appendEvent("abort_failover", "SBC recovered before GCE ready; stopped GCE").catch(() => {});
      }
      return { action: "abort_failover", dryRun, pingAgeSec: Math.floor(pingAgeMs / 1000) };
    }
  }

  if (state.mode === "FAILOVER") {
    if (pingAgeMs >= failoverAfterMs) {
      if (state.transition === "failing_back" || state.recoveredSinceMs !== null) {
        await stub.patchState({ transition: null, recoveredSinceMs: null });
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
