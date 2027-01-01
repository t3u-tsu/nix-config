import { jsonResponse } from "../lib/auth.ts";
import {
  DISCORD_API_BASE,
  DISCORD_INTERACTION_TTL_MS,
  DISCORD_SIGNATURE_MAX_SKEW_SEC,
  FETCH_TIMEOUT_MS,
} from "../config.ts";
import { getFailoverStub } from "../state.ts";
import type { DiscordInteraction, WorkerEnv } from "../types.ts";
import { isRecord } from "../types.ts";
import { editDiscordOriginalResponse } from "./api.ts";
import { buildConfirmResponse, handleDiscordComponent, TORII_COMMAND_DEF } from "./commands.ts";
import {
  buildFailoverEmbed,
  buildHelpEmbed,
  buildLogEmbed,
  buildStatusEmbed,
  buildSysEmbed,
  COLOR_RED,
} from "./embeds.ts";

const MAX_DISCORD_BODY_BYTES = 65536;
const DISCORD_SNOWFLAKE_RE = /^\d{17,20}$/;
const utf8Decoder = new TextDecoder();

async function readDiscordBody(request: Request): Promise<string | null> {
  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader !== null) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > MAX_DISCORD_BODY_BYTES) {
      return null;
    }
  }
  if (request.body === null) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_DISCORD_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) return "";
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return utf8Decoder.decode(combined);
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    return null;
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function isAllowedDiscordUser(env: WorkerEnv, userId: string | null): boolean {
  if (!userId || !env.DISCORD_ALLOWED_USER_IDS) return false;
  const allowed = env.DISCORD_ALLOWED_USER_IDS.split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  return allowed.includes(userId);
}

function isDiscordPing(value: unknown): boolean {
  return isRecord(value) && value["type"] === 1;
}

function isDiscordInteraction(value: unknown): value is DiscordInteraction {
  return (
    isRecord(value) &&
    typeof value["id"] === "string" &&
    DISCORD_SNOWFLAKE_RE.test(value["id"]) &&
    typeof value["type"] === "number" &&
    typeof value["application_id"] === "string" &&
    typeof value["token"] === "string"
  );
}

