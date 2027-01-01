import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { register } from "node:module";

import { isRecord } from "../src/types.ts";
import type { FailoverPatch, WorkerEnv } from "../src/types.ts";

register("./cf-loader.mjs", import.meta.url);

interface FakeWsHandle extends WebSocket {
  sent: string[];
  closed: boolean;
  closeCode: number | null;
  closeReason: string | null;
  peer: FakeWsHandle | null;
  _onSend: ((text: string) => void) | null;
  _onClose: ((ws: FakeWsHandle, code: number, reason: string) => void) | null;
}

interface MockCall {
  target: string;
  method: string;
  body?: string;
}

interface FetchControl {
  statusSequence: string[];
  fixedStatus: string | null;
  natIp: string;
  stopStatus: number;
  startStatuses: number[];
  dnsParkStatus: number;
  dnsRecords: Record<string, string | null>;
}

function asWorkerEnv(env: object): WorkerEnv {
  return env as WorkerEnv;
}

function asDurableObjectState(ctx: object): DurableObjectState {
  return ctx as DurableObjectState;
}

function asExecutionContext(ctx: object): ExecutionContext {
  return ctx as ExecutionContext;
}

function asFailoverPatch(patch: object): FailoverPatch {
  return patch as FailoverPatch;
}

async function jsonBody(res: Response): Promise<Record<string, unknown>> {
  const parsed: unknown = await res.json();
  assert.ok(isRecord(parsed));
  return parsed;
}

