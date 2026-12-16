import { DurableObject } from "cloudflare:workers";
import { LIVE_METRICS_TIMEOUT_MS, loadConfig, PENDING_ALARM_RETRY_MS } from "./config.ts";
import { evaluateFailover, syncSbcDdns } from "./failover.ts";
import { jsonResponse } from "./lib/auth.ts";
import { isIpv4 } from "./lib/format.ts";
import type {
  AgentConnectionInfo,
  AgentRole,
  AgentSocketAttachment,
  EventEntry,
  FailoverMode,
  FailoverPatch,
  FailoverSnapshot,
  FailoverStateMachine,
  HostMetrics,
  LiveAgentReport,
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
  sbcDisconnectedAtMs: null,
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
    sbcDisconnectedAtMs: optNumber(stored["sbcDisconnectedAtMs"]),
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
function isAgentRole(value: unknown): value is AgentRole {
  return value === "sbc" || value === "gcp";
}

function readAttachment(raw: unknown): AgentSocketAttachment | null {
  if (!isRecord(raw) || !isAgentRole(raw["role"])) return null;
  const connectedAtMs = optNumber(raw["connectedAtMs"]);
  const lastSeenMs = optNumber(raw["lastSeenMs"]);
  if (connectedAtMs === null || lastSeenMs === null) return null;
  return {
    role: raw["role"],
    ip: optString(raw["ip"]),
    connectedAtMs,
    lastSeenMs,
  };
}

interface PendingMetricsRequest {
  role: AgentRole;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: { metrics: HostMetrics | null; timedOut: boolean }) => void;
}

export class FailoverState extends DurableObject<WorkerEnv> implements FailoverStateMachine {
  private readonly pendingMetrics = new Map<string, PendingMetricsRequest>();

  private findFreshSocket(
    role: AgentRole,
    now: number,
    maxIdleMs: number,
  ): { ws: WebSocket; attachment: AgentSocketAttachment } | null {
    let best: { ws: WebSocket; attachment: AgentSocketAttachment } | null = null;
    for (const ws of this.ctx.getWebSockets(role)) {
      const attachment = readAttachment(ws.deserializeAttachment());
      if (attachment === null || now - attachment.lastSeenMs > maxIdleMs) continue;
      if (best === null || attachment.lastSeenMs > best.attachment.lastSeenMs) {
        best = { ws, attachment };
      }
    }
    return best;
  }

  private resolvePendingForRole(role: AgentRole): void {
    for (const [id, pending] of this.pendingMetrics.entries()) {
      if (pending.role !== role) continue;
      clearTimeout(pending.timer);
      this.pendingMetrics.delete(id);
      pending.resolve({ metrics: null, timedOut: false });
    }
  }

  private async handleSocketClosed(ws: WebSocket): Promise<void> {
    const attachment = readAttachment(ws.deserializeAttachment());
    try {
      ws.close(1000, "closed");
    } catch {
      // Ignore already-closed sockets.
    }
    if (attachment !== null) {
      this.resolvePendingForRole(attachment.role);
    }
    if (attachment?.role !== "sbc") return;

    const remaining = this.ctx.getWebSockets("sbc").filter((s) => s !== ws);
    if (remaining.length > 0) return;

    const now = Date.now();
    const next = await this.patchState({ sbcDisconnectedAtMs: now, recoveredSinceMs: null });
    if (next.autoFailover && next.mode === "NORMAL") {
      const { failoverAfterSec } = loadConfig(this.env);
      const deadlineMs = Math.max(now, (next.lastPingMs ?? now) + failoverAfterSec * 1000);
      await this.ctx.storage.setAlarm(deadlineMs);
    } else {
      await this.syncAlarm();
    }
  }

