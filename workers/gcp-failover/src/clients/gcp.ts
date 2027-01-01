import { FETCH_TIMEOUT_MS } from "../config.ts";
import { sleep } from "../lib/format.ts";
import { isGcpServiceAccountKey, isRecord } from "../types.ts";
import type { GceInstance, WorkerEnv } from "../types.ts";

const POLL_INTERVAL_MS = 2000;
const POLL_MAX_ATTEMPTS = 10;

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToDerBytes(pem: string): Uint8Array {
  const b64 = pem
    .replace(/-----BEGIN [^-]+-----/, "")
    .replace(/-----END [^-]+-----/, "")
    .replace(/\s+/g, "");
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function gceInstanceUrl(env: WorkerEnv): string {
  return `https://compute.googleapis.com/compute/v1/projects/${env.GCP_PROJECT_ID}/zones/${env.GCP_ZONE}/instances/${env.GCP_INSTANCE}`;
}

function gceErrorDetail(data: unknown): string {
  return isRecord(data) && isRecord(data["error"]) && typeof data["error"]["message"] === "string"
    ? data["error"]["message"]
    : "unknown";
}

function extractNatIp(value: unknown): string | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const firstInterface = value[0];
  if (!isRecord(firstInterface) || !Array.isArray(firstInterface["accessConfigs"])) return null;
  const firstConfig = firstInterface["accessConfigs"][0];
  return isRecord(firstConfig) && typeof firstConfig["natIP"] === "string" ? firstConfig["natIP"] : null;
}

function parseGceInstance(data: unknown): GceInstance {
  if (!isRecord(data)) return { status: "UNKNOWN", externalIp: null };
  return {
    status: typeof data["status"] === "string" ? data["status"] : "UNKNOWN",
    externalIp: extractNatIp(data["networkInterfaces"]),
  };
}

export async function getGcpAccessToken(env: WorkerEnv): Promise<string> {
  let saKey: unknown;
  try {
    saKey = JSON.parse(env.GCP_SA_KEY);
  } catch {
    throw new Error("Invalid GCP_SA_KEY JSON");
  }
  if (!isGcpServiceAccountKey(saKey)) {
    throw new Error("GCP_SA_KEY is not a valid service account key JSON");
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const encoder = new TextEncoder();
  const headerB64 = base64UrlEncode(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claimB64 = base64UrlEncode(
    encoder.encode(
      JSON.stringify({
        iss: saKey.client_email,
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
    pemToDerBytes(saKey.private_key),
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
  const data: unknown = await res.json().catch(() => null);
  const accessToken = isRecord(data) && typeof data["access_token"] === "string" ? data["access_token"] : null;
  if (!res.ok || accessToken === null || accessToken === "") {
    const detail =
      isRecord(data) && typeof data["error_description"] === "string"
        ? data["error_description"]
        : isRecord(data) && typeof data["error"] === "string"
          ? data["error"]
          : "unknown";
    throw new Error(`GCP token exchange failed (${res.status}): ${detail}`);
  }
  return accessToken;
}

export async function getGceInstance(env: WorkerEnv, token: string): Promise<GceInstance> {
  const res = await fetch(gceInstanceUrl(env), {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const data: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(`GCE get instance failed (${res.status}): ${gceErrorDetail(data)}`);
  }
  return parseGceInstance(data);
}

export async function postGceAction(env: WorkerEnv, token: string, action: "start" | "stop"): Promise<void> {
  const res = await fetch(`${gceInstanceUrl(env)}/${action}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    const data: unknown = await res.json().catch(() => ({}));
    throw new Error(`GCE ${action} failed (${res.status}): ${gceErrorDetail(data)}`);
  }
}

export async function waitForGce(
  env: WorkerEnv,
  token: string,
  predicate: (instance: GceInstance) => boolean,
): Promise<GceInstance> {
  let latest = await getGceInstance(env, token);
  for (let attempt = 0; attempt < POLL_MAX_ATTEMPTS; attempt++) {
    if (predicate(latest)) return latest;
    await sleep(POLL_INTERVAL_MS);
    latest = await getGceInstance(env, token);
  }
  return latest;
}
