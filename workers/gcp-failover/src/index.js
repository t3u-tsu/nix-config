const STATE_KEY = "state";
const POLL_INTERVAL_MS = 2000;
const POLL_MAX_ATTEMPTS = 10;

const DEFAULT_STATE = Object.freeze({
  mode: "NORMAL",
  paused: false,
  lastPingMs: null,
  recoveredSinceMs: null,
  sbcIp: null,
  lastAction: null,
  lastActionAt: null,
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

async function loadState(env) {
  const stored = await env.FAILOVER_STATE.get(STATE_KEY, "json");
  return { ...DEFAULT_STATE, ...(stored ?? {}) };
}

async function saveState(env, state) {
  await env.FAILOVER_STATE.put(STATE_KEY, JSON.stringify(state));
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

async function updateProdDns(env, targetIp) {
  const zones = await cfApi(env, `/zones?name=${encodeURIComponent(env.CF_ZONE_NAME)}`);
  if (zones.length === 0) throw new Error(`Cloudflare zone not found: ${env.CF_ZONE_NAME}`);
  const zoneId = zones[0].id;
  const domains = env.PROD_DOMAINS.split(",").map((d) => d.trim()).filter(Boolean);

  for (const name of domains) {
    const existing = await cfApi(env, `/zones/${zoneId}/dns_records?type=A&name=${encodeURIComponent(name)}`);
    const payload = JSON.stringify({ type: "A", name, content: targetIp, ttl: 60, proxied: false });
    if (existing.length > 0) {
      await cfApi(env, `/zones/${zoneId}/dns_records/${existing[0].id}`, { method: "PUT", body: payload });
    } else {
      await cfApi(env, `/zones/${zoneId}/dns_records`, { method: "POST", body: payload });
    }
  }
}

async function evaluateFailover(env, { dryRun }) {
  const state = await loadState(env);
  if (state.paused === true) {
    return { action: "noop", reason: "paused", mode: state.mode, paused: true, dryRun };
  }
  if (state.lastPingMs === null) {
    return { action: "noop", reason: "no_ping_received", mode: state.mode, dryRun };
  }

  const now = Date.now();
  const pingAgeMs = now - state.lastPingMs;
  const failoverAfterMs = Number(env.FAILOVER_AFTER_SEC) * 1000;
  const failbackStableMs = Number(env.FAILBACK_STABLE_SEC) * 1000;

  if (state.mode === "NORMAL" && pingAgeMs >= failoverAfterMs) {
    if (dryRun) {
      return { action: "failover", dryRun: true, pingAgeSec: Math.floor(pingAgeMs / 1000) };
    }
    const token = await getGcpAccessToken(env);
    let gce = await getGceInstance(env, token);
    if (gce.status !== "RUNNING" && gce.status !== "PROVISIONING" && gce.status !== "STAGING") {
      await postGceAction(env, token, "start");
    }
    gce = await waitForGce(env, token, (i) => i.status === "RUNNING" && Boolean(i.externalIp));
    if (gce.status !== "RUNNING" || !gce.externalIp) {
      // Leave mode and DNS unchanged so the next 2-minute cron retries idempotently.
      return { action: "failover_pending", dryRun: false, gceStatus: gce.status };
    }
    await updateProdDns(env, gce.externalIp);
    const latest = await loadState(env);
    await saveState(env, {
      ...latest,
      mode: "FAILOVER",
      recoveredSinceMs: null,
      lastAction: "failover",
      lastActionAt: new Date().toISOString(),
    });
    return { action: "failover", dryRun: false, gceIp: gce.externalIp };
  }

  if (state.mode === "FAILOVER") {
    if (pingAgeMs >= failoverAfterMs) {
      if (state.recoveredSinceMs !== null) {
        await saveState(env, { ...state, recoveredSinceMs: null });
      }
      return { action: "noop", reason: "sbc_still_down", mode: state.mode, dryRun };
    }
    if (state.recoveredSinceMs !== null && now - state.recoveredSinceMs >= failbackStableMs) {
      if (!state.sbcIp) {
        return { action: "noop", reason: "missing_sbc_ip", mode: state.mode, dryRun };
      }
      if (!isIpv4(state.sbcIp)) {
        return { action: "noop", reason: "invalid_sbc_ipv4", mode: state.mode, dryRun };
      }
      if (dryRun) {
        return {
          action: "failback",
          dryRun: true,
          sbcIp: state.sbcIp,
          stableSec: Math.floor((now - state.recoveredSinceMs) / 1000),
        };
      }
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
      await updateProdDns(env, state.sbcIp);
      const latest = await loadState(env);
      await saveState(env, {
        ...latest,
        mode: "NORMAL",
        recoveredSinceMs: null,
        lastAction: "failback",
        lastActionAt: new Date().toISOString(),
      });
      return { action: "failback", dryRun: false, sbcIp: state.sbcIp };
    }
    return { action: "noop", reason: "awaiting_stable_recovery", mode: state.mode, dryRun };
  }

  return { action: "noop", reason: "healthy", mode: state.mode, pingAgeSec: Math.floor(pingAgeMs / 1000), dryRun };
}

export default {
  async fetch(request, env) {
    if (!(await isAuthorized(request, env.HEARTBEAT_TOKEN))) {
      return jsonResponse({ error: "unauthorized" }, 401);
    }

    const url = new URL(request.url);
    try {
      if (request.method === "POST" && url.pathname === "/ping") {
        const state = await loadState(env);
        const now = Date.now();
        const connectingIp = request.headers.get("CF-Connecting-IP");
        const sbcIp = isIpv4(connectingIp) ? connectingIp : state.sbcIp;
        const recoveredSinceMs = state.mode === "FAILOVER" ? (state.recoveredSinceMs ?? now) : null;
        const next = { ...state, lastPingMs: now, sbcIp, recoveredSinceMs };
        await saveState(env, next);
        return jsonResponse({ ok: true, mode: next.mode, sbcIp: next.sbcIp, lastPingMs: now, recoveredSinceMs });
      }

      if (request.method === "GET" && url.pathname === "/status") {
        const state = await loadState(env);
        const token = await getGcpAccessToken(env);
        const gce = await getGceInstance(env, token);
        const ageSec = state.lastPingMs !== null ? Math.floor((Date.now() - state.lastPingMs) / 1000) : null;
        return jsonResponse({
          mode: state.mode,
          autoEnabled: env.AUTO_ENABLED === "true",
          paused: Boolean(state.paused),
          lastPingIso: state.lastPingMs !== null ? new Date(state.lastPingMs).toISOString() : null,
          ageSec,
          sbcIp: state.sbcIp,
          gceStatus: gce.status,
          gceIp: gce.externalIp,
          lastAction: state.lastAction,
          lastActionAt: state.lastActionAt,
        });
      }

      if (request.method === "POST" && url.pathname === "/mode") {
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
        const state = await loadState(env);
        const mode = body.mode ?? state.mode;
        const paused = body.paused ?? Boolean(state.paused);
        const recoveredSinceMs = mode === "NORMAL" ? null : state.recoveredSinceMs;
        const next = { ...state, mode, paused, recoveredSinceMs };
        await saveState(env, next);
        return jsonResponse({ ok: true, mode: next.mode, paused: next.paused });
      }

      if (request.method === "POST" && url.pathname === "/trigger") {
        const dryRun = url.searchParams.get("dry_run") === "1" || url.searchParams.get("dry_run") === "true";
        const result = await evaluateFailover(env, { dryRun });
        return jsonResponse(result);
      }

      return jsonResponse({ error: "not_found" }, 404);
    } catch (err) {
      return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(evaluateFailover(env, { dryRun: env.AUTO_ENABLED !== "true" }));
  },
};
