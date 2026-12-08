import { DurableObject } from "cloudflare:workers";
import { isIpv4 } from "./lib/format.ts";
import type {
  EventEntry,
  FailoverMode,
  FailoverPatch,
  FailoverSnapshot,
  FailoverStateMachine,
  HostMetrics,
  PingRecord,
  PingResult,
  TransitionGuardResult,
  TransitionKind,
  WorkerEnv,
} from "./types.ts";
import { isRecord } from "./types.ts";

const STATE_KEY = "state";
const DO_INSTANCE_NAME = "torii-chan";
const MAX_PING_BODY_BYTES = 8192;
const MAX_EVENTS = 20;
const encoder = new TextEncoder();

const DEFAULT_SNAPSHOT: FailoverSnapshot = {
  mode: "NORMAL",
  modeChangedAtMs: null,
  transition: null,
  transitionLockUntilMs: null,
  autoFailover: true,
  autoResumeAtMs: null,
  lastPingMs: null,
  recoveredSinceMs: null,
  sbcIp: null,
  sbcSyncedIp: null,
  prodSyncedIp: null,
  gceIp: null,
  lastDnsErrorNotifyMs: null,
  sbcMetrics: null,
  gcpMetrics: null,
  lastAction: null,
  lastActionAt: null,
  events: [],
};

export const DEFAULT_STATE: Readonly<FailoverSnapshot> = Object.freeze(DEFAULT_SNAPSHOT);

function isNullableString(value: unknown): boolean {
  return value === null || typeof value === "string";
}

function isNullableFiniteNumber(value: unknown): boolean {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

function isNullableLoad(value: unknown): boolean {
  return (
    value === null ||
    typeof value === "string" ||
    (Array.isArray(value) && value.every((n) => typeof n === "number" && Number.isFinite(n)))
  );
}

function isNullableServices(value: unknown): boolean {
  if (value === null) return true;
  if (!isRecord(value)) return false;
  return Object.values(value).every((v) => typeof v === "string" || typeof v === "boolean");
}

function isStoredMetrics(value: unknown): value is HostMetrics {
  if (!isRecord(value)) return false;
  return (
    isNullableString(value["host"]) &&
    typeof value["reportedAtIso"] === "string" &&
    isNullableFiniteNumber(value["uptimeSec"]) &&
    isNullableFiniteNumber(value["memTotalMb"]) &&
    isNullableFiniteNumber(value["memAvailMb"]) &&
    isNullableFiniteNumber(value["diskUsedPct"]) &&
    isNullableFiniteNumber(value["cpuTempC"]) &&
    isNullableLoad(value["load"]) &&
    isNullableServices(value["services"])
  );
}

function isEventEntry(value: unknown): value is EventEntry {
  return (
    isRecord(value) &&
    typeof value["ts"] === "number" &&
    Number.isFinite(value["ts"]) &&
    typeof value["type"] === "string" &&
    typeof value["detail"] === "string"
  );
}

function parseEvents(value: unknown): EventEntry[] {
  return Array.isArray(value) ? value.filter(isEventEntry) : [];
}

function isTransition(value: unknown): value is TransitionKind {
  return value === "failing_over" || value === "failing_back";
}

function finiteNumberOrNull(value: unknown, { min = -Infinity, max = Infinity } = {}): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : null;
}

function optNumber(value: unknown): number | null {
  return finiteNumberOrNull(value);
}

function optString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function readSnapshot(stored: unknown): FailoverSnapshot {
  if (!isRecord(stored)) return { ...DEFAULT_STATE, events: [] };
  return {
    mode: stored["mode"] === "FAILOVER" ? "FAILOVER" : "NORMAL",
    modeChangedAtMs: optNumber(stored["modeChangedAtMs"]),
    transition: isTransition(stored["transition"]) ? stored["transition"] : null,
    transitionLockUntilMs: optNumber(stored["transitionLockUntilMs"]),
    autoFailover: stored["autoFailover"] !== undefined ? stored["autoFailover"] === true : stored["paused"] !== true,
    autoResumeAtMs: optNumber(stored["autoResumeAtMs"]),
    lastPingMs: optNumber(stored["lastPingMs"]),
    recoveredSinceMs: optNumber(stored["recoveredSinceMs"]),
    sbcIp: optString(stored["sbcIp"]),
    sbcSyncedIp: optString(stored["sbcSyncedIp"]),
    prodSyncedIp: optString(stored["prodSyncedIp"]),
    gceIp: optString(stored["gceIp"]),
    lastDnsErrorNotifyMs: optNumber(stored["lastDnsErrorNotifyMs"]),
    sbcMetrics: isStoredMetrics(stored["sbcMetrics"])
      ? stored["sbcMetrics"]
      : isStoredMetrics(stored["metrics"])
        ? stored["metrics"]
        : null,
    gcpMetrics: isStoredMetrics(stored["gcpMetrics"]) ? stored["gcpMetrics"] : null,
    lastAction: optString(stored["lastAction"]),
    lastActionAt: optString(stored["lastActionAt"]),
    events: parseEvents(stored["events"]),
  };
}

