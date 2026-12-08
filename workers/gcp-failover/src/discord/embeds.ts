import { getGcpAccessToken, getGceInstance } from "../clients/gcp.ts";
import { DISCORD_API_BASE, FETCH_TIMEOUT_MS, loadConfig } from "../config.ts";
import { evaluateFailover } from "../failover.ts";
import { formatDuration, formatLoad, formatRam, formatServices } from "../lib/format.ts";
import { getFailoverStub, sanitizeMetrics } from "../state.ts";
import type { DiscordEmbed, DiscordNotification, FailoverOutcome, HostMetrics, WorkerEnv } from "../types.ts";

const AGENT_TIMEOUT_MS = 2500;

export const COLOR_GREEN = 0x2ecc71;
export const COLOR_BLUE = 0x3498db;
export const COLOR_AMBER = 0xf39c12;
export const COLOR_RED = 0xe74c3c;

const GCE_STATUS_LABELS: Record<string, string> = {
  TERMINATED: "Stopped",
  RUNNING: "Running",
  PROVISIONING: "Starting",
  STAGING: "Starting",
  STOPPING: "Stopping",
};

export async function notifyDiscord(env: WorkerEnv, notification: DiscordNotification): Promise<void> {
  const { title, description, color = COLOR_BLUE, fields = [] } = notification;
  if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_NOTIFY_CHANNEL_ID) return;
  try {
    const res = await fetch(`${DISCORD_API_BASE}/channels/${env.DISCORD_NOTIFY_CHANNEL_ID}/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        embeds: [
          {
            title,
            description: description !== null ? description.slice(0, 3800) : undefined,
            color,
            fields,
            timestamp: new Date().toISOString(),
          },
        ],
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.error(`Discord notification failed (${res.status}): ${await res.text()}`);
    }
  } catch (err) {
    console.error("Discord notification error:", err);
  }
}

export async function buildStatusEmbed(env: WorkerEnv): Promise<DiscordEmbed> {
  const state = await getFailoverStub(env).getState();
  const ageSec = state.lastPingMs !== null ? Math.floor((Date.now() - state.lastPingMs) / 1000) : null;
  const { failoverAfterSec, failbackStableSec } = loadConfig(env);

  let gcpStatus = "Unavailable";
  let gcpIp: string | null = null;
  try {
    const token = await getGcpAccessToken(env);
    const gce = await getGceInstance(env, token);
    gcpStatus = GCE_STATUS_LABELS[gce.status] ?? gce.status;
    gcpIp = gce.externalIp ?? null;
  } catch (err) {
    console.error("Discord /torii status GCE query failed:", err);
  }

  const activeHost =
    state.transition === "failing_over"
      ? "SBC -> GCP"
      : state.transition === "failing_back"
        ? "GCP -> SBC"
        : state.mode === "FAILOVER"
          ? "GCP"
          : "SBC";
  const autoText = state.autoFailover ? "Enabled" : "Disabled";
  let sbcStatus: string;
  if (state.lastPingMs === null) {
    sbcStatus = "Unknown";
  } else if (ageSec !== null && ageSec >= failoverAfterSec) {
    sbcStatus = "Offline";
  } else if (state.mode === "FAILOVER" && state.recoveredSinceMs !== null) {
    const stableSec = Math.max(0, Math.floor((Date.now() - state.recoveredSinceMs) / 1000));
    sbcStatus = `Recovering — ${formatDuration(stableSec)} / ${formatDuration(failbackStableSec)}`;
  } else {
    sbcStatus = "Online";
  }
  const sbcIp = state.sbcSyncedIp ?? state.sbcIp ?? null;
  const color = state.transition ? COLOR_AMBER : state.mode === "NORMAL" ? COLOR_GREEN : COLOR_RED;

  return {
    title: "Status",
    fields: [
      { name: "Active", value: activeHost, inline: true },
      { name: "Auto-Failover", value: autoText, inline: true },
      { name: "Last Ping", value: ageSec !== null ? `${formatDuration(ageSec)} ago` : "Never", inline: true },
      { name: "SBC", value: sbcIp ? `${sbcStatus}\n\`${sbcIp}\`` : sbcStatus, inline: true },
      { name: "GCP", value: gcpIp ? `${gcpStatus}\n\`${gcpIp}\`` : gcpStatus, inline: true },
    ],
    color,
    timestamp: new Date().toISOString(),
  };
}