  /**
   * Handles Hibernatable WebSocket upgrade requests forwarded from the Worker
   * entrypoint for `sbc` and `gcp` agents.
   */
  override async fetch(request: Request): Promise<Response> {
    if ((request.headers.get("Upgrade") ?? "").toLowerCase() !== "websocket") {
      return jsonResponse({ error: "upgrade_required" }, 426);
    }

    const role = new URL(request.url).searchParams.get("role");
    if (!isAgentRole(role)) {
      return jsonResponse({ error: "invalid_role" }, 400);
    }

    for (const existing of this.ctx.getWebSockets(role)) {
      try {
        existing.close(1000, "replaced");
      } catch {
        // Ignore already-closed sockets.
      }
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server, [role]);

    const now = Date.now();
    const rawIp = request.headers.get("CF-Connecting-IP");
    const ip = isIpv4(rawIp) ? rawIp : null;
    const attachment: AgentSocketAttachment = {
      role,
      ip,
      connectedAtMs: now,
      lastSeenMs: now,
    };
    server.serializeAttachment(attachment);

    if (role === "sbc") {
      const prev = await this.getState();
      const sbcIp = ip ?? prev.sbcIp;
      const recoveredSinceMs = prev.mode === "FAILOVER" ? (prev.recoveredSinceMs ?? now) : null;
      const needSbcSync = Boolean(this.env.SBC_DNS_HOST) && ip !== null && ip !== prev.sbcSyncedIp;
      const needProdSync = prev.mode === "NORMAL" && ip !== null && ip !== prev.prodSyncedIp;

      await this.patchState({
        modeChangedAtMs: prev.modeChangedAtMs ?? now,
        lastPingMs: now,
        sbcDisconnectedAtMs: null,
        sbcIp,
        recoveredSinceMs,
      });
      await this.syncAlarm();

      if (ip !== null && (needSbcSync || needProdSync)) {
        this.ctx.waitUntil(
          syncSbcDdns(this.env, this, {
            connectingIp: ip,
            now,
            needSbcSync,
            needProdSync,
            lastDnsErrorNotifyMs: prev.lastDnsErrorNotifyMs,
            schedule: (promise) => this.ctx.waitUntil(promise),
          }),
        );
      }
    } else {
      await this.syncAlarm();
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Processes Hibernatable WebSocket frames: application-level `"ping"` heartbeats
   * and live `sys_res` RPC replies.
   */
  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    const now = Date.now();
    const attachment = readAttachment(ws.deserializeAttachment());

    if (message === "ping") {
      ws.send("pong");
      if (attachment !== null) {
        ws.serializeAttachment({ ...attachment, lastSeenMs: now });
        if (attachment.role === "sbc") {
          const prev = await this.getState();
          const recoveredSinceMs = prev.mode === "FAILOVER" ? (prev.recoveredSinceMs ?? now) : null;
          const ip = attachment.ip;
          const needSbcSync = Boolean(this.env.SBC_DNS_HOST) && ip !== null && ip !== prev.sbcSyncedIp;
          const needProdSync = prev.mode === "NORMAL" && ip !== null && ip !== prev.prodSyncedIp;

          await this.patchState({
            modeChangedAtMs: prev.modeChangedAtMs ?? now,
            lastPingMs: now,
            sbcDisconnectedAtMs: null,
            sbcIp: ip ?? prev.sbcIp,
            recoveredSinceMs,
          });
          await this.syncAlarm();

          if (ip !== null && (needSbcSync || needProdSync)) {
            this.ctx.waitUntil(
              syncSbcDdns(this.env, this, {
                connectingIp: ip,
                now,
                needSbcSync,
                needProdSync,
                lastDnsErrorNotifyMs: prev.lastDnsErrorNotifyMs,
                schedule: (promise) => this.ctx.waitUntil(promise),
              }),
            );
          }
        }
      }
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }

    if (isRecord(parsed) && parsed["type"] === "sys_res" && typeof parsed["id"] === "string") {
      if (attachment !== null) {
        ws.serializeAttachment({ ...attachment, lastSeenMs: now });
      }
      const pending = this.pendingMetrics.get(parsed["id"]);
      if (pending !== undefined) {
        clearTimeout(pending.timer);
        this.pendingMetrics.delete(parsed["id"]);
        pending.resolve({ metrics: sanitizeMetrics(parsed["metrics"], now), timedOut: false });
      }
    }
  }

  override async webSocketClose(ws: WebSocket, _code: number, _reason: string, _wasClean: boolean): Promise<void> {
    await this.handleSocketClosed(ws);
  }

  override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    await this.handleSocketClosed(ws);
  }

  /**
   * Sweeps half-open WebSockets, evaluates failover/failback, and schedules the
   * next watchdog alarm.
   */
  override async alarm(): Promise<void> {
    const now = Date.now();
    const { failoverAfterSec } = loadConfig(this.env);
    const failoverAfterMs = failoverAfterSec * 1000;

    const swept = new Set<WebSocket>();
    let sbcSwept = false;
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = readAttachment(ws.deserializeAttachment());
      if (attachment === null || now - attachment.lastSeenMs >= failoverAfterMs) {
        swept.add(ws);
        try {
          ws.close(1011, "heartbeat_timeout");
        } catch {
          // Ignore already-closed sockets.
        }
        if (attachment?.role === "sbc") {
          sbcSwept = true;
        }
      }
    }

    if (sbcSwept) {
      const remainingSbc = this.ctx.getWebSockets("sbc").filter((s) => !swept.has(s));
      if (remainingSbc.length === 0) {
        await this.patchState({ sbcDisconnectedAtMs: now, recoveredSinceMs: null });
      }
    }