function sanitizeLoad(value: unknown): number[] | string | null {
  if (Array.isArray(value)) {
    const nums = value.slice(0, 3).filter((n) => typeof n === "number" && Number.isFinite(n));
    return nums.length > 0 ? nums : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim().slice(0, 64);
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

const UNSAFE_SERVICE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function sanitizeServices(value: unknown): Record<string, string | boolean> | null {
  if (!isRecord(value)) return null;
  const result: Record<string, string | boolean> = {};
  let count = 0;
  for (const [k, v] of Object.entries(value)) {
    if (count >= 20) break;
    const key = k.trim().slice(0, 64);
    if (!key || UNSAFE_SERVICE_KEYS.has(key)) continue;
    if (typeof v === "boolean" || typeof v === "string") {
      result[key] = typeof v === "string" ? v.trim().slice(0, 64) : v;
      count++;
    }
  }
  return count > 0 ? result : null;
}

export function sanitizeMetrics(raw: unknown, nowMs: number): HostMetrics | null {
  if (!isRecord(raw)) return null;
  const host = typeof raw["host"] === "string" ? raw["host"].trim().slice(0, 128) || null : null;
  const reportedAtIso =
    typeof raw["reportedAtIso"] === "string" && !Number.isNaN(Date.parse(raw["reportedAtIso"]))
      ? raw["reportedAtIso"]
      : new Date(nowMs).toISOString();

  return {
    host,
    uptimeSec: finiteNumberOrNull(raw["uptimeSec"], { min: 0 }),
    load: sanitizeLoad(raw["load"]),
    memTotalMb: finiteNumberOrNull(raw["memTotalMb"], { min: 0 }),
    memAvailMb: finiteNumberOrNull(raw["memAvailMb"], { min: 0 }),
    diskUsedPct: finiteNumberOrNull(raw["diskUsedPct"], { min: 0, max: 100 }),
    cpuTempC: finiteNumberOrNull(raw["cpuTempC"], { min: -50, max: 150 }),
    services: sanitizeServices(raw["services"]),
    reportedAtIso,
  };
}

export async function parseOptionalPingMetrics(request: Request, now: number): Promise<HostMetrics | null> {
  const contentLength = Number(request.headers.get("Content-Length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_PING_BODY_BYTES) return null;
  try {
    const rawText = await request.text();
    if (!rawText || encoder.encode(rawText).byteLength > MAX_PING_BODY_BYTES) return null;
    return sanitizeMetrics(JSON.parse(rawText), now);
  } catch {
    return null;
  }
}

export function getFailoverStub(env: WorkerEnv): FailoverStateMachine {
  // The generated Env types the binding as an unbranded namespace because the
  // config references this worker by name; the stub is in fact FailoverState's
  // RPC surface.
  return env.FAILOVER_DO.get(env.FAILOVER_DO.idFromName(DO_INSTANCE_NAME)) as DurableObjectStub<FailoverState>;
}

/**
 * Strongly consistent SQLite-backed Durable Object holding the failover
 * state machine and DDNS sync checkpoints for `torii-chan`.
 *
 * @example
 * const stub = env.FAILOVER_DO.get(env.FAILOVER_DO.idFromName("torii-chan"));
 * const state = await stub.getState();
 */
export class FailoverState extends DurableObject<WorkerEnv> implements FailoverStateMachine {
  /**
   * Returns the current persisted failover state merged with defaults.
   *
   * @example
   * const state = await stub.getState();
   */
  async getState(): Promise<FailoverSnapshot> {
    const stored: unknown = await this.ctx.storage.get(STATE_KEY);
    return readSnapshot(stored);
  }

  /**
   * Atomically merges `patch` into the persisted state and returns the new state.
   *
   * @example
   * const next = await stub.patchState({ autoFailover: false, autoResumeAtMs: null });
   */
  async patchState(patch: FailoverPatch): Promise<FailoverSnapshot> {
    const prev = await this.getState();
    const next: FailoverSnapshot = { ...prev, ...patch };
    if (patch.transition === null && !Object.hasOwn(patch, "transitionLockUntilMs")) {
      next.transitionLockUntilMs = null;
    }
    await this.ctx.storage.put(STATE_KEY, next);
    return next;
  }

  /**
   * Atomically starts `transition` only when the persisted mode is `expectedMode`.
   * Re-entry with the same transition is allowed (retry of an in-progress
   * transition) and blocked while `transitionLockUntilMs` is still in the future,
   * so overlapping cron invocations cannot run the transition concurrently.
   * Returns `{ ok: true, state }` on success or `{ ok: false, state }` otherwise.
   *
   * @example
   * const cas = await stub.tryStartTransition("NORMAL", "failing_over");
   */
  async tryStartTransition(
    expectedMode: FailoverMode,
    transition: TransitionKind,
    lockTtlMs = 45_000,
  ): Promise<TransitionGuardResult> {
    const prev = await this.getState();
    const sameTransition = prev.transition === null || prev.transition === transition;
    const lockFree = prev.transitionLockUntilMs === null || Date.now() >= prev.transitionLockUntilMs;
    if (prev.mode !== expectedMode || !sameTransition || !lockFree) {
      return { ok: false, state: prev };
    }
    const next: FailoverSnapshot = { ...prev, transition, transitionLockUntilMs: Date.now() + lockTtlMs };
    await this.ctx.storage.put(STATE_KEY, next);
    return { ok: true, state: next };
  }

  /**
   * Atomically records an SBC heartbeat and reports whether SBC or production
   * DNS records still need to be synced to `connectingIp`.
   *
   * @example
   * const { state, needSbcSync, needProdSync } = await stub.recordPing({
   *   now: Date.now(),
   *   connectingIp: "203.0.113.10",
   *   metrics: null,
   * });
   */
  async recordPing({ now, connectingIp, metrics }: PingRecord): Promise<PingResult> {
    const prev = await this.getState();
    const hasValidIp = isIpv4(connectingIp);
    const sbcIp = hasValidIp ? connectingIp : prev.sbcIp;
    const recoveredSinceMs = prev.mode === "FAILOVER" ? (prev.recoveredSinceMs ?? now) : null;
    const nextSbcMetrics = metrics !== null ? metrics : prev.sbcMetrics;

    const needSbcSync = Boolean(this.env.SBC_DNS_HOST) && hasValidIp && connectingIp !== prev.sbcSyncedIp;
    const needProdSync = prev.mode === "NORMAL" && hasValidIp && connectingIp !== prev.prodSyncedIp;

    const next: FailoverSnapshot = {
      ...prev,
      modeChangedAtMs: prev.modeChangedAtMs ?? now,
      lastPingMs: now,
      sbcIp,
      recoveredSinceMs,
      sbcMetrics: nextSbcMetrics,
    };
    await this.ctx.storage.put(STATE_KEY, next);
    return { state: next, needSbcSync, needProdSync };
  }

  /**
   * Atomically updates the persisted GCP metrics snapshot without modifying
   * heartbeat timestamps, IP state, or failover mode.
   *
   * @example
   * await stub.recordGcpMetrics(metrics);
   */
  async recordGcpMetrics(metrics: HostMetrics): Promise<FailoverSnapshot> {
    const prev = await this.getState();
    const next: FailoverSnapshot = { ...prev, gcpMetrics: metrics };
    await this.ctx.storage.put(STATE_KEY, next);
    return next;
  }

  /**
   * Atomically prepends a bounded event entry to the persisted history log.
   *
   * @example
   * await stub.appendEvent("failover", "SBC -> GCP · 198.51.100.10");
   */
  async appendEvent(type: string, detail: string): Promise<EventEntry[]> {
    const prev = await this.getState();
    const entry: EventEntry = {
      ts: Math.floor(Date.now() / 1000),
      type,
      detail: detail.slice(0, 140),
    };
    const events = [entry, ...prev.events].slice(0, MAX_EVENTS);
    await this.ctx.storage.put(STATE_KEY, { ...prev, events });
    return events;
  }
}
