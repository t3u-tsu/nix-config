import type { HostMetrics } from "../types.ts";

export function isIpv4(ip: unknown): ip is string {
  if (typeof ip !== "string" || !/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) return false;
  return ip.split(".").every((octet) => Number(octet) <= 255);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function formatDuration(sec: number | null | undefined): string {
  if (sec === null || sec === undefined) return "n/a";
  const total = Math.max(0, Math.floor(sec));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

export function formatLoad(load: number[] | string | null): string {
  if (Array.isArray(load)) {
    const labels = ["1m", "5m", "15m"];
    return load.map((n, i) => (labels[i] ? `${labels[i]} ${n.toFixed(2)}` : n.toFixed(2))).join(" / ");
  }
  if (typeof load === "string") return load;
  return "n/a";
}

export function formatRam(metrics: HostMetrics): string {
  if (metrics.memTotalMb === null || metrics.memAvailMb === null) return "n/a";
  const usedMb = Math.max(0, Math.round(metrics.memTotalMb - metrics.memAvailMb));
  const totalMb = Math.round(metrics.memTotalMb);
  const pct = totalMb > 0 ? Math.round((usedMb / totalMb) * 100) : 0;
  return `${usedMb} / ${totalMb} MB — ${pct}%`;
}

export function formatServices(services: Record<string, string | boolean> | null | undefined): string {
  if (!services) return "n/a";
  return Object.entries(services)
    .map(([name, status]) => (status === "active" ? `🟢 \`${name}\`` : `🔴 \`${name}\` — ${status}`))
    .join("\n");
}