    const outcome = await evaluateFailover(this.env, { dryRun: false, stub: this });
    if (outcome.action === "failover_pending" || outcome.action === "failback_pending") {
      await this.ctx.storage.setAlarm(Date.now() + PENDING_ALARM_RETRY_MS);
    } else {
      await this.syncAlarm();
    }
  }

  /**
   * Schedules or clears the Durable Object watchdog alarm based on current
   * connection state, failover thresholds, and auto-resume timers.
   */
  async syncAlarm(): Promise<number | null> {
    const state = await this.getState();
    const now = Date.now();
    const { failoverAfterSec, failbackStableSec } = loadConfig(this.env);
    const failoverAfterMs = failoverAfterSec * 1000;
    const failbackStableMs = failbackStableSec * 1000;

    const candidates: number[] = [];

    if (state.transition !== null) {
      candidates.push(now + PENDING_ALARM_RETRY_MS);
    }

    for (const ws of this.ctx.getWebSockets()) {
      const attachment = readAttachment(ws.deserializeAttachment());
      if (attachment !== null) {
        candidates.push(attachment.lastSeenMs + failoverAfterMs);
      }
    }

    if (!state.autoFailover) {
      if (state.autoResumeAtMs !== null) {
        candidates.push(Math.max(now + 1_000, state.autoResumeAtMs));
      }
    } else if (state.mode === "NORMAL") {
      if (state.sbcDisconnectedAtMs !== null) {
        const refMs = Math.min(state.sbcDisconnectedAtMs, state.lastPingMs ?? state.sbcDisconnectedAtMs);
        candidates.push(refMs + failoverAfterMs);
      } else if (state.lastPingMs !== null) {
        candidates.push(state.lastPingMs + failoverAfterMs);
      }
    } else if (state.mode === "FAILOVER" && state.recoveredSinceMs !== null) {
      candidates.push(state.recoveredSinceMs + failbackStableMs);
    }

    if (candidates.length === 0) {
      await this.ctx.storage.deleteAlarm();
      return null;
    }

    const earliest = Math.min(...candidates);
    const targetMs = earliest <= now ? now + PENDING_ALARM_RETRY_MS : earliest;
    await this.ctx.storage.setAlarm(targetMs);
    return targetMs;
  }

  /**
   * Returns current WebSocket connection metadata for `role` without issuing a
   * live metrics RPC round-trip.
   */
  async getAgentConnection(role: AgentRole): Promise<AgentConnectionInfo> {
    const now = Date.now();
    const { failoverAfterSec } = loadConfig(this.env);
    const fresh = this.findFreshSocket(role, now, failoverAfterSec * 1000);
    if (fresh === null) {
      return { connected: false, ip: null, connectedAtMs: null, lastSeenMs: null };
    }
    return {
      connected: true,
      ip: fresh.attachment.ip,
      connectedAtMs: fresh.attachment.connectedAtMs,
      lastSeenMs: fresh.attachment.lastSeenMs,
    };
  }

  /**
   * Requests fresh host metrics over the active WebSocket for `role`.
   * Returns `metrics: null` on disconnect or timeout and never falls back to stale cache.
   */
  async requestLiveMetrics(role: AgentRole, timeoutMs = LIVE_METRICS_TIMEOUT_MS): Promise<LiveAgentReport> {
    const now = Date.now();
    const { failoverAfterSec } = loadConfig(this.env);
    const fresh = this.findFreshSocket(role, now, failoverAfterSec * 1000);
    if (fresh === null) {
      return { connected: false, ip: null, connectedAtMs: null, lastSeenMs: null, metrics: null };
    }

    const id = crypto.randomUUID();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const metricsPromise = new Promise<{ metrics: HostMetrics | null; timedOut: boolean }>((resolve) => {
      timer = setTimeout(() => {
        this.pendingMetrics.delete(id);
        resolve({ metrics: null, timedOut: true });
      }, timeoutMs);
      this.pendingMetrics.set(id, { role, timer, resolve });
    });

    try {
      fresh.ws.send(JSON.stringify({ type: "sys_req", id }));
    } catch {
      if (timer !== undefined) clearTimeout(timer);
      this.pendingMetrics.delete(id);
      return { connected: false, ip: null, connectedAtMs: null, lastSeenMs: null, metrics: null };
    }

    const result = await metricsPromise;
    return {
      connected: true,
      ip: fresh.attachment.ip,
      connectedAtMs: fresh.attachment.connectedAtMs,
      lastSeenMs: fresh.attachment.lastSeenMs,
      metrics: result.metrics,
      ...(result.timedOut ? { timedOut: true } : {}),
    };
  }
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
      sbcDisconnectedAtMs: null,
      sbcIp,
      recoveredSinceMs,
      sbcMetrics: nextSbcMetrics,
    };
    await this.ctx.storage.put(STATE_KEY, next);
    await this.syncAlarm();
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
