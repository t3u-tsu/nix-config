import { FETCH_TIMEOUT_MS } from "../config.js";

const zoneIdCache = new Map();

export function prodDomains(env) {
  return (env.PROD_DOMAINS ?? "")
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean);
}

export async function cfApi(env, path, init = {}) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    ...init,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${env.CF_API_TOKEN}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const data = await res.json();
  if (!res.ok || data.success !== true) {
    const msg = data.errors?.map((e) => e.message).join("; ") || `HTTP ${res.status}`;
    throw new Error(`Cloudflare API ${path} failed: ${msg}`);
  }
  return data.result;
}

export async function getZoneId(env) {
  const cached = zoneIdCache.get(env.CF_ZONE_NAME);
  if (cached) return cached;
  const zones = await cfApi(env, `/zones?name=${encodeURIComponent(env.CF_ZONE_NAME)}`);
  if (zones.length === 0) throw new Error(`Cloudflare zone not found: ${env.CF_ZONE_NAME}`);
  zoneIdCache.set(env.CF_ZONE_NAME, zones[0].id);
  return zones[0].id;
}

export async function updateDnsRecords(env, domains, targetIp) {
  const targets = [...new Set(domains.map((d) => d.trim()).filter(Boolean))];
  if (targets.length === 0) return [];

  const zoneId = await getZoneId(env);

  for (const name of targets) {
    const existing = await cfApi(env, `/zones/${zoneId}/dns_records?type=A&name=${encodeURIComponent(name)}`);
    const payload = JSON.stringify({ type: "A", name, content: targetIp, ttl: 60, proxied: false });
    if (existing.length > 0) {
      await cfApi(env, `/zones/${zoneId}/dns_records/${existing[0].id}`, { method: "PUT", body: payload });
    } else {
      await cfApi(env, `/zones/${zoneId}/dns_records`, { method: "POST", body: payload });
    }
  }
  return targets;
}
