"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { register } = require("node:module");
const { pathToFileURL } = require("node:url");

register("./cf-loader.mjs", pathToFileURL(__filename).href);

function jsonRes(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function gceBody(status, natIp = null) {
  return { status, networkInterfaces: natIp ? [{ accessConfigs: [{ natIP: natIp }] }] : [] };
}

function flushAsyncWork() {
  return new Promise((resolve) => setImmediate(resolve));
}

(async () => {
  const config = await import("../src/config.js");
  const stateMod = await import("../src/state.js");
  const failoverMod = await import("../src/failover.js");
  const worker = (await import("../src/index.js")).default;

  const GCE_ENV = {
    GCP_PROJECT_ID: "test-project",
    GCP_ZONE: "test-zone",
    GCP_INSTANCE: "torii-chan-gcp",
  };

  async function generateTestSaKey() {
    const keyPair = await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    );
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", keyPair.privateKey));
    let binary = "";
    for (const byte of pkcs8) binary += String.fromCharCode(byte);
    const b64 = btoa(binary).replace(/(.{64})/g, "$1\n");
    return `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----`;
  }

  const TEST_GCP_SA_KEY = JSON.stringify({
    client_email: "torii-chan@test-project.iam.gserviceaccount.com",
    private_key: await generateTestSaKey(),
  });

  function newDurableObject(env = {}) {
    const storageMap = new Map();
    const ctx = {
      storage: {
        get: async (key) => storageMap.get(key),
        put: async (key, value) => {
          storageMap.set(key, value);
        },
        delete: async (key) => {
          storageMap.delete(key);
        },
      },
    };
    return new stateMod.FailoverState(ctx, env);
  }

  async function seededStub(initialPatch = {}) {
    const stub = newDurableObject();
    await stub.patchState(initialPatch);
    return stub;
  }

  function workerEnv({ stub, overrides = {} } = {}) {
    const doStub = stub ?? newDurableObject();
    return {
      HEARTBEAT_TOKEN: "heartbeat-token",
      METRICS_TOKEN: "metrics-token",
      ADMIN_TOKEN: "admin-token",
      CF_API_TOKEN: "cf-token",
      CF_ZONE_NAME: "example.test",
      PROD_DOMAINS: "app.example.test",
      GCP_SA_KEY: TEST_GCP_SA_KEY,
      FAILOVER_DO: { idFromName: () => "torii-chan", get: () => doStub },
      ...GCE_ENV,
      ...overrides,
    };
  }

  function workerCtx() {
    return { waitUntil() {} };
  }

  function workerRequest(path, { method = "POST", token, body, headers = {} } = {}) {
    const requestHeaders = { ...headers };
    if (token) requestHeaders.Authorization = `Bearer ${token}`;
    return new Request(`https://worker.example.test${path}`, {
      method,
      headers: requestHeaders,
      ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    });
  }

  function mockGcpCloudflareFetch(t, controlOverrides = {}) {
    const control = {
      statusSequence: [],
      fixedStatus: null,
      natIp: "203.0.113.5",
      stopStatus: 200,
      ...controlOverrides,
    };
    const calls = [];
    t.mock.method(globalThis, "fetch", async (url, init = {}) => {
      const target = String(url);
      const method = init.method ?? "GET";
      calls.push({ target, method });
      if (target.startsWith("https://oauth2.googleapis.com/token")) {
        return jsonRes(200, { access_token: "test-access-token" });
      }
      if (target.includes("/instances/torii-chan-gcp/stop")) {
        return jsonRes(control.stopStatus, {});
      }
      if (target.includes("/instances/torii-chan-gcp/start")) {
        return jsonRes(200, {});
      }
      if (target.includes("/instances/torii-chan-gcp")) {
        const status =
          control.statusSequence.length > 0 ? control.statusSequence.shift() : (control.fixedStatus ?? "RUNNING");
        return jsonRes(200, gceBody(status, status === "RUNNING" ? control.natIp : null));
      }
      if (target.startsWith("https://api.cloudflare.com/client/v4/zones?")) {
        return jsonRes(200, { success: true, result: [{ id: "zone-123" }] });
      }
      if (target.includes("/dns_records")) {
        return jsonRes(200, { success: true, result: [] });
      }
      return jsonRes(200, { success: true, result: null });
    });
    return { calls, control };
  }

  test("loadConfig applies defaults and rejects invalid thresholds", () => {
    assert.deepEqual(config.loadConfig({}), {
      failoverAfterSec: config.FAILOVER_AFTER_SEC,
      failbackStableSec: config.FAILBACK_STABLE_SEC,
    });
    assert.equal(config.FAILOVER_AFTER_SEC, 180);
    assert.equal(config.FAILBACK_STABLE_SEC, 300);
    assert.equal(config.DISCORD_API_BASE, "https://discord.com/api/v10");
    assert.equal(config.FETCH_TIMEOUT_MS, 10000);
    assert.equal(config.PING_MIN_INTERVAL_MS, 5000);

    assert.deepEqual(config.loadConfig({ FAILOVER_AFTER_SEC: "60", FAILBACK_STABLE_SEC: 45 }), {
      failoverAfterSec: 60,
      failbackStableSec: 45,
    });
    assert.deepEqual(config.loadConfig({ FAILOVER_AFTER_SEC: "" }), {
      failoverAfterSec: 180,
      failbackStableSec: 300,
    });

    for (const bad of ["abc", "0", "-5", "NaN", Number.NaN, Number.POSITIVE_INFINITY, {}, []]) {
      assert.throws(() => config.loadConfig({ FAILOVER_AFTER_SEC: bad }), /FAILOVER_AFTER_SEC/);
      assert.throws(() => config.loadConfig({ FAILBACK_STABLE_SEC: bad }), /FAILBACK_STABLE_SEC/);
    }
  });

  test("POST /torii-chan/ping accepts only HEARTBEAT_TOKEN", async () => {
    const env = workerEnv();
    const withMetricsToken = await worker.fetch(
      workerRequest("/torii-chan/ping", { token: env.METRICS_TOKEN }),
      env,
      workerCtx(),
    );
    assert.equal(withMetricsToken.status, 401);

    const withHeartbeat = await worker.fetch(
      workerRequest("/torii-chan/ping", { token: env.HEARTBEAT_TOKEN }),
      env,
      workerCtx(),
    );
    assert.equal(withHeartbeat.status, 200);
    assert.equal((await withHeartbeat.json()).ok, true);
  });

  test("POST /torii-chan/metrics honors METRICS_TOKEN separation", async () => {
    const env = workerEnv();
    const withHeartbeatToken = await worker.fetch(
      workerRequest("/torii-chan/metrics", { token: env.HEARTBEAT_TOKEN }),
      env,
      workerCtx(),
    );
    assert.equal(withHeartbeatToken.status, 401);

    const withMetricsToken = await worker.fetch(
      workerRequest("/torii-chan/metrics", { token: env.METRICS_TOKEN }),
      env,
      workerCtx(),
    );
    assert.equal(withMetricsToken.status, 200);

    const legacyEnv = workerEnv({ overrides: { METRICS_TOKEN: undefined } });
    const legacyFallback = await worker.fetch(
      workerRequest("/torii-chan/metrics", { token: legacyEnv.HEARTBEAT_TOKEN }),
      legacyEnv,
      workerCtx(),
    );
    assert.equal(legacyFallback.status, 200);
  });

  test("GET /torii-chan/status reports metricsTokenDedicated", async (t) => {
    mockGcpCloudflareFetch(t);
    const dedicatedEnv = workerEnv();
    const dedicated = await worker.fetch(
      workerRequest("/torii-chan/status", { method: "GET", token: dedicatedEnv.ADMIN_TOKEN }),
      dedicatedEnv,
      workerCtx(),
    );
    assert.equal(dedicated.status, 200);
    assert.equal((await dedicated.json()).metricsTokenDedicated, true);

    const sharedEnv = workerEnv({ overrides: { METRICS_TOKEN: undefined } });
    const shared = await worker.fetch(
      workerRequest("/torii-chan/status", { method: "GET", token: sharedEnv.ADMIN_TOKEN }),
      sharedEnv,
      workerCtx(),
    );
    assert.equal((await shared.json()).metricsTokenDedicated, false);
  });

  test("POST /torii-chan/ping enforces per-DO rate limit", async () => {
    const stub = newDurableObject();
    const env = workerEnv({ stub });
    const first = await worker.fetch(
      workerRequest("/torii-chan/ping", { token: env.HEARTBEAT_TOKEN }),
      env,
      workerCtx(),
    );
    assert.equal(first.status, 200);

    const second = await worker.fetch(
      workerRequest("/torii-chan/ping", { token: env.HEARTBEAT_TOKEN }),
      env,
      workerCtx(),
    );
    assert.equal(second.status, 429);
    assert.equal((await second.json()).error, "rate_limited");

    const state = await stub.getState();
    assert.ok(state.lastPingMs !== null);
  });

  test("tryStartTransition enforces single-flight CAS semantics", async () => {
    const stub = await seededStub({ mode: "NORMAL" });

    const acquired = await stub.tryStartTransition("NORMAL", "failing_over");
    assert.equal(acquired.ok, true);
    assert.equal(acquired.state.transition, "failing_over");
    assert.ok(acquired.state.transitionLockUntilMs !== null);
    assert.ok(acquired.state.transitionLockUntilMs > Date.now());

    const stolen = await stub.tryStartTransition("NORMAL", "failing_over");
    assert.equal(stolen.ok, false);
    assert.equal(stolen.state.transition, "failing_over");

    await stub.patchState({ transitionLockUntilMs: Date.now() - 1_000 });
    const reentered = await stub.tryStartTransition("NORMAL", "failing_over");
    assert.equal(reentered.ok, true);

    await stub.patchState({ transition: null, mode: "FAILOVER" });
    const wrongMode = await stub.tryStartTransition("NORMAL", "failing_over");
    assert.equal(wrongMode.ok, false);
    assert.equal(wrongMode.state.mode, "FAILOVER");

    const failback = await stub.tryStartTransition("FAILOVER", "failing_back");
    assert.equal(failback.ok, true);
    assert.equal(failback.state.transition, "failing_back");
  });

  test("performFailover returns noop while a transition is in progress", async (t) => {
    const { calls } = mockGcpCloudflareFetch(t);
    const stub = await seededStub({ mode: "NORMAL", transition: "failing_back" });

    const result = await failoverMod.performFailover(workerEnv({ stub }), stub, 200_000, {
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

    const result = await failoverMod.performFailback(workerEnv({ stub }), stub, await stub.getState(), Date.now(), {
      dryRun: false,
    });
    assert.deepEqual(result, {
      action: "noop",
      reason: "transition_in_progress",
      mode: "FAILOVER",
      dryRun: false,
    });
    assert.equal(calls.length, 0);
  });

  test("performFailover aborts when SBC recovers while GCE boots", async (t) => {
    const { calls } = mockGcpCloudflareFetch(t, { statusSequence: ["TERMINATED"] });
    const now = Date.now();
    const stub = await seededStub({ mode: "NORMAL", lastPingMs: now - 5_000 });

    const result = await failoverMod.performFailover(workerEnv({ stub }), stub, 200_000, {
      dryRun: false,
      failoverAfterMs: 180_000,
    });

    assert.deepEqual(result, { action: "abort_failover", dryRun: false });
    const state = await stub.getState();
    assert.equal(state.mode, "NORMAL");
    assert.equal(state.transition, null);
    assert.equal(state.transitionLockUntilMs, null);
    assert.equal(state.gcpMetrics, null);
    assert.equal(state.events[0].type, "abort_failover");
    assert.ok(calls.some((c) => c.method === "POST" && c.target.includes("/instances/torii-chan-gcp/stop")));
    assert.ok(calls.every((c) => !c.target.includes("/dns_records")));
  });

  test("performFailover completes DNS cutover when SBC stays down", async (t) => {
    const { calls } = mockGcpCloudflareFetch(t, { statusSequence: ["TERMINATED"] });
    const stub = await seededStub({ mode: "NORMAL", lastPingMs: Date.now() - 200_000 });

    const result = await failoverMod.performFailover(workerEnv({ stub }), stub, 200_000, {
      dryRun: false,
      failoverAfterMs: 180_000,
    });

    assert.equal(result.action, "failover");
    assert.equal(result.gceIp, "203.0.113.5");
    const state = await stub.getState();
    assert.equal(state.mode, "FAILOVER");
    assert.equal(state.transition, null);
    assert.equal(state.transitionLockUntilMs, null);
    assert.equal(state.gceIp, "203.0.113.5");
    assert.ok(calls.some((c) => c.method === "POST" && c.target.includes("/dns_records")));
  });

  test("failover_pending releases the lock and the next tick completes the failover", async (t) => {
    const { calls, control } = mockGcpCloudflareFetch(t);
    control.fixedStatus = "PROVISIONING";
    const stub = await seededStub({ mode: "NORMAL", lastPingMs: Date.now() - 200_000 });

    t.mock.timers.enable({ apis: ["setTimeout"] });
    let pendingSettled = false;
    const pendingPromise = failoverMod
      .performFailover(workerEnv({ stub }), stub, 200_000, {
        dryRun: false,
        failoverAfterMs: 180_000,
      })
      .finally(() => {
        pendingSettled = true;
      });
    while (!pendingSettled) {
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(2000);
    }
    const pending = await pendingPromise;
    t.mock.timers.reset();

    assert.equal(pending.action, "failover_pending");
    assert.equal(pending.gceStatus, "PROVISIONING");
    const pendingState = await stub.getState();
    assert.equal(pendingState.mode, "NORMAL");
    assert.equal(pendingState.transition, "failing_over");
    assert.equal(pendingState.transitionLockUntilMs, null);

    control.fixedStatus = null;
    const completed = await failoverMod.performFailover(workerEnv({ stub }), stub, 200_000, {
      dryRun: false,
      failoverAfterMs: 180_000,
    });

    assert.equal(completed.action, "failover");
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
      .performFailback(workerEnv({ stub }), stub, await stub.getState(), Date.now(), { dryRun: false })
      .finally(() => {
        pendingSettled = true;
      });
    while (!pendingSettled) {
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(2000);
    }
    const pending = await pendingPromise;
    t.mock.timers.reset();

    assert.equal(pending.action, "failback_pending");
    assert.equal(pending.gceStatus, "RUNNING");
    const pendingState = await stub.getState();
    assert.equal(pendingState.mode, "FAILOVER");
    assert.equal(pendingState.transition, "failing_back");
    assert.equal(pendingState.transitionLockUntilMs, null);

    control.fixedStatus = "TERMINATED";
    const completed = await failoverMod.performFailback(
      workerEnv({ stub }),
      stub,
      await stub.getState(),
      Date.now(),
      { dryRun: false },
    );

    assert.equal(completed.action, "failback");
    assert.equal(completed.sbcIp, "203.0.113.10");
    const finalState = await stub.getState();
    assert.equal(finalState.mode, "NORMAL");
    assert.equal(finalState.transition, null);
    assert.equal(finalState.transitionLockUntilMs, null);
    assert.equal(finalState.gceIp, null);
    assert.equal(finalState.gcpMetrics, null);
    assert.equal(finalState.prodSyncedIp, "203.0.113.10");
    assert.ok(calls.some((c) => c.method === "POST" && c.target.includes("/instances/torii-chan-gcp/stop")));
    assert.ok(calls.some((c) => c.method === "POST" && c.target.includes("/dns_records")));
  });

  test("abort_failover retains the transition when the GCE stop fails so the next tick retries", async (t) => {
    const { calls, control } = mockGcpCloudflareFetch(t);
    control.fixedStatus = "RUNNING";
    control.stopStatus = 500;
    const stub = await seededStub({ mode: "NORMAL", lastPingMs: Date.now() - 5_000 });

    const first = await failoverMod.performFailover(workerEnv({ stub }), stub, 200_000, {
      dryRun: false,
      failoverAfterMs: 180_000,
    });

    assert.equal(first.action, "failover_pending");
    assert.equal(first.gceStatus, "RUNNING");
    const retained = await stub.getState();
    assert.equal(retained.mode, "NORMAL");
    assert.equal(retained.transition, "failing_over");
    assert.equal(retained.transitionLockUntilMs, null);
    assert.equal(retained.events[0].type, "abort_failover");

    control.stopStatus = 200;
    const second = await failoverMod.performFailover(workerEnv({ stub }), stub, 200_000, {
      dryRun: false,
      failoverAfterMs: 180_000,
    });

    assert.deepEqual(second, { action: "abort_failover", dryRun: false });
    const finalState = await stub.getState();
    assert.equal(finalState.mode, "NORMAL");
    assert.equal(finalState.transition, null);
    assert.equal(finalState.transitionLockUntilMs, null);
    assert.equal(finalState.gcpMetrics, null);
    assert.ok(calls.every((c) => !c.target.includes("/dns_records")));
  });

  test("POST /torii-chan/mode validates and persists gceIp", async () => {
    const stub = newDurableObject();
    const env = workerEnv({ stub });

    const invalidIp = await worker.fetch(
      workerRequest("/torii-chan/mode", { token: env.ADMIN_TOKEN, body: { mode: "FAILOVER", gceIp: "999.1.1.1" } }),
      env,
      workerCtx(),
    );
    assert.equal(invalidIp.status, 400);
    assert.equal((await invalidIp.json()).error, "invalid_gce_ip");

    await worker.fetch(
      workerRequest("/torii-chan/mode", { token: env.ADMIN_TOKEN, body: { mode: "FAILOVER", gceIp: "203.0.113.9" } }),
      env,
      workerCtx(),
    );
    assert.equal((await stub.getState()).gceIp, "203.0.113.9");

    const explicitNull = await worker.fetch(
      workerRequest("/torii-chan/mode", { token: env.ADMIN_TOKEN, body: { mode: "FAILOVER", gceIp: null } }),
      env,
      workerCtx(),
    );
    assert.equal(explicitNull.status, 200);
    assert.equal((await stub.getState()).gceIp, null);

    await stub.patchState({ gcpMetrics: { host: "gcp", uptimeSec: 60 }, gceIp: "203.0.113.9" });
    await worker.fetch(
      workerRequest("/torii-chan/mode", { token: env.ADMIN_TOKEN, body: { mode: "NORMAL" } }),
      env,
      workerCtx(),
    );
    const cleared = await stub.getState();
    assert.equal(cleared.mode, "NORMAL");
    assert.equal(cleared.gceIp, null);
    assert.equal(cleared.gcpMetrics, null);
    assert.equal(cleared.transitionLockUntilMs, null);
  });

  test("invalid FAILOVER_AFTER_SEC fails closed instead of silently disabling failover", async () => {
    const env = workerEnv({ overrides: { FAILOVER_AFTER_SEC: "abc" } });
    const res = await worker.fetch(
      workerRequest("/torii-chan/trigger", { token: env.ADMIN_TOKEN }),
      env,
      workerCtx(),
    );
    assert.equal(res.status, 500);
    assert.equal((await res.json()).error, "internal_error");
  });

  test("parseOptionalPingMetrics measures UTF-8 byte length", async () => {
    const multibyteJson = JSON.stringify({ load: "あ".repeat(3000) });
    assert.ok(multibyteJson.length < 8192);
    assert.ok(new TextEncoder().encode(multibyteJson).byteLength > 8192);
    const oversizedRes = await stateMod.parseOptionalPingMetrics(
      new Request("https://worker.example.test/ping", { method: "POST", body: multibyteJson }),
      Date.now(),
    );
    assert.equal(oversizedRes, null);

    const valid = await stateMod.parseOptionalPingMetrics(
      new Request("https://worker.example.test/ping", {
        method: "POST",
        body: JSON.stringify({ uptimeSec: 60, cpuTempC: 42 }),
      }),
      Date.now(),
    );
    assert.equal(valid.uptimeSec, 60);
    assert.equal(valid.cpuTempC, 42);
  });
})();
