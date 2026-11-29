import { jsonResponse } from "../lib/auth.js";
import { buildConfirmResponse, handleDiscordComponent, TORII_COMMAND_DEF } from "./commands.js";
import {
  buildFailoverEmbed,
  buildHelpEmbed,
  buildLogEmbed,
  buildStatusEmbed,
  buildSysEmbed,
  COLOR_RED,
} from "./embeds.js";

const MAX_DISCORD_BODY_BYTES = 65536;
const DISCORD_SIGNATURE_MAX_SKEW_SEC = 300;
const DISCORD_SNOWFLAKE_RE = /^\d{17,20}$/;
const DISCORD_API_BASE = "https://discord.com/api/v10";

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

function isAllowedDiscordUser(env, userId) {
  if (!userId || !env.DISCORD_ALLOWED_USER_IDS) return false;
  const allowed = env.DISCORD_ALLOWED_USER_IDS.split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  return allowed.includes(userId);
}

export async function verifyDiscordSignature(request, rawBody, publicKeyHex) {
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

export async function editDiscordOriginalResponse(applicationId, token, payload) {
  const res = await fetch(`${DISCORD_API_BASE}/webhooks/${applicationId}/${token}/messages/@original`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    console.error(`Discord webhook follow-up failed (${res.status}): ${await res.text()}`);
  }
}

export async function handleDiscordSync(request, env) {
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

export async function handleDiscord(request, env, ctx) {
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
    const requestedHost = subOptions.find((o) => o.name === "host")?.value ?? null;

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
