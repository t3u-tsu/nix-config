import { FETCH_TIMEOUT_MS } from "../config.ts";
import { isRecord } from "../types.ts";
import type { WorkerEnv } from "../types.ts";

const zoneIdCache = new Map<string, string>();
const DEFAULT_GCP_DNS_HOST = "torii-chan-gcp.t3u.uk";

interface CfApiInit {
  method?: string;
  body?: string;
  headers?: Record<string, string>;
}

export function gcpDnsHost(env: WorkerEnv): string {
  return env.GCP_DNS_HOST?.trim() || DEFAULT_GCP_DNS_HOST;
}

export function prodDomains(env: WorkerEnv): string[] {
  return (env.PROD_DOMAINS ?? "")
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean);
}

function cfFailureMessage(data: unknown, status: number): string {
  if (isRecord(data) && Array.isArray(data["errors"])) {
    const messages = data["errors"]
      .map((e) => (isRecord(e) && typeof e["message"] === "string" ? e["message"] : null))
      .filter((message): message is string => message !== null);
    if (messages.length > 0) return messages.join("; ");
  }
  return `HTTP ${status}`;
}

export async function cfApi(env: WorkerEnv, path: string, init: CfApiInit = {}): Promise<unknown> {
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    ...init,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${env.CF_API_TOKEN}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const data: unknown = await res.json();
  if (!res.ok || !isRecord(data) || data["success"] !== true) {
    throw new Error(`Cloudflare API ${path} failed: ${cfFailureMessage(data, res.status)}`);
  }
  return data["result"];
}

function firstRecordId(result: unknown): string | null {
  if (!Array.isArray(result) || result.length === 0) return null;
  const first = result[0];
  return isRecord(first) && typeof first["id"] === "string" ? first["id"] : null;
}

export async function getZoneId(env: WorkerEnv): Promise<string> {
  const cached = zoneIdCache.get(env.CF_ZONE_NAME);
  if (cached !== undefined) return cached;
  const zones = await cfApi(env, `/zones?name=${encodeURIComponent(env.CF_ZONE_NAME)}`);
  const zoneId = firstRecordId(zones);
  if (zoneId === null) throw new Error(`Cloudflare zone not found: ${env.CF_ZONE_NAME}`);
  zoneIdCache.set(env.CF_ZONE_NAME, zoneId);
  return zoneId;
}

function firstRecordContent(result: unknown): string | null {
  if (!Array.isArray(result) || result.length === 0) return null;
  const first = result[0];
  return isRecord(first) && typeof first["content"] === "string" ? first["content"] : null;
}

export async function readDnsARecords(
  env: WorkerEnv,
  hostnames: string[],
): Promise<Record<string, string | null>> {
  const targets = [...new Set(hostnames.map((h) => h.trim()).filter(Boolean))];
  if (targets.length === 0) return {};

  const zoneId = await getZoneId(env);
  const entries = await Promise.all(
    targets.map(async (name): Promise<[string, string | null]> => {
      const records = await cfApi(env, `/zones/${zoneId}/dns_records?type=A&name=${encodeURIComponent(name)}`);
      return [name, firstRecordContent(records)];
    }),
  );
  return Object.fromEntries(entries);
}

export async function deleteDnsRecord(env: WorkerEnv, name: string): Promise<boolean> {
  const target = name.trim();
  if (!target) return false;

  const zoneId = await getZoneId(env);
  const existing = await cfApi(env, `/zones/${zoneId}/dns_records?type=A&name=${encodeURIComponent(target)}`);
  const recordId = firstRecordId(existing);
  if (recordId === null) return false;
  await cfApi(env, `/zones/${zoneId}/dns_records/${recordId}`, { method: "DELETE" });
  return true;
}

export async function updateDnsRecords(env: WorkerEnv, domains: string[], targetIp: string): Promise<string[]> {
  const targets = [...new Set(domains.map((d) => d.trim()).filter(Boolean))];
  if (targets.length === 0) return [];

  const zoneId = await getZoneId(env);

  for (const name of targets) {
    const existing = await cfApi(env, `/zones/${zoneId}/dns_records?type=A&name=${encodeURIComponent(name)}`);
    const payload = JSON.stringify({ type: "A", name, content: targetIp, ttl: 60, proxied: false });
    const recordId = firstRecordId(existing);
    if (recordId !== null) {
      await cfApi(env, `/zones/${zoneId}/dns_records/${recordId}`, { method: "PUT", body: payload });
    } else {
      await cfApi(env, `/zones/${zoneId}/dns_records`, { method: "POST", body: payload });
    }
  }
  return targets;
}
