import { FETCH_TIMEOUT_MS } from "../config.js";
import { sleep } from "../lib/format.js";

const POLL_INTERVAL_MS = 2000;
const POLL_MAX_ATTEMPTS = 10;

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

function gceInstanceUrl(env) {
  return `https://compute.googleapis.com/compute/v1/projects/${env.GCP_PROJECT_ID}/zones/${env.GCP_ZONE}/instances/${env.GCP_INSTANCE}`;
}

export async function getGcpAccessToken(env) {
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
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(`GCP token exchange failed (${res.status}): ${data.error_description ?? data.error ?? "unknown"}`);
  }
  return data.access_token;
}

export async function getGceInstance(env, token) {
  const res = await fetch(gceInstanceUrl(env), {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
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

export async function postGceAction(env, token, action) {
  const res = await fetch(`${gceInstanceUrl(env)}/${action}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(`GCE ${action} failed (${res.status}): ${data.error?.message ?? "unknown"}`);
  }
}

export async function waitForGce(env, token, predicate) {
  let latest = await getGceInstance(env, token);
  for (let attempt = 0; attempt < POLL_MAX_ATTEMPTS; attempt++) {
    if (predicate(latest)) return latest;
    await sleep(POLL_INTERVAL_MS);
    latest = await getGceInstance(env, token);
  }
  return latest;
}