function jsonRes(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function gceBody(status: string, natIp: string | null = null): object {
  return { status, networkInterfaces: natIp ? [{ accessConfigs: [{ natIP: natIp }] }] : [] };
}

function flushAsyncWork(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

(async () => {
  const config = await import("../src/config.ts");
  const stateMod = await import("../src/state.ts");
  const failoverMod = await import("../src/failover.ts");
  const embedsMod = await import("../src/discord/embeds.ts");
  const workerModule = await import("../src/index.ts");

  const fetchHandler = workerModule.default.fetch;
  assert.ok(fetchHandler !== undefined);
  type FetchRequest = Parameters<typeof fetchHandler>[0];

  const GCE_ENV = {
    GCP_PROJECT_ID: "test-project",
    GCP_ZONE: "test-zone",
    GCP_INSTANCE: "torii-chan-gcp",
  };

  async function generateTestSaKey(): Promise<string> {
    const generated = await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    );
    assert.ok(typeof generated === "object" && "privateKey" in generated && "publicKey" in generated);
    const exported = await crypto.subtle.exportKey("pkcs8", generated.privateKey);
    assert.ok(exported instanceof ArrayBuffer);
    const pkcs8 = new Uint8Array(exported);
    let binary = "";
    for (const byte of pkcs8) binary += String.fromCharCode(byte);
    const b64 = btoa(binary).replace(/(.{64})/g, "$1\n");
    return `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----`;
  }

  const TEST_GCP_SA_KEY = JSON.stringify({
    client_email: "torii-chan@test-project.iam.gserviceaccount.com",
    private_key: await generateTestSaKey(),
  });

  function createDoHarness(env: Record<string, unknown> = {}) {
    const storageMap = new Map<string, unknown>();
    const accepted = new Map<FakeWsHandle, string[]>();
    const pendingWaitUntil: Promise<unknown>[] = [];
    let alarmMs: number | null = null;

    const ctx = {
      storage: {
        get: async (key: string) => storageMap.get(key),
        put: async (key: string, value: unknown) => {
          storageMap.set(key, value);
        },
        delete: async (key: string) => {
          storageMap.delete(key);
        },
        getAlarm: async () => alarmMs,
        setAlarm: async (scheduledTime: number | Date) => {
          alarmMs = scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;
        },
        deleteAlarm: async () => {
          alarmMs = null;
        },
      },
      acceptWebSocket: (ws: FakeWsHandle, tags: string[] = []) => {
        accepted.set(ws, [...tags]);
        ws._onClose = (closedWs) => {
          accepted.delete(closedWs);
        };
      },
      getWebSockets: (tag?: string): FakeWsHandle[] => {
        const list: FakeWsHandle[] = [];
        for (const [ws, tags] of accepted.entries()) {
          if (tag === undefined || tags.includes(tag)) {
            list.push(ws);
          }
        }
        return list;
      },
      waitUntil: (promise: Promise<unknown>) => {
        pendingWaitUntil.push(promise);
      },
    };
    const stub = new stateMod.FailoverState(asDurableObjectState(ctx), asWorkerEnv(env));
    return {
      stub,
      putRawState: (value: unknown) => {
        storageMap.set("state", value);
      },
      getStored: (key: string) => storageMap.get(key),
      getAlarm: () => alarmMs,
      getWebSockets: (tag?: string) => ctx.getWebSockets(tag),
      flushWaitUntil: async () => {
        while (pendingWaitUntil.length > 0) {
          const batch = pendingWaitUntil.splice(0, pendingWaitUntil.length);
          await Promise.allSettled(batch);
        }
      },
    };
  }

  function newDurableObject(env: Record<string, unknown> = {}) {
    return createDoHarness(env).stub;
  }

  async function seededStub(initialPatch: Record<string, unknown> = {}) {
    const stub = newDurableObject();
    await stub.patchState(asFailoverPatch(initialPatch));
    return stub;
  }

  function workerEnv({
    stub,
    overrides = {},
  }: { stub?: object; overrides?: Record<string, unknown> } = {}) {
    const baseEnv: Record<string, unknown> = {
      HEARTBEAT_TOKEN: "heartbeat-token",
      METRICS_TOKEN: "metrics-token",
      ADMIN_TOKEN: "admin-token",
      CF_API_TOKEN: "cf-token",
      CF_ZONE_NAME: "example.test",
      SBC_DNS_HOST: "sbc.example.test",
      GCP_DNS_HOST: "gcp.example.test",
      PROD_DOMAINS: "app.example.test",
      GCP_SA_KEY: TEST_GCP_SA_KEY,
      ...GCE_ENV,
      ...overrides,
    };
    const doStub = stub ?? newDurableObject(baseEnv);
    baseEnv["FAILOVER_DO"] = { idFromName: () => "torii-chan", get: () => doStub };
    return baseEnv as {
      HEARTBEAT_TOKEN: string;
      METRICS_TOKEN: string | undefined;
      ADMIN_TOKEN: string;
      CF_API_TOKEN: string;
      CF_ZONE_NAME: string;
      SBC_DNS_HOST: string;
      GCP_DNS_HOST: string;
      PROD_DOMAINS: string;
      GCP_SA_KEY: string;
      FAILOVER_DO: { idFromName: () => string; get: () => object };
      GCP_PROJECT_ID: string;
      GCP_ZONE: string;
      GCP_INSTANCE: string;
    };
  }

  function workerCtx() {
    return { waitUntil() {} };
  }

  function workerRequest(
    path: string,
    {
      method = "POST",
      token,
      body,
      headers = {},
    }: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ): FetchRequest {
    const requestHeaders: Record<string, string> = { ...headers };
    if (token) requestHeaders["Authorization"] = `Bearer ${token}`;
    return new Request(`https://worker.example.test${path}`, {
      method,
      headers: requestHeaders,
      ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    }) as FetchRequest;
  }

  function fetchMethod(init: unknown): string {
    if (isRecord(init)) {
      const method = init["method"];
      if (typeof method === "string") return method;
    }
    return "GET";
  }

  function dnsRecordUpdates(
    calls: MockCall[],
  ): { name: string; content: string; ttl: unknown; proxied: unknown }[] {
    const updates: { name: string; content: string; ttl: unknown; proxied: unknown }[] = [];
    for (const call of calls) {
      if (
        !call.target.includes("/dns_records") ||
        (call.method !== "POST" && call.method !== "PUT") ||
        call.body === undefined
      ) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(call.body);
      } catch {
        continue;
      }
      if (isRecord(parsed) && typeof parsed["name"] === "string" && typeof parsed["content"] === "string") {
        updates.push({
          name: parsed["name"],
          content: parsed["content"],
          ttl: parsed["ttl"],
          proxied: parsed["proxied"],
        });
      }
    }
    return updates;
  }

  function assertParkedDnsUpdate(calls: MockCall[], name: string): void {
    const parked = dnsRecordUpdates(calls).find(
      (update) => update.name === name && update.content === "192.0.2.1",
    );
    assert.ok(parked !== undefined, `Expected parked DNS update for ${name}`);
    assert.equal(parked.ttl, 60);
    assert.equal(parked.proxied, false);
  }

  function mockGcpCloudflareFetch(t: TestContext, controlOverrides: Partial<FetchControl> = {}) {
    const control: FetchControl = {
      statusSequence: [],
      fixedStatus: null,
      natIp: "203.0.113.5",
      stopStatus: 200,
      startStatuses: [],
      dnsParkStatus: 200,
      dnsRecords: {},
      ...controlOverrides,
    };
    const calls: MockCall[] = [];
    t.mock.method(globalThis, "fetch", async (url: unknown, init: unknown = {}): Promise<Response> => {
      const target = String(url);
      const method = fetchMethod(init);
      const body = isRecord(init) && typeof init["body"] === "string" ? init["body"] : undefined;
      calls.push({ target, method, ...(body !== undefined ? { body } : {}) });
      if (target.startsWith("https://oauth2.googleapis.com/token")) {
        return jsonRes(200, { access_token: "test-access-token" });
      }
      if (target.includes("/instances/torii-chan-gcp/stop")) {
        return jsonRes(control.stopStatus, {});
      }
      if (target.includes("/instances/torii-chan-gcp/start")) {
        return jsonRes(control.startStatuses.shift() ?? 200, {});
      }
      if (target.includes("/instances/torii-chan-gcp")) {
        const status =
          control.statusSequence.length > 0
            ? (control.statusSequence.shift() ?? "")
            : (control.fixedStatus ?? "RUNNING");
        return jsonRes(200, gceBody(status, status === "RUNNING" ? control.natIp : null));
      }
      if (target.startsWith("https://api.cloudflare.com/client/v4/zones?")) {
        return jsonRes(200, { success: true, result: [{ id: "zone-123" }] });
      }
      if (target.includes("/dns_records")) {
        if (method === "GET") {
          const name = new URL(target).searchParams.get("name");
          const ip = name !== null ? control.dnsRecords[name] : undefined;
          if (typeof ip === "string") {
            return jsonRes(200, { success: true, result: [{ id: `rec-${name}`, name, content: ip }] });
          }
        }
        if ((method === "PUT" || method === "POST") && control.dnsParkStatus !== 200) {
          return jsonRes(control.dnsParkStatus, {
            success: false,
            errors: [{ message: "dns write failed" }],
          });
        }
        return jsonRes(200, { success: true, result: [] });
      }
      return jsonRes(200, { success: true, result: null });
    });
    return { calls, control };
  }

  function mockFailoverFetchWithDnsFailure(
    t: TestContext,
    { failDomain, status, natIp = "203.0.113.5" }: { failDomain: string; status: string; natIp?: string },
  ) {
    const successfulDnsWrites: { name: string; content: string }[] = [];
    const calls: MockCall[] = [];
    t.mock.method(globalThis, "fetch", async (url: unknown, init: unknown = {}): Promise<Response> => {
      const target = String(url);
      const method = fetchMethod(init);
      const body = isRecord(init) && typeof init["body"] === "string" ? init["body"] : undefined;
      calls.push({ target, method, ...(body !== undefined ? { body } : {}) });
      if (target.startsWith("https://oauth2.googleapis.com/token")) {
        return jsonRes(200, { access_token: "test-access-token" });
      }
      if (target.includes("/instances/torii-chan-gcp/stop")) {
        return jsonRes(200, {});
      }
      if (target.includes("/instances/torii-chan-gcp/start")) {
        return jsonRes(200, {});
      }
      if (target.includes("/instances/torii-chan-gcp")) {
        return jsonRes(200, gceBody(status, status === "RUNNING" ? natIp : null));
      }
      if (target.startsWith("https://api.cloudflare.com/client/v4/zones?")) {
        return jsonRes(200, { success: true, result: [{ id: "zone-123" }] });
      }
      if (target.includes("/dns_records")) {
        if (method === "GET") {
          const name = new URL(target).searchParams.get("name");
          return jsonRes(200, {
            success: true,
            result: name !== null ? [{ id: `rec-${name}`, name, content: "203.0.113.1" }] : [],
          });
        }
        if ((method === "PUT" || method === "POST") && body !== undefined) {
          const parsed: unknown = JSON.parse(body);
          if (isRecord(parsed) && typeof parsed["name"] === "string" && typeof parsed["content"] === "string") {
            if (parsed["name"] === failDomain) {
              return jsonRes(500, { success: false, errors: [{ message: "dns write failed" }] });
            }
            successfulDnsWrites.push({ name: parsed["name"], content: parsed["content"] });
            return jsonRes(200, { success: true, result: { id: `rec-${parsed["name"]}` } });
          }
        }
        return jsonRes(200, { success: true, result: [] });
      }
      return jsonRes(200, { success: true, result: null });
    });
    return { calls, successfulDnsWrites };
  }

  test("loadConfig applies defaults and rejects invalid thresholds", () => {
    assert.deepEqual(config.loadConfig(asWorkerEnv({})), {
      failoverAfterSec: config.FAILOVER_AFTER_SEC,
      failbackStableSec: config.FAILBACK_STABLE_SEC,
    });
    assert.equal(config.FAILOVER_AFTER_SEC, 30);
    assert.equal(config.FAILBACK_STABLE_SEC, 300);
    assert.equal(config.DISCORD_API_BASE, "https://discord.com/api/v10");
    assert.equal(config.FETCH_TIMEOUT_MS, 10000);

    assert.deepEqual(config.loadConfig(asWorkerEnv({ FAILOVER_AFTER_SEC: "60", FAILBACK_STABLE_SEC: 45 })), {
      failoverAfterSec: 60,
      failbackStableSec: 45,
    });
    assert.deepEqual(config.loadConfig(asWorkerEnv({ FAILOVER_AFTER_SEC: "" })), {
      failoverAfterSec: 30,
      failbackStableSec: 300,
    });

    for (const bad of ["abc", "0", "-5", "NaN", Number.NaN, Number.POSITIVE_INFINITY, {}, []]) {
      assert.throws(() => config.loadConfig(asWorkerEnv({ FAILOVER_AFTER_SEC: bad })), /FAILOVER_AFTER_SEC/);
      assert.throws(() => config.loadConfig(asWorkerEnv({ FAILBACK_STABLE_SEC: bad })), /FAILBACK_STABLE_SEC/);
    }
  });

  test("legacy POST /torii-chan/ping and /torii-chan/metrics return 404", async () => {
    const env = workerEnv();
    const pingRes = await fetchHandler(
      workerRequest("/torii-chan/ping", { token: env.HEARTBEAT_TOKEN }),
      asWorkerEnv(env),
      asExecutionContext(workerCtx()),
    );
    assert.equal(pingRes.status, 404);

    const metricsRes = await fetchHandler(
      workerRequest("/torii-chan/metrics", { token: env.METRICS_TOKEN }),
      asWorkerEnv(env),
      asExecutionContext(workerCtx()),
    );
    assert.equal(metricsRes.status, 404);
  });

  test("tryStartTransition enforces single-flight CAS semantics", async () => {
    const stub = await seededStub({ mode: "NORMAL" });

    const acquired = await stub.tryStartTransition("NORMAL", "failing_over");
    assert.equal(acquired.ok, true);
    assert.equal(acquired.state.transition, "failing_over");
    assert.ok(acquired.state.transitionStartedAtMs !== null);
    assert.ok(acquired.state.transitionLockUntilMs !== null);
    assert.ok(acquired.state.transitionLockUntilMs > Date.now());
    const initialStartedAt = acquired.state.transitionStartedAtMs;

    const stolen = await stub.tryStartTransition("NORMAL", "failing_over");
    assert.equal(stolen.ok, false);
    assert.equal(stolen.state.transition, "failing_over");

    await stub.patchState(asFailoverPatch({ transitionLockUntilMs: Date.now() - 1_000 }));
    const reentered = await stub.tryStartTransition("NORMAL", "failing_over");
    assert.equal(reentered.ok, true);
    assert.equal(reentered.state.transitionStartedAtMs, initialStartedAt);

    await stub.patchState(asFailoverPatch({ transition: null, mode: "FAILOVER" }));
    assert.equal((await stub.getState()).transitionStartedAtMs, null);
    const wrongMode = await stub.tryStartTransition("NORMAL", "failing_over");
    assert.equal(wrongMode.ok, false);
    assert.equal(wrongMode.state.mode, "FAILOVER");

    const failback = await stub.tryStartTransition("FAILOVER", "failing_back");
    assert.equal(failback.ok, true);
    assert.equal(failback.state.transition, "failing_back");
  });

  test("claimDiscordInteraction serializes concurrent claims per ID and across distinct IDs", async () => {
    const stub = newDurableObject();
    const sameId = await Promise.all([
      stub.claimDiscordInteraction("111111111111111111"),
      stub.claimDiscordInteraction("111111111111111111"),
    ]);
    assert.deepEqual(sameId, [true, false]);
    assert.equal(await stub.claimDiscordInteraction("111111111111111111"), false);

    const distinctIds = await Promise.all([
      stub.claimDiscordInteraction("222222222222222222"),
      stub.claimDiscordInteraction("333333333333333333"),
    ]);
    assert.deepEqual(distinctIds, [true, true]);
    assert.equal(await stub.claimDiscordInteraction("222222222222222222"), false);
    assert.equal(await stub.claimDiscordInteraction("333333333333333333"), false);
  });

  test("claimDiscordInteraction rejects duplicates until TTL expiry", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });
    try {
      const stub = newDurableObject();
      assert.equal(await stub.claimDiscordInteraction("111111111111111111", 60_000), true);
      t.mock.timers.tick(59_999);
      assert.equal(await stub.claimDiscordInteraction("111111111111111111", 60_000), false);
      t.mock.timers.tick(2);
      assert.equal(await stub.claimDiscordInteraction("111111111111111111", 60_000), true);
    } finally {
      t.mock.timers.reset();
    }
  });

  test("claimDiscordInteraction evicts the earliest-expiring entry beyond 512 claims", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });
    try {
      const harness = createDoHarness();
      for (let index = 0; index < 513; index++) {
        assert.equal(await harness.stub.claimDiscordInteraction(`id-${index}`, 60_000), true);
        t.mock.timers.tick(1);
      }
      const stored = harness.getStored("discord_interactions");
      assert.ok(isRecord(stored));
      assert.equal(Object.keys(stored).length, 512);
      assert.equal(Object.hasOwn(stored, "id-0"), false);
      assert.equal(Object.hasOwn(stored, "id-1"), true);
      assert.equal(Object.hasOwn(stored, "id-512"), true);

      assert.equal(await harness.stub.claimDiscordInteraction("id-0", 60_000), true);
      const storedAfter = harness.getStored("discord_interactions");
      assert.ok(isRecord(storedAfter));
      assert.equal(Object.keys(storedAfter).length, 512);
      assert.equal(Object.hasOwn(storedAfter, "id-0"), true);
      assert.equal(Object.hasOwn(storedAfter, "id-1"), false);
    } finally {
      t.mock.timers.reset();
    }
  });

  test("claimDiscordInteraction handles prototype keys, empty IDs, and invalid TTLs safely", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });
    try {
      const harness = createDoHarness();
      for (const id of ["__proto__", "toString", "constructor"]) {
        assert.equal(await harness.stub.claimDiscordInteraction(id, 60_000), true);
        assert.equal(await harness.stub.claimDiscordInteraction(id, 60_000), false);
      }
      const stored = harness.getStored("discord_interactions");
      assert.ok(isRecord(stored));
      assert.equal(Object.hasOwn(stored, "__proto__"), true);
      assert.equal(Object.hasOwn(stored, "toString"), true);
      assert.equal(Object.hasOwn(stored, "constructor"), true);

      assert.equal(await harness.stub.claimDiscordInteraction("", 60_000), false);

      for (const [id, ttlMs] of [
        ["invalid-zero", 0],
        ["invalid-negative", -1],
        ["invalid-nan", Number.NaN],
      ] as const) {
        assert.equal(await harness.stub.claimDiscordInteraction(id, ttlMs), true);
        assert.equal(await harness.stub.claimDiscordInteraction(id, ttlMs), false);
      }

      t.mock.timers.tick(config.DISCORD_INTERACTION_TTL_MS - 1);
      assert.equal(await harness.stub.claimDiscordInteraction("invalid-zero", 0), false);
      t.mock.timers.tick(2);
      assert.equal(await harness.stub.claimDiscordInteraction("invalid-zero", 0), true);
    } finally {
      t.mock.timers.reset();
    }
  });

  test("performFailover returns noop while a transition is in progress", async (t) => {
    const { calls } = mockGcpCloudflareFetch(t);
    const stub = await seededStub({ mode: "NORMAL", transition: "failing_back" });

    const result = await failoverMod.performFailover(asWorkerEnv(workerEnv({ stub })), stub, 200_000, {
      dryRun: false,
      failoverAfterMs: 180_000,
    });
    assert.deepEqual(result, {
      action: "noop",
      reason: "transition_in_progress",
      mode: "NORMAL",
      dryRun: false,
    });
    assert.equal(calls.length, 0);
  });

  test("performFailback returns noop while a transition is in progress", async (t) => {
    const { calls } = mockGcpCloudflareFetch(t);
    const stub = await seededStub({
      mode: "FAILOVER",
      transition: "failing_over",
      sbcIp: "203.0.113.10",
      recoveredSinceMs: Date.now() - 400_000,
    });

    const result = await failoverMod.performFailback(
      asWorkerEnv(workerEnv({ stub })),
      stub,
      await stub.getState(),
      Date.now(),
      { dryRun: false },
    );
    assert.deepEqual(result, {
      action: "noop",
      reason: "transition_in_progress",
      mode: "FAILOVER",
      dryRun: false,
    });
    assert.equal(calls.length, 0);
  });

  test("performFailover aborts when SBC recovers while GCE boots and parks GCP DNS", async (t) => {
    const { calls } = mockGcpCloudflareFetch(t, {
      statusSequence: ["TERMINATED"],
      dnsRecords: { "gcp.example.test": "203.0.113.5" },
    });
    const now = Date.now();
    const stub = await seededStub({
      mode: "NORMAL",
      lastPingMs: now - 5_000,
      gcpSyncedIp: "203.0.113.5",
    });

    const result = await failoverMod.performFailover(asWorkerEnv(workerEnv({ stub })), stub, 200_000, {
      dryRun: false,
      failoverAfterMs: 180_000,
    });

    assert.deepEqual(result, { action: "abort_failover", dryRun: false });
    const state = await stub.getState();
    assert.equal(state.mode, "NORMAL");
    assert.equal(state.transition, null);
    assert.equal(state.transitionLockUntilMs, null);
    assert.equal(state.gcpSyncedIp, null);
    assert.equal(state.events[0]?.type, "abort_failover");
    assert.ok(calls.some((c) => c.method === "POST" && c.target.includes("/instances/torii-chan-gcp/stop")));
    assertParkedDnsUpdate(calls, "gcp.example.test");
    assert.equal(calls.some((call) => call.method === "DELETE"), false);
  });

  test("performFailover abort_failover completes even when GCP DNS parking fails", async (t) => {
    const { calls } = mockGcpCloudflareFetch(t, {
      statusSequence: ["TERMINATED"],
      dnsRecords: { "gcp.example.test": "203.0.113.5" },
      dnsParkStatus: 500,
    });
    const now = Date.now();
    const stub = await seededStub({
      mode: "NORMAL",
      lastPingMs: now - 5_000,
      gcpSyncedIp: "203.0.113.5",
    });

    const result = await failoverMod.performFailover(asWorkerEnv(workerEnv({ stub })), stub, 200_000, {
      dryRun: false,
      failoverAfterMs: 180_000,
    });

    assert.deepEqual(result, { action: "abort_failover", dryRun: false });
    const state = await stub.getState();
    assert.equal(state.mode, "NORMAL");
    assert.equal(state.transition, null);
    assert.equal(state.transitionLockUntilMs, null);
    assert.equal(state.gcpSyncedIp, null);
    assert.ok(state.events.some((event) => event.type === "abort_failover"));
    assert.ok(state.events.some((event) => event.type === "dns_error"));
    assertParkedDnsUpdate(calls, "gcp.example.test");
    assert.equal(calls.some((call) => call.method === "DELETE"), false);
  });

  test("performFailover completes DNS cutover when SBC stays down", async (t) => {
    const { calls } = mockGcpCloudflareFetch(t, { statusSequence: ["TERMINATED"] });
    const stub = await seededStub({ mode: "NORMAL", lastPingMs: Date.now() - 200_000 });

    const result = await failoverMod.performFailover(asWorkerEnv(workerEnv({ stub })), stub, 200_000, {
      dryRun: false,
      failoverAfterMs: 180_000,
    });

    assert.ok(result.action === "failover" && result.dryRun === false);
    assert.equal(result.gceIp, "203.0.113.5");
    const state = await stub.getState();
    assert.equal(state.mode, "FAILOVER");
    assert.equal(state.transition, null);
    assert.equal(state.transitionLockUntilMs, null);
    assert.equal(state.gceIp, "203.0.113.5");
    assert.equal(state.gcpSyncedIp, "203.0.113.5");
    assert.ok(calls.some((c) => c.method === "POST" && c.target.includes("/dns_records")));
    const updates = dnsRecordUpdates(calls);
    assert.ok(updates.some((u) => u.name === "app.example.test" && u.content === "203.0.113.5"));
    assert.ok(updates.some((u) => u.name === "gcp.example.test" && u.content === "203.0.113.5"));
  });

  test("performFailover skips GCP_DNS_HOST write when gceIp already matches gcpSyncedIp", async (t) => {
    const { calls } = mockGcpCloudflareFetch(t, { statusSequence: ["TERMINATED"] });
    const stub = await seededStub({
      mode: "NORMAL",
      lastPingMs: Date.now() - 200_000,
      gcpSyncedIp: "203.0.113.5",
    });

    const result = await failoverMod.performFailover(asWorkerEnv(workerEnv({ stub })), stub, 200_000, {
      dryRun: false,
      failoverAfterMs: 180_000,
    });

    assert.ok(result.action === "failover" && result.dryRun === false);
    assert.equal(result.gceIp, "203.0.113.5");
    const updates = dnsRecordUpdates(calls);
    assert.equal(updates.some((u) => u.name === "gcp.example.test"), false);
    assert.ok(updates.some((u) => u.name === "app.example.test" && u.content === "203.0.113.5"));
    assert.equal((await stub.getState()).gcpSyncedIp, "203.0.113.5");
  });

  test("failover_pending releases the lock and the next tick completes the failover", async (t) => {
    const { calls, control } = mockGcpCloudflareFetch(t);
    control.fixedStatus = "PROVISIONING";
    const stub = await seededStub({ mode: "NORMAL", lastPingMs: Date.now() - 200_000 });

    t.mock.timers.enable({ apis: ["setTimeout"] });
    let pendingSettled = false;
    const pendingPromise = failoverMod
      .performFailover(asWorkerEnv(workerEnv({ stub })), stub, 200_000, {
        dryRun: false,
        failoverAfterMs: 180_000,
      })
      .finally(() => {
        pendingSettled = true;
      });
    while (!pendingSettled) {
      await flushAsyncWork();
      t.mock.timers.tick(2000);
    }
    const pending = await pendingPromise;
    t.mock.timers.reset();

    assert.ok(pending.action === "failover_pending" && pending.dryRun === false);
    assert.equal(pending.gceStatus, "PROVISIONING");
    const pendingState = await stub.getState();
    assert.equal(pendingState.mode, "NORMAL");
    assert.equal(pendingState.transition, "failing_over");
    assert.equal(pendingState.transitionLockUntilMs, null);

    control.fixedStatus = null;
    const completed = await failoverMod.performFailover(asWorkerEnv(workerEnv({ stub })), stub, 200_000, {
      dryRun: false,
      failoverAfterMs: 180_000,
    });

    assert.ok(completed.action === "failover" && completed.dryRun === false);
    assert.equal(completed.gceIp, "203.0.113.5");
    const finalState = await stub.getState();
    assert.equal(finalState.mode, "FAILOVER");
    assert.equal(finalState.transition, null);
    assert.equal(finalState.transitionLockUntilMs, null);
    assert.equal(finalState.gceIp, "203.0.113.5");
    assert.ok(calls.some((c) => c.method === "POST" && c.target.includes("/dns_records")));
  });

  test("failback_pending releases the lock and the next tick completes the failback", async (t) => {
    const { calls, control } = mockGcpCloudflareFetch(t);
    control.fixedStatus = "RUNNING";
    const stub = await seededStub({
      mode: "FAILOVER",
      sbcIp: "203.0.113.10",
      gceIp: "203.0.113.5",
      recoveredSinceMs: Date.now() - 400_000,
      lastPingMs: Date.now() - 1_000,
    });

    t.mock.timers.enable({ apis: ["setTimeout"] });
    let pendingSettled = false;
    const pendingPromise = failoverMod
      .performFailback(asWorkerEnv(workerEnv({ stub })), stub, await stub.getState(), Date.now(), { dryRun: false })
      .finally(() => {
        pendingSettled = true;
      });
    while (!pendingSettled) {
      await flushAsyncWork();
      t.mock.timers.tick(2000);
    }
    const pending = await pendingPromise;
    t.mock.timers.reset();

    assert.ok(pending.action === "failback_pending" && pending.dryRun === false);
    assert.equal(pending.gceStatus, "RUNNING");
    const pendingState = await stub.getState();
    assert.equal(pendingState.mode, "FAILOVER");
    assert.equal(pendingState.transition, "failing_back");
    assert.equal(pendingState.transitionLockUntilMs, null);

    control.fixedStatus = "TERMINATED";
    const completed = await failoverMod.performFailback(
      asWorkerEnv(workerEnv({ stub })),
      stub,
      await stub.getState(),
      Date.now(),
      { dryRun: false },
    );

    assert.ok(completed.action === "failback" && completed.dryRun === false);
    assert.equal(completed.sbcIp, "203.0.113.10");
    const finalState = await stub.getState();
    assert.equal(finalState.mode, "NORMAL");
    assert.equal(finalState.transition, null);
    assert.equal(finalState.transitionLockUntilMs, null);
    assert.equal(finalState.gceIp, null);
    assert.equal(finalState.prodSyncedIp, "203.0.113.10");
    assert.ok(calls.some((c) => c.method === "POST" && c.target.includes("/instances/torii-chan-gcp/stop")));
    assert.ok(calls.some((c) => c.method === "POST" && c.target.includes("/dns_records")));
  });

  test("performFailback parks GCP_DNS_HOST A record at TEST-NET-1 and clears gcpSyncedIp", async (t) => {
    const { calls } = mockGcpCloudflareFetch(t, {
      fixedStatus: "TERMINATED",
      dnsRecords: { "gcp.example.test": "198.51.100.88" },
    });
    const stub = await seededStub({
      mode: "FAILOVER",
      sbcIp: "203.0.113.60",
      gceIp: "198.51.100.88",
      gcpSyncedIp: "198.51.100.88",
      recoveredSinceMs: Date.now() - 400_000,
      lastPingMs: Date.now() - 1_000,
    });

    const outcome = await failoverMod.performFailback(
      asWorkerEnv(workerEnv({ stub })),
      stub,
      await stub.getState(),
      Date.now(),
      { dryRun: false },
    );

    assert.ok(outcome.action === "failback" && outcome.dryRun === false);
    const state = await stub.getState();
    assert.equal(state.mode, "NORMAL");
    assert.equal(state.gceIp, null);
    assert.equal(state.gcpSyncedIp, null);
    assertParkedDnsUpdate(calls, "gcp.example.test");
    assert.equal(calls.some((call) => call.method === "DELETE"), false);
  });

  test("abort_failover retains the transition when the GCE stop fails so the next tick retries", async (t) => {
    const { calls, control } = mockGcpCloudflareFetch(t);
    control.fixedStatus = "RUNNING";
    control.stopStatus = 500;
    const stub = await seededStub({ mode: "NORMAL", lastPingMs: Date.now() - 5_000 });

    const first = await failoverMod.performFailover(asWorkerEnv(workerEnv({ stub })), stub, 200_000, {
      dryRun: false,
      failoverAfterMs: 180_000,
    });

    assert.ok(first.action === "failover_pending" && first.dryRun === false);
    assert.equal(first.gceStatus, "RUNNING");
    const retained = await stub.getState();
    assert.equal(retained.mode, "NORMAL");
    assert.equal(retained.transition, "failing_over");
    assert.equal(retained.transitionLockUntilMs, null);
    assert.equal(retained.events[0]?.type, "abort_failover");

    control.stopStatus = 200;
    const second = await failoverMod.performFailover(asWorkerEnv(workerEnv({ stub })), stub, 200_000, {
      dryRun: false,
      failoverAfterMs: 180_000,
    });

    assert.deepEqual(second, { action: "abort_failover", dryRun: false });
    const finalState = await stub.getState();
    assert.equal(finalState.mode, "NORMAL");
    assert.equal(finalState.transition, null);
    assert.equal(finalState.transitionLockUntilMs, null);
    assert.equal(dnsRecordUpdates(calls).length, 1);
    assertParkedDnsUpdate(calls, "gcp.example.test");
    assert.equal(calls.some((c) => c.method === "DELETE"), false);
  });

  test("evaluateFailover aborts failing_over transition and parks GCP DNS", async (t) => {
    const { calls } = mockGcpCloudflareFetch(t, {
      fixedStatus: "TERMINATED",
      dnsRecords: { "gcp.example.test": "198.51.100.120" },
    });
    const stub = await seededStub({
      mode: "NORMAL",
      transition: "failing_over",
      transitionStartedAtMs: Date.now() - 1_000,
      gcpSyncedIp: "198.51.100.120",
      lastPingMs: Date.now() - 1_000,
      autoFailover: true,
    });

    const outcome = await failoverMod.evaluateFailover(asWorkerEnv(workerEnv({ stub })), {
      dryRun: false,
      stub,
    });

    assert.ok(outcome.action === "abort_failover" && outcome.dryRun === false);
    const state = await stub.getState();
    assert.equal(state.mode, "NORMAL");
    assert.equal(state.transition, null);
    assert.equal(state.gcpSyncedIp, null);
    assertParkedDnsUpdate(calls, "gcp.example.test");
    assert.equal(calls.some((call) => call.method === "DELETE"), false);
  });

  test("POST /torii-chan/mode validates and persists gceIp", async () => {
    const stub = newDurableObject();
    const env = workerEnv({ stub });

    const invalidIp = await fetchHandler(
      workerRequest("/torii-chan/mode", { token: env.ADMIN_TOKEN, body: { mode: "FAILOVER", gceIp: "999.1.1.1" } }),
      asWorkerEnv(env),
      asExecutionContext(workerCtx()),
    );
    assert.equal(invalidIp.status, 400);
    assert.equal((await jsonBody(invalidIp))["error"], "invalid_gce_ip");

    await fetchHandler(
      workerRequest("/torii-chan/mode", { token: env.ADMIN_TOKEN, body: { mode: "FAILOVER", gceIp: "203.0.113.9" } }),
      asWorkerEnv(env),
      asExecutionContext(workerCtx()),
    );
    assert.equal((await stub.getState()).gceIp, "203.0.113.9");

    const explicitNull = await fetchHandler(
      workerRequest("/torii-chan/mode", { token: env.ADMIN_TOKEN, body: { mode: "FAILOVER", gceIp: null } }),
      asWorkerEnv(env),
      asExecutionContext(workerCtx()),
    );
    assert.equal(explicitNull.status, 200);
    assert.equal((await stub.getState()).gceIp, null);

    await stub.patchState(
      asFailoverPatch({ gceIp: "203.0.113.9", gcpSyncedIp: "198.51.100.9" }),
    );
    await fetchHandler(
      workerRequest("/torii-chan/mode", { token: env.ADMIN_TOKEN, body: { mode: "NORMAL" } }),
      asWorkerEnv(env),
      asExecutionContext(workerCtx()),
    );
    const cleared = await stub.getState();
    assert.equal(cleared.mode, "NORMAL");
    assert.equal(cleared.gceIp, null);
    assert.equal(cleared.gcpSyncedIp, null);
    assert.equal(cleared.transitionLockUntilMs, null);
  });

  test("POST /torii-chan/mode rejects autoResumeSec values that overflow the resume timestamp", async () => {
    const stub = newDurableObject();
    const env = workerEnv({ stub });

    const overflow = await fetchHandler(
      workerRequest("/torii-chan/mode", {
        token: env.ADMIN_TOKEN,
        body: { autoFailover: false, autoResumeSec: Number.MAX_SAFE_INTEGER },
      }),
      asWorkerEnv(env),
      asExecutionContext(workerCtx()),
    );
    assert.equal(overflow.status, 400);
    assert.equal((await jsonBody(overflow))["error"], "invalid_auto_resume_sec");

    const valid = await fetchHandler(
      workerRequest("/torii-chan/mode", {
        token: env.ADMIN_TOKEN,
        body: { autoFailover: false, autoResumeSec: 3600 },
      }),
      asWorkerEnv(env),
      asExecutionContext(workerCtx()),
    );
    assert.equal(valid.status, 200);
    const state = await stub.getState();
    assert.ok(state.autoResumeAtMs !== null);
    assert.ok(state.autoResumeAtMs > Date.now());
  });

  test("invalid FAILOVER_AFTER_SEC fails closed instead of silently disabling failover", async () => {
    const env = workerEnv({ overrides: { FAILOVER_AFTER_SEC: "abc" } });
    const res = await fetchHandler(
      workerRequest("/torii-chan/trigger", { token: env.ADMIN_TOKEN }),
      asWorkerEnv(env),
      asExecutionContext(workerCtx()),
    );
    assert.equal(res.status, 500);
    assert.equal((await jsonBody(res))["error"], "internal_error");
  });

  test("sanitizeMetrics rejects malformed payloads and clamps service maps", () => {
    assert.equal(stateMod.sanitizeMetrics(null, Date.now()), null);
    assert.equal(stateMod.sanitizeMetrics("load: 1", Date.now()), null);
    assert.equal(stateMod.sanitizeMetrics([1, 2, 3], Date.now()), null);

    const overflowed = stateMod.sanitizeMetrics(
      {
        uptimeSec: -5,
        diskUsedPct: 250,
        cpuTempC: 1000,
        load: [1, 2, 3, 4],
        services: { nginx: "active", sshd: 123 },
      },
      Date.now(),
    );
    assert.ok(overflowed !== null);
    assert.equal(overflowed.uptimeSec, null);
    assert.equal(overflowed.diskUsedPct, null);
    assert.equal(overflowed.cpuTempC, null);
    assert.deepEqual(overflowed.load, [1, 2, 3]);
    assert.deepEqual(overflowed.services, { nginx: "active" });

    const booleanServices = stateMod.sanitizeMetrics({ services: { a: true, b: false } }, Date.now());
    assert.ok(booleanServices !== null);
    assert.deepEqual(booleanServices.services, { a: true, b: false });
  });

  test("sanitizeMetrics drops unsafe prototype-polluting service keys", () => {
    const sanitized = stateMod.sanitizeMetrics(
      {
        services: {
          ["__proto__"]: "polluted",
          ["constructor"]: "active",
          ["prototype"]: "active",
          nginx: "active",
        },
      },
      Date.now(),
    );
    assert.ok(sanitized !== null);
    assert.ok(sanitized.services !== null);
    assert.deepEqual(sanitized.services, { nginx: "active" });
    assert.deepEqual(Object.keys(sanitized.services), ["nginx"]);
  });

  function createWsEnv(overrides: Record<string, unknown> = {}) {
    const baseOverrides: Record<string, unknown> = {
      HEARTBEAT_TOKEN: "heartbeat-token",
      METRICS_TOKEN: "metrics-token",
      ADMIN_TOKEN: "admin-token",
      CF_API_TOKEN: "cf-token",
      CF_ZONE_NAME: "example.test",
      SBC_DNS_HOST: "sbc.example.test",
      GCP_DNS_HOST: "gcp.example.test",
      PROD_DOMAINS: "app.example.test",
      GCP_SA_KEY: TEST_GCP_SA_KEY,
      ...GCE_ENV,
      ...overrides,
    };
    const harness = createDoHarness(baseOverrides);
    baseOverrides["FAILOVER_DO"] = { idFromName: () => "torii-chan", get: () => harness.stub };
    return { harness, env: asWorkerEnv(baseOverrides) };
  }

  function wsUpgradeRequest(
    role: string,
    { token, ip = "203.0.113.10", upgrade = true }: { token?: string; ip?: string; upgrade?: boolean } = {},
  ): FetchRequest {
    const headers: Record<string, string> = {};
    if (upgrade) headers["Upgrade"] = "websocket";
    if (ip) headers["CF-Connecting-IP"] = ip;
    return workerRequest(`/torii-chan/ws?role=${encodeURIComponent(role)}`, {
      method: "GET",
      token,
      headers,
    });
  }

  test("GET /torii-chan/ws enforces Upgrade header, role validation, and token separation", async (t) => {
    mockGcpCloudflareFetch(t);
    const { harness, env } = createWsEnv();

    const noUpgrade = await fetchHandler(
      wsUpgradeRequest("sbc", { token: "heartbeat-token", upgrade: false }),
      env,
      asExecutionContext(workerCtx()),
    );
    assert.equal(noUpgrade.status, 426);

    const badRole = await fetchHandler(
      wsUpgradeRequest("invalid", { token: "heartbeat-token" }),
      env,
      asExecutionContext(workerCtx()),
    );
    assert.equal(badRole.status, 400);

    const sbcWrongToken = await fetchHandler(
      wsUpgradeRequest("sbc", { token: "metrics-token" }),
      env,
      asExecutionContext(workerCtx()),
    );
    assert.equal(sbcWrongToken.status, 401);

    const gcpWrongToken = await fetchHandler(
      wsUpgradeRequest("gcp", { token: "heartbeat-token" }),
      env,
      asExecutionContext(workerCtx()),
    );
    assert.equal(gcpWrongToken.status, 401);

    const sbcOk = await fetchHandler(
      wsUpgradeRequest("sbc", { token: "heartbeat-token", ip: "203.0.113.10" }),
      env,
      asExecutionContext(workerCtx()),
    );
    assert.equal(sbcOk.status, 101);
    assert.ok(sbcOk.webSocket !== null && sbcOk.webSocket !== undefined);
    await harness.flushWaitUntil();

    const firstServerWs = harness.getWebSockets("sbc")[0];
    assert.ok(firstServerWs !== undefined);

    const sbcReplaced = await fetchHandler(
      wsUpgradeRequest("sbc", { token: "heartbeat-token", ip: "203.0.113.11" }),
      env,
      asExecutionContext(workerCtx()),
    );
    assert.equal(sbcReplaced.status, 101);
    assert.equal(firstServerWs.closed, true);
    assert.equal(firstServerWs.closeCode, 1000);
    assert.equal(firstServerWs.closeReason, "replaced");
    assert.equal(harness.getWebSockets("sbc").length, 1);

    const gcpOk = await fetchHandler(
      wsUpgradeRequest("gcp", { token: "metrics-token", ip: "198.51.100.5" }),
      env,
      asExecutionContext(workerCtx()),
    );
    assert.equal(gcpOk.status, 101);
    assert.equal(harness.getWebSockets("gcp").length, 1);

    const legacy = createWsEnv({ METRICS_TOKEN: undefined });
    const gcpFallback = await fetchHandler(
      wsUpgradeRequest("gcp", { token: "heartbeat-token", ip: "198.51.100.6" }),
      legacy.env,
      asExecutionContext(workerCtx()),
    );
    assert.equal(gcpFallback.status, 503);
    assert.equal((await jsonBody(gcpFallback))["error"], "metrics_token_not_configured");
    assert.equal(harness.getWebSockets("gcp").length, 1);
  });

  test("role=gcp fails closed with 503 when METRICS_TOKEN is unset or empty", async () => {
    for (const metricsToken of [undefined, ""]) {
      const { env } = createWsEnv({ METRICS_TOKEN: metricsToken });
      const res = await fetchHandler(
        wsUpgradeRequest("gcp", { token: "heartbeat-token", ip: "198.51.100.7" }),
        env,
        asExecutionContext(workerCtx()),
      );
      assert.equal(res.status, 503);
      assert.equal((await jsonBody(res))["error"], "metrics_token_not_configured");
      assert.equal(res.headers.get("Cache-Control"), "no-store");
      assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
    }
  });

  test("POST /torii-chan/discord rejects oversized bodies with 413 by Content-Length and streamed bytes", async () => {
    const env = workerEnv();
    const tooLarge = "x".repeat(65537);

    const declared = await fetchHandler(
      workerRequest("/torii-chan/discord", {
        body: tooLarge,
        headers: { "Content-Length": String(tooLarge.length) },
      }),
      asWorkerEnv(env),
      asExecutionContext(workerCtx()),
    );
    assert.equal(declared.status, 413);
    assert.equal((await jsonBody(declared))["error"], "payload_too_large");

    const encoder = new TextEncoder();
    let streamCanceled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(tooLarge));
      },
      cancel() {
        streamCanceled = true;
      },
    });
    const streamInit = { method: "POST", body: stream, duplex: "half" } as RequestInit & { duplex: "half" };
    const streamedRequest = new Request("https://worker.example.test/torii-chan/discord", streamInit) as FetchRequest;
    const streamed = await fetchHandler(streamedRequest, asWorkerEnv(env), asExecutionContext(workerCtx()));
    assert.equal(streamed.status, 413);
    assert.equal((await jsonBody(streamed))["error"], "payload_too_large");
    assert.equal(streamCanceled, true);

    const boundary = "x".repeat(65536);
    const accepted = await fetchHandler(
      workerRequest("/torii-chan/discord", { body: boundary }),
      asWorkerEnv(env),
      asExecutionContext(workerCtx()),
    );
    assert.equal(accepted.status, 401);
    assert.equal((await jsonBody(accepted))["error"], "invalid_signature");
  });

  async function createDiscordSigner() {
    const generated = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    assert.ok(typeof generated === "object" && "privateKey" in generated && "publicKey" in generated);
    const exportedPublic = await crypto.subtle.exportKey("raw", generated.publicKey);
    assert.ok(exportedPublic instanceof ArrayBuffer);
    const rawPublic = new Uint8Array(exportedPublic);
    const encodeHex = (bytes: Uint8Array): string =>
      Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return {
      publicKeyHex: encodeHex(rawPublic),
      sign: async (payload: unknown): Promise<FetchRequest> => {
        const rawBody = JSON.stringify(payload);
        const timestamp = String(Math.floor(Date.now() / 1000));
        const signature = await crypto.subtle.sign(
          { name: "Ed25519" },
          generated.privateKey,
          new TextEncoder().encode(timestamp + rawBody),
        );
        return workerRequest("/torii-chan/discord", {
          body: rawBody,
          headers: {
            "X-Signature-Ed25519": encodeHex(new Uint8Array(signature)),
            "X-Signature-Timestamp": timestamp,
          },
        });
      },
    };
  }

  function discordInteractionEnv(signerPublicKeyHex: string, overrides: Record<string, unknown> = {}) {
    const stub = newDurableObject();
    const env = workerEnv({
      stub,
      overrides: {
        DISCORD_PUBLIC_KEY: signerPublicKeyHex,
        DISCORD_ALLOWED_USER_IDS: "111111111111111111",
        ...overrides,
      },
    });
    return { stub, env };
  }

  test("POST /torii-chan/discord rejects duplicate interaction ids with 409 without repeating side effects", async () => {
    const signer = await createDiscordSigner();
    const { stub, env } = discordInteractionEnv(signer.publicKeyHex);
    const nowSec = Math.floor(Date.now() / 1000);
    const payload = {
      id: "123456789012345678",
      type: 3,
      application_id: "123456789012345679",
      token: "interaction-token",
      data: { custom_id: `confirm:auto_off:${nowSec}` },
      member: { user: { id: "111111111111111111" } },
    };
    assert.equal((await stub.getState()).autoFailover, true);

    const first = await fetchHandler(
      await signer.sign(payload),
      asWorkerEnv(env),
      asExecutionContext(workerCtx()),
    );
    assert.equal(first.status, 200);
    assert.equal((await jsonBody(first))["type"], 7);
    assert.equal((await stub.getState()).autoFailover, false);

    await stub.patchState(asFailoverPatch({ autoFailover: true }));
    const replay = await fetchHandler(
      await signer.sign(payload),
      asWorkerEnv(env),
      asExecutionContext(workerCtx()),
    );
    assert.equal(replay.status, 409);
    assert.equal((await jsonBody(replay))["error"], "replayed_interaction");
    assert.equal((await stub.getState()).autoFailover, true);
  });

  test("POST /torii-chan/discord rejects missing or invalid interaction ids with 400", async () => {
    const signer = await createDiscordSigner();
    const { env } = discordInteractionEnv(signer.publicKeyHex);
    const base = {
      type: 2,
      application_id: "123456789012345679",
      token: "interaction-token",
      data: { name: "torii", options: [{ name: "help" }] },
      member: { user: { id: "111111111111111111" } },
    };

    for (const invalidId of [undefined, "not-a-snowflake", "123"]) {
      const payload = invalidId === undefined ? base : { ...base, id: invalidId };
      const res = await fetchHandler(
        await signer.sign(payload),
        asWorkerEnv(env),
        asExecutionContext(workerCtx()),
      );
      assert.equal(res.status, 400);
      assert.equal((await jsonBody(res))["error"], "unsupported_interaction");
    }

    const valid = await fetchHandler(
      await signer.sign({ ...base, id: "123456789012345678" }),
      asWorkerEnv(env),
      asExecutionContext(workerCtx()),
    );
    assert.equal(valid.status, 200);
    assert.equal((await jsonBody(valid))["type"], 4);
  });

  test("POST /torii-chan/discord returns 409 for replayed slash commands with security headers", async () => {
    const signer = await createDiscordSigner();
    const { env } = discordInteractionEnv(signer.publicKeyHex);
    const payload = {
      id: "123456789012345678",
      type: 2,
      application_id: "123456789012345679",
      token: "interaction-token",
      data: { name: "torii", options: [{ name: "help" }] },
      member: { user: { id: "111111111111111111" } },
    };
    const first = await fetchHandler(
      await signer.sign(payload),
      asWorkerEnv(env),
      asExecutionContext(workerCtx()),
    );
    assert.equal(first.status, 200);
    assert.equal((await jsonBody(first))["type"], 4);

    const replay = await fetchHandler(
      await signer.sign(payload),
      asWorkerEnv(env),
      asExecutionContext(workerCtx()),
    );
    assert.equal(replay.status, 409);
    assert.equal(replay.headers.get("Cache-Control"), "no-store");
    assert.equal(replay.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal((await jsonBody(replay))["error"], "replayed_interaction");
  });

  test("POST /torii-chan/discord handles repeated PING without interaction ids", async () => {
    const signer = await createDiscordSigner();
    const { env } = discordInteractionEnv(signer.publicKeyHex);
    for (let attempt = 0; attempt < 2; attempt++) {
      const res: Response = await fetchHandler(
        await signer.sign({ type: 1 }),
        asWorkerEnv(env),
        asExecutionContext(workerCtx()),
      );
      assert.equal(res.status, 200);
      assert.deepEqual(await jsonBody(res), { type: 1 });
    }
  });

  test("JSON API responses include no-store and nosniff security headers", async () => {
    const env = workerEnv();
    const healthRes = await fetchHandler(
      workerRequest("/torii-chan/health", { method: "GET" }),
      asWorkerEnv(env),
      asExecutionContext(workerCtx()),
    );
    assert.equal(healthRes.headers.get("Content-Type"), "application/json");
    assert.equal(healthRes.headers.get("Cache-Control"), "no-store");
    assert.equal(healthRes.headers.get("X-Content-Type-Options"), "nosniff");

    const notFoundRes = await fetchHandler(
      workerRequest("/torii-chan/does-not-exist", { method: "GET" }),
      asWorkerEnv(env),
      asExecutionContext(workerCtx()),
    );
    assert.equal(notFoundRes.status, 404);
    assert.equal(notFoundRes.headers.get("Cache-Control"), "no-store");
    assert.equal(notFoundRes.headers.get("X-Content-Type-Options"), "nosniff");
  });

  test("WebSocket ping replies pong, updates lastPingMs, and refreshes Watchdog Alarm", async (t) => {
    mockGcpCloudflareFetch(t);
    const { harness, env } = createWsEnv();

    const res = await fetchHandler(
      wsUpgradeRequest("sbc", { token: "heartbeat-token", ip: "203.0.113.20" }),
      env,
      asExecutionContext(workerCtx()),
    );
    assert.equal(res.status, 101);
    await harness.flushWaitUntil();

    const serverWs = harness.getWebSockets("sbc")[0];
    assert.ok(serverWs !== undefined);
    const alarmBefore = harness.getAlarm();
    assert.ok(alarmBefore !== null);

    await new Promise((resolve) => setTimeout(resolve, 20));
    await harness.stub.webSocketMessage(serverWs, "ping");

    assert.equal(serverWs.sent.at(-1), "pong");
    const alarmAfter = harness.getAlarm();
    assert.ok(alarmAfter !== null && alarmAfter >= alarmBefore);
    const state = await harness.stub.getState();
    assert.equal(state.sbcIp, "203.0.113.20");
    assert.equal(state.sbcDisconnectedAtMs, null);
    assert.ok(state.lastPingMs !== null);
  });

  test("requestLiveMetrics performs sys_req/sys_res RPC and never falls back to stale cache", async (t) => {
    mockGcpCloudflareFetch(t);
    const { harness, env } = createWsEnv();

    const offlineReport = await harness.stub.requestLiveMetrics("sbc", 50);
    assert.equal(offlineReport.connected, false);
    assert.equal(offlineReport.metrics, null);

    await fetchHandler(
      wsUpgradeRequest("sbc", { token: "heartbeat-token", ip: "203.0.113.30" }),
      env,
      asExecutionContext(workerCtx()),
    );
    await harness.flushWaitUntil();

    const serverWs = harness.getWebSockets("sbc")[0];
    assert.ok(serverWs !== undefined);

    serverWs._onSend = (raw: string) => {
      const msg: unknown = JSON.parse(raw);
      if (isRecord(msg) && msg["type"] === "sys_req" && typeof msg["id"] === "string") {
        void harness.stub.webSocketMessage(
          serverWs,
          JSON.stringify({
            type: "sys_res",
            id: msg["id"],
            metrics: {
              host: "sbc-live",
              uptimeSec: 420,
              load: [0.2, 0.3, 0.4],
              memTotalMb: 4096,
              memAvailMb: 2048,
              diskUsedPct: 35,
              cpuTempC: 44.5,
              services: { "torii-agent": "active" },
            },
          }),
        );
      }
    };

    const liveReport = await harness.stub.requestLiveMetrics("sbc", 500);
    assert.equal(liveReport.connected, true);
    assert.equal(liveReport.ip, "203.0.113.30");
    assert.ok(liveReport.metrics !== null);
    assert.equal(liveReport.metrics.host, "sbc-live");
    assert.equal(liveReport.metrics.uptimeSec, 420);
    assert.equal(liveReport.timedOut, undefined);

    serverWs._onSend = null;
    const timedOutReport = await harness.stub.requestLiveMetrics("sbc", 30);
    assert.equal(timedOutReport.connected, true);
    assert.equal(timedOutReport.metrics, null);
    assert.equal(timedOutReport.timedOut, true);
  });

  test("alarm() sweeps half-open sockets after heartbeat timeout", async (t) => {
    mockGcpCloudflareFetch(t);
    const { harness, env } = createWsEnv({ FAILOVER_AFTER_SEC: "60" });

    await fetchHandler(
      wsUpgradeRequest("sbc", { token: "heartbeat-token", ip: "203.0.113.40" }),
      env,
      asExecutionContext(workerCtx()),
    );
    await harness.flushWaitUntil();

    const serverWs = harness.getWebSockets("sbc")[0];
    assert.ok(serverWs !== undefined);

    const staleTime = Date.now() - 120_000;
    serverWs.serializeAttachment({
      role: "sbc",
      ip: "203.0.113.40",
      connectedAtMs: staleTime,
      lastSeenMs: staleTime,
    });
    await harness.stub.patchState(asFailoverPatch({ lastPingMs: staleTime, autoFailover: false }));

    await harness.stub.alarm();

    assert.equal(serverWs.closed, true);
    assert.equal(serverWs.closeCode, 1011);
    assert.equal(serverWs.closeReason, "heartbeat_timeout");
    const state = await harness.stub.getState();
    assert.ok(state.sbcDisconnectedAtMs !== null);
    assert.equal(harness.getWebSockets("sbc").length, 0);
  });

  test("role=gcp socket stale timeout stays at 90s with 30s failover threshold", async (t) => {
    mockGcpCloudflareFetch(t);
    const { harness, env } = createWsEnv();

    await fetchHandler(
      wsUpgradeRequest("gcp", { token: "metrics-token", ip: "198.51.100.120" }),
      env,
      asExecutionContext(workerCtx()),
    );
    await harness.flushWaitUntil();

    const gcpWs = harness.getWebSockets("gcp")[0];
    assert.ok(gcpWs !== undefined);

    const freshLastSeenMs = Date.now() - 35_000;
    gcpWs.serializeAttachment({
      role: "gcp",
      ip: "198.51.100.120",
      connectedAtMs: freshLastSeenMs,
      lastSeenMs: freshLastSeenMs,
    });
    assert.equal(await harness.stub.syncAlarm(), freshLastSeenMs + 90_000);

    await harness.stub.alarm();
    assert.equal(gcpWs.closed, false);
    assert.equal(harness.getWebSockets("gcp").length, 1);

    assert.deepEqual(await harness.stub.getAgentConnection("gcp"), {
      connected: true,
      ip: "198.51.100.120",
      connectedAtMs: freshLastSeenMs,
      lastSeenMs: freshLastSeenMs,
    });

    gcpWs._onSend = (raw: string) => {
      const msg: unknown = JSON.parse(raw);
      if (isRecord(msg) && msg["type"] === "sys_req" && typeof msg["id"] === "string") {
        void harness.stub.webSocketMessage(
          gcpWs,
          JSON.stringify({
            type: "sys_res",
            id: msg["id"],
            metrics: { host: "gcp", uptimeSec: 60 },
          }),
        );
      }
    };
    const liveReport = await harness.stub.requestLiveMetrics("gcp", 500);
    assert.equal(liveReport.connected, true);
    assert.ok(liveReport.metrics !== null);

    gcpWs._onSend = null;
    const staleLastSeenMs = Date.now() - 95_000;
    gcpWs.serializeAttachment({
      role: "gcp",
      ip: "198.51.100.120",
      connectedAtMs: staleLastSeenMs,
      lastSeenMs: staleLastSeenMs,
    });

    assert.deepEqual(await harness.stub.getAgentConnection("gcp"), {
      connected: false,
      ip: null,
      connectedAtMs: null,
      lastSeenMs: null,
    });
    const staleReport = await harness.stub.requestLiveMetrics("gcp", 50);
    assert.equal(staleReport.connected, false);
    assert.equal(staleReport.metrics, null);

    await harness.stub.alarm();
    assert.equal(gcpWs.closed, true);
    assert.equal(gcpWs.closeCode, 1011);
    assert.equal(gcpWs.closeReason, "heartbeat_timeout");
    assert.equal(harness.getWebSockets("gcp").length, 0);
  });

  test("WS disconnect returns /health 503 immediately, schedules grace alarm, and triggers failover", async (t) => {
    const { calls } = mockGcpCloudflareFetch(t, { statusSequence: ["TERMINATED"], natIp: "198.51.100.77" });
    const { harness, env } = createWsEnv();

    await fetchHandler(
      wsUpgradeRequest("sbc", { token: "heartbeat-token", ip: "203.0.113.50" }),
      env,
      asExecutionContext(workerCtx()),
    );
    await harness.flushWaitUntil();

    const healthyRes = await fetchHandler(
      workerRequest("/torii-chan/health", { method: "GET" }),
      env,
      asExecutionContext(workerCtx()),
    );
    assert.equal(healthyRes.status, 200);
    const healthyBody = await jsonBody(healthyRes);
    assert.equal(healthyBody["status"], "healthy");
    assert.equal(healthyBody["active_host"], "sbc");
    assert.equal("uptime" in healthyBody, false);
    assert.equal("last_heartbeat_ago" in healthyBody, false);
    assert.equal("last_seen_ago" in healthyBody, false);
    assert.ok(isRecord(healthyBody["mode"]));
    assert.equal(healthyBody["mode"]["current"], "normal");
    assert.equal(typeof healthyBody["mode"]["duration"], "string");
    assert.equal(healthyBody["mode"]["auto_failover"], true);
    assert.equal("transition" in healthyBody["mode"], false);
    assert.ok(isRecord(healthyBody["hosts"]));
    assert.ok(isRecord(healthyBody["hosts"]["sbc"]));
    assert.equal(healthyBody["hosts"]["sbc"]["status"], "online");
    assert.equal(typeof healthyBody["hosts"]["sbc"]["connected_for"], "string");
    assert.deepEqual(healthyBody["hosts"]["gcp"], { status: "offline" });

    const serverWs = harness.getWebSockets("sbc")[0];
    assert.ok(serverWs !== undefined);
    const lastPingBefore = Date.now() - 20_000;
    await harness.stub.patchState(asFailoverPatch({ lastPingMs: lastPingBefore }));
    await harness.stub.webSocketClose(serverWs, 1006, "network_drop", false);

    const stateAfterDisconnect = await harness.stub.getState();
    assert.ok(stateAfterDisconnect.sbcDisconnectedAtMs !== null);
    const scheduledAlarm = harness.getAlarm();
    assert.equal(scheduledAlarm, lastPingBefore + 30_000);
    assert.equal(await harness.stub.syncAlarm(), lastPingBefore + 30_000);

    const downRes = await fetchHandler(
      workerRequest("/torii-chan/health", { method: "GET" }),
      env,
      asExecutionContext(workerCtx()),
    );
    assert.equal(downRes.status, 503);
    const downBody = await jsonBody(downRes);
    assert.equal(downBody["status"], "down");
    assert.equal(downBody["active_host"], null);
    assert.ok(isRecord(downBody["mode"]));
    assert.equal(downBody["mode"]["current"], "normal");
    assert.ok(isRecord(downBody["hosts"]) && isRecord(downBody["hosts"]["sbc"]));
    assert.equal(downBody["hosts"]["sbc"]["status"], "disconnected");
    assert.equal("connected_for" in downBody["hosts"]["sbc"], false);
    assert.equal(typeof downBody["hosts"]["sbc"]["failover_in"], "string");
    assert.equal("failover_in_sec" in downBody["hosts"]["sbc"], false);
    assert.equal(typeof downBody["hosts"]["sbc"]["last_seen_ago"], "string");
    assert.deepEqual(downBody["hosts"]["gcp"], { status: "offline" });
    assert.equal("last_heartbeat_ago" in downBody, false);
    assert.equal("last_seen_ago" in downBody, false);

    await harness.stub.patchState(asFailoverPatch({ lastPingMs: Date.now() - 35_000 }));
    await harness.stub.alarm();

    const afterFailover = await harness.stub.getState();
    assert.equal(afterFailover.mode, "FAILOVER");
    assert.equal(afterFailover.gceIp, "198.51.100.77");
    assert.ok(calls.some((c) => c.method === "POST" && c.target.includes("/instances/torii-chan-gcp/start")));
  });

  test("SBC reconnect in FAILOVER sets recoveredSinceMs and alarm() completes failback after stable window", async (t) => {
    const { calls } = mockGcpCloudflareFetch(t, { fixedStatus: "TERMINATED" });
    const { harness, env } = createWsEnv({ FAILOVER_AFTER_SEC: "30", FAILBACK_STABLE_SEC: "300" });

    await harness.stub.patchState(
      asFailoverPatch({
        mode: "FAILOVER",
        sbcIp: "203.0.113.60",
        gceIp: "198.51.100.88",
        lastPingMs: Date.now() - 600_000,
      }),
    );

    await fetchHandler(
      wsUpgradeRequest("sbc", { token: "heartbeat-token", ip: "203.0.113.60" }),
      env,
      asExecutionContext(workerCtx()),
    );
    await harness.flushWaitUntil();

    const recoveringState = await harness.stub.getState();
    assert.equal(recoveringState.mode, "FAILOVER");
    assert.ok(recoveringState.recoveredSinceMs !== null);

    await harness.stub.patchState(asFailoverPatch({ recoveredSinceMs: Date.now() - 310_000 }));
    await harness.stub.alarm();

    const afterFailback = await harness.stub.getState();
    assert.equal(afterFailback.mode, "NORMAL");
    assert.equal(afterFailback.gceIp, null);
    assert.equal(afterFailback.prodSyncedIp, "203.0.113.60");
    assert.ok(calls.some((c) => c.method === "POST" && c.target.includes("/dns_records")));
  });

  test("GET /torii-chan/status and Discord embeds report clean LiveStatusReport without legacy fields or (WS) labels", async (t) => {
    mockGcpCloudflareFetch(t, {
      fixedStatus: "TERMINATED",
      dnsRecords: {
        "app.example.test": "203.0.113.70",
        "sbc.example.test": "203.0.113.70",
        "gcp.example.test": "192.0.2.1",
      },
    });
    const { harness, env } = createWsEnv();

    await harness.stub.patchState(
      asFailoverPatch({
        mode: "NORMAL",
        sbcIp: "203.0.113.70",
        gcpSyncedIp: "203.0.113.70",
        lastPingMs: Date.now() - 10_000,
        sbcDisconnectedAtMs: Date.now() - 5_000,
      }),
    );

    const statusRes = await fetchHandler(
      workerRequest("/torii-chan/status", { method: "GET", token: "admin-token" }),
      env,
      asExecutionContext(workerCtx()),
    );
    assert.equal(statusRes.status, 200);
    const body = await jsonBody(statusRes);
    assert.equal(body["status"], "down");
    assert.equal(body["mode"], "NORMAL");
    assert.equal(body["activeHost"], null);
    assert.equal(body["hostUptimeSec"], null);
    for (const legacyKey of [
      "lastPingIso",
      "ageSec",
      "sbcIp",
      "gceStatus",
      "gceIp",
      "sbcMetrics",
      "gcpMetrics",
      "metrics",
      "lastAction",
      "lastActionAt",
    ]) {
      assert.equal(legacyKey in body, false, `Unexpected legacy key: ${legacyKey}`);
    }
    assert.ok(isRecord(body["sbc"]));
    assert.equal(body["sbc"]["status"], "disconnected");
    assert.equal(body["sbc"]["metrics"], null);
    assert.ok(isRecord(body["dns"]));
    assert.equal(body["dns"]["prodSynced"], true);
    assert.equal(body["dns"]["sbcSynced"], true);
    assert.equal(body["dns"]["gcpSynced"], true);

    const statusEmbed = await embedsMod.buildStatusEmbed(env);
    assert.equal(statusEmbed.fields?.find((f) => f.name === "Last Heartbeat"), undefined);
    assert.equal(statusEmbed.fields?.find((f) => f.name === "Uptime"), undefined);
    const activeField = statusEmbed.fields?.find((f) => f.name === "Active");
    const autoField = statusEmbed.fields?.find((f) => f.name === "Auto-Failover");
    const durationField = statusEmbed.fields?.find((f) => f.name === "Mode Duration");
    const sbcField = statusEmbed.fields?.find((f) => f.name === "SBC");
    const gcpField = statusEmbed.fields?.find((f) => f.name === "GCP");
    const dnsField = statusEmbed.fields?.find((f) => f.name === "DNS");
    assert.equal(activeField?.value, "🟡 DOWN (SBC disconnected)");
    assert.equal(autoField?.value, "🟢 Enabled");
    assert.ok(durationField !== undefined);
    assert.ok(sbcField !== undefined && sbcField.value.includes("🟡 Disconnected (failover in"));
    assert.equal(gcpField?.value, "⚫ Stopped");
    assert.ok(dnsField !== undefined && dnsField.value.startsWith("🟢 `app.example.test`"));
    assert.equal(dnsField.value.includes("Synced"), false);

    const sysEmbed = await embedsMod.buildSysEmbed(env, "sbc");
    const sysStatusField = sysEmbed.fields?.find((f) => f.name === "Status");
    assert.ok(sysStatusField !== undefined && sysStatusField.value.includes("🟡 Disconnected (failover in"));
    assert.equal(sysEmbed.fields?.find((f) => f.name === "Uptime"), undefined);

    // Offline SBC formats age inside the SBC field.
    await harness.stub.patchState(asFailoverPatch({ lastPingMs: Date.now() - 125_000 }));
    const offlineEmbed = await embedsMod.buildStatusEmbed(env);
    assert.equal(offlineEmbed.color, embedsMod.COLOR_RED);
    assert.equal(offlineEmbed.fields?.find((f) => f.name === "Active")?.value, "🔴 DOWN (SBC offline)");
    const offlineSbcField = offlineEmbed.fields?.find((f) => f.name === "SBC");
    assert.ok(offlineSbcField !== undefined && offlineSbcField.value.includes("🔴 Offline (2m"));

    // Connected SBC has no "(WS)" label in status or sys footer.
    await fetchHandler(
      wsUpgradeRequest("sbc", { token: "heartbeat-token", ip: "203.0.113.70" }),
      env,
      asExecutionContext(workerCtx()),
    );
    await harness.flushWaitUntil();
    const serverWs = harness.getWebSockets("sbc")[0];
    assert.ok(serverWs !== undefined);
    serverWs._onSend = (raw: string) => {
      const msg: unknown = JSON.parse(raw);
      if (isRecord(msg) && msg["type"] === "sys_req" && typeof msg["id"] === "string") {
        void harness.stub.webSocketMessage(
          serverWs,
          JSON.stringify({
            type: "sys_res",
            id: msg["id"],
            metrics: { host: "sbc", uptimeSec: 3600, load: [0.1, 0.2, 0.3], memTotalMb: 4096, memAvailMb: 2048 },
          }),
        );
      }
    };

    const onlineStatusRes = await fetchHandler(
      workerRequest("/torii-chan/status", { method: "GET", token: "admin-token" }),
      env,
      asExecutionContext(workerCtx()),
    );
    const onlineStatusBody = await jsonBody(onlineStatusRes);
    assert.equal(onlineStatusBody["status"], "healthy");
    assert.equal(onlineStatusBody["activeHost"], "sbc");
    assert.equal(onlineStatusBody["hostUptimeSec"], 3600);

    const onlineStatusEmbed = await embedsMod.buildStatusEmbed(env);
    const onlineActiveField = onlineStatusEmbed.fields?.find((f) => f.name === "Active");
    assert.equal(onlineActiveField?.value, "🟢 SBC");
    const onlineSbcField = onlineStatusEmbed.fields?.find((f) => f.name === "SBC");
    assert.ok(onlineSbcField !== undefined && onlineSbcField.value.startsWith("🟢 Online\n"));
    assert.equal(onlineSbcField.value.includes("(WS)"), false);

    const onlineSysEmbed = await embedsMod.buildSysEmbed(env, "sbc");
    assert.equal(onlineSysEmbed.footer, undefined);
  });

  test("GET /torii-chan/status expects GCP_DNS_HOST parked at TEST-NET-1 when GCE is TERMINATED", async (t) => {
    const { control } = mockGcpCloudflareFetch(t, {
      fixedStatus: "TERMINATED",
      dnsRecords: {
        "app.example.test": "203.0.113.70",
        "sbc.example.test": "203.0.113.70",
      },
    });
    const { harness, env } = createWsEnv();
    await harness.stub.patchState(
      asFailoverPatch({
        mode: "NORMAL",
        sbcIp: "203.0.113.70",
        gcpSyncedIp: "203.0.113.70",
        lastPingMs: Date.now() - 1_000,
      }),
    );

    const statusRequest = () =>
      fetchHandler(
        workerRequest("/torii-chan/status", { method: "GET", token: "admin-token" }),
        env,
        asExecutionContext(workerCtx()),
      );
    const gcpRecord = (body: Record<string, unknown>): Record<string, unknown> => {
      assert.ok(isRecord(body["dns"]));
      const records = body["dns"]["records"];
      assert.ok(Array.isArray(records));
      const record = records.find(
        (entry): entry is Record<string, unknown> =>
          isRecord(entry) && entry["name"] === "gcp.example.test",
      );
      assert.ok(record !== undefined);
      return record;
    };

    const missingBody = await jsonBody(await statusRequest());
    assert.ok(isRecord(missingBody["dns"]));
    assert.equal(missingBody["dns"]["gcpSynced"], false);
    const missingGcp = gcpRecord(missingBody);
    assert.equal(missingGcp["ip"], null);
    assert.equal(missingGcp["expectedIp"], "192.0.2.1");
    assert.equal(missingGcp["synced"], false);

    control.dnsRecords["gcp.example.test"] = "192.0.2.1";
    const parkedBody = await jsonBody(await statusRequest());
    assert.ok(isRecord(parkedBody["dns"]));
    assert.equal(parkedBody["dns"]["gcpSynced"], true);
    const parkedGcp = gcpRecord(parkedBody);
    assert.equal(parkedGcp["ip"], "192.0.2.1");
    assert.equal(parkedGcp["expectedIp"], "192.0.2.1");
    assert.equal(parkedGcp["synced"], true);
    const parkedEmbed = await embedsMod.buildStatusEmbed(env);
    const parkedDnsField = parkedEmbed.fields?.find((f) => f.name === "DNS");
    assert.ok(parkedDnsField !== undefined && parkedDnsField.value.includes("🟢 `gcp.example.test` -> `192.0.2.1`"));

    control.dnsRecords["gcp.example.test"] = "198.51.100.99";
    const staleBody = await jsonBody(await statusRequest());
    assert.ok(isRecord(staleBody["dns"]));
    assert.equal(staleBody["dns"]["gcpSynced"], false);
    const staleGcp = gcpRecord(staleBody);
    assert.equal(staleGcp["ip"], "198.51.100.99");
    assert.equal(staleGcp["expectedIp"], "192.0.2.1");
    assert.equal(staleGcp["synced"], false);
  });

  test("WS ping retries DDNS sync after transient Cloudflare API failure on connect", async (t) => {
    let failDns = true;
    t.mock.method(globalThis, "fetch", async (url: unknown, init: unknown = {}): Promise<Response> => {
      const target = String(url);
      const method = fetchMethod(init);
      if (target.startsWith("https://api.cloudflare.com/client/v4/zones?")) {
        return jsonRes(200, { success: true, result: [{ id: "zone-123" }] });
      }
      if (target.includes("/dns_records")) {
        if (failDns && method !== "GET") {
          return jsonRes(500, { success: false, errors: [{ message: "transient cf error" }] });
        }
        return jsonRes(200, { success: true, result: [] });
      }
      return jsonRes(200, { success: true, result: null });
    });

    const { harness, env } = createWsEnv();
    await fetchHandler(
      wsUpgradeRequest("sbc", { token: "heartbeat-token", ip: "203.0.113.80" }),
      env,
      asExecutionContext(workerCtx()),
    );
    await harness.flushWaitUntil();

    const afterConnect = await harness.stub.getState();
    assert.equal(afterConnect.sbcSyncedIp, null);
    assert.equal(afterConnect.prodSyncedIp, null);

    failDns = false;
    const serverWs = harness.getWebSockets("sbc")[0];
    assert.ok(serverWs !== undefined);
    await harness.stub.webSocketMessage(serverWs, "ping");
    await harness.flushWaitUntil();

    const afterPing = await harness.stub.getState();
    assert.equal(afterPing.sbcSyncedIp, "203.0.113.80");
    assert.equal(afterPing.prodSyncedIp, "203.0.113.80");
  });

  test("in-flight requestLiveMetrics resolves immediately when socket closes", async (t) => {
    mockGcpCloudflareFetch(t);
    const { harness, env } = createWsEnv();

    await fetchHandler(
      wsUpgradeRequest("sbc", { token: "heartbeat-token", ip: "203.0.113.90" }),
      env,
      asExecutionContext(workerCtx()),
    );
    await harness.flushWaitUntil();

    const serverWs = harness.getWebSockets("sbc")[0];
    assert.ok(serverWs !== undefined);

    const startedAt = Date.now();
    const pendingPromise = harness.stub.requestLiveMetrics("sbc", 2_500);
    await harness.stub.webSocketClose(serverWs, 1006, "abrupt_drop", false);

    const report = await pendingPromise;
    const elapsedMs = Date.now() - startedAt;
    assert.equal(report.connected, false);
    assert.equal(report.metrics, null);
    assert.equal(report.timedOut, undefined);
    assert.ok(elapsedMs < 500, `Expected immediate resolution, took ${elapsedMs}ms`);
  });

  test("requestLiveMetrics refreshes lastSeenMs from sys_res reply (M-1)", async (t) => {
    mockGcpCloudflareFetch(t);
    const { harness, env } = createWsEnv();

    await fetchHandler(
      wsUpgradeRequest("sbc", { token: "heartbeat-token", ip: "203.0.113.91" }),
      env,
      asExecutionContext(workerCtx()),
    );
    await harness.flushWaitUntil();

    const serverWs = harness.getWebSockets("sbc")[0];
    assert.ok(serverWs !== undefined);
    const oldLastSeenMs = Date.now() - 30_000;
    serverWs.serializeAttachment({
      role: "sbc",
      ip: "203.0.113.91",
      connectedAtMs: oldLastSeenMs,
      lastSeenMs: oldLastSeenMs,
    });

    const beforeRpcMs = Date.now();
    serverWs._onSend = (raw: string) => {
      const msg: unknown = JSON.parse(raw);
      if (isRecord(msg) && msg["type"] === "sys_req" && typeof msg["id"] === "string") {
        void harness.stub.webSocketMessage(
          serverWs,
          JSON.stringify({
            type: "sys_res",
            id: msg["id"],
            metrics: { host: "sbc", uptimeSec: 120 },
          }),
        );
      }
    };

    const live = await harness.stub.requestLiveMetrics("sbc", 500);
    assert.ok(live.lastSeenMs !== null && live.lastSeenMs >= beforeRpcMs);
    assert.ok(live.lastSeenMs > oldLastSeenMs);
  });

  test("autoFailover=false suppresses failoverInSec/failbackInSec and /health reports recovering fields (M-2 & M-3)", async (t) => {
    mockGcpCloudflareFetch(t, { fixedStatus: "TERMINATED" });
    const { harness, env } = createWsEnv({ FAILOVER_AFTER_SEC: "30", FAILBACK_STABLE_SEC: "300" });

    // Disconnected SBC with autoFailover=false -> no failoverInSec in /health or /status.
    await harness.stub.patchState(
      asFailoverPatch({
        mode: "NORMAL",
        autoFailover: false,
        sbcIp: "203.0.113.92",
        lastPingMs: Date.now() - 20_000,
        sbcDisconnectedAtMs: Date.now() - 10_000,
      }),
    );

    const healthPausedRes = await fetchHandler(
      workerRequest("/torii-chan/health", { method: "GET" }),
      env,
      asExecutionContext(workerCtx()),
    );
    assert.equal(healthPausedRes.status, 503);
    const healthPaused = await jsonBody(healthPausedRes);
    assert.equal(healthPaused["status"], "down");
    assert.equal(healthPaused["active_host"], null);
    assert.ok(isRecord(healthPaused["hosts"]) && isRecord(healthPaused["hosts"]["sbc"]));
    assert.equal(healthPaused["hosts"]["sbc"]["status"], "disconnected");
    assert.equal("connected_for" in healthPaused["hosts"]["sbc"], false);
    assert.equal("failover_in" in healthPaused["hosts"]["sbc"], false);
    assert.equal("failover_in_sec" in healthPaused["hosts"]["sbc"], false);

    const statusPaused = await jsonBody(
      await fetchHandler(
        workerRequest("/torii-chan/status", { method: "GET", token: "admin-token" }),
        env,
        asExecutionContext(workerCtx()),
      ),
    );
    assert.ok(isRecord(statusPaused["sbc"]));
    assert.equal(statusPaused["sbc"]["failoverInSec"], null);
    assert.ok(isRecord(statusPaused["nextAction"]));
    assert.equal(statusPaused["nextAction"]["kind"], "none");

    // Recovering SBC in FAILOVER with GCP online and autoFailover=true -> /health emits failover + recovering fields.
    await harness.stub.patchState(
      asFailoverPatch({
        mode: "FAILOVER",
        autoFailover: true,
        recoveredSinceMs: Date.now() - 60_000,
        sbcDisconnectedAtMs: null,
      }),
    );
    await fetchHandler(
      wsUpgradeRequest("sbc", { token: "heartbeat-token", ip: "203.0.113.92" }),
      env,
      asExecutionContext(workerCtx()),
    );
    await fetchHandler(
      wsUpgradeRequest("gcp", { token: "metrics-token", ip: "198.51.100.92" }),
      env,
      asExecutionContext(workerCtx()),
    );
    await harness.flushWaitUntil();

    const healthRecoveringRes = await fetchHandler(
      workerRequest("/torii-chan/health", { method: "GET" }),
      env,
      asExecutionContext(workerCtx()),
    );
    assert.equal(healthRecoveringRes.status, 200);
    const healthRecovering = await jsonBody(healthRecoveringRes);
    assert.equal(healthRecovering["status"], "failover");
    assert.equal(healthRecovering["active_host"], "gcp");
    assert.ok(isRecord(healthRecovering["mode"]));
    assert.equal(healthRecovering["mode"]["current"], "failover");
    assert.ok(isRecord(healthRecovering["hosts"]) && isRecord(healthRecovering["hosts"]["sbc"]));
    assert.equal(healthRecovering["hosts"]["sbc"]["status"], "recovering");
    assert.equal("connected_for" in healthRecovering["hosts"]["sbc"], false);
    assert.equal(typeof healthRecovering["hosts"]["sbc"]["stable_for"], "string");
    assert.equal(typeof healthRecovering["hosts"]["sbc"]["failback_in"], "string");
    assert.equal("stable_for_sec" in healthRecovering["hosts"]["sbc"], false);
    assert.equal("failback_in_sec" in healthRecovering["hosts"]["sbc"], false);
    assert.ok(isRecord(healthRecovering["hosts"]["gcp"]));
    assert.equal(healthRecovering["hosts"]["gcp"]["status"], "online");
    assert.equal(typeof healthRecovering["hosts"]["gcp"]["connected_for"], "string");

    // With autoFailover=false while recovering, failback_in is suppressed.
    await harness.stub.patchState(asFailoverPatch({ autoFailover: false }));
    const healthRecoveringPausedRes = await fetchHandler(
      workerRequest("/torii-chan/health", { method: "GET" }),
      env,
      asExecutionContext(workerCtx()),
    );
    assert.equal(healthRecoveringPausedRes.status, 200);
    const healthRecoveringPaused = await jsonBody(healthRecoveringPausedRes);
    assert.ok(isRecord(healthRecoveringPaused["hosts"]) && isRecord(healthRecoveringPaused["hosts"]["sbc"]));
    assert.equal(healthRecoveringPaused["hosts"]["sbc"]["status"], "recovering");
    assert.equal(typeof healthRecoveringPaused["hosts"]["sbc"]["stable_for"], "string");
    assert.equal("failback_in" in healthRecoveringPaused["hosts"]["sbc"], false);
  });

  test("performFailback closes lingering GCP sockets once GCE is TERMINATED (L-2)", async (t) => {
    mockGcpCloudflareFetch(t, { fixedStatus: "TERMINATED" });
    const { harness, env } = createWsEnv();

    await harness.stub.patchState(
      asFailoverPatch({
        mode: "FAILOVER",
        sbcIp: "203.0.113.93",
        gceIp: "198.51.100.93",
        recoveredSinceMs: Date.now() - 400_000,
        lastPingMs: Date.now() - 1_000,
      }),
    );

    await fetchHandler(
      wsUpgradeRequest("gcp", { token: "metrics-token", ip: "198.51.100.93" }),
      env,
      asExecutionContext(workerCtx()),
    );
    await harness.flushWaitUntil();
    const gcpWs = harness.getWebSockets("gcp")[0];
    assert.ok(gcpWs !== undefined);
    assert.equal(gcpWs.closed, false);

    const outcome = await failoverMod.performFailback(env, harness.stub, await harness.stub.getState(), Date.now(), {
      dryRun: false,
    });
    assert.ok(outcome.action === "failback" && outcome.dryRun === false);
    assert.equal(gcpWs.closed, true);
    assert.equal(gcpWs.closeCode, 1000);
    assert.equal(gcpWs.closeReason, "vm_stopped");
    assert.equal(harness.getWebSockets("gcp").length, 0);
  });

  test("GET /health reports down with active_host=null when FAILOVER has GCP offline, and switching states during transitions", async (t) => {
    mockGcpCloudflareFetch(t, { fixedStatus: "TERMINATED" });
    const { harness, env } = createWsEnv({ FAILOVER_AFTER_SEC: "30" });

    // FAILOVER mode with both SBC and GCP offline -> down, active_host=null, mode.duration set, gcp.last_seen_ago emitted when known.
    await harness.stub.patchState(
      asFailoverPatch({
        mode: "FAILOVER",
        modeChangedAtMs: Date.now() - 3_600_000,
        lastPingMs: Date.now() - 3_600_000,
        gcpLastSeenMs: Date.now() - 45_000,
        autoFailover: false,
      }),
    );

    const outageRes = await fetchHandler(
      workerRequest("/torii-chan/health", { method: "GET" }),
      env,
      asExecutionContext(workerCtx()),
    );
    assert.equal(outageRes.status, 503);
    const outageBody = await jsonBody(outageRes);
    assert.equal(outageBody["status"], "down");
    assert.equal(outageBody["active_host"], null);
    assert.equal("uptime" in outageBody, false);
    assert.ok(isRecord(outageBody["mode"]));
    assert.equal(outageBody["mode"]["current"], "failover");
    assert.equal(outageBody["mode"]["auto_failover"], false);
    assert.equal(typeof outageBody["mode"]["duration"], "string");
    assert.ok(isRecord(outageBody["hosts"]) && isRecord(outageBody["hosts"]["sbc"]));
    assert.equal(outageBody["hosts"]["sbc"]["status"], "offline");
    assert.equal(typeof outageBody["hosts"]["sbc"]["last_seen_ago"], "string");
    assert.equal("connected_for" in outageBody["hosts"]["sbc"], false);
    assert.ok(isRecord(outageBody["hosts"]["gcp"]));
    assert.equal(outageBody["hosts"]["gcp"]["status"], "offline");
    assert.equal(typeof outageBody["hosts"]["gcp"]["last_seen_ago"], "string");

    const outageEmbed = await embedsMod.buildStatusEmbed(env);
    assert.equal(outageEmbed.color, embedsMod.COLOR_RED);
    assert.equal(outageEmbed.fields?.find((f) => f.name === "Active")?.value, "🔴 DOWN (SBC & GCP offline)");

    // Transitioning to GCP -> switching_to_gcp, active_host=null, mode.transition="failing_over", failover_in omitted, gcp.last_seen_ago omitted in normal mode.
    await harness.stub.patchState(
      asFailoverPatch({
        mode: "NORMAL",
        transition: "failing_over",
        transitionStartedAtMs: Date.now() - 12_000,
        lastPingMs: Date.now() - 10_000,
        autoFailover: true,
      }),
    );
    const switchingRes = await fetchHandler(
      workerRequest("/torii-chan/health", { method: "GET" }),
      env,
      asExecutionContext(workerCtx()),
    );
    assert.equal(switchingRes.status, 503);
    const switchingBody = await jsonBody(switchingRes);
    assert.equal(switchingBody["status"], "switching_to_gcp");
    assert.equal(switchingBody["active_host"], null);
    assert.ok(isRecord(switchingBody["mode"]));
    assert.equal(switchingBody["mode"]["current"], "normal");
    assert.equal(switchingBody["mode"]["transition"], "failing_over");
    assert.equal(typeof switchingBody["mode"]["transition_duration"], "string");
    assert.ok(isRecord(switchingBody["hosts"]) && isRecord(switchingBody["hosts"]["sbc"]));
    assert.equal(switchingBody["hosts"]["sbc"]["status"], "disconnected");
    assert.equal("connected_for" in switchingBody["hosts"]["sbc"], false);
    assert.equal("failover_in" in switchingBody["hosts"]["sbc"], false);
    assert.deepEqual(switchingBody["hosts"]["gcp"], { status: "offline" });

    // Transitioning back to SBC -> switching_to_sbc, active_host=null, mode.transition="failing_back", recovering SBC keeps stable_for without failback_in.
    await harness.stub.patchState(
      asFailoverPatch({
        mode: "FAILOVER",
        transition: "failing_back",
        transitionStartedAtMs: Date.now() - 8_000,
        autoFailover: true,
        recoveredSinceMs: Date.now() - 120_000,
        sbcDisconnectedAtMs: null,
      }),
    );
    await fetchHandler(
      wsUpgradeRequest("sbc", { token: "heartbeat-token", ip: "203.0.113.94" }),
      env,
      asExecutionContext(workerCtx()),
    );
    await harness.flushWaitUntil();

    const switchingBackRes = await fetchHandler(
      workerRequest("/torii-chan/health", { method: "GET" }),
      env,
      asExecutionContext(workerCtx()),
    );
    assert.equal(switchingBackRes.status, 503);
    const switchingBackBody = await jsonBody(switchingBackRes);
    assert.equal(switchingBackBody["status"], "switching_to_sbc");
    assert.equal(switchingBackBody["active_host"], null);
    assert.ok(isRecord(switchingBackBody["mode"]));
    assert.equal(switchingBackBody["mode"]["current"], "failover");
    assert.equal(switchingBackBody["mode"]["transition"], "failing_back");
    assert.equal(typeof switchingBackBody["mode"]["transition_duration"], "string");
    assert.equal(switchingBackBody["mode"]["auto_failover"], true);
    assert.ok(isRecord(switchingBackBody["hosts"]) && isRecord(switchingBackBody["hosts"]["sbc"]));
    assert.equal(switchingBackBody["hosts"]["sbc"]["status"], "recovering");
    assert.equal("connected_for" in switchingBackBody["hosts"]["sbc"], false);
    assert.equal(typeof switchingBackBody["hosts"]["sbc"]["stable_for"], "string");
    assert.equal("failback_in" in switchingBackBody["hosts"]["sbc"], false);
    assert.ok(isRecord(switchingBackBody["hosts"]["gcp"]));
    assert.equal(switchingBackBody["hosts"]["gcp"]["status"], "offline");
    assert.equal(typeof switchingBackBody["hosts"]["gcp"]["last_seen_ago"], "string");

    const switchingBackEmbed = await embedsMod.buildStatusEmbed(env);
    assert.equal(switchingBackEmbed.color, embedsMod.COLOR_AMBER);
    assert.equal(switchingBackEmbed.fields?.find((f) => f.name === "Active")?.value, "🟡 GCP -> SBC");
    const switchingBackSbcField = switchingBackEmbed.fields?.find((f) => f.name === "SBC");
    assert.ok(switchingBackSbcField !== undefined && switchingBackSbcField.value.includes("🟡 Recovering ("));

    // Manual FAILOVER while SBC WS is online and GCP is offline without prior gcpLastSeenMs -> down with "GCP offline" label and no last_seen_ago.
    await harness.stub.patchState(
      asFailoverPatch({
        mode: "FAILOVER",
        transition: null,
        recoveredSinceMs: null,
        gcpLastSeenMs: null,
      }),
    );
    const manualDownRes = await fetchHandler(
      workerRequest("/torii-chan/health", { method: "GET" }),
      env,
      asExecutionContext(workerCtx()),
    );
    assert.equal(manualDownRes.status, 503);
    const manualDownBody = await jsonBody(manualDownRes);
    assert.equal(manualDownBody["status"], "down");
    assert.equal(manualDownBody["active_host"], null);
    assert.ok(isRecord(manualDownBody["hosts"]) && isRecord(manualDownBody["hosts"]["sbc"]));
    assert.equal(manualDownBody["hosts"]["sbc"]["status"], "online");
    assert.equal(typeof manualDownBody["hosts"]["sbc"]["connected_for"], "string");
    assert.deepEqual(manualDownBody["hosts"]["gcp"], { status: "offline" });

    const manualDownEmbed = await embedsMod.buildStatusEmbed(env);
    assert.equal(manualDownEmbed.color, embedsMod.COLOR_RED);
    assert.equal(manualDownEmbed.fields?.find((f) => f.name === "Active")?.value, "🔴 DOWN (GCP offline)");
  });

  test("GCP WebSocket connect, ping, and sys_res persist gcpLastSeenMs", async (t) => {
    mockGcpCloudflareFetch(t);
    const { harness, env } = createWsEnv();

    assert.equal((await harness.stub.getState()).gcpLastSeenMs, null);

    await fetchHandler(
      wsUpgradeRequest("gcp", { token: "metrics-token", ip: "198.51.100.95" }),
      env,
      asExecutionContext(workerCtx()),
    );
    const afterConnect = (await harness.stub.getState()).gcpLastSeenMs;
    assert.ok(afterConnect !== null);

    const gcpWs = harness.getWebSockets("gcp")[0];
    assert.ok(gcpWs !== undefined);

    await new Promise((resolve) => setTimeout(resolve, 15));
    await harness.stub.webSocketMessage(gcpWs, "ping");
    const afterPing = (await harness.stub.getState()).gcpLastSeenMs;
    assert.ok(afterPing !== null && afterPing >= afterConnect);

    await new Promise((resolve) => setTimeout(resolve, 15));
    gcpWs._onSend = (raw: string) => {
      const msg: unknown = JSON.parse(raw);
      if (isRecord(msg) && msg["type"] === "sys_req" && typeof msg["id"] === "string") {
        void harness.stub.webSocketMessage(
          gcpWs,
          JSON.stringify({
            type: "sys_res",
            id: msg["id"],
            metrics: { host: "gcp", uptimeSec: 60 },
          }),
        );
      }
    };
    const live = await harness.stub.requestLiveMetrics("gcp", 500);
    assert.ok(live.metrics !== null);
    const afterSysRes = (await harness.stub.getState()).gcpLastSeenMs;
    assert.ok(afterSysRes !== null && afterSysRes >= afterPing);
  });

  test("GCP agent connect and ping sync GCP_DNS_HOST on IP change without redundant writes", async (t) => {
    const { calls } = mockGcpCloudflareFetch(t);
    const { harness, env } = createWsEnv();
    await harness.stub.patchState(asFailoverPatch({ mode: "FAILOVER" }));

    await fetchHandler(
      wsUpgradeRequest("gcp", { token: "metrics-token", ip: "198.51.100.101" }),
      env,
      asExecutionContext(workerCtx()),
    );
    await harness.flushWaitUntil();

    assert.equal((await harness.stub.getState()).gcpSyncedIp, "198.51.100.101");
    assert.ok(
      dnsRecordUpdates(calls).some((u) => u.name === "gcp.example.test" && u.content === "198.51.100.101"),
    );
    const gcpWritesAfterConnect = dnsRecordUpdates(calls).filter((u) => u.name === "gcp.example.test").length;

    const gcpWs = harness.getWebSockets("gcp")[0];
    assert.ok(gcpWs !== undefined);
    await harness.stub.webSocketMessage(gcpWs, "ping");
    await harness.flushWaitUntil();

    assert.equal(
      dnsRecordUpdates(calls).filter((u) => u.name === "gcp.example.test").length,
      gcpWritesAfterConnect,
    );

    await fetchHandler(
      wsUpgradeRequest("gcp", { token: "metrics-token", ip: "198.51.100.102" }),
      env,
      asExecutionContext(workerCtx()),
    );
    await harness.flushWaitUntil();

    assert.equal((await harness.stub.getState()).gcpSyncedIp, "198.51.100.102");
    assert.ok(
      dnsRecordUpdates(calls).some((u) => u.name === "gcp.example.test" && u.content === "198.51.100.102"),
    );
  });

  test("GCP agent connect/ping skip GCP_DNS_HOST in NORMAL mode and sync during failing_over", async (t) => {
    const { calls } = mockGcpCloudflareFetch(t);
    const { harness, env } = createWsEnv();
    await harness.stub.patchState(asFailoverPatch({ mode: "NORMAL", transition: null }));

    await fetchHandler(
      wsUpgradeRequest("gcp", { token: "metrics-token", ip: "198.51.100.110" }),
      env,
      asExecutionContext(workerCtx()),
    );
    await harness.flushWaitUntil();

    assert.equal((await harness.stub.getState()).gcpSyncedIp, null);
    assert.equal(
      dnsRecordUpdates(calls).some((u) => u.name === "gcp.example.test"),
      false,
    );

    const gcpWs = harness.getWebSockets("gcp")[0];
    assert.ok(gcpWs !== undefined);
    await harness.stub.webSocketMessage(gcpWs, "ping");
    await harness.flushWaitUntil();

    assert.equal((await harness.stub.getState()).gcpSyncedIp, null);
    assert.equal(
      dnsRecordUpdates(calls).some((u) => u.name === "gcp.example.test"),
      false,
    );

    await harness.stub.patchState(
      asFailoverPatch({
        mode: "NORMAL",
        transition: "failing_over",
        transitionStartedAtMs: Date.now(),
      }),
    );
    await harness.stub.webSocketMessage(gcpWs, "ping");
    await harness.flushWaitUntil();

    assert.equal((await harness.stub.getState()).gcpSyncedIp, "198.51.100.110");
    assert.ok(
      dnsRecordUpdates(calls).some(
        (u) => u.name === "gcp.example.test" && u.content === "198.51.100.110",
      ),
    );
  });

  test("GCP ping retries DDNS sync after transient Cloudflare API failure on connect", async (t) => {
    let failDns = true;
    t.mock.method(globalThis, "fetch", async (url: unknown, init: unknown = {}): Promise<Response> => {
      const target = String(url);
      const method = fetchMethod(init);
      if (target.startsWith("https://api.cloudflare.com/client/v4/zones?")) {
        return jsonRes(200, { success: true, result: [{ id: "zone-123" }] });
      }
      if (target.includes("/dns_records")) {
        if (failDns && method !== "GET") {
          return jsonRes(500, { success: false, errors: [{ message: "transient cf error" }] });
        }
        return jsonRes(200, { success: true, result: [] });
      }
      return jsonRes(200, { success: true, result: null });
    });

    const { harness, env } = createWsEnv();
    await harness.stub.patchState(asFailoverPatch({ mode: "FAILOVER" }));
    await fetchHandler(
      wsUpgradeRequest("gcp", { token: "metrics-token", ip: "198.51.100.80" }),
      env,
      asExecutionContext(workerCtx()),
    );
    await harness.flushWaitUntil();

    const afterConnect = await harness.stub.getState();
    assert.equal(afterConnect.gcpSyncedIp, null);

    failDns = false;
    const gcpWs = harness.getWebSockets("gcp")[0];
    assert.ok(gcpWs !== undefined);
    await harness.stub.webSocketMessage(gcpWs, "ping");
    await harness.flushWaitUntil();

    const afterPing = await harness.stub.getState();
    assert.equal(afterPing.gcpSyncedIp, "198.51.100.80");
  });

  test("syncGcpDdns parks resurrected GCP_DNS_HOST record when mode changes to NORMAL in flight", async (t) => {
    let signalWriteStarted = () => {};
    const writeStarted = new Promise<void>((resolve) => {
      signalWriteStarted = resolve;
    });
    let releaseWrite = () => {};
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const calls: MockCall[] = [];
    t.mock.method(globalThis, "fetch", async (url: unknown, init: unknown = {}): Promise<Response> => {
      const target = String(url);
      const method = fetchMethod(init);
      const body = isRecord(init) && typeof init["body"] === "string" ? init["body"] : undefined;
      calls.push({ target, method, ...(body !== undefined ? { body } : {}) });
      if (target.startsWith("https://api.cloudflare.com/client/v4/zones?")) {
        return jsonRes(200, { success: true, result: [{ id: "zone-123" }] });
      }
      if (target.includes("/dns_records")) {
        if (method === "GET") {
          const name = new URL(target).searchParams.get("name");
          if (name === "gcp.example.test") {
            return jsonRes(200, {
              success: true,
              result: [{ id: "rec-gcp.example.test", name, content: "203.0.113.1" }],
            });
          }
          return jsonRes(200, { success: true, result: [] });
        }
        if (method === "PUT") {
          signalWriteStarted();
          await writeGate;
        }
        return jsonRes(200, { success: true, result: [] });
      }
      return jsonRes(200, { success: true, result: null });
    });

    const stub = await seededStub({
      mode: "NORMAL",
      transition: "failing_over",
      transitionStartedAtMs: Date.now() - 1_000,
    });
    const syncPromise = failoverMod.syncGcpDdns(asWorkerEnv(workerEnv({ stub })), stub, {
      connectingIp: "198.51.100.130",
      now: Date.now(),
      lastDnsErrorNotifyMs: null,
    });
    await writeStarted;
    await stub.patchState(asFailoverPatch({ mode: "NORMAL", transition: null }));
    releaseWrite();
    const result = await syncPromise;

    assert.equal(result.ok, false);
    assert.equal(result.error, "mode_changed");
    assert.equal((await stub.getState()).gcpSyncedIp, null);
    assert.ok(
      dnsRecordUpdates(calls).some(
        (update) => update.name === "gcp.example.test" && update.content === "198.51.100.130",
      ),
    );
    assertParkedDnsUpdate(calls, "gcp.example.test");
    assert.equal(calls.some((call) => call.method === "DELETE"), false);
  });

  test("syncGcpDdns records dns_error when mode_changed parking fails", async (t) => {
    let signalWriteStarted = () => {};
    const writeStarted = new Promise<void>((resolve) => {
      signalWriteStarted = resolve;
    });
    let releaseWrite = () => {};
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const calls: MockCall[] = [];
    t.mock.method(globalThis, "fetch", async (url: unknown, init: unknown = {}): Promise<Response> => {
      const target = String(url);
      const method = fetchMethod(init);
      const body = isRecord(init) && typeof init["body"] === "string" ? init["body"] : undefined;
      calls.push({ target, method, ...(body !== undefined ? { body } : {}) });
      if (target.startsWith("https://api.cloudflare.com/client/v4/zones?")) {
        return jsonRes(200, { success: true, result: [{ id: "zone-123" }] });
      }
      if (target.includes("/dns_records")) {
        if (method === "GET") {
          const name = new URL(target).searchParams.get("name");
          if (name === "gcp.example.test") {
            return jsonRes(200, {
              success: true,
              result: [{ id: "rec-gcp.example.test", name, content: "203.0.113.1" }],
            });
          }
          return jsonRes(200, { success: true, result: [] });
        }
        if (method === "PUT") {
          if (body?.includes("192.0.2.1")) {
            return jsonRes(500, {
              success: false,
              errors: [{ message: "park failed" }],
            });
          }
          signalWriteStarted();
          await writeGate;
        }
        return jsonRes(200, { success: true, result: [] });
      }
      return jsonRes(200, { success: true, result: null });
    });

    const stub = await seededStub({
      mode: "NORMAL",
      transition: "failing_over",
      transitionStartedAtMs: Date.now() - 1_000,
    });
    const syncPromise = failoverMod.syncGcpDdns(asWorkerEnv(workerEnv({ stub })), stub, {
      connectingIp: "198.51.100.131",
      now: Date.now(),
      lastDnsErrorNotifyMs: null,
    });
    await writeStarted;
    await stub.patchState(asFailoverPatch({ mode: "NORMAL", transition: null }));
    releaseWrite();
    const result = await syncPromise;

    assert.equal(result.ok, false);
    assert.equal(result.error, "mode_changed");
    const state = await stub.getState();
    assert.equal(state.gcpSyncedIp, null);
    assert.ok(state.events.some((event) => event.type === "dns_error"));
    assertParkedDnsUpdate(calls, "gcp.example.test");
  });

  test("GCP DNS sync falls back to torii-chan-gcp.t3u.uk when GCP_DNS_HOST is unset", async (t) => {
    const { calls } = mockGcpCloudflareFetch(t);
    const { harness, env } = createWsEnv({ GCP_DNS_HOST: undefined });
    await harness.stub.patchState(asFailoverPatch({ mode: "FAILOVER" }));

    await fetchHandler(
      wsUpgradeRequest("gcp", { token: "metrics-token", ip: "198.51.100.103" }),
      env,
      asExecutionContext(workerCtx()),
    );
    await harness.flushWaitUntil();

    assert.equal((await harness.stub.getState()).gcpSyncedIp, "198.51.100.103");
    assert.ok(
      dnsRecordUpdates(calls).some(
        (u) => u.name === "torii-chan-gcp.t3u.uk" && u.content === "198.51.100.103",
      ),
    );
  });

  test("fresh state emits mode.duration=null and legacy DO storage defaults new timestamp fields to null", async () => {
    const { harness, env } = createWsEnv();

    const freshRes = await fetchHandler(
      workerRequest("/torii-chan/health", { method: "GET" }),
      env,
      asExecutionContext(workerCtx()),
    );
    assert.equal(freshRes.status, 503);
    const freshBody = await jsonBody(freshRes);
    assert.equal(freshBody["status"], "down");
    assert.equal(freshBody["active_host"], null);
    assert.ok(isRecord(freshBody["mode"]));
    assert.equal(freshBody["mode"]["current"], "normal");
    assert.equal(freshBody["mode"]["duration"], null);
    assert.equal("transition" in freshBody["mode"], false);
    assert.equal("transition_duration" in freshBody["mode"], false);

    harness.putRawState({ mode: "FAILOVER", autoFailover: true });
    const migrated = await harness.stub.getState();
    assert.equal(migrated.mode, "FAILOVER");
    assert.equal(migrated.modeChangedAtMs, null);
    assert.equal(migrated.gcpLastSeenMs, null);
    assert.equal(migrated.transitionStartedAtMs, null);
  });
  test("performFailback aborts to NORMAL when SBC drops during the GCE stop wait", async (t) => {
    const { calls } = mockGcpCloudflareFetch(t, { fixedStatus: "TERMINATED" });
    const stub = await seededStub({
      mode: "FAILOVER",
      sbcIp: "203.0.113.10",
      gceIp: "198.51.100.20",
      gcpSyncedIp: "198.51.100.20",
      recoveredSinceMs: Date.now() - 400_000,
      lastPingMs: Date.now() - 1_000,
    });
    const snapshot = await stub.getState();
    await stub.patchState(
      asFailoverPatch({ recoveredSinceMs: null, lastPingMs: Date.now() - 120_000 }),
    );

    const outcome = await failoverMod.performFailback(
      asWorkerEnv(workerEnv({ stub })),
      stub,
      snapshot,
      Date.now(),
      { dryRun: false, failoverAfterMs: 30_000, failbackStableMs: 300_000 },
    );

    assert.ok(outcome.action === "noop");
    assert.equal(outcome.reason, "sbc_dropped_during_failback");
    assert.equal(outcome.mode, "NORMAL");
    const state = await stub.getState();
    assert.equal(state.mode, "NORMAL");
    assert.equal(state.transition, null);
    assert.equal(state.transitionLockUntilMs, null);
    assert.equal(state.gceIp, null);
    assert.equal(state.gcpSyncedIp, null);
    assert.equal(state.recoveredSinceMs, null);
    assert.ok(state.events.some((event) => event.type === "abort_failback"));
    assert.equal(calls.some((c) => c.method === "POST" && c.target.includes("/instances/torii-chan-gcp/start")), false);
    assert.equal(
      dnsRecordUpdates(calls).some((u) => u.name === "app.example.test" && u.content === "203.0.113.10"),
      false,
    );
    assertParkedDnsUpdate(calls, "gcp.example.test");
    assert.equal(calls.some((call) => call.method === "DELETE"), false);
  });

  test("performFailback aborts when SBC flaps within failbackStableMs", async (t) => {
    const { calls } = mockGcpCloudflareFetch(t, { fixedStatus: "TERMINATED" });
    const stub = await seededStub({
      mode: "FAILOVER",
      sbcIp: "203.0.113.10",
      gceIp: "198.51.100.20",
      gcpSyncedIp: "198.51.100.20",
      recoveredSinceMs: Date.now() - 400_000,
      lastPingMs: Date.now() - 1_000,
    });
    const snapshot = await stub.getState();
    await stub.patchState(
      asFailoverPatch({
        recoveredSinceMs: Date.now() - 1_000,
        lastPingMs: Date.now() - 1_000,
      }),
    );

    const outcome = await failoverMod.performFailback(
      asWorkerEnv(workerEnv({ stub })),
      stub,
      snapshot,
      Date.now(),
      { dryRun: false, failoverAfterMs: 30_000, failbackStableMs: 300_000 },
    );

    assert.ok(outcome.action === "noop");
    assert.equal(outcome.reason, "sbc_dropped_during_failback");
    const state = await stub.getState();
    assert.equal(state.mode, "NORMAL");
    assert.equal(state.transition, null);
    assert.equal(state.transitionLockUntilMs, null);
    assert.equal(state.gceIp, null);
    assert.equal(state.gcpSyncedIp, null);
    assert.equal(state.recoveredSinceMs, null);
    assert.equal(
      dnsRecordUpdates(calls).some((u) => u.name === "app.example.test" && u.content === "203.0.113.10"),
      false,
    );
  });

  test("failback_pending is cancelled to NORMAL when SBC flaps during the stable window", async (t) => {
    const { control, calls } = mockGcpCloudflareFetch(t);
    control.fixedStatus = "RUNNING";
    const stub = await seededStub({
      mode: "FAILOVER",
      sbcIp: "203.0.113.10",
      gceIp: "198.51.100.20",
      gcpSyncedIp: "198.51.100.20",
      recoveredSinceMs: Date.now() - 400_000,
      lastPingMs: Date.now() - 1_000,
    });
    const env = asWorkerEnv(workerEnv({ stub }));

    t.mock.timers.enable({ apis: ["setTimeout"] });
    let pendingSettled = false;
    const pendingPromise = failoverMod
      .performFailback(env, stub, await stub.getState(), Date.now(), {
        dryRun: false,
        failoverAfterMs: 30_000,
        failbackStableMs: 300_000,
      })
      .finally(() => {
        pendingSettled = true;
      });
    while (!pendingSettled) {
      await flushAsyncWork();
      t.mock.timers.tick(2000);
    }
    const pending = await pendingPromise;
    t.mock.timers.reset();

    assert.ok(pending.action === "failback_pending" && pending.dryRun === false);
    const pendingState = await stub.getState();
    assert.equal(pendingState.mode, "FAILOVER");
    assert.equal(pendingState.transition, "failing_back");
    await stub.patchState(
      asFailoverPatch({
        lastPingMs: Date.now() - 1_000,
        recoveredSinceMs: Date.now() - 1_000,
      }),
    );

    const recovered = await failoverMod.evaluateFailover(env, { dryRun: false, stub });
    assert.equal(recovered.action, "noop");
    assert.equal(recovered.mode, "NORMAL");
    const state = await stub.getState();
    assert.equal(state.mode, "NORMAL");
    assert.equal(state.transition, null);
    assert.equal(state.transitionLockUntilMs, null);
    assert.equal(state.gceIp, null);
    assert.equal(state.gcpSyncedIp, null);
    assert.equal(state.recoveredSinceMs, null);
    assertParkedDnsUpdate(calls, "gcp.example.test");
  });

  test("evaluateFailover dryRun leaves failing_back cancellation untouched without side effects", async (t) => {
    const { calls } = mockGcpCloudflareFetch(t, { fixedStatus: "TERMINATED" });
    const stub = await seededStub({
      mode: "FAILOVER",
      sbcIp: "203.0.113.10",
      gceIp: "198.51.100.20",
      gcpSyncedIp: "198.51.100.20",
      transition: "failing_back",
      transitionStartedAtMs: Date.now() - 1_000,
      transitionLockUntilMs: null,
      recoveredSinceMs: Date.now() - 400_000,
      lastPingMs: Date.now() - 120_000,
    });
    const before = await stub.getState();
    const env = asWorkerEnv(workerEnv({ stub }));

    const outcome = await failoverMod.evaluateFailover(env, { dryRun: true, stub });

    assert.equal(outcome.action, "noop");
    assert.equal(outcome.dryRun, true);
    assert.equal(outcome.mode, "FAILOVER");
    assert.deepEqual(await stub.getState(), before);
    assert.equal(calls.length, 0);
  });

  test("performFailover keeps GCP_DNS_HOST synced when syncAlarm fails after mode commit", async (t) => {
    const { calls } = mockGcpCloudflareFetch(t, {
      fixedStatus: "RUNNING",
      natIp: "198.51.100.77",
    });
    const stub = await seededStub({
      mode: "NORMAL",
      sbcIp: "203.0.113.10",
      lastPingMs: Date.now() - 200_000,
    });
    stub.syncAlarm = async () => {
      throw new Error("alarm scheduling failed");
    };
    const env = asWorkerEnv(workerEnv({ stub }));

    await assert.rejects(
      failoverMod.performFailover(env, stub, 200_000, { dryRun: false, failoverAfterMs: 180_000 }),
    );

    const state = await stub.getState();
    assert.equal(state.mode, "FAILOVER");
    assert.equal(state.gceIp, "198.51.100.77");
    assert.equal(state.gcpSyncedIp, "198.51.100.77");
    assert.equal(
      dnsRecordUpdates(calls).some((u) => u.name === "gcp.example.test" && u.content === "192.0.2.1"),
      false,
    );
    assert.ok(
      dnsRecordUpdates(calls).some((u) => u.name === "gcp.example.test" && u.content === "198.51.100.77"),
    );
  });

  test("evaluateFailover cancels failing_back to NORMAL and failover loop re-acquires new ephemeral GCE IP", async (t) => {
    const { calls, control } = mockGcpCloudflareFetch(t, { fixedStatus: "TERMINATED" });
    const stub = await seededStub({
      mode: "FAILOVER",
      sbcIp: "203.0.113.10",
      gceIp: "198.51.100.20",
      gcpSyncedIp: "198.51.100.20",
      transition: "failing_back",
      transitionStartedAtMs: Date.now() - 1_000,
      transitionLockUntilMs: null,
      recoveredSinceMs: Date.now() - 400_000,
      lastPingMs: Date.now() - 120_000,
    });
    const env = asWorkerEnv(workerEnv({ stub }));

    const cancelled = await failoverMod.evaluateFailover(env, { dryRun: false, stub });
    assert.equal(cancelled.action, "noop");
    assert.equal(cancelled.reason, "sbc_still_down");
    assert.equal(cancelled.mode, "NORMAL");
    const reset = await stub.getState();
    assert.equal(reset.mode, "NORMAL");
    assert.equal(reset.transition, null);
    assert.equal(reset.transitionLockUntilMs, null);
    assert.equal(reset.gceIp, null);
    assert.equal(reset.gcpSyncedIp, null);
    assert.equal(reset.recoveredSinceMs, null);
    assert.ok(reset.events.some((event) => event.type === "abort_failback"));

    control.natIp = "198.51.100.99";
    control.startStatuses = [500];
    control.statusSequence = ["TERMINATED", "RUNNING"];
    await assert.rejects(failoverMod.evaluateFailover(env, { dryRun: false, stub }));
    const afterFailure = await stub.getState();
    assert.equal(afterFailure.mode, "NORMAL");
    assert.equal(afterFailure.transition, null);
    assert.equal(afterFailure.transitionLockUntilMs, null);

    control.startStatuses = [];
    control.statusSequence = ["TERMINATED", "RUNNING"];
    const recovered = await failoverMod.evaluateFailover(env, { dryRun: false, stub });
    assert.ok(recovered.action === "failover" && recovered.dryRun === false);
    assert.equal(recovered.gceIp, "198.51.100.99");
    const finalState = await stub.getState();
    assert.equal(finalState.mode, "FAILOVER");
    assert.equal(finalState.gceIp, "198.51.100.99");
    assert.equal(finalState.gcpSyncedIp, "198.51.100.99");
    const updates = dnsRecordUpdates(calls);
    assert.ok(updates.some((u) => u.name === "app.example.test" && u.content === "198.51.100.99"));
    assert.ok(updates.some((u) => u.name === "gcp.example.test" && u.content === "198.51.100.99"));
  });

  test("performFailover rolls back partially updated PROD_DOMAINS to SBC IP", async (t) => {
    const { successfulDnsWrites } = mockFailoverFetchWithDnsFailure(t, {
      failDomain: "app2.example.test",
      status: "RUNNING",
    });
    const stub = await seededStub({
      mode: "NORMAL",
      sbcIp: "203.0.113.10",
      lastPingMs: Date.now() - 200_000,
    });
    const env = asWorkerEnv(
      workerEnv({ stub, overrides: { PROD_DOMAINS: "app1.example.test,app2.example.test" } }),
    );

    await assert.rejects(
      failoverMod.performFailover(env, stub, 200_000, { dryRun: false, failoverAfterMs: 180_000 }),
    );

    assert.deepEqual(successfulDnsWrites, [
      { name: "app1.example.test", content: "203.0.113.5" },
      { name: "app1.example.test", content: "203.0.113.10" },
    ]);
    const state = await stub.getState();
    assert.equal(state.mode, "NORMAL");
    assert.equal(state.transition, null);
    assert.equal(state.transitionLockUntilMs, null);
  });

  test("performFailback rolls back partially updated PROD_DOMAINS to GCE IP", async (t) => {
    const { successfulDnsWrites } = mockFailoverFetchWithDnsFailure(t, {
      failDomain: "app2.example.test",
      status: "TERMINATED",
    });
    const stub = await seededStub({
      mode: "FAILOVER",
      sbcIp: "203.0.113.10",
      gceIp: "198.51.100.20",
      recoveredSinceMs: Date.now() - 400_000,
      lastPingMs: Date.now() - 1_000,
    });
    const env = asWorkerEnv(
      workerEnv({ stub, overrides: { PROD_DOMAINS: "app1.example.test,app2.example.test" } }),
    );

    await assert.rejects(
      failoverMod.performFailback(env, stub, await stub.getState(), Date.now(), {
        dryRun: false,
        failoverAfterMs: 30_000,
      }),
    );

    assert.deepEqual(successfulDnsWrites, [
      { name: "app1.example.test", content: "203.0.113.10" },
      { name: "app1.example.test", content: "198.51.100.20" },
    ]);
    const state = await stub.getState();
    assert.equal(state.mode, "FAILOVER");
    assert.equal(state.transition, null);
    assert.equal(state.transitionLockUntilMs, null);
  });

  test("syncGcpDdns rejects in-flight sync once transition becomes failing_back", async (t) => {
    let signalWriteStarted = () => {};
    const writeStarted = new Promise<void>((resolve) => {
      signalWriteStarted = resolve;
    });
    let releaseWrite = () => {};
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const calls: MockCall[] = [];
    t.mock.method(globalThis, "fetch", async (url: unknown, init: unknown = {}): Promise<Response> => {
      const target = String(url);
      const method = fetchMethod(init);
      const body = isRecord(init) && typeof init["body"] === "string" ? init["body"] : undefined;
      calls.push({ target, method, ...(body !== undefined ? { body } : {}) });
      if (target.startsWith("https://api.cloudflare.com/client/v4/zones?")) {
        return jsonRes(200, { success: true, result: [{ id: "zone-123" }] });
      }
      if (target.includes("/dns_records")) {
        if (method === "GET") {
          return jsonRes(200, {
            success: true,
            result: [{ id: "rec-gcp.example.test", name: "gcp.example.test", content: "203.0.113.1" }],
          });
        }
        if (method === "PUT") {
          signalWriteStarted();
          await writeGate;
        }
        return jsonRes(200, { success: true, result: [] });
      }
      return jsonRes(200, { success: true, result: null });
    });

    const stub = await seededStub({ mode: "FAILOVER", transition: null });
    const syncPromise = failoverMod.syncGcpDdns(asWorkerEnv(workerEnv({ stub })), stub, {
      connectingIp: "198.51.100.140",
      now: Date.now(),
      lastDnsErrorNotifyMs: null,
    });
    await writeStarted;
    await stub.patchState(asFailoverPatch({ mode: "FAILOVER", transition: "failing_back" }));
    releaseWrite();
    const result = await syncPromise;

    assert.equal(result.ok, false);
    assert.equal(result.error, "failing_back");
    assert.equal((await stub.getState()).gcpSyncedIp, null);
    assertParkedDnsUpdate(calls, "gcp.example.test");
  });

  test("POST /torii-chan/mode preserves transition lock when only autoFailover or gceIp changes", async () => {
    const stub = await seededStub({
      mode: "NORMAL",
      transition: "failing_over",
      transitionStartedAtMs: Date.now() - 1_000,
      transitionLockUntilMs: Date.now() + 45_000,
    });
    const env = workerEnv({ stub });

    const autoRes = await fetchHandler(
      workerRequest("/torii-chan/mode", { token: env.ADMIN_TOKEN, body: { autoFailover: false } }),
      asWorkerEnv(env),
      asExecutionContext(workerCtx()),
    );
    assert.equal(autoRes.status, 200);
    const afterAuto = await stub.getState();
    assert.equal(afterAuto.transition, "failing_over");
    assert.ok(afterAuto.transitionLockUntilMs !== null);
    assert.ok(afterAuto.transitionLockUntilMs > Date.now());

    await stub.patchState(
      asFailoverPatch({
        mode: "FAILOVER",
        transition: "failing_back",
        transitionStartedAtMs: Date.now() - 1_000,
        transitionLockUntilMs: Date.now() + 45_000,
      }),
    );
    const lockBefore = (await stub.getState()).transitionLockUntilMs;
    const gceRes = await fetchHandler(
      workerRequest("/torii-chan/mode", {
        token: env.ADMIN_TOKEN,
        body: { gceIp: "203.0.113.9" },
      }),
      asWorkerEnv(env),
      asExecutionContext(workerCtx()),
    );
    assert.equal(gceRes.status, 200);
    const afterGce = await stub.getState();
    assert.equal(afterGce.gceIp, "203.0.113.9");
    assert.equal(afterGce.transition, "failing_back");
    assert.equal(afterGce.transitionLockUntilMs, lockBefore);
  });

  test("POST /torii-chan/mode clears transition and lock when mode is explicitly provided", async () => {
    const stub = await seededStub({
      mode: "NORMAL",
      transition: "failing_over",
      transitionStartedAtMs: Date.now() - 1_000,
      transitionLockUntilMs: Date.now() + 45_000,
    });
    const env = workerEnv({ stub });

    const res = await fetchHandler(
      workerRequest("/torii-chan/mode", { token: env.ADMIN_TOKEN, body: { mode: "NORMAL" } }),
      asWorkerEnv(env),
      asExecutionContext(workerCtx()),
    );
    assert.equal(res.status, 200);
    const state = await stub.getState();
    assert.equal(state.mode, "NORMAL");
    assert.equal(state.transition, null);
    assert.equal(state.transitionLockUntilMs, null);
  });

  test("closing a replaced websocket does not abort requestLiveMetrics on the new socket", async (t) => {
    mockGcpCloudflareFetch(t);
    const { harness, env } = createWsEnv();

    await fetchHandler(
      wsUpgradeRequest("sbc", { token: "heartbeat-token", ip: "203.0.113.101" }),
      env,
      asExecutionContext(workerCtx()),
    );
    await harness.flushWaitUntil();
    const oldWs = harness.getWebSockets("sbc")[0];
    assert.ok(oldWs !== undefined);

    await fetchHandler(
      wsUpgradeRequest("sbc", { token: "heartbeat-token", ip: "203.0.113.102" }),
      env,
      asExecutionContext(workerCtx()),
    );
    await harness.flushWaitUntil();
    const newWs = harness.getWebSockets("sbc")[0];
    assert.ok(newWs !== undefined);
    assert.notEqual(newWs, oldWs);

    newWs._onSend = (raw: string) => {
      const msg: unknown = JSON.parse(raw);
      if (isRecord(msg) && msg["type"] === "sys_req" && typeof msg["id"] === "string") {
        setTimeout(() => {
          void harness.stub.webSocketMessage(
            newWs,
            JSON.stringify({
              type: "sys_res",
              id: msg["id"],
              metrics: { host: "sbc-new", uptimeSec: 10 },
            }),
          );
        }, 20);
      }
    };

    const pending = harness.stub.requestLiveMetrics("sbc", 500);
    await harness.stub.webSocketClose(oldWs, 1000, "replaced", true);
    const report = await pending;
    assert.equal(report.connected, true);
    assert.equal(report.metrics?.host, "sbc-new");
  });
})();
