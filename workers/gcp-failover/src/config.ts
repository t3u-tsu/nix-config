import type { FailoverConfig, WorkerEnv } from "./types.ts";

export const FAILOVER_AFTER_SEC = 90;
export const FAILBACK_STABLE_SEC = 300;
export const DISCORD_API_BASE = "https://discord.com/api/v10";
export const FETCH_TIMEOUT_MS = 10_000;
export const LIVE_METRICS_TIMEOUT_MS = 2_500;
export const PENDING_ALARM_RETRY_MS = 15_000;
export const DISCORD_SIGNATURE_MAX_SKEW_SEC = 300;
export const DISCORD_INTERACTION_TTL_MS = DISCORD_SIGNATURE_MAX_SKEW_SEC * 2 * 1000;

function positiveThreshold(raw: string | undefined, name: string, fallbackSec: number): number {
  if (raw === undefined || raw === "") return fallbackSec;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number, got: ${raw}`);
  }
  return value;
}

export function loadConfig(env: WorkerEnv): FailoverConfig {
  return {
    failoverAfterSec: positiveThreshold(env.FAILOVER_AFTER_SEC, "FAILOVER_AFTER_SEC", FAILOVER_AFTER_SEC),
    failbackStableSec: positiveThreshold(env.FAILBACK_STABLE_SEC, "FAILBACK_STABLE_SEC", FAILBACK_STABLE_SEC),
  };
}
