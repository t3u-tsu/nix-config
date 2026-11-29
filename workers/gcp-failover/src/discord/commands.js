import { jsonResponse } from "../lib/auth.js";
import { formatDuration } from "../lib/format.js";
import { getFailoverStub } from "../state.js";
import { buildFailoverEmbed, COLOR_AMBER, COLOR_GREEN, COLOR_RED } from "./embeds.js";
import { editDiscordOriginalResponse } from "./index.js";

const CONFIRM_TTL_SEC = 300;

export const TORII_COMMAND_DEF = {
  name: "torii",
  description: "Manage failover and inspect SBC status",
  options: [
    {
      type: 1,
      name: "help",
      description: "Show available /torii commands and usage",
    },
    {
      type: 1,
      name: "status",
      description: "Show failover mode, SBC/GCP status, and last heartbeat",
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
      description: "Pause automatic failover and failback",
    },
    {
      type: 1,
      name: "resume",
      description: "Resume automatic failover and failback",
    },
    {
      type: 1,
      name: "failover",
      description: "Evaluate failover or failback immediately",
      options: [
        {
          type: 5,
          name: "dry_run",
          description: "Preview without modifying GCP or DNS; defaults to true",
          required: false,
        },
      ],
    },
  ],
};

export function buildConfirmResponse(action) {
  const epochSec = Math.floor(Date.now() / 1000);
  const prompts = {
    pause: "Pause automatic failover?",
    resume: "Resume automatic failover?",
    failover: "Run live failover evaluation?",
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
              label: "Confirm",
              custom_id: `confirm:${action}:${epochSec}`,
            },
            {
              type: 2,
              style: 2,
              label: "Cancel",
              custom_id: `cancel:${epochSec}`,
            },
          ],
        },
      ],
    },
  });
}

export async function handleDiscordComponent(interaction, env, ctx) {
  const customId = typeof interaction.data?.custom_id === "string" ? interaction.data.custom_id : "";
  const nowSec = Math.floor(Date.now() / 1000);
  const cancelMatch = /^cancel:(\d+)$/.exec(customId);
  const confirmMatch = /^confirm:(pause|resume|failover):(\d+)$/.exec(customId);

  const ts = cancelMatch ? Number(cancelMatch[1]) : confirmMatch ? Number(confirmMatch[2]) : NaN;
  if ((!cancelMatch && !confirmMatch) || !Number.isSafeInteger(ts) || Math.abs(nowSec - ts) > CONFIRM_TTL_SEC) {
    return jsonResponse({
      type: 7,
      data: {
        content: "Confirmation expired.",
        embeds: [],
        components: [],
      },
    });
  }

  if (cancelMatch) {
    return jsonResponse({
      type: 7,
      data: {
        content: "Cancelled.",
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
            title: "Paused",
            fields: [
              { name: "Auto-Failover", value: "Paused", inline: true },
              {
                name: "Auto-Resume",
                value: `In ${formatDuration(Number(env.MAX_PAUSE_SEC || 3600))}`,
                inline: true,
              },
            ],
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
            title: "Resumed",
            fields: [{ name: "Auto-Failover", value: "Enabled", inline: true }],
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
              title: "Failover Error",
              description: "An internal error occurred while executing failover.",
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
