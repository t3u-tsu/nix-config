import { DISCORD_API_BASE, FETCH_TIMEOUT_MS } from "../config.js";

export async function editDiscordOriginalResponse(applicationId, token, payload) {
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
