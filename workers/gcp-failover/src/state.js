import { DurableObject } from "cloudflare:workers";
import { isIpv4 } from "./lib/format.js";

const STATE_KEY = "state";
const DO_INSTANCE_NAME = "torii-chan";
const MAX_PING_BODY_BYTES = 8192;
const MAX_EVENTS = 20;
const encoder = new TextEncoder();

export const DEFAULT_STATE = Object.freeze({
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
});

export function getFailoverStub(env) {
  return env.FAILOVER_DO.get(env.FAILOVER_DO.idFromName(DO_INSTANCE_NAME));
}

function finiteNumberOrNull(value, { min = -Infinity, max = Infinity } = {}) {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max
    ? value
    : null;
}

function sanitizeLoad(value) {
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

function sanitizeServices(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const result = {};
  let count = 0;
  for (const [k, v] of Object.entries(value)) {
    if (count >= 20) break;
    const key = String(k).trim().slice(0, 64);
    if (!key) continue;
    if (typeof v === "boolean" || typeof v === "string") {
      result[key] = typeof v === "string" ? v.trim().slice(0, 64) : v;
      count++;
    }
  }
  return count > 0 ? result : null;
}

export function sanitizeMetrics(raw, nowMs) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const host = typeof raw.host === "string" ? raw.host.trim().slice(0, 128) || null : null;
  const reportedAtIso =
    typeof raw.reportedAtIso === "string" && !Number.isNaN(Date.parse(raw.reportedAtIso))
      ? raw.reportedAtIso
      : new Date(nowMs).toISOString();

  return {
    host,
    uptimeSec: finiteNumberOrNull(raw.uptimeSec, { min: 0 }),
    load: sanitizeLoad(raw.load),
    memTotalMb: finiteNumberOrNull(raw.memTotalMb, { min: 0 }),
    memAvailMb: finiteNumberOrNull(raw.memAvailMb, { min: 0 }),
    diskUsedPct: finiteNumberOrNull(raw.diskUsedPct, { min: 0, max: 100 }),
    cpuTempC: finiteNumberOrNull(raw.cpuTempC, { min: -50, max: 150 }),
    services: sanitizeServices(raw.services),
    reportedAtIso,
  };
}

export async function parseOptionalPingMetrics(request, now) {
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

/**
 * Strongly consistent SQLite-backed Durable Object holding the failover
 * state machine and DDNS sync checkpoints for `torii-chan`.
 *
 * @example
 * const stub = env.FAILOVER_DO.get(env.FAILOVER_DO.idFromName("torii-chan"));
 * const state = await stub.getState();
 */
export class FailoverState extends DurableObject {
  /**
   * Returns the current persisted failover state merged with defaults.
   *
   * @example
   * const state = await stub.getState();
   */
  async getState() {
    const stored = await this.ctx.storage.get(STATE_KEY);
    const merged = { ...DEFAULT_STATE, ...(stored ?? {}) };
    if (stored && stored.autoFailover === undefined && stored.paused === true) {
      merged.autoFailover = false;
    }
    if (stored && stored.sbcMetrics === undefined && stored.metrics) {
      merged.sbcMetrics = stored.metrics;
    }
    return merged;
  }

  /**
   * Atomically merges `patch` into the persisted state and returns the new state.
   *
   * @example
   * const next = await stub.patchState({ autoFailover: false, autoResumeAtMs: null });
   */
  async patchState(patch) {
    const prev = await this.getState();
    const next = { ...prev, ...patch };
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
  async tryStartTransition(expectedMode, transition, lockTtlMs = 45_000) {
    const prev = await this.getState();
    const sameTransition = prev.transition === null || prev.transition === transition;
    const lockFree = prev.transitionLockUntilMs === null || Date.now() >= prev.transitionLockUntilMs;
    if (prev.mode !== expectedMode || !sameTransition || !lockFree) {
      return { ok: false, state: prev };
    }
    const next = { ...prev, transition, transitionLockUntilMs: Date.now() + lockTtlMs };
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
  async recordPing({ now, connectingIp, metrics }) {
    const prev = await this.getState();
    const hasValidIp = isIpv4(connectingIp);
    const sbcIp = hasValidIp ? connectingIp : prev.sbcIp;
    const recoveredSinceMs = prev.mode === "FAILOVER" ? (prev.recoveredSinceMs ?? now) : null;
    const nextSbcMetrics = metrics !== null ? metrics : prev.sbcMetrics;

    const needSbcSync = Boolean(this.env.SBC_DNS_HOST) && hasValidIp && connectingIp !== prev.sbcSyncedIp;
    const needProdSync = prev.mode === "NORMAL" && hasValidIp && connectingIp !== prev.prodSyncedIp;

    const next = {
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
  async recordGcpMetrics(metrics) {
    const prev = await this.getState();
    const next = { ...prev, gcpMetrics: metrics };
    await this.ctx.storage.put(STATE_KEY, next);
    return next;
  }

  /**
   * Atomically prepends a bounded event entry to the persisted history log.
   *
   * @example
   * await stub.appendEvent("failover", "SBC -> GCP · 198.51.100.10");
   */
  async appendEvent(type, detail) {
    const prev = await this.getState();
    const entry = {
      ts: Math.floor(Date.now() / 1000),
      type: String(type),
      detail: String(detail).slice(0, 140),
    };
    const prevEvents = Array.isArray(prev.events) ? prev.events : [];
    const events = [entry, ...prevEvents].slice(0, MAX_EVENTS);
    await this.ctx.storage.put(STATE_KEY, { ...prev, events });
    return events;
  }
}