export async function verifyDiscordSignature(
  request: Request,
  rawBody: string,
  publicKeyHex: string | undefined,
): Promise<boolean> {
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

async function fetchBotApplicationId(botToken: string): Promise<string | null> {
  const res = await fetch(`${DISCORD_API_BASE}/applications/@me`, {
    headers: { Authorization: `Bot ${botToken}` },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const raw: unknown = await res.json().catch(() => null);
  if (!isRecord(raw)) return null;
  const id = raw["id"];
  return typeof id === "string" && DISCORD_SNOWFLAKE_RE.test(id) ? id : null;
}

async function fetchChannelGuildId(botToken: string, channelId: string): Promise<string | null> {
  const res = await fetch(`${DISCORD_API_BASE}/channels/${channelId}`, {
    headers: { Authorization: `Bot ${botToken}` },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const raw: unknown = await res.json().catch(() => null);
  if (!isRecord(raw)) return null;
  const guildId = raw["guild_id"];
  return typeof guildId === "string" && DISCORD_SNOWFLAKE_RE.test(guildId) ? guildId : null;
}

export async function handleDiscordSync(request: Request, env: WorkerEnv): Promise<Response> {
  const rawBody = await readDiscordBody(request);
  if (rawBody === null) {
    return jsonResponse({ error: "payload_too_large" }, 413);
  }
  if (!env.DISCORD_BOT_TOKEN) {
    return jsonResponse({ error: "discord_bot_token_not_configured" }, 500);
  }

  let body: Record<string, unknown> = {};
  const rawText = rawBody.trim();
  if (rawText !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return jsonResponse({ error: "invalid_json" }, 400);
    }
    if (!isRecord(parsed)) {
      return jsonResponse({ error: "invalid_body" }, 400);
    }
    body = parsed;
  }

  const rawApplicationId = body["applicationId"];
  let applicationId: string | null = null;
  if (rawApplicationId !== undefined && rawApplicationId !== null && rawApplicationId !== "") {
    if (typeof rawApplicationId !== "string" || !DISCORD_SNOWFLAKE_RE.test(rawApplicationId)) {
      return jsonResponse({ error: "invalid_application_id" }, 400);
    }
    applicationId = rawApplicationId;
  } else {
    applicationId = await fetchBotApplicationId(env.DISCORD_BOT_TOKEN);
    if (applicationId === null) {
      return jsonResponse({ error: "failed_to_resolve_application_id" }, 502);
    }
  }

  const rawGuildId = body["guildId"];
  let scopedGuildId: string | null = null;
  if (rawGuildId === "auto" && env.DISCORD_NOTIFY_CHANNEL_ID) {
    scopedGuildId = await fetchChannelGuildId(env.DISCORD_BOT_TOKEN, env.DISCORD_NOTIFY_CHANNEL_ID);
  } else if (rawGuildId !== undefined && rawGuildId !== null && rawGuildId !== "") {
    if (typeof rawGuildId !== "string" || !DISCORD_SNOWFLAKE_RE.test(rawGuildId)) {
      return jsonResponse({ error: "invalid_guild_id" }, 400);
    }
    scopedGuildId = rawGuildId;
  }

  const url = `${DISCORD_API_BASE}/applications/${applicationId}${scopedGuildId ? `/guilds/${scopedGuildId}` : ""}/commands`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(TORII_COMMAND_DEF),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const data: unknown = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = isRecord(data) && typeof data["message"] === "string" ? data["message"] : "unknown";
    return jsonResponse({ error: "discord_api_error", status: res.status, message }, 502);
  }

  return jsonResponse({
    ok: true,
    id: isRecord(data) && typeof data["id"] === "string" ? data["id"] : undefined,
    name: isRecord(data) && typeof data["name"] === "string" ? data["name"] : undefined,
    scope: scopedGuildId ? "guild" : "global",
  });
}

export async function handleDiscord(
  request: Request,
  env: WorkerEnv,
  ctx: ExecutionContext,
): Promise<Response> {
  const rawBody = await readDiscordBody(request);
  if (rawBody === null) {
    return jsonResponse({ error: "payload_too_large" }, 413);
  }
  if (!(await verifyDiscordSignature(request, rawBody, env.DISCORD_PUBLIC_KEY))) {
    return jsonResponse({ error: "invalid_signature" }, 401);
  }

  let rawInteraction: unknown;
  try {
    rawInteraction = JSON.parse(rawBody);
  } catch {
    return jsonResponse({ error: "invalid_json" }, 400);
  }

  if (isDiscordPing(rawInteraction)) {
    return jsonResponse({ type: 1 });
  }
  if (!isDiscordInteraction(rawInteraction)) {
    return jsonResponse({ error: "unsupported_interaction" }, 400);
  }
  const interaction = rawInteraction;
  if (interaction.type !== 2 && interaction.type !== 3) {
    return jsonResponse({ error: "unsupported_interaction" }, 400);
  }

  const callerId = interaction.member?.user?.id ?? interaction.user?.id ?? null;
  if (!isAllowedDiscordUser(env, callerId)) {
    return jsonResponse({ type: 4, data: { content: "Unauthorized.", flags: 64 } });
  }

  const claimed = await getFailoverStub(env).claimDiscordInteraction(
    interaction.id,
    DISCORD_INTERACTION_TTL_MS,
  );
  if (!claimed) {
    return jsonResponse({ error: "replayed_interaction" }, 409);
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

  if (subName === "auto") {
    const enabledOpt = subOptions.find((o) => o.name === "enabled");
    if (enabledOpt === undefined || typeof enabledOpt.value !== "boolean") {
      return jsonResponse({ type: 4, data: { content: "Missing `enabled` option.", flags: 64 } });
    }
    return buildConfirmResponse(enabledOpt.value ? "auto_on" : "auto_off");
  }

  if (subName === "status" || subName === "sys" || subName === "failover") {
    const dryRunOpt = subOptions.find((o) => o.name === "dry_run");
    const dryRun = dryRunOpt !== undefined ? Boolean(dryRunOpt.value) : true;
    const rawHost = subOptions.find((o) => o.name === "host")?.value;
    const requestedHost = typeof rawHost === "string" ? rawHost : null;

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
                ? await buildSysEmbed(env, requestedHost)
                : await buildFailoverEmbed(env, dryRun);
          await editDiscordOriginalResponse(interaction.application_id, interaction.token, { embeds: [embed] });
        } catch (err) {
          console.error(`Discord /torii ${subName} failed:`, err);
          await editDiscordOriginalResponse(interaction.application_id, interaction.token, {
            embeds: [
              {
                title: "Command Error",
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
