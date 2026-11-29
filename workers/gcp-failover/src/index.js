import { DurableObject } from "cloudflare:workers";

const STATE_KEY = "state";
const DO_INSTANCE_NAME = "torii-chan";
const POLL_INTERVAL_MS = 2000;
const POLL_MAX_ATTEMPTS = 10;
const MAX_PING_BODY_BYTES = 8192;
const MAX_DISCORD_BODY_BYTES = 65536;
const DISCORD_SIGNATURE_MAX_SKEW_SEC = 300;
const CONFIRM_TTL_SEC = 300;
const DISCORD_SNOWFLAKE_RE = /^\d{17,20}$/;
const DNS_ERROR_NOTIFY_COOLDOWN_MS = 1800_000;
const AGENT_TIMEOUT_MS = 2500;
const MAX_EVENTS = 20;
const DISCORD_API_BASE = "https://discord.com/api/v10";

const TORII_COMMAND_DEF = {
  name: "torii",
  description: "Manage torii-chan failover and inspect SBC status",
  options: [
    {
      type: 1,
      name: "help",
      description: "Show available /torii commands and usage",
    },
    {
      type: 1,
      name: "status",
      description: "Show failover mode, GCE status, and last heartbeat",
    },
    {
      type: 1,
      name: "sys",
      description: "Show live or cached SBC system metrics",
    },
    {
      type: 1,
      name: "log",
      description: "Show recent failover, failback, and DDNS history",
    },
    {
      type: 1,
      name: "pause",
      description: "Pause automatic failover and failback (confirmation required)",
    },
    {
      type: 1,
      name: "resume",
      description: "Resume automatic failover and failback (confirmation required)",
    },
    {
      type: 1,
      name: "failover",
      description: "Evaluate failover or failback immediately",
      options: [
        {
          type: 5,
          name: "dry_run",
          description: "Preview without modifying GCE or DNS (default: true; false requires confirmation)",
          required: false,
        },
      ],
    },
  ],
};

const COLOR_GREEN = 0x2ecc71;
const COLOR_BLUE = 0x3498db;
const COLOR_AMBER = 0xf39c12;
const COLOR_RED = 0xe74c3c;

const DEFAULT_STATE = Object.freeze({
  mode: "NORMAL",
  transition: null,
  paused: false,
  pausedAtMs: null,
  lastPingMs: null,
  recoveredSinceMs: null,
  sbcIp: null,
  sbcSyncedIp: null,
  prodSyncedIp: null,
  gceIp: null,
  lastDnsErrorNotifyMs: null,
  metrics: null,
  lastAction: null,
  lastActionAt: null,
  events: [],
});

