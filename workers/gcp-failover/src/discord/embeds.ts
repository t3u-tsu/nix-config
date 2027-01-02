import { DISCORD_API_BASE, FETCH_TIMEOUT_MS, loadConfig } from "../config.ts";
import { evaluateFailover } from "../failover.ts";
import { formatDuration, formatLoad, formatRam, formatServices } from "../lib/format.ts";
import { getFailoverStub } from "../state.ts";
import { collectLiveStatus, computeSbcLiveness } from "../status.ts";
import type {
  AgentRole,
  DiscordEmbed,
  DiscordEmbedField,
  DiscordNotification,
  DiscordWebhookEditPayload,
  FailoverOutcome,
  LiveDnsStatus,
  LiveSbcStatus,
  ServiceHealthState,
  WorkerEnv,
} from "../types.ts";

export const COLOR_GREEN = 0x2ecc71;
export const COLOR_BLUE = 0x3498db;
export const COLOR_AMBER = 0xf39c12;
export const COLOR_RED = 0xe74c3c;

const DISCORD_FIELD_VALUE_MAX = 1024;

function clampFields(fields: DiscordEmbedField[]): DiscordEmbedField[] {
  return fields.map((field) => ({
    ...field,
    value: field.value.slice(0, DISCORD_FIELD_VALUE_MAX),
  }));
}

export async function editDiscordOriginalResponse(
  applicationId: string,
  token: string,
  payload: DiscordWebhookEditPayload,
): Promise<void> {
  const res = await fetch(`${DISCORD_API_BASE}/webhooks/${applicationId}/${token}/messages/@original`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    console.error(`Discord webhook follow-up failed (${res.status}): ${await res.text()}`);
  }
}

const GCE_STATUS_LABELS: Record<string, string> = {
  TERMINATED: "⚫ Stopped",
  RUNNING: "🟢 Running",
  PROVISIONING: "🟡 Starting",
  STAGING: "🟡 Starting",
  STOPPING: "🟡 Stopping",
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
            fields: clampFields(fields),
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
      return "🟢 Online";
    case "disconnected":
      return sbc.failoverInSec !== null
        ? `🟡 Disconnected (failover in ${formatDuration(sbc.failoverInSec)})`
        : "🟡 Disconnected";
    case "offline":
      return sbc.ageSec !== null ? `🔴 Offline (${formatDuration(sbc.ageSec)} ago)` : "🔴 Offline";
    case "recovering":
      return `🟡 Recovering (${formatDuration(sbc.recoverStableSec)} / ${formatDuration(failbackStableSec)})`;
    case "unknown":
      return "🟡 Unknown";
  }
}

function formatDnsSummary(dns: LiveDnsStatus): string {
  if (dns.error !== null) return "🔴 Unavailable";
  if (dns.records.length === 0) return "No records";
  return dns.records
    .slice(0, 5)
    .map((r) => `${r.synced ? "🟢" : "🔴"} \`${r.name}\` -> \`${r.ip ?? "none"}\``)
    .join("\n");
}

function formatActiveHostLabel(health: ServiceHealthState): string {
  switch (health.status) {
    case "healthy":
      return "🟢 SBC";
    case "failover":
      return "🔴 GCP";
    case "switching_to_gcp":
      return "🟡 SBC -> GCP";
    case "switching_to_sbc":
      return "🟡 GCP -> SBC";
    case "down":
      if (health.mode === "NORMAL") {
        return health.sbcStatus === "disconnected"
          ? "🟡 DOWN (SBC disconnected)"
          : `🔴 DOWN (SBC ${health.sbcStatus})`;
      }
      return health.sbcStatus === "offline" ? "🔴 DOWN (SBC & GCP offline)" : "🔴 DOWN (GCP offline)";
  }
}

function healthEmbedColor(health: ServiceHealthState): number {
  switch (health.status) {
    case "healthy":
      return COLOR_GREEN;
    case "switching_to_gcp":
    case "switching_to_sbc":
      return COLOR_AMBER;
    case "down":
      return health.mode === "NORMAL" && health.sbcStatus === "disconnected" ? COLOR_AMBER : COLOR_RED;
    case "failover":
      return COLOR_RED;
  }
}

