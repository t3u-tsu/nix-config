import { jsonResponse } from "../lib/auth.ts";
import { getFailoverStub } from "../state.ts";
import type { ConfirmAction, DiscordCommandDefinition, DiscordInteraction, WorkerEnv } from "../types.ts";
import { editDiscordOriginalResponse } from "./api.ts";
import { buildFailoverEmbed, COLOR_AMBER, COLOR_GREEN, COLOR_RED } from "./embeds.ts";

const CONFIRM_TTL_SEC = 300;

export const TORII_COMMAND_DEF: DiscordCommandDefinition = {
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
      description: "Show host metrics and service status",
      options: [
        {
          type: 3,
          name: "host",
          description: "Target host (defaults to currently active host)",
          required: false,
          choices: [
            { name: "SBC", value: "sbc" },
            { name: "GCP", value: "gcp" },
          ],
        },
      ],
    },
    {
      type: 1,
      name: "log",
      description: "Show recent failover, failback, and DDNS history",
    },
    {
      type: 1,
      name: "auto",
      description: "Enable or disable automatic failover",
      options: [
        {
          type: 5,
          name: "enabled",
          description: "Turn automatic failover on or off",
          required: true,
        },
      ],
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

export function buildConfirmResponse(action: ConfirmAction): Response {
  const epochSec = Math.floor(Date.now() / 1000);
  const prompts: Record<ConfirmAction, string> = {
    auto_on: "Enable automatic failover?",
    auto_off: "Disable automatic failover?",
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

export async function handleDiscordComponent(
  interaction: DiscordInteraction,
  env: WorkerEnv,
  ctx: ExecutionContext,
): Promise<Response> {
  const customId = typeof interaction.data?.custom_id === "string" ? interaction.data.custom_id : "";
  const nowSec = Math.floor(Date.now() / 1000);
  const cancelMatch = /^cancel:(\d+)$/.exec(customId);
  const confirmMatch = /^confirm:(auto_on|auto_off|failover):(\d+)$/.exec(customId);

  const ts = cancelMatch !== null ? Number(cancelMatch[1]) : confirmMatch !== null ? Number(confirmMatch[2]) : NaN;
  if ((cancelMatch === null && confirmMatch === null) || !Number.isSafeInteger(ts) || Math.abs(nowSec - ts) > CONFIRM_TTL_SEC) {
    return jsonResponse({
      type: 7,
      data: {
        content: "Confirmation expired.",
        embeds: [],
        components: [],
      },
    });
  }

  if (cancelMatch !== null) {
    return jsonResponse({
      type: 7,
      data: {
        content: "Cancelled.",
        embeds: [],
        components: [],
      },
    });
  }

  const action = confirmMatch?.[1];

  if (action === "auto_on" || action === "auto_off") {
    const enabled = action === "auto_on";
    const stub = getFailoverStub(env);
    await stub.patchState({ autoFailover: enabled, autoResumeAtMs: null });
    await stub.syncAlarm();
    await stub.appendEvent("auto", enabled ? "Enabled (Discord)" : "Disabled (Discord)").catch(() => {});
    return jsonResponse({
      type: 7,
      data: {
        content: "",
        embeds: [
          {
            title: "Auto-Failover",
            description: enabled ? "Enabled." : "Disabled.",
            color: enabled ? COLOR_GREEN : COLOR_AMBER,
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
