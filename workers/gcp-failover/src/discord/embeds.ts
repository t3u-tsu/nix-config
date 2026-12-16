import { DISCORD_API_BASE, FETCH_TIMEOUT_MS, loadConfig } from "../config.ts";
import { evaluateFailover } from "../failover.ts";
import { formatDuration, formatLoad, formatRam, formatServices } from "../lib/format.ts";
import { getFailoverStub } from "../state.ts";
import { collectLiveStatus, computeSbcLiveness } from "../status.ts";
import type {
  AgentRole,
  DiscordEmbed,
  DiscordNotification,
  FailoverOutcome,
  LiveDnsStatus,
  LiveSbcStatus,
  WorkerEnv,
} from "../types.ts";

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

function formatSbcStatusLabel(sbc: LiveSbcStatus, failbackStableSec: number): string {
  switch (sbc.status) {
    case "online":
      return sbc.connected ? "Online (WS)" : "Online";
    case "disconnected":
      return sbc.failoverInSec !== null
        ? `Disconnected (failover in ${formatDuration(sbc.failoverInSec)})`
        : "Disconnected";
    case "offline":
      return "Offline";
    case "recovering":
      return `Recovering — ${formatDuration(sbc.recoverStableSec)} / ${formatDuration(failbackStableSec)}`;
    case "unknown":
      return "Unknown";
  }
}

function formatDnsSummary(dns: LiveDnsStatus): string {
  if (dns.error !== null) return "Unavailable";
  if (dns.records.length === 0) return "No records";
  const synced = dns.prodSynced && dns.sbcSynced;
  const header = synced ? "Synced" : "Drift";
  const lines = dns.records.slice(0, 4).map((r) => `${r.synced ? "🟢" : "🔴"} \`${r.name}\` -> \`${r.ip ?? "none"}\``);
  return `${header}\n${lines.join("\n")}`;
}

export async function buildStatusEmbed(env: WorkerEnv): Promise<DiscordEmbed> {
  const { report } = await collectLiveStatus(env);
  const { sbc, gcp, dns, thresholds } = report;

  const activeHost =
    report.activeHost === "sbc->gcp"
      ? "SBC -> GCP"
      : report.activeHost === "gcp->sbc"
        ? "GCP -> SBC"
        : report.activeHost.toUpperCase();
  const autoText = report.autoFailover ? "Enabled" : "Disabled";
  const sbcLabel = formatSbcStatusLabel(sbc, thresholds.failbackStableSec);
  const gcpStatus =
    gcp.error !== null ? "Unavailable" : (GCE_STATUS_LABELS[gcp.gceStatus] ?? gcp.gceStatus);
  const lastPingText = sbc.connected
    ? "Live (WS)"
    : sbc.ageSec !== null
      ? `${formatDuration(sbc.ageSec)} ago`
      : "Never";

  const color =
    report.transition !== null || sbc.status === "disconnected"
      ? COLOR_AMBER
      : report.mode === "NORMAL" && sbc.status === "online"
        ? COLOR_GREEN
        : COLOR_RED;

  return {
    title: "Status",
    fields: [
      { name: "Active", value: activeHost, inline: true },
      { name: "Auto-Failover", value: autoText, inline: true },
      { name: "Last Heartbeat", value: lastPingText, inline: true },
      { name: "SBC", value: sbc.ip ? `${sbcLabel}\n\`${sbc.ip}\`` : sbcLabel, inline: true },
      { name: "GCP", value: gcp.gceIp ? `${gcpStatus}\n\`${gcp.gceIp}\`` : gcpStatus, inline: true },
      { name: "DNS", value: formatDnsSummary(dns), inline: false },
    ],
    color,
    timestamp: report.nowIso,
  };
}

export async function buildSysEmbed(env: WorkerEnv, requestedHost: string | null): Promise<DiscordEmbed> {
  const stub = getFailoverStub(env);
  const state = await stub.getState();
  const targetHost: AgentRole =
    requestedHost === "sbc" || requestedHost === "gcp"
      ? requestedHost
      : state.mode === "FAILOVER"
        ? "gcp"
        : "sbc";

  const live = await stub.requestLiveMetrics(targetHost);
  if (!live.connected) {
    let statusText = "Offline";
    let color = COLOR_RED;
    if (targetHost === "sbc") {
      const liveness = computeSbcLiveness(state, false, Date.now(), loadConfig(env));
      if (liveness.status === "disconnected") {
        statusText =
          liveness.failoverInSec !== null
            ? `Disconnected (failover in ${formatDuration(liveness.failoverInSec)})`
            : "Disconnected";
        color = COLOR_AMBER;
      } else if (liveness.status === "unknown") {
        statusText = "Unknown";
        color = COLOR_AMBER;
      }
    }
    return {
      title: "System",
      fields: [
        { name: "Host", value: targetHost.toUpperCase(), inline: true },
        { name: "Status", value: statusText, inline: true },
      ],
      color,
      timestamp: new Date().toISOString(),
    };
  }

  const metrics = live.metrics;
  if (metrics === null) {
    return {
      title: "System",
      fields: [
        { name: "Host", value: targetHost.toUpperCase(), inline: true },
        { name: "Status", value: live.timedOut ? "Connected (metrics timed out)" : "No live metrics", inline: true },
      ],
      color: COLOR_AMBER,
      timestamp: new Date().toISOString(),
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
    color: COLOR_GREEN,
    footer: { text: "Live (WS)" },
    timestamp: metrics.reportedAtIso,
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