export async function buildStatusEmbed(env: WorkerEnv): Promise<DiscordEmbed> {
  const { report, health } = await collectLiveStatus(env, { includeMetrics: false });
  const { sbc, gcp, dns, thresholds } = report;

  const autoText = report.autoFailover
    ? "🟢 Enabled"
    : report.nextAction.kind === "auto_resume"
      ? `🟡 Disabled (resumes in ${formatDuration(report.nextAction.inSec)})`
      : "🔴 Disabled";
  const modeDurationText = health.modeDurationSec !== null ? formatDuration(health.modeDurationSec) : "n/a";
  const sbcLabel = formatSbcStatusLabel(sbc, thresholds.failbackStableSec);
  const gcpStatus =
    gcp.error !== null ? "🔴 Unavailable" : (GCE_STATUS_LABELS[gcp.gceStatus] ?? gcp.gceStatus);

  return {
    title: "Status",
    fields: clampFields([
      { name: "Active", value: formatActiveHostLabel(health), inline: true },
      { name: "Auto-Failover", value: autoText, inline: true },
      { name: "Mode Duration", value: modeDurationText, inline: true },
      { name: "SBC", value: sbc.ip ? `${sbcLabel}\n\`${sbc.ip}\`` : sbcLabel, inline: true },
      { name: "GCP", value: gcp.gceIp ? `${gcpStatus}\n\`${gcp.gceIp}\`` : gcpStatus, inline: true },
      { name: "DNS", value: formatDnsSummary(dns), inline: false },
    ]),
    color: healthEmbedColor(health),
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
    let statusText = "🔴 Offline";
    let color = COLOR_RED;
    if (targetHost === "sbc") {
      const liveness = computeSbcLiveness(state, false, Date.now(), loadConfig(env));
      if (liveness.status === "disconnected") {
        statusText =
          liveness.failoverInSec !== null
            ? `🟡 Disconnected (failover in ${formatDuration(liveness.failoverInSec)})`
            : "🟡 Disconnected";
        color = COLOR_AMBER;
      } else if (liveness.status === "unknown") {
        statusText = "🟡 Unknown";
        color = COLOR_AMBER;
      }
    }
    return {
      title: "System",
      fields: clampFields([
        { name: "Host", value: targetHost.toUpperCase(), inline: true },
        { name: "Status", value: statusText, inline: true },
      ]),
      color,
      timestamp: new Date().toISOString(),
    };
  }

  const metrics = live.metrics;
  if (metrics === null) {
    return {
      title: "System",
      fields: clampFields([
        { name: "Host", value: targetHost.toUpperCase(), inline: true },
        { name: "Status", value: live.timedOut ? "🟡 Metrics timed out" : "🟡 No live metrics", inline: true },
      ]),
      color: COLOR_AMBER,
      timestamp: new Date().toISOString(),
    };
  }

  return {
    title: "System",
    fields: clampFields([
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
    ]),
    color: COLOR_GREEN,
    timestamp: metrics.reportedAtIso,
  };
}

export async function buildFailoverEmbed(env: WorkerEnv, dryRun: boolean): Promise<DiscordEmbed> {
  const result: FailoverOutcome = await evaluateFailover(env, { dryRun });
  const reasonMap: Record<string, string> = {
    healthy: "Healthy",
    auto_failover_disabled: "Auto-failover disabled",
    no_ping_received: "SBC never connected",
    sbc_still_down: "SBC unreachable",
    awaiting_stable_recovery: "Awaiting stable recovery",
    missing_sbc_ip: "SBC IP unknown",
    invalid_sbc_ipv4: "Invalid SBC IPv4",
    sbc_dropped_during_failback: "SBC dropped during failback",
  };

  let summaryText: string;
  if (result.action === "failover") {
    summaryText = result.dryRun
      ? `Would fail over: SBC -> GCP · last seen ${formatDuration(result.pingAgeSec)} ago`
      : `Failed over: SBC -> GCP · \`${result.gceIp}\``;
  } else if (result.action === "failback") {
    summaryText = result.dryRun
      ? `Would fail back: GCP -> SBC · stable for ${formatDuration(result.stableSec)}`
      : `Failed back: GCP -> SBC · \`${result.sbcIp}\``;
  } else if (result.action === "abort_failover") {
    summaryText = result.dryRun
      ? "Would abort pending failover"
      : "Aborted pending failover · stopped GCP";
  } else if (result.action === "failover_pending" || result.action === "failback_pending") {
    summaryText = `In progress · GCP \`${result.gceStatus}\``;
  } else {
    const mappedReason =
      result.reason !== undefined && result.reason in reasonMap ? reasonMap[result.reason] : undefined;
    const reasonText = mappedReason ?? String(result.reason ?? "None");
    const extra =
      result.reason !== "healthy" && result.pingAgeSec !== undefined
        ? ` · last seen ${formatDuration(result.pingAgeSec)} ago`
        : "";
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
    fields: clampFields([{ name: "Result", value: summaryText, inline: false }]),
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
      "`/torii status`: Show SBC, GCP, and DNS status",
      "`/torii sys [host]`: Show host metrics and services",
      "`/torii log`: Show recent events",
      "`/torii auto <enabled>`: Toggle automatic failover",
      "`/torii failover [dry_run]`: Evaluate failover now",
      "`/torii help`: List commands",
    ].join("\n"),
    color: COLOR_BLUE,
  };
}