export async function buildSysEmbed(env: WorkerEnv, requestedHost: string | null): Promise<DiscordEmbed> {
  const state = await getFailoverStub(env).getState();
  const targetHost = requestedHost || (state.mode === "FAILOVER" ? "gcp" : "sbc");
  let metrics: HostMetrics | null = null;
  let source = "Snapshot";

  if (targetHost === "sbc") {
    if (env.AGENT_URL && env.AGENT_TOKEN) {
      try {
        const baseUrl = env.AGENT_URL.replace(/\/+$/, "");
        const res = await fetch(`${baseUrl}/sys`, {
          headers: { Authorization: `Bearer ${env.AGENT_TOKEN}` },
          signal: AbortSignal.timeout(AGENT_TIMEOUT_MS),
        });
        if (res.ok) {
          metrics = sanitizeMetrics(await res.json(), Date.now());
          if (metrics) source = "Live";
        }
      } catch (err) {
        console.error("Live agent /sys fetch failed, falling back to snapshot:", err);
      }
    }
    if (!metrics) {
      metrics = state.sbcMetrics;
    }
  } else {
    metrics = state.gcpMetrics;
  }

  if (!metrics) {
    return {
      title: "System",
      fields: [
        { name: "Host", value: targetHost.toUpperCase(), inline: true },
        { name: "Status", value: "No metrics available", inline: true },
      ],
      color: COLOR_AMBER,
    };
  }

  return {
    title: "System",
    fields: [
      { name: "Host", value: (metrics.host ?? targetHost).toUpperCase(), inline: true },
      { name: "Uptime", value: formatDuration(metrics.uptimeSec), inline: true },
      {
        name: "CPU Temp",
        value: metrics.cpuTempC !== null ? `${metrics.cpuTempC.toFixed(1)} °C` : "n/a",
        inline: true,
      },
      { name: "Memory", value: formatRam(metrics), inline: true },
      {
        name: "Disk",
        value: metrics.diskUsedPct !== null ? `${metrics.diskUsedPct}%` : "n/a",
        inline: true,
      },
      { name: "Load Avg", value: formatLoad(metrics.load), inline: false },
      { name: "Services", value: formatServices(metrics.services), inline: false },
    ],
    color: source === "Live" ? COLOR_GREEN : COLOR_BLUE,
    footer: { text: source },
    timestamp: metrics.reportedAtIso ?? new Date().toISOString(),
  };
}

export async function buildFailoverEmbed(env: WorkerEnv, dryRun: boolean): Promise<DiscordEmbed> {
  const result: FailoverOutcome = await evaluateFailover(env, { dryRun });
  const reasonMap: Record<string, string> = {
    healthy: "Healthy",
    auto_failover_disabled: "Auto-failover disabled",
    no_ping_received: "No heartbeat received",
    sbc_still_down: "SBC still unreachable",
    awaiting_stable_recovery: "Awaiting stable SBC recovery",
    missing_sbc_ip: "SBC IP unknown",
    invalid_sbc_ipv4: "Invalid SBC IPv4",
  };

  let summaryText: string;
  if (result.action === "failover") {
    summaryText = result.dryRun
      ? `Would fail over: SBC -> GCP · last ping ${formatDuration(result.pingAgeSec)} ago`
      : `Failed over: SBC -> GCP · \`${result.gceIp}\``;
  } else if (result.action === "failback") {
    summaryText = result.dryRun
      ? `Would fail back: GCP -> SBC · stable for ${formatDuration(result.stableSec)}`
      : `Failed back: GCP -> SBC · \`${result.sbcIp}\``;
  } else if (result.action === "abort_failover") {
    summaryText = result.dryRun
      ? `Would abort pending failover · last ping ${formatDuration(result.pingAgeSec)} ago`
      : "Aborted pending failover · stopped GCP";
  } else if (result.action === "failover_pending" || result.action === "failback_pending") {
    summaryText = `In progress · GCP \`${result.gceStatus}\``;
  } else {
    const mappedReason =
      result.reason !== undefined && result.reason in reasonMap ? reasonMap[result.reason] : undefined;
    const reasonText = mappedReason ?? String(result.reason ?? "None");
    const extra = result.pingAgeSec !== undefined ? ` · last ping ${formatDuration(result.pingAgeSec)} ago` : "";
    summaryText = `No action · ${reasonText}${extra}`;
  }

  const color =
    result.action === "failover"
      ? COLOR_RED
      : result.action === "failback"
        ? COLOR_GREEN
        : COLOR_BLUE;

  return {
    title: dryRun ? "Failover Preview" : "Failover",
    fields: [{ name: "Result", value: summaryText, inline: false }],
    color,
    timestamp: new Date().toISOString(),
  };
}

export async function buildLogEmbed(env: WorkerEnv): Promise<DiscordEmbed> {
  const state = await getFailoverStub(env).getState();
  const events = state.events;
  if (events.length === 0) {
    return {
      title: "History",
      description: "No events recorded.",
      color: COLOR_BLUE,
    };
  }

  const lines: string[] = [];
  let totalLen = 0;
  for (const e of events) {
    const line = `<t:${e.ts}:d> <t:${e.ts}:T> \`${e.type}\` ${e.detail}`;
    const sep = lines.length > 0 ? 1 : 0;
    if (totalLen + sep + line.length > 3800) break;
    lines.push(line);
    totalLen += sep + line.length;
  }

  return {
    title: "History",
    description: lines.join("\n"),
    color: COLOR_BLUE,
  };
}

export function buildHelpEmbed(): DiscordEmbed {
  return {
    title: "Commands",
    description: [
      "`/torii status` — Active host, SBC/GCP status, and last ping",
      "`/torii sys [host]` — Host metrics and service status",
      "`/torii log` — Recent failover and DDNS events",
      "`/torii auto <enabled>` — Enable or disable automatic failover",
      "`/torii failover [dry_run]` — Run failover evaluation",
      "`/torii help` — Show this list",
    ].join("\n"),
    color: COLOR_BLUE,
  };
}