function isIpv4(ip) {
  if (typeof ip !== "string" || !/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) return false;
  return ip.split(".").every((octet) => Number(octet) <= 255);
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizePathname(pathname) {
  if (pathname === "/torii-chan") return "/";
  if (pathname.startsWith("/torii-chan/")) return pathname.slice("/torii-chan".length);
  return pathname;
}

function getFailoverStub(env) {
  return env.FAILOVER_DO.get(env.FAILOVER_DO.idFromName(DO_INSTANCE_NAME));
}

function finiteNumberOrNull(value, { min = -Infinity, max = Infinity } = {}) {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max
    ? value
    : null;
}

function sanitizeLoad(value) {
  if (Array.isArray(value)) {
    const nums = value.slice(0, 3).filter((n) => typeof n === "number" && Number.isFinite(n));
    return nums.length > 0 ? nums : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim().slice(0, 64);
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

function sanitizeServices(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const result = {};
  let count = 0;
  for (const [k, v] of Object.entries(value)) {
    if (count >= 20) break;
    const key = String(k).trim().slice(0, 64);
    if (!key) continue;
    if (typeof v === "boolean" || typeof v === "string") {
      result[key] = typeof v === "string" ? v.trim().slice(0, 64) : v;
      count++;
    }
  }
  return count > 0 ? result : null;
}

function sanitizeMetrics(raw, nowMs) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const host = typeof raw.host === "string" ? raw.host.trim().slice(0, 128) || null : null;
  const reportedAtIso =
    typeof raw.reportedAtIso === "string" && !Number.isNaN(Date.parse(raw.reportedAtIso))
      ? raw.reportedAtIso
      : new Date(nowMs).toISOString();

  return {
    host,
    uptimeSec: finiteNumberOrNull(raw.uptimeSec, { min: 0 }),
    load: sanitizeLoad(raw.load),
    memTotalMb: finiteNumberOrNull(raw.memTotalMb, { min: 0 }),
    memAvailMb: finiteNumberOrNull(raw.memAvailMb, { min: 0 }),
    diskUsedPct: finiteNumberOrNull(raw.diskUsedPct, { min: 0, max: 100 }),
    cpuTempC: finiteNumberOrNull(raw.cpuTempC, { min: -50, max: 150 }),
    services: sanitizeServices(raw.services),
    reportedAtIso,
  };
}

/**
 * Strongly consistent SQLite-backed Durable Object holding the failover
 * state machine and DDNS sync checkpoints for `torii-chan`.
 *
 * @example
 * const stub = env.FAILOVER_DO.get(env.FAILOVER_DO.idFromName("torii-chan"));
 * const state = await stub.getState();
 */
export class FailoverState extends DurableObject {
  /**
   * Returns the current persisted failover state merged with defaults.
   *
   * @example
   * const state = await stub.getState();
   */
  async getState() {
    const stored = await this.ctx.storage.get(STATE_KEY);
    return { ...DEFAULT_STATE, ...(stored ?? {}) };
  }

  /**
   * Atomically merges `patch` into the persisted state and returns the new state.
   *
   * @example
   * const next = await stub.patchState({ paused: true, pausedAtMs: Date.now() });
   */
  async patchState(patch) {
    const prev = await this.getState();
    const next = { ...prev, ...patch };
    await this.ctx.storage.put(STATE_KEY, next);
    return next;
  }

  /**
   * Atomically records an SBC heartbeat and reports whether SBC or production
   * DNS records still need to be synced to `connectingIp`.
   *
   * @example
   * const { state, needSbcSync, needProdSync } = await stub.recordPing({
   *   now: Date.now(),
   *   connectingIp: "203.0.113.10",
   *   metrics: null,
   * });
   */
  async recordPing({ now, connectingIp, metrics }) {
    const prev = await this.getState();
    const hasValidIp = isIpv4(connectingIp);
    const sbcIp = hasValidIp ? connectingIp : prev.sbcIp;
    const recoveredSinceMs = prev.mode === "FAILOVER" ? (prev.recoveredSinceMs ?? now) : null;
    const nextMetrics = metrics !== null ? metrics : prev.metrics;

    const needSbcSync = Boolean(this.env.SBC_DNS_HOST) && hasValidIp && connectingIp !== prev.sbcSyncedIp;
    const needProdSync = prev.mode === "NORMAL" && hasValidIp && connectingIp !== prev.prodSyncedIp;

    const next = {
      ...prev,
      lastPingMs: now,
      sbcIp,
      recoveredSinceMs,
      metrics: nextMetrics,
    };
    await this.ctx.storage.put(STATE_KEY, next);
    return { state: next, needSbcSync, needProdSync };
  }

  /**
   * Atomically prepends a bounded event entry to the persisted history log.
   *
   * @example
   * await stub.appendEvent("failover", "SBC -> GCP (198.51.100.10)");
   */
  async appendEvent(type, detail) {
    const prev = await this.getState();
    const entry = {
      ts: Math.floor(Date.now() / 1000),
      type: String(type),
      detail: String(detail).slice(0, 140),
    };
    const prevEvents = Array.isArray(prev.events) ? prev.events : [];
    const events = [entry, ...prevEvents].slice(0, MAX_EVENTS);
    await this.ctx.storage.put(STATE_KEY, { ...prev, events });
    return events;
  }
}

// --- Auth ---

async function isAuthorized(request, expectedToken) {
  const header = request.headers.get("Authorization") ?? "";
  if (!expectedToken || !header.startsWith("Bearer ")) return false;

  // Hash both tokens to fixed-length digests so comparison cannot leak length.
  const encoder = new TextEncoder();
  const [actualHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(header.slice(7))),
    crypto.subtle.digest("SHA-256", encoder.encode(expectedToken)),
  ]);
  const a = new Uint8Array(actualHash);
  const b = new Uint8Array(expectedHash);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function hexToBytes(hex) {
  if (typeof hex !== "string" || hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    return null;
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

async function verifyDiscordSignature(request, rawBody, publicKeyHex) {
  const signatureHex = request.headers.get("X-Signature-Ed25519");
  const timestamp = request.headers.get("X-Signature-Timestamp");
  if (!signatureHex || !timestamp || !publicKeyHex) return false;

  const tsSec = Number(timestamp);
  if (!Number.isFinite(tsSec) || Math.abs(Date.now() / 1000 - tsSec) > DISCORD_SIGNATURE_MAX_SKEW_SEC) {
    return false;
  }

  const publicKeyBytes = hexToBytes(publicKeyHex);
  const signatureBytes = hexToBytes(signatureHex);
  if (!publicKeyBytes || !signatureBytes) return false;

  try {
    const key = await crypto.subtle.importKey("raw", publicKeyBytes, { name: "Ed25519" }, false, ["verify"]);
    const message = new TextEncoder().encode(timestamp + rawBody);
    return await crypto.subtle.verify("Ed25519", key, signatureBytes, message);
  } catch {
    return false;
  }
}

function isAllowedDiscordUser(env, userId) {
  if (!userId || !env.DISCORD_ALLOWED_USER_IDS) return false;
  const allowed = env.DISCORD_ALLOWED_USER_IDS.split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  return allowed.includes(userId);
}

// --- Discord Notifications & Formatting ---

async function notifyDiscord(env, { title, description, color = COLOR_BLUE, fields = [] }) {
  if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_NOTIFY_CHANNEL_ID) return;
  try {
    const res = await fetch(`${DISCORD_API_BASE}/channels/${env.DISCORD_NOTIFY_CHANNEL_ID}/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        embeds: [{ title, description, color, fields, timestamp: new Date().toISOString() }],
      }),
    });
    if (!res.ok) {
      console.error(`Discord notification failed (${res.status}): ${await res.text()}`);
    }
  } catch (err) {
    console.error("Discord notification error:", err);
  }
}

async function editDiscordOriginalResponse(applicationId, token, payload) {
  const res = await fetch(`${DISCORD_API_BASE}/webhooks/${applicationId}/${token}/messages/@original`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    console.error(`Discord webhook follow-up failed (${res.status}): ${await res.text()}`);
  }
}

function formatDuration(sec) {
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

function formatLoad(load) {
  if (Array.isArray(load)) return load.map((n) => n.toFixed(2)).join(" / ");
  if (typeof load === "string") return load;
  return "n/a";
}

function formatRam(metrics) {
  if (metrics.memTotalMb === null || metrics.memAvailMb === null) return "n/a";
  const usedMb = Math.max(0, Math.round(metrics.memTotalMb - metrics.memAvailMb));
  const totalMb = Math.round(metrics.memTotalMb);
  const pct = totalMb > 0 ? Math.round((usedMb / totalMb) * 100) : 0;
  return `${usedMb} / ${totalMb} MB (${pct}%)`;
}

function formatServices(services) {
  if (!services) return "n/a";
  return Object.entries(services)
    .map(([name, status]) => `${name} \`${status}\``)
    .join(" / ");
}

// --- GCP Client ---

function base64UrlEncode(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToDerBytes(pem) {
  const b64 = pem
    .replace(/-----BEGIN [^-]+-----/, "")
    .replace(/-----END [^-]+-----/, "")
    .replace(/\s+/g, "");
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function getGcpAccessToken(env) {
  const sa = JSON.parse(env.GCP_SA_KEY);
  const nowSec = Math.floor(Date.now() / 1000);
  const encoder = new TextEncoder();
  const headerB64 = base64UrlEncode(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claimB64 = base64UrlEncode(
    encoder.encode(
      JSON.stringify({
        iss: sa.client_email,
        scope: "https://www.googleapis.com/auth/compute",
        aud: "https://oauth2.googleapis.com/token",
        iat: nowSec,
        exp: nowSec + 3600,
      }),
    ),
  );
  const signingInput = `${headerB64}.${claimB64}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToDerBytes(sa.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(signingInput));
  const assertion = `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${assertion}`,
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(`GCP token exchange failed (${res.status}): ${data.error_description ?? data.error ?? "unknown"}`);
  }
  return data.access_token;
}

function gceInstanceUrl(env) {
  return `https://compute.googleapis.com/compute/v1/projects/${env.GCP_PROJECT_ID}/zones/${env.GCP_ZONE}/instances/${env.GCP_INSTANCE}`;
}

async function getGceInstance(env, token) {
  const res = await fetch(gceInstanceUrl(env), {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(`GCE get instance failed (${res.status}): ${data.error?.message ?? "unknown"}`);
  }
  return {
    status: data.status ?? "UNKNOWN",
    externalIp: data.networkInterfaces?.[0]?.accessConfigs?.[0]?.natIP ?? null,
  };
}

async function postGceAction(env, token, action) {
  const res = await fetch(`${gceInstanceUrl(env)}/${action}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(`GCE ${action} failed (${res.status}): ${data.error?.message ?? "unknown"}`);
  }
}

async function waitForGce(env, token, predicate) {
  let latest = await getGceInstance(env, token);
  for (let attempt = 0; attempt < POLL_MAX_ATTEMPTS; attempt++) {
    if (predicate(latest)) return latest;
    await sleep(POLL_INTERVAL_MS);
    latest = await getGceInstance(env, token);
  }
  return latest;
}

// --- Cloudflare DNS ---

function prodDomains(env) {
  return (env.PROD_DOMAINS ?? "")
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean);
}

async function cfApi(env, path, init = {}) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    ...init,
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

async function updateDnsRecords(env, domains, targetIp) {
  const targets = [...new Set(domains.map((d) => d.trim()).filter(Boolean))];
  if (targets.length === 0) return [];

  const zones = await cfApi(env, `/zones?name=${encodeURIComponent(env.CF_ZONE_NAME)}`);
  if (zones.length === 0) throw new Error(`Cloudflare zone not found: ${env.CF_ZONE_NAME}`);
  const zoneId = zones[0].id;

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

// --- Failover State Machine ---

async function performFailover(env, stub, pingAgeMs, { dryRun }) {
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
      transition: null,
      gceIp: gce.externalIp,
      prodSyncedIp: null,
      recoveredSinceMs: null,
      lastAction: "failover",
      lastActionAt: new Date().toISOString(),
    });
    await stub.appendEvent("failover", `SBC -> GCP (${gce.externalIp})`).catch(() => {});

    await notifyDiscord(env, {
      title: "torii-chan / failover",
      description: "SBC 応答途絶のため GCP へ切り替えました．",
      color: COLOR_RED,
      fields: [
        { name: "GCE IP", value: gce.externalIp, inline: true },
        { name: "最終応答", value: `${formatDuration(pingAgeSec)} 前`, inline: true },
      ],
    });
    return { action: "failover", dryRun: false, gceIp: gce.externalIp };
  } catch (err) {
    await stub.patchState({ transition: null }).catch(() => {});
    throw err;
  }
}

async function performFailback(env, stub, state, now, { dryRun }) {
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
      transition: null,
      gceIp: null,
      prodSyncedIp: state.sbcIp,
      recoveredSinceMs: null,
      lastAction: "failback",
      lastActionAt: new Date().toISOString(),
    });
    await stub.appendEvent("failback", `GCP -> SBC (${state.sbcIp})`).catch(() => {});

    await notifyDiscord(env, {
      title: "torii-chan / failback",
      description: "GCP を停止し SBC へ切り戻しました．",
      color: COLOR_GREEN,
      fields: [
        { name: "SBC IP", value: state.sbcIp, inline: true },
        { name: "安定継続", value: formatDuration(stableSec), inline: true },
      ],
    });
    return { action: "failback", dryRun: false, sbcIp: state.sbcIp };
  } catch (err) {
    await stub.patchState({ transition: null }).catch(() => {});
    throw err;
  }
}

async function evaluateFailover(env, { dryRun }) {
  const stub = getFailoverStub(env);
  let state = await stub.getState();
  const now = Date.now();
  if (state.paused === true) {
    const maxPauseMs = Number(env.MAX_PAUSE_SEC || 3600) * 1000;
    if (state.pausedAtMs !== null && now - state.pausedAtMs >= maxPauseMs) {
      state = await stub.patchState({ paused: false, pausedAtMs: null });
    } else {
      return { action: "noop", reason: "paused", mode: state.mode, paused: true, dryRun };
    }
  }
  if (state.lastPingMs === null) {
    return { action: "noop", reason: "no_ping_received", mode: state.mode, dryRun };
  }

  const pingAgeMs = now - state.lastPingMs;
  const failoverAfterMs = Number(env.FAILOVER_AFTER_SEC) * 1000;
  const failbackStableMs = Number(env.FAILBACK_STABLE_SEC) * 1000;

  if (state.mode === "NORMAL" && pingAgeMs >= failoverAfterMs) {
    return performFailover(env, stub, pingAgeMs, { dryRun });
  }

  if (state.mode === "FAILOVER") {
    if (pingAgeMs >= failoverAfterMs) {
      if (state.recoveredSinceMs !== null) {
        await stub.patchState({ recoveredSinceMs: null });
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

// --- Route Handlers ---

async function parseOptionalPingMetrics(request, now) {
  const contentLength = Number(request.headers.get("Content-Length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_PING_BODY_BYTES) return null;
  try {
    const rawText = await request.text();
    if (!rawText || rawText.length > MAX_PING_BODY_BYTES) return null;
    return sanitizeMetrics(JSON.parse(rawText), now);
  } catch {
    return null;
  }
}

async function handleHealth(env) {
  const state = await getFailoverStub(env).getState();
  const pingAgeSec = state.lastPingMs !== null ? Math.floor((Date.now() - state.lastPingMs) / 1000) : null;
  const failoverAfterSec = Number(env.FAILOVER_AFTER_SEC || 180);
  const healthy =
    state.transition === null &&
    state.mode === "NORMAL" &&
    state.lastPingMs !== null &&
    pingAgeSec < failoverAfterSec;

  const status =
    state.transition === "failing_over"
      ? "switching_to_gcp"
      : state.transition === "failing_back"
        ? "switching_to_sbc"
        : state.mode === "FAILOVER"
          ? "failover"
          : healthy
            ? "healthy"
            : "degraded";

  const activeHost =
    state.transition === "failing_over"
      ? "sbc->gcp"
      : state.transition === "failing_back"
        ? "gcp->sbc"
        : state.mode === "FAILOVER"
          ? "gcp"
          : "sbc";

  const uptime =
    state.mode === "NORMAL" && state.metrics?.uptimeSec != null
      ? formatDuration(state.metrics.uptimeSec)
      : null;

  const body = {
    status,
    active_host: activeHost,
    uptime,
    last_heartbeat_ago: pingAgeSec !== null ? formatDuration(pingAgeSec) : null,
    auto_failover_paused: Boolean(state.paused),
  };
  return new Response(`${JSON.stringify(body, null, 2)}\n`, {
    status: healthy ? 200 : 503,
    headers: { "Content-Type": "application/json" },
  });
}

async function handlePing(request, env, ctx) {
  const stub = getFailoverStub(env);
  const now = Date.now();
  const connectingIp = request.headers.get("CF-Connecting-IP");
  const metrics = await parseOptionalPingMetrics(request, now);
  const { state, needSbcSync, needProdSync } = await stub.recordPing({ now, connectingIp, metrics });

  let dnsSynced = [];
  let dnsSyncError = null;
  if (needSbcSync || needProdSync) {
    const domainsToSync = [
      ...(needSbcSync && env.SBC_DNS_HOST ? [env.SBC_DNS_HOST] : []),
      ...(needProdSync ? prodDomains(env) : []),
    ];
    try {
      dnsSynced = await updateDnsRecords(env, domainsToSync, connectingIp);
      const latest = await stub.getState();
      if (needProdSync && latest.mode === "FAILOVER") {
        // Cron failover won the race while DDNS was in flight; restore prod DNS to GCE.
        if (latest.gceIp) {
          await updateDnsRecords(env, prodDomains(env), latest.gceIp);
        }
        if (needSbcSync) {
          await stub.patchState({ sbcSyncedIp: connectingIp });
        }
      } else {
        const syncPatch = { lastDnsErrorNotifyMs: null };
        if (needSbcSync) syncPatch.sbcSyncedIp = connectingIp;
        if (needProdSync) syncPatch.prodSyncedIp = connectingIp;
        await stub.patchState(syncPatch);
        if (dnsSynced.length > 0) {
          await stub.appendEvent("ddns", `${dnsSynced.join(", ")} -> ${connectingIp}`).catch(() => {});
        }
      }
    } catch (err) {
      // Leave sbcSyncedIp/prodSyncedIp unchanged so the next heartbeat retries DDNS automatically.
      dnsSyncError = err instanceof Error ? err.message : String(err);
      await stub.appendEvent("dns_error", dnsSyncError).catch(() => {});
      const shouldNotify =
        state.lastDnsErrorNotifyMs === null || now - state.lastDnsErrorNotifyMs >= DNS_ERROR_NOTIFY_COOLDOWN_MS;
      if (shouldNotify) {
        await stub.patchState({ lastDnsErrorNotifyMs: now });
        ctx.waitUntil(
          notifyDiscord(env, {
            title: "DDNS Sync Failed",
            description: dnsSyncError,
            color: COLOR_AMBER,
            fields: [
              { name: "Target IP", value: connectingIp ?? "unknown", inline: true },
              { name: "Domains", value: domainsToSync.join(", ") || "none", inline: false },
            ],
          }),
        );
      }
    }
  }

  return jsonResponse({
    ok: true,
    mode: state.mode,
    sbcIp: state.sbcIp,
    lastPingMs: now,
    recoveredSinceMs: state.recoveredSinceMs,
    dnsSynced,
    ...(dnsSyncError ? { dnsSyncError } : {}),
  });
}

async function handleStatus(env) {
  const state = await getFailoverStub(env).getState();
  const token = await getGcpAccessToken(env);
  const gce = await getGceInstance(env, token);
  const ageSec = state.lastPingMs !== null ? Math.floor((Date.now() - state.lastPingMs) / 1000) : null;
  return jsonResponse({
    mode: state.mode,
    autoEnabled: env.AUTO_ENABLED === "true",
    paused: Boolean(state.paused),
    pausedAtIso: state.pausedAtMs !== null ? new Date(state.pausedAtMs).toISOString() : null,
    lastPingIso: state.lastPingMs !== null ? new Date(state.lastPingMs).toISOString() : null,
    ageSec,
    sbcIp: state.sbcIp,
    sbcSyncedIp: state.sbcSyncedIp,
    prodSyncedIp: state.prodSyncedIp,
    gceStatus: gce.status,
    gceIp: gce.externalIp,
    metrics: state.metrics,
    lastAction: state.lastAction,
    lastActionAt: state.lastActionAt,
    events: state.events,
  });
}

async function handleMode(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "invalid_json" }, 400);
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ error: "invalid_body" }, 400);
  }
  if (body.mode !== undefined && body.mode !== "NORMAL" && body.mode !== "FAILOVER") {
    return jsonResponse({ error: "invalid_mode" }, 400);
  }
  if (body.paused !== undefined && typeof body.paused !== "boolean") {
    return jsonResponse({ error: "invalid_paused" }, 400);
  }

  const stub = getFailoverStub(env);
  const state = await stub.getState();
  const mode = body.mode ?? state.mode;
  const paused = body.paused ?? Boolean(state.paused);
  let pausedAtMs = state.pausedAtMs;
  if (paused && (!state.paused || state.pausedAtMs === null)) {
    pausedAtMs = Date.now();
  } else if (!paused) {
    pausedAtMs = null;
  }
  const recoveredSinceMs = mode === "NORMAL" ? null : state.recoveredSinceMs;
  const next = await stub.patchState({ mode, transition: null, paused, pausedAtMs, recoveredSinceMs });
  if (body.mode !== undefined && body.mode !== state.mode) {
    await stub.appendEvent("mode", `${state.mode} -> ${mode}`).catch(() => {});
  }
  if (body.paused !== undefined && body.paused !== Boolean(state.paused)) {
    await stub.appendEvent(paused ? "pause" : "resume", "CLI/API").catch(() => {});
  }
  return jsonResponse({ ok: true, mode: next.mode, paused: next.paused });
}

async function handleTrigger(url, env) {
  const dryRun = url.searchParams.get("dry_run") === "1" || url.searchParams.get("dry_run") === "true";
  return jsonResponse(await evaluateFailover(env, { dryRun }));
}

// --- Discord Slash Command Handlers ---

async function buildStatusEmbed(env) {
  const state = await getFailoverStub(env).getState();
  const ageSec = state.lastPingMs !== null ? Math.floor((Date.now() - state.lastPingMs) / 1000) : null;

  let gceText = "取得失敗";
  try {
    const token = await getGcpAccessToken(env);
    const gce = await getGceInstance(env, token);
    gceText = gce.externalIp ? `\`${gce.status}\` (\`${gce.externalIp}\`)` : `\`${gce.status}\``;
  } catch (err) {
    console.error("Discord /torii status GCE query failed:", err);
  }

  const activeHost =
    state.transition === "failing_over"
      ? "切替中 (**SBC → GCP**)"
      : state.transition === "failing_back"
        ? "切戻し中 (**GCP → SBC**)"
        : state.mode === "FAILOVER"
          ? "**GCP** (代替)"
          : "**SBC** (通常)";
  const autoText = state.paused ? "一時停止" : env.AUTO_ENABLED === "true" ? "有効" : "無効";
  const pingText = ageSec !== null ? `${formatDuration(ageSec)} 前` : "未受信";
  const sbcIp = state.sbcSyncedIp ?? state.sbcIp;
  const color = state.transition ? COLOR_AMBER : state.mode === "NORMAL" ? COLOR_GREEN : COLOR_RED;

  return {
    title: "torii-chan",
    description: [
      `稼働先: ${activeHost} / 自動切替: ${autoText}`,
      `最終応答: ${pingText}${sbcIp ? ` (\`${sbcIp}\`)` : ""}`,
      `待機 GCE: ${gceText}`,
    ].join("\n"),
    color,
    timestamp: new Date().toISOString(),
  };
}

async function buildSysEmbed(env) {
  let metrics = null;
  let source = "スナップショット";

  if (env.AGENT_URL && env.AGENT_TOKEN) {
    try {
      const baseUrl = env.AGENT_URL.replace(/\/+$/, "");
      const res = await fetch(`${baseUrl}/sys`, {
        headers: { Authorization: `Bearer ${env.AGENT_TOKEN}` },
        signal: AbortSignal.timeout(AGENT_TIMEOUT_MS),
      });
      if (res.ok) {
        metrics = sanitizeMetrics(await res.json(), Date.now());
        if (metrics) source = "ライブ";
      }
    } catch (err) {
      console.error("Live agent /sys fetch failed, falling back to snapshot:", err);
    }
  }

  if (!metrics) {
    const state = await getFailoverStub(env).getState();
    metrics = state.metrics;
  }

  if (!metrics) {
    return {
      title: "torii-chan",
      description: "メトリクス未取得",
      color: COLOR_AMBER,
    };
  }

  const tempText = metrics.cpuTempC !== null ? `${metrics.cpuTempC.toFixed(1)} °C` : "n/a";
  const diskText = metrics.diskUsedPct !== null ? `${metrics.diskUsedPct}%` : "n/a";

  return {
    title: `torii-chan (${metrics.host ?? "sbc"})`,
    description: [
      `稼働時間: ${formatDuration(metrics.uptimeSec)}`,
      `CPU 温度: ${tempText}`,
      `Load Avg (1m / 5m / 15m): ${formatLoad(metrics.load)}`,
      `メモリ: ${formatRam(metrics)}`,
      `ディスク (/): ${diskText}`,
      `サービス: ${formatServices(metrics.services)}`,
    ].join("\n"),
    color: source === "ライブ" ? COLOR_GREEN : COLOR_BLUE,
    footer: { text: source },
    timestamp: metrics.reportedAtIso ?? new Date().toISOString(),
  };
}

async function buildFailoverEmbed(env, dryRun) {
  const result = await evaluateFailover(env, { dryRun });
  const reasonMap = {
    healthy: "正常稼働中",
    paused: "自動切替が一時停止中",
    no_ping_received: "ハートビート未受信",
    sbc_still_down: "SBC 応答なし継続中",
    awaiting_stable_recovery: "SBC 復旧安定待ち",
    missing_sbc_ip: "SBC IP 不明",
    invalid_sbc_ipv4: "SBC IPv4 不正",
  };

  let summary;
  if (result.action === "failover") {
    summary = dryRun
      ? `切替対象: SBC → GCP (最終応答 ${formatDuration(result.pingAgeSec)} 前)`
      : `切替完了: SBC → GCP (\`${result.gceIp}\`)`;
  } else if (result.action === "failback") {
    summary = dryRun
      ? `切戻し対象: GCP → SBC (安定継続 ${formatDuration(result.stableSec)})`
      : `切戻し完了: GCP → SBC (\`${result.sbcIp}\`)`;
  } else if (result.action === "failover_pending" || result.action === "failback_pending") {
    summary = `処理継続中 (GCE: \`${result.gceStatus}\`)`;
  } else {
    const reasonText = reasonMap[result.reason] ?? String(result.reason ?? "なし");
    const extra = result.pingAgeSec !== undefined ? `・最終応答 ${formatDuration(result.pingAgeSec)} 前` : "";
    summary = `変更なし (${reasonText}${extra})`;
  }

  const color =
    result.action === "failover"
      ? COLOR_RED
      : result.action === "failback"
        ? COLOR_GREEN
        : COLOR_BLUE;

  return {
    title: dryRun ? "torii-chan (dry-run)" : "torii-chan",
    description: summary,
    color,
    timestamp: new Date().toISOString(),
  };
}

function buildHelpEmbed() {
  return {
    title: "torii-chan / help",
    description: [
      "`/torii status` — 稼働先・GCE・最終応答",
      "`/torii sys` — CPU 温度・負荷・メモリ・ディスク・サービス",
      "`/torii log` — 切替・DDNS・エラー履歴 (直近 20 件)",
      "`/torii pause` — 自動切替を一時停止 (要確認)",
      "`/torii resume` — 自動切替を再開 (要確認)",
      "`/torii failover [dry_run]` — 切替評価 (既定 dry_run=true / false は要確認)",
      "`/torii help` — この一覧",
    ].join("\n"),
    color: COLOR_BLUE,
  };
}

async function buildLogEmbed(env) {
  const state = await getFailoverStub(env).getState();
  const events = Array.isArray(state.events) ? state.events : [];
  if (events.length === 0) {
    return {
      title: "torii-chan / log",
      description: "履歴はまだありません．",
      color: COLOR_BLUE,
    };
  }

  const lines = [];
  let totalLen = 0;
  for (const e of events) {
    const line = `<t:${e.ts}:d> <t:${e.ts}:T> \`${e.type}\` ${e.detail}`;
    const sep = lines.length > 0 ? 1 : 0;
    if (totalLen + sep + line.length > 3800) break;
    lines.push(line);
    totalLen += sep + line.length;
  }

  return {
    title: "torii-chan / log",
    description: lines.join("\n"),
    color: COLOR_BLUE,
  };
}

function buildConfirmResponse(action) {
  const epochSec = Math.floor(Date.now() / 1000);
  const prompts = {
    pause: "自動切替を一時停止しますか？",
    resume: "自動切替を再開しますか？",
    failover: "切替評価を本番実行 (`dry_run: false`) しますか？",
  };
  return jsonResponse({
    type: 4,
    data: {
      content: prompts[action],
      flags: 64,
      components: [
        {
          type: 1,
          components: [
            {
              type: 2,
              style: action === "failover" ? 4 : 1,
              label: "実行する",
              custom_id: `confirm:${action}:${epochSec}`,
            },
            {
              type: 2,
              style: 2,
              label: "キャンセル",
              custom_id: `cancel:${epochSec}`,
            },
          ],
        },
      ],
    },
  });
}

async function handleDiscordComponent(interaction, env, ctx) {
  const customId = typeof interaction.data?.custom_id === "string" ? interaction.data.custom_id : "";
  const nowSec = Math.floor(Date.now() / 1000);
  const cancelMatch = /^cancel:(\d+)$/.exec(customId);
  const confirmMatch = /^confirm:(pause|resume|failover):(\d+)$/.exec(customId);

  const ts = cancelMatch ? Number(cancelMatch[1]) : confirmMatch ? Number(confirmMatch[2]) : NaN;
  if ((!cancelMatch && !confirmMatch) || !Number.isSafeInteger(ts) || Math.abs(nowSec - ts) > CONFIRM_TTL_SEC) {
    return jsonResponse({
      type: 7,
      data: {
        content: "確認の有効期限が切れました．",
        embeds: [],
        components: [],
      },
    });
  }

  if (cancelMatch) {
    return jsonResponse({
      type: 7,
      data: {
        content: "キャンセルしました．",
        embeds: [],
        components: [],
      },
    });
  }

  const action = confirmMatch[1];

  if (action === "pause") {
    const stub = getFailoverStub(env);
    const state = await stub.getState();
    const pausedAtMs = state.paused && state.pausedAtMs !== null ? state.pausedAtMs : Date.now();
    await stub.patchState({ paused: true, pausedAtMs });
    await stub.appendEvent("pause", "Discord").catch(() => {});
    return jsonResponse({
      type: 7,
      data: {
        content: "",
        embeds: [
          {
            title: "torii-chan / pause",
            description: `自動切替を一時停止しました (${formatDuration(Number(env.MAX_PAUSE_SEC || 3600))} 後に自動再開)．`,
            color: COLOR_AMBER,
            timestamp: new Date().toISOString(),
          },
        ],
        components: [],
      },
    });
  }

  if (action === "resume") {
    const stub = getFailoverStub(env);
    await stub.patchState({ paused: false, pausedAtMs: null });
    await stub.appendEvent("resume", "Discord").catch(() => {});
    return jsonResponse({
      type: 7,
      data: {
        content: "",
        embeds: [
          {
            title: "torii-chan / resume",
            description: "自動切替を再開しました．",
            color: COLOR_GREEN,
            timestamp: new Date().toISOString(),
          },
        ],
        components: [],
      },
    });
  }

  // Defer update so GCE/DNS operations never breach Discord's 3-second deadline.
  ctx.waitUntil(
    (async () => {
      try {
        const embed = await buildFailoverEmbed(env, false);
        await editDiscordOriginalResponse(interaction.application_id, interaction.token, {
          content: "",
          embeds: [embed],
          components: [],
        });
      } catch (err) {
        console.error("Discord /torii failover failed:", err);
        await editDiscordOriginalResponse(interaction.application_id, interaction.token, {
          content: "",
          embeds: [
            {
              title: "torii-chan / failover",
              description: "実行中にエラーが発生しました．",
              color: COLOR_RED,
              timestamp: new Date().toISOString(),
            },
          ],
          components: [],
        });
      }
    })(),
  );
  return jsonResponse({ type: 6 });
}

async function handleDiscordSync(request, env) {
  if (!env.DISCORD_BOT_TOKEN) {
    return jsonResponse({ error: "discord_bot_token_not_configured" }, 500);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "invalid_json" }, 400);
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ error: "invalid_body" }, 400);
  }

  const { applicationId, guildId } = body;
  if (typeof applicationId !== "string" || !DISCORD_SNOWFLAKE_RE.test(applicationId)) {
    return jsonResponse({ error: "invalid_application_id" }, 400);
  }
  if (guildId !== undefined && guildId !== null && guildId !== "") {
    if (typeof guildId !== "string" || !DISCORD_SNOWFLAKE_RE.test(guildId)) {
      return jsonResponse({ error: "invalid_guild_id" }, 400);
    }
  }

  const scopedGuildId = guildId || null;
  const url = `${DISCORD_API_BASE}/applications/${applicationId}${scopedGuildId ? `/guilds/${scopedGuildId}` : ""}/commands`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(TORII_COMMAND_DEF),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return jsonResponse(
      { error: "discord_api_error", status: res.status, message: data.message ?? "unknown" },
      502,
    );
  }

  return jsonResponse({
    ok: true,
    id: data.id,
    name: data.name,
    scope: scopedGuildId ? "guild" : "global",
  });
}

async function handleDiscord(request, env, ctx) {
  const contentLength = Number(request.headers.get("Content-Length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_DISCORD_BODY_BYTES) {
    return jsonResponse({ error: "payload_too_large" }, 413);
  }
  const rawBody = await request.text();
  if (new TextEncoder().encode(rawBody).byteLength > MAX_DISCORD_BODY_BYTES) {
    return jsonResponse({ error: "payload_too_large" }, 413);
  }
  if (!(await verifyDiscordSignature(request, rawBody, env.DISCORD_PUBLIC_KEY))) {
    return jsonResponse({ error: "invalid_signature" }, 401);
  }

  let interaction;
  try {
    interaction = JSON.parse(rawBody);
  } catch {
    return jsonResponse({ error: "invalid_json" }, 400);
  }

  if (interaction.type === 1) {
    return jsonResponse({ type: 1 });
  }

  if (interaction.type !== 2 && interaction.type !== 3) {
    return jsonResponse({ error: "unsupported_interaction" }, 400);
  }

  const callerId = interaction.member?.user?.id ?? interaction.user?.id ?? null;
  if (!isAllowedDiscordUser(env, callerId)) {
    return jsonResponse({ type: 4, data: { content: "Unauthorized.", flags: 64 } });
  }

  if (interaction.type === 3) {
    return await handleDiscordComponent(interaction, env, ctx);
  }

  const sub = interaction.data?.options?.[0];
  const subName = sub?.name;
  const subOptions = sub?.options ?? [];

  if (subName === "help") {
    return jsonResponse({
      type: 4,
      data: {
        flags: 64,
        embeds: [buildHelpEmbed()],
      },
    });
  }

  if (subName === "log") {
    return jsonResponse({
      type: 4,
      data: {
        flags: 64,
        embeds: [await buildLogEmbed(env)],
      },
    });
  }

  if (subName === "pause" || subName === "resume") {
    return buildConfirmResponse(subName);
  }

  if (subName === "status" || subName === "sys" || subName === "failover") {
    const dryRunOpt = subOptions.find((o) => o.name === "dry_run");
    const dryRun = dryRunOpt !== undefined ? Boolean(dryRunOpt.value) : true;

    if (subName === "failover" && !dryRun) {
      return buildConfirmResponse("failover");
    }

    // Defer response so GCE/agent network calls never breach Discord's 3-second deadline.
    ctx.waitUntil(
      (async () => {
        try {
          const embed =
            subName === "status"
              ? await buildStatusEmbed(env)
              : subName === "sys"
                ? await buildSysEmbed(env)
                : await buildFailoverEmbed(env, dryRun);
          await editDiscordOriginalResponse(interaction.application_id, interaction.token, { embeds: [embed] });
        } catch (err) {
          console.error(`Discord /torii ${subName} failed:`, err);
          await editDiscordOriginalResponse(interaction.application_id, interaction.token, {
            embeds: [
              {
                title: `Command Failed: /torii ${subName}`,
                description: "An internal error occurred while executing the command.",
                color: COLOR_RED,
                timestamp: new Date().toISOString(),
              },
            ],
          });
        }
      })(),
    );
    return jsonResponse({ type: 5 });
  }

  return jsonResponse({ type: 4, data: { content: "Unknown subcommand.", flags: 64 } });
}

// --- Worker Entrypoint ---

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const route = `${request.method} ${normalizePathname(url.pathname)}`;

    try {
      if (route === "GET /health") {
        return await handleHealth(env);
      }
      if (route === "POST /discord") {
        return await handleDiscord(request, env, ctx);
      }

      if (
        route !== "POST /ping" &&
        route !== "GET /status" &&
        route !== "POST /mode" &&
        route !== "POST /trigger" &&
        route !== "POST /discord/sync"
      ) {
        return jsonResponse({ error: "not_found" }, 404);
      }

      const expectedToken =
        route === "POST /ping" ? env.HEARTBEAT_TOKEN : (env.ADMIN_TOKEN || env.HEARTBEAT_TOKEN);
      if (!(await isAuthorized(request, expectedToken))) {
        return jsonResponse({ error: "unauthorized" }, 401);
      }

      switch (route) {
        case "POST /ping":
          return await handlePing(request, env, ctx);
        case "GET /status":
          return await handleStatus(env);
        case "POST /mode":
          return await handleMode(request, env);
        case "POST /trigger":
          return await handleTrigger(url, env);
        case "POST /discord/sync":
          return await handleDiscordSync(request, env);
        default:
          return jsonResponse({ error: "not_found" }, 404);
      }
    } catch (err) {
      console.error(err);
      return jsonResponse({ error: "internal_error" }, 500);
    }
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(
      evaluateFailover(env, { dryRun: env.AUTO_ENABLED !== "true" }).catch(async (err) => {
        console.error("Scheduled failover evaluation failed:", err);
        const message = err instanceof Error ? err.message : String(err);
        await getFailoverStub(env).appendEvent("cron_error", message).catch(() => {});
        await notifyDiscord(env, {
          title: "Failover Cron Error",
          description: message,
          color: COLOR_RED,
        });
      }),
    );
  },
};
