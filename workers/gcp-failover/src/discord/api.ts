import { DISCORD_API_BASE, FETCH_TIMEOUT_MS } from "../config.ts";
import type { DiscordWebhookEditPayload } from "../types.ts";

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
