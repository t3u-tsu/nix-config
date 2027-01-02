import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { register } from "node:module";

import { isRecord } from "../src/types.ts";
import type { DiscordEmbed, DiscordEmbedField, FailoverPatch, FailoverSnapshot, WorkerEnv } from "../src/types.ts";

register("./cf-loader.mjs", import.meta.url);

function eq<T>(actual: unknown, expected: T, message?: string): asserts actual is T {
  assert.equal(actual, expected, message);
}
function dq(actual: unknown, expected: unknown, message?: string): void {
  assert.deepEqual(actual, expected, message);
}
function ok(value: unknown, message?: string): asserts value {
  assert.ok(value, message);
}

const ago = (ms: number): number => Date.now() - ms;

type FakeWsHandle = WebSocket & {
  sent: string[];
  closed: boolean;
  closeCode: number | null;
  closeReason: string | null;
  peer: FakeWsHandle | null;
  _onSend: ((text: string) => void) | null;
  _onClose: ((ws: FakeWsHandle, code: number, reason: string) => void) | null;
};
function attach(ws: FakeWsHandle, role: string, ip: string, lastSeenMs: number): void {
  ws.serializeAttachment({ role, ip, connectedAtMs: lastSeenMs, lastSeenMs });
}
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
type MockCall = { target: string; method: string; body?: string };
function hasCall(calls: MockCall[], method: string, fragment: string): boolean {
  return calls.some((call) => call.method === method && call.target.includes(fragment));
}
type FetchControl = {
  statusSequence: string[];
  fixedStatus: string | null;
  natIp: string;
  stopStatus: number;
  startStatuses: number[];
  dnsParkStatus: number;
  dnsRecords: Record<string, string | null>;
};
type DnsWriteInfo = { method: string; target: string; body: string; name: string | null; content: string | null };
type FetchMockOptions = Partial<FetchControl> & {
  dnsGetDefault?: string | null;
  dnsWrite?: (info: DnsWriteInfo) => Promise<Response | undefined> | Response | undefined;
};
type RequestOptions = { method?: string; token?: string; body?: unknown; headers?: Record<string, string> };

const workerEnv = (env: object): WorkerEnv => env as WorkerEnv;

async function jsonBody(res: Response): Promise<Record<string, unknown>> {
  const parsed: unknown = await res.json();
  ok(isRecord(parsed));
  return parsed;
}

function jsonRes(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function parseJsonBody(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

function rec(value: unknown): Record<string, unknown> {
  ok(isRecord(value));
  return value;
}
const STR = Symbol("string");
const ABSENT = Symbol("absent");

function fields(actual: unknown, expected: Record<string, unknown>, prefix = ""): void {
  const record = rec(actual);
  for (const [key, value] of Object.entries(expected)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value === STR) eq(typeof record[key], "string", path);
    else if (value === ABSENT) eq(key in record, false, `Unexpected ${path}`);
    else if (isRecord(value) && isRecord(record[key])) fields(record[key], value, path);
    else dq(record[key], value, path);
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

type DnsUpdate = { name: string; content: string; ttl: unknown; proxied: unknown };
function dnsUpdates(calls: MockCall[]): DnsUpdate[] {
  const updates: DnsUpdate[] = [];
  for (const call of calls) {
    if (
      !call.target.includes(DNS_REC) ||
      (call.method !== "POST" && call.method !== "PUT") ||
      call.body === undefined
    ) {
      continue;
    }
    const parsed = parseJsonBody(call.body);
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

const dnsFor = (calls: MockCall[], name: string) => dnsUpdates(calls).filter((update) => update.name === name);

const hasDns = (calls: MockCall[], name: string, content: string): boolean =>
  dnsUpdates(calls).some((update) => update.name === name && update.content === content);

function expectParked(calls: MockCall[], name = GCP_HOST): void {
  const parked = dnsUpdates(calls).find((update) => update.name === name && update.content === PARKED);
  ok(parked !== undefined, `Expected parked DNS update for ${name}`);
  eq(parked.ttl, 60);
  ok(!parked.proxied);
}

async function expectStateImpl(
  stub: { getState(): Promise<FailoverSnapshot> },
  expected: Partial<FailoverSnapshot>,
): Promise<FailoverSnapshot> {
  const state = await stub.getState();
  for (const key of Object.keys(expected) as (keyof FailoverSnapshot)[]) {
    dq(state[key], expected[key], `state.${key}`);
  }
  return state;
}

function embedField(embed: DiscordEmbed, name: string): DiscordEmbedField | undefined {
  return embed.fields?.find((field) => field.name === name);
}

function embedText(embed: DiscordEmbed, name: string): string {
  const field = embedField(embed, name);
  ok(field !== undefined);
  return field.value;
}

function createFetchMock(t: TestContext, options: FetchMockOptions = {}) {
  const { dnsGetDefault = null, dnsWrite, ...overrides } = options;
  const control: FetchControl = {
    statusSequence: [],
    fixedStatus: null,
    natIp: IP5,
    stopStatus: 200,
    startStatuses: [],
    dnsParkStatus: 200,
    dnsRecords: {},
    ...overrides,
  };
  const calls: MockCall[] = [];
  const successfulDnsWrites: { name: string; content: string }[] = [];
  t.mock.method(globalThis, "fetch", async (url: unknown, init: unknown = {}): Promise<Response> => {
    const target = String(url);
    const method = isRecord(init) && typeof init["method"] === "string" ? init["method"] : "GET";
    const body = isRecord(init) && typeof init["body"] === "string" ? init["body"] : undefined;
    calls.push({ target, method, ...(body !== undefined ? { body } : {}) });
    if (target.startsWith("https://oauth2.googleapis.com/token"))
      return jsonRes(200, { access_token: "test-access-token" });
    if (target.includes(GCE_STOP)) return jsonRes(control.stopStatus, {});
    if (target.includes(GCE_START)) return jsonRes(control.startStatuses.shift() ?? 200, {});
    if (target.includes(GCE_PATH)) {
      const status =
        control.statusSequence.length > 0 ? (control.statusSequence.shift() ?? "") : (control.fixedStatus ?? "RUNNING");
      return jsonRes(200, {
        status,
        networkInterfaces: status === "RUNNING" ? [{ accessConfigs: [{ natIP: control.natIp }] }] : [],
      });
    }
    if (target.startsWith("https://api.cloudflare.com/client/v4/zones?"))
      return jsonRes(200, { success: true, result: [{ id: "zone-123" }] });
    if (target.includes(DNS_REC)) {
      if (method === "GET") {
        const name = new URL(target).searchParams.get("name");
        const ip = name !== null ? (control.dnsRecords[name] ?? dnsGetDefault) : null;
        return typeof ip === "string"
          ? jsonRes(200, { success: true, result: [{ id: `rec-${name}`, name, content: ip }] })
          : jsonRes(200, { success: true, result: [] });
      }
      if ((method === "PUT" || method === "POST") && body !== undefined) {
        const parsed = parseJsonBody(body);
        const name = isRecord(parsed) && typeof parsed["name"] === "string" ? parsed["name"] : null;
        const content = isRecord(parsed) && typeof parsed["content"] === "string" ? parsed["content"] : null;
        const override = dnsWrite === undefined ? undefined : await dnsWrite({ method, target, body, name, content });
        if (override !== undefined) return override;
        if (control.dnsParkStatus !== 200)
          return jsonRes(control.dnsParkStatus, { success: false, errors: [{ message: "dns write failed" }] });
        if (name !== null && content !== null) {
          successfulDnsWrites.push({ name, content });
          return jsonRes(200, { success: true, result: { id: `rec-${name}` } });
        }
      }
      return jsonRes(200, { success: true, result: [] });
    }
    return jsonRes(200, { success: true, result: null });
  });
  return { calls, control, successfulDnsWrites };
}

const cfg = await import("../src/config.ts");
const sm = await import("../src/state.ts");
const fo = await import("../src/failover.ts");
const emb = await import("../src/discord/embeds.ts");
const workerModule = await import("../src/index.ts");

const fetchHandler = workerModule.default.fetch;
ok(fetchHandler !== undefined);
const fetch = fetchHandler;
type FetchRequest = Parameters<typeof fetch>[0];
const GCP_HOST = "gcp.example.test";
const APP_HOST = "app.example.test";
const SBC_HOST = "sbc.example.test";
const HEALTH = "/torii-chan/health",
  STATUS = "/torii-chan/status",
  MODE = "/torii-chan/mode";
const DISCORD = "/torii-chan/discord",
  TRIGGER = "/torii-chan/trigger";
const DNS_REC = "/dns_records",
  GCE_PATH = "/instances/torii-chan-gcp",
  GCE_STOP = GCE_PATH + "/stop",
  GCE_START = GCE_PATH + "/start";
const IP10 = "203.0.113.10",
  IP5 = "203.0.113.5",
  IP20 = "198.51.100.20",
  PARKED = "192.0.2.1";
const IP70 = "203.0.113.70",
  IP99 = "198.51.100.99",
  IP120 = "198.51.100.120",
  IP77 = "198.51.100.77";
const IP9 = "203.0.113.9",
  IP110 = "198.51.100.110",
  IP88 = "198.51.100.88",
  IP60 = "203.0.113.60";

const GCE_ENV = { GCP_PROJECT_ID: "test-project", GCP_ZONE: "test-zone", GCP_INSTANCE: "torii-chan-gcp" };

async function generateTestSaKey(): Promise<string> {
  const generated = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  ok(typeof generated === "object" && "privateKey" in generated && "publicKey" in generated);
  const exported = await crypto.subtle.exportKey("pkcs8", generated.privateKey);
  ok(exported instanceof ArrayBuffer);
  let binary = "";
  for (const byte of new Uint8Array(exported)) binary += String.fromCharCode(byte);
  const b64 = btoa(binary).replace(/(.{64})/g, "$1\n");
  return `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----`;
}

const TEST_GCP_SA_KEY = JSON.stringify({
  client_email: "torii-chan@test-project.iam.gserviceaccount.com",
  private_key: await generateTestSaKey(),
});
const DEFAULT_ENV: Record<string, unknown> = {
  HEARTBEAT_TOKEN: "heartbeat-token",
  METRICS_TOKEN: "metrics-token",
  ADMIN_TOKEN: "admin-token",
  CF_API_TOKEN: "cf-token",
  CF_ZONE_NAME: "example.test",
  SBC_DNS_HOST: SBC_HOST,
  GCP_DNS_HOST: GCP_HOST,
  PROD_DOMAINS: APP_HOST,
  GCP_SA_KEY: TEST_GCP_SA_KEY,
  ...GCE_ENV,
};

function createDoHarness(env: Record<string, unknown> = {}) {
  const storageMap = new Map<string, unknown>();
  const accepted = new Map<FakeWsHandle, string[]>();
  const pendingWaitUntil: Promise<unknown>[] = [];
  let alarmMs: number | null = null;
  const ctx = {
    storage: {
      get: async (key: string) => storageMap.get(key),
      put: async (key: string, value: unknown) => void storageMap.set(key, value),
      delete: async (key: string) => void storageMap.delete(key),
      getAlarm: async () => alarmMs,
      setAlarm: async (scheduledTime: number | Date) => {
        alarmMs = scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;
      },
      deleteAlarm: async () => void (alarmMs = null),
    },
    acceptWebSocket: (ws: FakeWsHandle, tags: string[] = []) => {
      accepted.set(ws, [...tags]);
      ws._onClose = (closedWs) => void accepted.delete(closedWs);
    },
    getWebSockets: (tag?: string): FakeWsHandle[] => {
      const list: FakeWsHandle[] = [];
      for (const [ws, tags] of accepted.entries()) if (tag === undefined || tags.includes(tag)) list.push(ws);
      return list;
    },
    waitUntil: (promise: Promise<unknown>) => void pendingWaitUntil.push(promise),
  };
  const stub = new sm.FailoverState(ctx as unknown as DurableObjectState, workerEnv(env));
  return {
    stub,
    putRawState: (value: unknown) => void storageMap.set("state", value),
    getStored: (key: string) => storageMap.get(key),
    getAlarm: () => alarmMs,
    getWebSockets: (tag?: string) => ctx.getWebSockets(tag),
    flushWaitUntil: async () => {
      while (pendingWaitUntil.length > 0) await Promise.allSettled(pendingWaitUntil.splice(0));
    },
  };
}

function workerCtx() {
  return { waitUntil() {} };
}

function request(path: string, { method = "POST", token, body, headers = {} }: RequestOptions = {}): FetchRequest {
  const requestHeaders: Record<string, string> = { ...headers };
  if (token) requestHeaders["Authorization"] = `Bearer ${token}`;
  const init: RequestInit = { method, headers: requestHeaders };
  if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
  return new Request(`https://worker.example.test${path}`, init) as FetchRequest;
}

function wsRequest(
  role: string,
  { token, ip = IP10, upgrade = true }: { token?: string; ip?: string; upgrade?: boolean } = {},
): FetchRequest {
  const headers: Record<string, string> = {};
  if (upgrade) headers["Upgrade"] = "websocket";
  if (ip) headers["CF-Connecting-IP"] = ip;
  return request(`/torii-chan/ws?role=${encodeURIComponent(role)}`, { method: "GET", token, headers });
}

async function createHarness({
  seed,
  overrides = {},
}: { seed?: Record<string, unknown>; overrides?: Record<string, unknown> } = {}) {
  const baseEnv: Record<string, unknown> = { ...DEFAULT_ENV, ...overrides };
  const harness = createDoHarness(baseEnv);
  const stub = harness.stub;
  baseEnv["FAILOVER_DO"] = { idFromName: () => "torii-chan", get: () => stub };
  if (seed !== undefined) await stub.patchState(seed as FailoverPatch);
  const env = workerEnv(baseEnv);
  const dispatch = (request: FetchRequest) => fetch(request, env, workerCtx() as unknown as ExecutionContext);
  const getJson = async (path: string, options: RequestOptions = {}) => {
    const res = await dispatch(request(path, { ...options, method: "GET" }));
    return { res, body: await jsonBody(res) };
  };
  const postJson = async (path: string, body?: unknown, options: RequestOptions = {}) => {
    const res = await dispatch(request(path, { ...options, method: "POST", body }));
    return { res, body: await jsonBody(res) };
  };
  return { harness, stub, env, dispatch, getJson, postJson };
}

type Harness = Awaited<ReturnType<typeof createHarness>>;
const expectState = (h: Harness, expected: Partial<FailoverSnapshot>) => expectStateImpl(h.stub, expected);
const flush = (h: Harness) => h.harness.flushWaitUntil();
const wsList = (h: Harness, tag?: string) => h.harness.getWebSockets(tag);
const alarm = (h: Harness) => h.harness.getAlarm();
const seeded = (seed: Record<string, unknown>, overrides: Record<string, unknown> = {}) =>
  createHarness({ seed, overrides });
const postAdmin = (h: Harness, path: string, body?: unknown) => h.postJson(path, body, { token: h.env.ADMIN_TOKEN });
const getAdmin = (h: Harness, path: string) => h.getJson(path, { token: h.env.ADMIN_TOKEN });
const failover = (
  h: Harness,
  pingAgeMs = 200_000,
  options: { dryRun: boolean; failoverAfterMs: number } = { dryRun: false, failoverAfterMs: 180_000 },
) => fo.performFailover(h.env, h.stub, pingAgeMs, options);
const failback = async (
  h: Harness,
  state: FailoverSnapshot | Promise<FailoverSnapshot> = h.stub.getState(),
  options: { dryRun: boolean; failoverAfterMs?: number; failbackStableMs?: number } = { dryRun: false },
) => fo.performFailback(h.env, h.stub, await state, Date.now(), options);
const evaluate = (h: Harness, dryRun = false) => fo.evaluateFailover(h.env, { dryRun, stub: h.stub });
const syncGcp = (h: Harness, connectingIp: string) =>
  fo.syncGcpDdns(h.env, h.stub, { connectingIp, now: Date.now(), lastDnsErrorNotifyMs: null });
async function health(h: Harness, status: number, expected: Record<string, unknown>) {
  const { res, body } = await h.getJson(HEALTH);
  eq(res.status, status);
  fields(body, expected);
  return body;
}

async function connectWs(h: Harness, role: "sbc" | "gcp", ip: string): Promise<FakeWsHandle> {
  const token = role === "sbc" ? h.env.HEARTBEAT_TOKEN : h.env.METRICS_TOKEN;
  const res = await h.dispatch(wsRequest(role, { token, ip }));
  eq(res.status, 101);
  await flush(h);
  const ws = wsList(h, role)[0];
  ok(ws !== undefined);
  return ws;
}

function sysReply(ws: FakeWsHandle, stub: Harness["stub"], metrics: unknown, delayMs = 0) {
  ws._onSend = (raw: string) => {
    const msg: unknown = JSON.parse(raw);
    if (!isRecord(msg) || msg["type"] !== "sys_req" || typeof msg["id"] !== "string") return;
    const reply = () => void stub.webSocketMessage(ws, JSON.stringify({ type: "sys_res", id: msg["id"], metrics }));
    if (delayMs > 0) setTimeout(reply, delayMs);
    else reply();
  };
}

async function drivePending<T>(t: TestContext, run: () => Promise<T>): Promise<T> {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let settled = false;
  const promise = run().finally(() => {
    settled = true;
  });
  while (!settled) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(2000);
  }
  try {
    return await promise;
  } finally {
    t.mock.timers.reset();
  }
}

test("loadConfig defaults and rejects invalid thresholds", () => {
  dq(cfg.loadConfig(workerEnv({})), {
    failoverAfterSec: cfg.FAILOVER_AFTER_SEC,
    failbackStableSec: cfg.FAILBACK_STABLE_SEC,
  });
  eq(cfg.FAILOVER_AFTER_SEC, 30);
  eq(cfg.FAILBACK_STABLE_SEC, 300);
  eq(cfg.DISCORD_API_BASE, "https://discord.com/api/v10");
  eq(cfg.FETCH_TIMEOUT_MS, 10000);
  dq(cfg.loadConfig(workerEnv({ FAILOVER_AFTER_SEC: "60", FAILBACK_STABLE_SEC: 45 })), {
    failoverAfterSec: 60,
    failbackStableSec: 45,
  });
  dq(cfg.loadConfig(workerEnv({ FAILOVER_AFTER_SEC: "" })), {
    failoverAfterSec: 30,
    failbackStableSec: 300,
  });
  for (const bad of ["abc", "0", "-5", "NaN", Number.NaN, Number.POSITIVE_INFINITY, {}, []]) {
    assert.throws(() => cfg.loadConfig(workerEnv({ FAILOVER_AFTER_SEC: bad })), /FAILOVER_AFTER_SEC/);
    assert.throws(() => cfg.loadConfig(workerEnv({ FAILBACK_STABLE_SEC: bad })), /FAILBACK_STABLE_SEC/);
  }
});

test("legacy ping/metrics return 404", async () => {
  const h = await createHarness();
  for (const [path, token] of [
    ["/torii-chan/ping", h.env.HEARTBEAT_TOKEN],
    ["/torii-chan/metrics", h.env.METRICS_TOKEN],
  ] as const) {
    eq((await h.dispatch(request(path, { token }))).status, 404);
  }
});

test("tryStartTransition single-flight CAS", async () => {
  const { stub } = await seeded({ mode: "NORMAL" });
  const acquired = await stub.tryStartTransition("NORMAL", "failing_over");
  ok(acquired.ok);
  eq(acquired.state.transition, "failing_over");
  ok(acquired.state.transitionStartedAtMs !== null);
  ok(acquired.state.transitionLockUntilMs !== null);
  ok(acquired.state.transitionLockUntilMs > Date.now());
  const initialStartedAt = acquired.state.transitionStartedAtMs;
  const stolen = await stub.tryStartTransition("NORMAL", "failing_over");
  ok(!stolen.ok);
  eq(stolen.state.transition, "failing_over");
  await stub.patchState({ transitionLockUntilMs: ago(1_000) });
  const reentered = await stub.tryStartTransition("NORMAL", "failing_over");
  ok(reentered.ok);
  eq(reentered.state.transitionStartedAtMs, initialStartedAt);
  await stub.patchState({ transition: null, mode: "FAILOVER" });
  eq((await stub.getState()).transitionStartedAtMs, null);
  const wrongMode = await stub.tryStartTransition("NORMAL", "failing_over");
  ok(!wrongMode.ok);
  eq(wrongMode.state.mode, "FAILOVER");
  const failbackResult = await stub.tryStartTransition("FAILOVER", "failing_back");
  ok(failbackResult.ok);
  eq(failbackResult.state.transition, "failing_back");
});

test("claimDiscord serializes concurrent/distinct IDs", async () => {
  const { stub } = await createHarness();
  const sameId = await Promise.all([
    stub.claimDiscordInteraction("111111111111111111"),
    stub.claimDiscordInteraction("111111111111111111"),
  ]);
  dq(sameId, [true, false]);
  ok(!(await stub.claimDiscordInteraction("111111111111111111")));
  const distinctIds = await Promise.all([
    stub.claimDiscordInteraction("222222222222222222"),
    stub.claimDiscordInteraction("333333333333333333"),
  ]);
  dq(distinctIds, [true, true]);
  ok(!(await stub.claimDiscordInteraction("222222222222222222")));
  ok(!(await stub.claimDiscordInteraction("333333333333333333")));
});

test("claimDiscord rejects duplicates until TTL expiry", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });
  try {
    const { stub } = await createHarness();
    ok(await stub.claimDiscordInteraction("111111111111111111", 60_000));
    t.mock.timers.tick(59_999);
    ok(!(await stub.claimDiscordInteraction("111111111111111111", 60_000)));
    t.mock.timers.tick(2);
    ok(await stub.claimDiscordInteraction("111111111111111111", 60_000));
  } finally {
    t.mock.timers.reset();
  }
});

test("claimDiscord evicts earliest entry past 512", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });
  try {
    const { harness } = await createHarness();
    for (let index = 0; index < 513; index++) {
      ok(await harness.stub.claimDiscordInteraction(`id-${index}`, 60_000));
      t.mock.timers.tick(1);
    }
    const stored = harness.getStored("discord_interactions");
    ok(isRecord(stored));
    eq(Object.keys(stored).length, 512);
    ok(!Object.hasOwn(stored, "id-0"));
    ok(Object.hasOwn(stored, "id-1"));
    ok(Object.hasOwn(stored, "id-512"));
    ok(await harness.stub.claimDiscordInteraction("id-0", 60_000));
    const storedAfter = harness.getStored("discord_interactions");
    ok(isRecord(storedAfter));
    eq(Object.keys(storedAfter).length, 512);
    ok(Object.hasOwn(storedAfter, "id-0"));
    ok(!Object.hasOwn(storedAfter, "id-1"));
  } finally {
    t.mock.timers.reset();
  }
});

test("claimDiscord handles prototype keys, empty IDs, invalid TTLs", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });
  try {
    const { harness } = await createHarness();
    for (const id of ["__proto__", "toString", "constructor"]) {
      ok(await harness.stub.claimDiscordInteraction(id, 60_000));
      ok(!(await harness.stub.claimDiscordInteraction(id, 60_000)));
    }
    const stored = rec(harness.getStored("discord_interactions"));
    ok(Object.hasOwn(stored, "__proto__"));
    ok(Object.hasOwn(stored, "toString"));
    ok(Object.hasOwn(stored, "constructor"));
    ok(!(await harness.stub.claimDiscordInteraction("", 60_000)));
    for (const [id, ttlMs] of [
      ["invalid-zero", 0],
      ["invalid-negative", -1],
      ["invalid-nan", Number.NaN],
    ] as const) {
      ok(await harness.stub.claimDiscordInteraction(id, ttlMs));
      ok(!(await harness.stub.claimDiscordInteraction(id, ttlMs)));
    }
    t.mock.timers.tick(cfg.DISCORD_INTERACTION_TTL_MS - 1);
    ok(!(await harness.stub.claimDiscordInteraction("invalid-zero", 0)));
    t.mock.timers.tick(2);
    ok(await harness.stub.claimDiscordInteraction("invalid-zero", 0));
  } finally {
    t.mock.timers.reset();
  }
});

for (const c of [
  {
    name: "performFailover noops during transition",
    seed: { mode: "NORMAL", transition: "failing_back" },
    run: (h: Harness) => failover(h),
    mode: "NORMAL",
  },
  {
    name: "performFailback noops during transition",
    seed: { mode: "FAILOVER", transition: "failing_over", sbcIp: IP10, recoveredSinceMs: ago(400_000) },
    run: (h: Harness) => failback(h),
    mode: "FAILOVER",
  },
] as const)
  test(c.name, async (t) => {
    const { calls } = createFetchMock(t);
    const h = await seeded(c.seed);
    dq(await c.run(h), { action: "noop", reason: "transition_in_progress", mode: c.mode, dryRun: false });
    eq(calls.length, 0);
  });

for (const scenario of [
  { name: "performFailover aborts when SBC recovers during boot", dnsParkStatus: 200, expectDnsError: false },
  { name: "abort_failover succeeds despite DNS park failure", dnsParkStatus: 500, expectDnsError: true },
]) {
  test(scenario.name, async (t) => {
    const { calls } = createFetchMock(t, {
      statusSequence: ["TERMINATED"],
      dnsRecords: { [GCP_HOST]: IP5 },
      dnsParkStatus: scenario.dnsParkStatus,
    });
    const h = await seeded({ mode: "NORMAL", lastPingMs: ago(5_000), gcpSyncedIp: IP5 });
    dq(await failover(h), { action: "abort_failover", dryRun: false });
    const state = await expectState(h, {
      mode: "NORMAL",
      transition: null,
      transitionLockUntilMs: null,
      gcpSyncedIp: null,
    });
    if (scenario.expectDnsError) {
      ok(state.events.some((event) => event.type === "abort_failover"));
      ok(state.events.some((event) => event.type === "dns_error"));
    } else {
      eq(state.events[0]?.type, "abort_failover");
    }
    ok(hasCall(calls, "POST", GCE_STOP));
    expectParked(calls);
    ok(!hasCall(calls, "DELETE", ""));
  });
}

test("performFailover cuts DNS when SBC stays down", async (t) => {
  const { calls } = createFetchMock(t, { statusSequence: ["TERMINATED"] });
  const h = await seeded({ mode: "NORMAL", lastPingMs: ago(200_000) });
  fields(await failover(h), { action: "failover", dryRun: false, gceIp: IP5 });
  await expectState(h, {
    mode: "FAILOVER",
    transition: null,
    transitionLockUntilMs: null,
    gceIp: IP5,
    gcpSyncedIp: IP5,
  });
  ok(hasCall(calls, "POST", DNS_REC));
  ok(hasDns(calls, APP_HOST, IP5));
  ok(hasDns(calls, GCP_HOST, IP5));
});

test("performFailover skips GCP_DNS_HOST when IP already synced", async (t) => {
  const { calls } = createFetchMock(t, { statusSequence: ["TERMINATED"] });
  const h = await seeded({ mode: "NORMAL", lastPingMs: ago(200_000), gcpSyncedIp: IP5 });
  fields(await failover(h), { action: "failover", dryRun: false, gceIp: IP5 });
  eq(dnsFor(calls, GCP_HOST).length, 0);
  ok(hasDns(calls, APP_HOST, IP5));
  eq((await h.stub.getState()).gcpSyncedIp, IP5);
});

for (const c of [
  {
    name: "failover_pending releases lock, next tick completes",
    seed: { mode: "NORMAL", lastPingMs: ago(200_000) },
    pendingStatus: "PROVISIONING",
    run: (h: Harness) => failover(h),
    pending: { action: "failover_pending", dryRun: false, gceStatus: "PROVISIONING" },
    pendingState: { mode: "NORMAL", transition: "failing_over", transitionLockUntilMs: null },
    doneStatus: null,
    completed: { action: "failover", dryRun: false, gceIp: IP5 },
    completedState: { mode: "FAILOVER", transition: null, transitionLockUntilMs: null, gceIp: IP5 },
    calls: [DNS_REC],
  },
  {
    name: "failback_pending releases lock, next tick completes",
    seed: { mode: "FAILOVER", sbcIp: IP10, gceIp: IP5, recoveredSinceMs: ago(400_000), lastPingMs: ago(1_000) },
    pendingStatus: "RUNNING",
    run: (h: Harness) => failback(h),
    pending: { action: "failback_pending", dryRun: false, gceStatus: "RUNNING" },
    pendingState: { mode: "FAILOVER", transition: "failing_back", transitionLockUntilMs: null },
    doneStatus: "TERMINATED",
    completed: { action: "failback", dryRun: false, sbcIp: IP10 },
    completedState: { mode: "NORMAL", transition: null, transitionLockUntilMs: null, gceIp: null, prodSyncedIp: IP10 },
    calls: [GCE_STOP, DNS_REC],
  },
] as const)
  test(c.name, async (t) => {
    const { calls, control } = createFetchMock(t);
    control.fixedStatus = c.pendingStatus;
    const h = await seeded(c.seed);
    const pending = await drivePending(t, () => c.run(h));
    fields(pending, c.pending);
    await expectState(h, c.pendingState);
    control.fixedStatus = c.doneStatus;
    const completed = await c.run(h);
    fields(completed, c.completed);
    await expectState(h, c.completedState);
    for (const fragment of c.calls) ok(hasCall(calls, "POST", fragment));
  });

test("performFailback parks GCP_DNS_HOST at TEST-NET-1", async (t) => {
  const { calls } = createFetchMock(t, { fixedStatus: "TERMINATED", dnsRecords: { [GCP_HOST]: IP88 } });
  const h = await seeded({
    mode: "FAILOVER",
    sbcIp: IP60,
    gceIp: IP88,
    gcpSyncedIp: IP88,
    recoveredSinceMs: ago(400_000),
    lastPingMs: ago(1_000),
  });
  fields(await failback(h), { action: "failback", dryRun: false });
  await expectState(h, { mode: "NORMAL", gceIp: null, gcpSyncedIp: null });
  expectParked(calls);
  ok(!hasCall(calls, "DELETE", ""));
});

test("abort_failover retains transition when GCE stop fails", async (t) => {
  const { calls, control } = createFetchMock(t);
  control.fixedStatus = "RUNNING";
  control.stopStatus = 500;
  const h = await seeded({ mode: "NORMAL", lastPingMs: ago(5_000) });
  fields(await failover(h), { action: "failover_pending", dryRun: false, gceStatus: "RUNNING" });
  const retained = await expectState(h, { mode: "NORMAL", transition: "failing_over", transitionLockUntilMs: null });
  eq(retained.events[0]?.type, "abort_failover");
  control.stopStatus = 200;
  dq(await failover(h), { action: "abort_failover", dryRun: false });
  await expectState(h, { mode: "NORMAL", transition: null, transitionLockUntilMs: null });
  eq(dnsUpdates(calls).length, 1);
  expectParked(calls);
  ok(!hasCall(calls, "DELETE", ""));
});

test("evaluateFailover aborts failing_over and parks DNS", async (t) => {
  const { calls } = createFetchMock(t, { fixedStatus: "TERMINATED", dnsRecords: { [GCP_HOST]: IP120 } });
  const h = await seeded({
    mode: "NORMAL",
    transition: "failing_over",
    transitionStartedAtMs: ago(1_000),
    gcpSyncedIp: IP120,
    lastPingMs: ago(1_000),
    autoFailover: true,
  });
  fields(await evaluate(h), { action: "abort_failover", dryRun: false });
  await expectState(h, { mode: "NORMAL", transition: null, gcpSyncedIp: null });
  expectParked(calls);
  ok(!hasCall(calls, "DELETE", ""));
});

test("mode validates and persists gceIp", async () => {
  const h = await createHarness();
  const invalid = await postAdmin(h, MODE, { mode: "FAILOVER", gceIp: "999.1.1.1" });
  eq(invalid.res.status, 400);
  eq(invalid.body["error"], "invalid_gce_ip");
  await postAdmin(h, MODE, { mode: "FAILOVER", gceIp: IP9 });
  eq((await h.stub.getState()).gceIp, IP9);
  const explicitNull = await postAdmin(h, MODE, { mode: "FAILOVER", gceIp: null });
  eq(explicitNull.res.status, 200);
  eq((await h.stub.getState()).gceIp, null);
  await h.stub.patchState({ gceIp: IP9, gcpSyncedIp: "198.51.100.9" });
  await postAdmin(h, MODE, { mode: "NORMAL" });
  await expectState(h, { mode: "NORMAL", gceIp: null, gcpSyncedIp: null, transitionLockUntilMs: null });
});

test("legacy paused field is ignored by mode API and legacy storage defaults autoFailover true", async () => {
  const h = await seeded({ autoFailover: true });
  const pausedOn = await postAdmin(h, MODE, { paused: true });
  eq(pausedOn.res.status, 200);
  eq(pausedOn.body["autoFailover"], true);
  await expectState(h, { autoFailover: true });
  await h.stub.patchState({ autoFailover: false });
  const pausedOff = await postAdmin(h, MODE, { paused: false });
  eq(pausedOff.res.status, 200);
  eq(pausedOff.body["autoFailover"], false);
  await expectState(h, { autoFailover: false });
  h.harness.putRawState({ mode: "NORMAL", paused: true });
  eq((await h.stub.getState()).autoFailover, true);
});

test("mode rejects autoResumeSec overflow", async () => {
  const h = await createHarness();
  const overflow = await postAdmin(h, MODE, { autoFailover: false, autoResumeSec: Number.MAX_SAFE_INTEGER });
  eq(overflow.res.status, 400);
  eq(overflow.body["error"], "invalid_auto_resume_sec");
  const valid = await postAdmin(h, MODE, { autoFailover: false, autoResumeSec: 3600 });
  eq(valid.res.status, 200);
  const state = await h.stub.getState();
  ok(state.autoResumeAtMs !== null);
  ok(state.autoResumeAtMs > Date.now());
});

test("invalid FAILOVER_AFTER_SEC fails closed", async () => {
  const h = await createHarness({ overrides: { FAILOVER_AFTER_SEC: "abc" } });
  const { res, body } = await postAdmin(h, TRIGGER, undefined);
  eq(res.status, 500);
  eq(body["error"], "internal_error");
});

test("sanitizeMetrics rejects bad payloads, clamps services", () => {
  for (const malformed of [null, "load: 1", [1, 2, 3]]) eq(sm.sanitizeMetrics(malformed, Date.now()), null);
  const overflowed = sm.sanitizeMetrics(
    { uptimeSec: -5, diskUsedPct: 250, cpuTempC: 1000, load: [1, 2, 3, 4], services: { nginx: "active", sshd: 123 } },
    Date.now(),
  );
  ok(overflowed !== null);
  eq(overflowed.uptimeSec, null);
  eq(overflowed.diskUsedPct, null);
  eq(overflowed.cpuTempC, null);
  dq(overflowed.load, [1, 2, 3]);
  dq(overflowed.services, { nginx: "active" });
  const booleanServices = sm.sanitizeMetrics({ services: { a: true, b: false } }, Date.now());
  ok(booleanServices !== null);
  dq(booleanServices.services, { a: true, b: false });
});

test("sanitizeMetrics drops unsafe prototype keys", () => {
  const sanitized = sm.sanitizeMetrics(
    { services: { ["__proto__"]: "polluted", ["constructor"]: "active", ["prototype"]: "active", nginx: "active" } },
    Date.now(),
  );
  ok(sanitized !== null);
  ok(sanitized.services !== null);
  dq(sanitized.services, { nginx: "active" });
  dq(Object.keys(sanitized.services), ["nginx"]);
});

test("ws enforces Upgrade header, role check, token separation", async (t) => {
  createFetchMock(t);
  const h = await createHarness();
  for (const [role, options, status] of [
    ["sbc", { token: "heartbeat-token", upgrade: false }, 426],
    ["invalid", { token: "heartbeat-token" }, 400],
    ["sbc", { token: "metrics-token" }, 401],
    ["gcp", { token: "heartbeat-token" }, 401],
  ] as const) {
    eq((await h.dispatch(wsRequest(role, options))).status, status);
  }
  const sbcOk = await h.dispatch(wsRequest("sbc", { token: "heartbeat-token", ip: IP10 }));
  eq(sbcOk.status, 101);
  ok(sbcOk.webSocket !== null && sbcOk.webSocket !== undefined);
  await flush(h);
  const firstServerWs = wsList(h, "sbc")[0];
  ok(firstServerWs !== undefined);
  const sbcReplaced = await h.dispatch(wsRequest("sbc", { token: "heartbeat-token", ip: "203.0.113.11" }));
  eq(sbcReplaced.status, 101);
  ok(firstServerWs.closed);
  eq(firstServerWs.closeCode, 1000);
  eq(firstServerWs.closeReason, "replaced");
  eq(wsList(h, "sbc").length, 1);
  const gcpOk = await h.dispatch(wsRequest("gcp", { token: "metrics-token", ip: "198.51.100.5" }));
  eq(gcpOk.status, 101);
  eq(wsList(h, "gcp").length, 1);
  const legacy = await createHarness({ overrides: { METRICS_TOKEN: undefined } });
  const gcpFallback = await legacy.dispatch(wsRequest("gcp", { token: "heartbeat-token", ip: "198.51.100.6" }));
  eq(gcpFallback.status, 503);
  eq((await jsonBody(gcpFallback))["error"], "metrics_token_not_configured");
  eq(wsList(h, "gcp").length, 1);
});

test("role=gcp fails closed without METRICS_TOKEN", async () => {
  for (const metricsToken of [undefined, ""]) {
    const h = await createHarness({ overrides: { METRICS_TOKEN: metricsToken } });
    const res = await h.dispatch(wsRequest("gcp", { token: "heartbeat-token", ip: "198.51.100.7" }));
    eq(res.status, 503);
    eq((await jsonBody(res))["error"], "metrics_token_not_configured");
    eq(res.headers.get("Cache-Control"), "no-store");
    eq(res.headers.get("X-Content-Type-Options"), "nosniff");
  }
});

test("discord rejects oversized bodies via header/stream", async () => {
  const h = await createHarness();
  const tooLarge = "x".repeat(65537);
  const declared = await h.dispatch(
    request(DISCORD, { body: tooLarge, headers: { "Content-Length": String(tooLarge.length) } }),
  );
  eq(declared.status, 413);
  eq((await jsonBody(declared))["error"], "payload_too_large");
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
  const streamed = await h.dispatch(
    new Request("https://worker.example.test/torii-chan/discord", streamInit) as FetchRequest,
  );
  eq(streamed.status, 413);
  eq((await jsonBody(streamed))["error"], "payload_too_large");
  ok(streamCanceled);
  const accepted = await h.dispatch(request(DISCORD, { body: "x".repeat(65536) }));
  eq(accepted.status, 401);
  eq((await jsonBody(accepted))["error"], "invalid_signature");
});

async function createDiscordSigner() {
  const generated = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  ok(typeof generated === "object" && "privateKey" in generated && "publicKey" in generated);
  const exportedPublic = await crypto.subtle.exportKey("raw", generated.publicKey);
  ok(exportedPublic instanceof ArrayBuffer);
  const encodeHex = (bytes: Uint8Array): string =>
    Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return {
    publicKeyHex: encodeHex(new Uint8Array(exportedPublic)),
    sign: async (payload: unknown): Promise<FetchRequest> => {
      const rawBody = JSON.stringify(payload);
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = await crypto.subtle.sign(
        { name: "Ed25519" },
        generated.privateKey,
        new TextEncoder().encode(timestamp + rawBody),
      );
      return request(DISCORD, {
        body: rawBody,
        headers: { "X-Signature-Ed25519": encodeHex(new Uint8Array(signature)), "X-Signature-Timestamp": timestamp },
      });
    },
  };
}

const discordSigner = await createDiscordSigner();
const discordEnv = (overrides: Record<string, unknown> = {}) =>
  createHarness({
    overrides: {
      DISCORD_PUBLIC_KEY: discordSigner.publicKeyHex,
      DISCORD_ALLOWED_USER_IDS: "111111111111111111",
      ...overrides,
    },
  });
const slashBase = {
  type: 2,
  application_id: "123456789012345679",
  token: "interaction-token",
  data: { name: "torii", options: [{ name: "help" }] },
  member: { user: { id: "111111111111111111" } },
};

test("discord rejects duplicate interaction ids without side effects", async () => {
  const h = await discordEnv();
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = {
    id: "123456789012345678",
    type: 3,
    application_id: "123456789012345679",
    token: "interaction-token",
    data: { custom_id: `confirm:auto_off:${nowSec}` },
    member: { user: { id: "111111111111111111" } },
  };
  ok((await h.stub.getState()).autoFailover);
  const first = await h.dispatch(await discordSigner.sign(payload));
  eq(first.status, 200);
  eq((await jsonBody(first))["type"], 7);
  ok(!(await h.stub.getState()).autoFailover);
  await h.stub.patchState({ autoFailover: true });
  const replay = await h.dispatch(await discordSigner.sign(payload));
  eq(replay.status, 409);
  eq((await jsonBody(replay))["error"], "replayed_interaction");
  ok((await h.stub.getState()).autoFailover);
});

test("discord rejects missing or invalid interaction ids", async () => {
  const h = await discordEnv();
  for (const invalidId of [undefined, "not-a-snowflake", "123"]) {
    const payload = invalidId === undefined ? slashBase : { ...slashBase, id: invalidId };
    const res = await h.dispatch(await discordSigner.sign(payload));
    eq(res.status, 400);
    eq((await jsonBody(res))["error"], "unsupported_interaction");
  }
  const valid = await h.dispatch(await discordSigner.sign({ ...slashBase, id: "123456789012345678" }));
  eq(valid.status, 200);
  eq((await jsonBody(valid))["type"], 4);
});

test("discord replay returns 409 with security headers", async () => {
  const h = await discordEnv();
  const payload = { ...slashBase, id: "123456789012345678" };
  const first = await h.dispatch(await discordSigner.sign(payload));
  eq(first.status, 200);
  eq((await jsonBody(first))["type"], 4);
  const replay = await h.dispatch(await discordSigner.sign(payload));
  eq(replay.status, 409);
  eq(replay.headers.get("Cache-Control"), "no-store");
  eq(replay.headers.get("X-Content-Type-Options"), "nosniff");
  eq((await jsonBody(replay))["error"], "replayed_interaction");
});

test("discord accepts repeated PING without ids", async () => {
  const h = await discordEnv();
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await h.dispatch(await discordSigner.sign({ type: 1 }));
    eq(res.status, 200);
    dq(await jsonBody(res), { type: 1 });
  }
});

test("JSON API carries no-store and nosniff headers", async () => {
  const h = await createHarness();
  for (const [path, status, checkContentType] of [
    [HEALTH, null, true],
    ["/torii-chan/does-not-exist", 404, false],
  ] as const) {
    const { res } = await h.getJson(path);
    if (status !== null) eq(res.status, status);
    if (checkContentType) eq(res.headers.get("Content-Type"), "application/json");
    eq(res.headers.get("Cache-Control"), "no-store");
    eq(res.headers.get("X-Content-Type-Options"), "nosniff");
  }
});

test("WS ping replies pong, updates lastPingMs, alarm", async (t) => {
  createFetchMock(t);
  const h = await createHarness();
  const serverWs = await connectWs(h, "sbc", "203.0.113.20");
  const alarmBefore = alarm(h);
  ok(alarmBefore !== null);
  await sleep(20);
  await h.stub.webSocketMessage(serverWs, "ping");
  eq(serverWs.sent.at(-1), "pong");
  const alarmAfter = alarm(h);
  ok(alarmAfter !== null && alarmAfter >= alarmBefore);
  const state = await h.stub.getState();
  eq(state.sbcIp, "203.0.113.20");
  eq(state.sbcDisconnectedAtMs, null);
  ok(state.lastPingMs !== null);
});

test("requestLiveMetrics uses live sys_req/sys_res only", async (t) => {
  createFetchMock(t);
  const h = await createHarness();
  const offlineReport = await h.stub.requestLiveMetrics("sbc", 50);
  ok(!offlineReport.connected);
  eq(offlineReport.metrics, null);
  const serverWs = await connectWs(h, "sbc", "203.0.113.30");
  sysReply(serverWs, h.stub, {
    host: "sbc-live",
    uptimeSec: 420,
    load: [0.2, 0.3, 0.4],
    memTotalMb: 4096,
    memAvailMb: 2048,
    diskUsedPct: 35,
    cpuTempC: 44.5,
    services: { "torii-agent": "active" },
  });
  const liveReport = await h.stub.requestLiveMetrics("sbc", 500);
  ok(liveReport.connected);
  eq(liveReport.ip, "203.0.113.30");
  ok(liveReport.metrics !== null);
  eq(liveReport.metrics.host, "sbc-live");
  eq(liveReport.metrics.uptimeSec, 420);
  eq(liveReport.timedOut, undefined);
  serverWs._onSend = null;
  const timedOutReport = await h.stub.requestLiveMetrics("sbc", 30);
  ok(timedOutReport.connected);
  eq(timedOutReport.metrics, null);
  ok(timedOutReport.timedOut);
});

test("alarm() sweeps half-open sockets after timeout", async (t) => {
  createFetchMock(t);
  const h = await createHarness({ overrides: { FAILOVER_AFTER_SEC: "60" } });
  const serverWs = await connectWs(h, "sbc", "203.0.113.40");
  const staleTime = ago(120_000);
  attach(serverWs, "sbc", "203.0.113.40", staleTime);
  await h.stub.patchState({ lastPingMs: staleTime, autoFailover: false });
  await h.stub.alarm();
  ok(serverWs.closed);
  eq(serverWs.closeCode, 1011);
  eq(serverWs.closeReason, "heartbeat_timeout");
  ok((await h.stub.getState()).sbcDisconnectedAtMs !== null);
  eq(wsList(h, "sbc").length, 0);
});

test("role=gcp stale timeout stays 90s with 30s threshold", async (t) => {
  createFetchMock(t);
  const h = await createHarness();
  const gcpWs = await connectWs(h, "gcp", IP120);
  const freshLastSeenMs = ago(35_000);
  attach(gcpWs, "gcp", IP120, freshLastSeenMs);
  eq(await h.stub.syncAlarm(), freshLastSeenMs + 90_000);
  await h.stub.alarm();
  ok(!gcpWs.closed);
  eq(wsList(h, "gcp").length, 1);
  dq(await h.stub.getAgentConnection("gcp"), {
    connected: true,
    ip: IP120,
    connectedAtMs: freshLastSeenMs,
    lastSeenMs: freshLastSeenMs,
  });
  sysReply(gcpWs, h.stub, { host: "gcp", uptimeSec: 60 });
  const liveReport = await h.stub.requestLiveMetrics("gcp", 500);
  ok(liveReport.connected);
  ok(liveReport.metrics !== null);
  gcpWs._onSend = null;
  const staleLastSeenMs = ago(95_000);
  attach(gcpWs, "gcp", IP120, staleLastSeenMs);
  dq(await h.stub.getAgentConnection("gcp"), { connected: false, ip: null, connectedAtMs: null, lastSeenMs: null });
  const staleReport = await h.stub.requestLiveMetrics("gcp", 50);
  ok(!staleReport.connected);
  eq(staleReport.metrics, null);
  await h.stub.alarm();
  ok(gcpWs.closed);
  eq(gcpWs.closeCode, 1011);
  eq(gcpWs.closeReason, "heartbeat_timeout");
  eq(wsList(h, "gcp").length, 0);
});

test("WS disconnect returns health 503 and triggers failover", async (t) => {
  const { calls } = createFetchMock(t, { statusSequence: ["TERMINATED"], natIp: IP77 });
  const h = await createHarness();
  await connectWs(h, "sbc", "203.0.113.50");
  const healthyBody = await health(h, 200, {
    status: "healthy",
    active_host: "sbc",
    mode: { current: "normal", duration: STR, auto_failover: true, transition: ABSENT },
    hosts: { sbc: { status: "online", connected_for: STR }, gcp: { status: "offline" } },
    uptime: ABSENT,
    last_heartbeat_ago: ABSENT,
    last_seen_ago: ABSENT,
  });
  dq(rec(healthyBody["hosts"])["gcp"], { status: "offline" });
  const serverWs = wsList(h, "sbc")[0];
  ok(serverWs !== undefined);
  const lastPingBefore = ago(20_000);
  await h.stub.patchState({ lastPingMs: lastPingBefore });
  await h.stub.webSocketClose(serverWs, 1006, "network_drop", false);
  ok((await h.stub.getState()).sbcDisconnectedAtMs !== null);
  eq(alarm(h), lastPingBefore + 30_000);
  eq(await h.stub.syncAlarm(), lastPingBefore + 30_000);
  const downBody = await health(h, 503, {
    status: "down",
    active_host: null,
    mode: { current: "normal" },
    hosts: {
      sbc: {
        status: "disconnected",
        connected_for: ABSENT,
        failover_in: STR,
        failover_in_sec: ABSENT,
        last_seen_ago: STR,
      },
      gcp: { status: "offline" },
    },
    last_heartbeat_ago: ABSENT,
    last_seen_ago: ABSENT,
  });
  dq(rec(downBody["hosts"])["gcp"], { status: "offline" });
  await h.stub.patchState({ lastPingMs: ago(35_000) });
  await h.stub.alarm();
  await expectState(h, { mode: "FAILOVER", gceIp: IP77 });
  ok(hasCall(calls, "POST", GCE_START));
});

test("SBC reconnect sets recoveredSinceMs, alarm fails back", async (t) => {
  const { calls } = createFetchMock(t, { fixedStatus: "TERMINATED" });
  const h = await createHarness({
    overrides: { FAILOVER_AFTER_SEC: "30", FAILBACK_STABLE_SEC: "300" },
    seed: { mode: "FAILOVER", sbcIp: IP60, gceIp: IP88, lastPingMs: ago(600_000) },
  });
  await connectWs(h, "sbc", IP60);
  const recoveringState = await expectState(h, { mode: "FAILOVER" });
  ok(recoveringState.recoveredSinceMs !== null);
  await h.stub.patchState({ recoveredSinceMs: ago(310_000) });
  await h.stub.alarm();
  await expectState(h, { mode: "NORMAL", gceIp: null, prodSyncedIp: IP60 });
  ok(hasCall(calls, "POST", DNS_REC));
});

test("GET /torii-chan/status and Discord embeds report clean LiveStatusReport without legacy fields or (WS) labels", async (t) => {
  createFetchMock(t, {
    fixedStatus: "TERMINATED",
    dnsRecords: { [APP_HOST]: IP70, [SBC_HOST]: IP70, [GCP_HOST]: PARKED },
  });
  const h = await seeded({
    mode: "NORMAL",
    sbcIp: IP70,
    gcpSyncedIp: IP70,
    lastPingMs: ago(10_000),
    sbcDisconnectedAtMs: ago(5_000),
  });
  const { res: statusRes, body } = await getAdmin(h, STATUS);
  eq(statusRes.status, 200);
  fields(body, {
    status: "down",
    mode: "NORMAL",
    activeHost: null,
    hostUptimeSec: null,
    sbc: { status: "disconnected", metrics: null },
    dns: { prodSynced: true, sbcSynced: true, gcpSynced: true },
  });
  for (const key of [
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
  ])
    eq(key in body, false, `Unexpected legacy key: ${key}`);
  const statusEmbed = await emb.buildStatusEmbed(h.env);
  eq(embedField(statusEmbed, "Last Heartbeat"), undefined);
  eq(embedField(statusEmbed, "Uptime"), undefined);
  eq(embedText(statusEmbed, "Active"), "🟡 DOWN (SBC disconnected)");
  eq(embedText(statusEmbed, "Auto-Failover"), "🟢 Enabled");
  ok(embedField(statusEmbed, "Mode Duration") !== undefined);
  ok(embedText(statusEmbed, "SBC").includes("🟡 Disconnected (failover in"));
  eq(embedText(statusEmbed, "GCP"), "⚫ Stopped");
  const dnsText = embedText(statusEmbed, "DNS");
  ok(dnsText.startsWith("🟢 `app.example.test`"));
  ok(!dnsText.includes("Synced"));
  const sysEmbed = await emb.buildSysEmbed(h.env, "sbc");
  ok(embedText(sysEmbed, "Status").includes("🟡 Disconnected (failover in"));
  eq(embedField(sysEmbed, "Uptime"), undefined);
  await h.stub.patchState({ lastPingMs: ago(125_000) });
  const offlineEmbed = await emb.buildStatusEmbed(h.env);
  eq(offlineEmbed.color, emb.COLOR_RED);
  eq(embedText(offlineEmbed, "Active"), "🔴 DOWN (SBC offline)");
  ok(embedText(offlineEmbed, "SBC").includes("🔴 Offline (2m"));
  const serverWs = await connectWs(h, "sbc", IP70);
  sysReply(serverWs, h.stub, {
    host: "sbc",
    uptimeSec: 3600,
    load: [0.1, 0.2, 0.3],
    memTotalMb: 4096,
    memAvailMb: 2048,
  });
  const { body: onlineBody } = await getAdmin(h, STATUS);
  fields(onlineBody, { status: "healthy", activeHost: "sbc", hostUptimeSec: 3600 });
  const onlineStatusEmbed = await emb.buildStatusEmbed(h.env);
  eq(embedText(onlineStatusEmbed, "Active"), "🟢 SBC");
  const onlineSbcText = embedText(onlineStatusEmbed, "SBC");
  ok(onlineSbcText.startsWith("🟢 Online\n"));
  ok(!onlineSbcText.includes("(WS)"));
  eq((await emb.buildSysEmbed(h.env, "sbc")).footer, undefined);
});

test("buildStatusEmbed skips live metrics RPC", async (t) => {
  createFetchMock(t, {
    fixedStatus: "TERMINATED",
    dnsRecords: { [APP_HOST]: IP70, [SBC_HOST]: IP70, [GCP_HOST]: PARKED },
  });
  const h = await seeded({ mode: "NORMAL", sbcIp: IP70, lastPingMs: ago(1_000) });
  const ws = await connectWs(h, "sbc", IP70);
  let metricCalls = 0;
  h.stub.requestLiveMetrics = async () => {
    metricCalls++;
    throw new Error("unexpected live metrics RPC");
  };
  const embed = await emb.buildStatusEmbed(h.env);
  eq(metricCalls, 0);
  ok(!ws.sent.some((message) => message.includes("sys_req")));
  eq(embedText(embed, "Active"), "🟢 SBC");
});

test("status expects parked GCP_DNS_HOST at TEST-NET-1", async (t) => {
  const { control } = createFetchMock(t, {
    fixedStatus: "TERMINATED",
    dnsRecords: { [APP_HOST]: IP70, [SBC_HOST]: IP70 },
  });
  const h = await seeded({ mode: "NORMAL", sbcIp: IP70, gcpSyncedIp: IP70, lastPingMs: ago(1_000) });
  const statusRequest = () => getAdmin(h, STATUS);
  const gcpRecord = (body: Record<string, unknown>): Record<string, unknown> => {
    const dns = rec(body["dns"]);
    const records = dns["records"];
    ok(Array.isArray(records));
    const record = records.find(
      (entry): entry is Record<string, unknown> => isRecord(entry) && entry["name"] === GCP_HOST,
    );
    ok(record !== undefined);
    return record;
  };
  const { body: missingBody } = await statusRequest();
  ok(!rec(missingBody["dns"])["gcpSynced"]);
  fields(gcpRecord(missingBody), { ip: null, expectedIp: PARKED, synced: false });
  control.dnsRecords[GCP_HOST] = PARKED;
  const { body: parkedBody } = await statusRequest();
  ok(rec(parkedBody["dns"])["gcpSynced"]);
  fields(gcpRecord(parkedBody), { ip: PARKED, expectedIp: PARKED, synced: true });
  const parkedDnsField = embedField(await emb.buildStatusEmbed(h.env), "DNS");
  ok(parkedDnsField !== undefined && parkedDnsField.value.includes("🟢 `gcp.example.test` -> `192.0.2.1`"));
  control.dnsRecords[GCP_HOST] = IP99;
  const { body: staleBody } = await statusRequest();
  ok(!rec(staleBody["dns"])["gcpSynced"]);
  fields(gcpRecord(staleBody), { ip: IP99, expectedIp: PARKED, synced: false });
});

test("WS ping retries DDNS sync after transient Cloudflare failure", async (t) => {
  let failDns = true;
  createFetchMock(t, {
    dnsWrite: () =>
      failDns ? jsonRes(500, { success: false, errors: [{ message: "transient cf error" }] }) : undefined,
  });
  const h = await createHarness();
  const serverWs = await connectWs(h, "sbc", "203.0.113.80");
  await expectState(h, { sbcSyncedIp: null, prodSyncedIp: null });
  failDns = false;
  await h.stub.webSocketMessage(serverWs, "ping");
  await flush(h);
  await expectState(h, { sbcSyncedIp: "203.0.113.80", prodSyncedIp: "203.0.113.80" });
});

test("in-flight requestLiveMetrics resolves on socket close", async (t) => {
  createFetchMock(t);
  const h = await createHarness();
  const serverWs = await connectWs(h, "sbc", "203.0.113.90");
  const startedAt = Date.now();
  const pendingPromise = h.stub.requestLiveMetrics("sbc", 2_500);
  await h.stub.webSocketClose(serverWs, 1006, "abrupt_drop", false);
  const report = await pendingPromise;
  const elapsedMs = Date.now() - startedAt;
  ok(!report.connected);
  eq(report.metrics, null);
  eq(report.timedOut, undefined);
  ok(elapsedMs < 500, `Expected immediate resolution, took ${elapsedMs}ms`);
});

test("requestLiveMetrics refreshes lastSeenMs from sys_res", async (t) => {
  createFetchMock(t);
  const h = await createHarness();
  const serverWs = await connectWs(h, "sbc", "203.0.113.91");
  const oldLastSeenMs = ago(20_000);
  attach(serverWs, "sbc", "203.0.113.91", oldLastSeenMs);
  const beforeRpcMs = Date.now();
  sysReply(serverWs, h.stub, { host: "sbc", uptimeSec: 120 });
  const live = await h.stub.requestLiveMetrics("sbc", 500);
  ok(live.lastSeenMs !== null && live.lastSeenMs >= beforeRpcMs);
  ok(live.lastSeenMs > oldLastSeenMs);
});

test("autoFailover=false suppresses failoverInSec/failbackInSec and /health reports recovering fields (M-2 & M-3)", async (t) => {
  createFetchMock(t, { fixedStatus: "TERMINATED" });
  const h = await seeded(
    {
      mode: "NORMAL",
      autoFailover: false,
      sbcIp: "203.0.113.92",
      lastPingMs: ago(20_000),
      sbcDisconnectedAtMs: ago(10_000),
    },
    { FAILOVER_AFTER_SEC: "30", FAILBACK_STABLE_SEC: "300" },
  );
  await health(h, 503, {
    status: "down",
    active_host: null,
    hosts: { sbc: { status: "disconnected", connected_for: ABSENT, failover_in: ABSENT, failover_in_sec: ABSENT } },
  });
  const { body: statusPaused } = await getAdmin(h, STATUS);
  fields(statusPaused, { sbc: { failoverInSec: null }, nextAction: { kind: "none" } });
  await h.stub.patchState({
    mode: "FAILOVER",
    autoFailover: true,
    recoveredSinceMs: ago(60_000),
    sbcDisconnectedAtMs: null,
  });
  await connectWs(h, "sbc", "203.0.113.92");
  await connectWs(h, "gcp", "198.51.100.92");
  await health(h, 200, {
    status: "failover",
    active_host: "gcp",
    mode: { current: "failover" },
    hosts: {
      sbc: {
        status: "recovering",
        connected_for: ABSENT,
        stable_for: STR,
        failback_in: STR,
        stable_for_sec: ABSENT,
        failback_in_sec: ABSENT,
      },
      gcp: { status: "online", connected_for: STR },
    },
  });
  await h.stub.patchState({ autoFailover: false });
  await health(h, 200, { hosts: { sbc: { status: "recovering", stable_for: STR, failback_in: ABSENT } } });
});

test("performFailback closes GCP sockets once GCE TERMINATED", async (t) => {
  createFetchMock(t, { fixedStatus: "TERMINATED" });
  const h = await seeded({
    mode: "FAILOVER",
    sbcIp: "203.0.113.93",
    gceIp: "198.51.100.93",
    recoveredSinceMs: ago(400_000),
    lastPingMs: ago(1_000),
  });
  const gcpWs = await connectWs(h, "gcp", "198.51.100.93");
  ok(!gcpWs.closed);
  fields(await failback(h), { action: "failback", dryRun: false });
  ok(gcpWs.closed);
  eq(gcpWs.closeCode, 1000);
  eq(gcpWs.closeReason, "vm_stopped");
  eq(wsList(h, "gcp").length, 0);
});

test("health reports down and switching states", async (t) => {
  createFetchMock(t, { fixedStatus: "TERMINATED" });
  const h = await seeded(
    {
      mode: "FAILOVER",
      modeChangedAtMs: ago(3_600_000),
      lastPingMs: ago(3_600_000),
      gcpLastSeenMs: ago(45_000),
      autoFailover: false,
    },
    { FAILOVER_AFTER_SEC: "30" },
  );
  await health(h, 503, {
    status: "down",
    active_host: null,
    mode: { current: "failover", duration: STR, auto_failover: false },
    hosts: {
      sbc: { status: "offline", last_seen_ago: STR, connected_for: ABSENT },
      gcp: { status: "offline", last_seen_ago: STR },
    },
    uptime: ABSENT,
  });
  const outageEmbed = await emb.buildStatusEmbed(h.env);
  eq(outageEmbed.color, emb.COLOR_RED);
  eq(embedText(outageEmbed, "Active"), "🔴 DOWN (SBC & GCP offline)");
  await h.stub.patchState({
    mode: "NORMAL",
    transition: "failing_over",
    transitionStartedAtMs: ago(12_000),
    lastPingMs: ago(10_000),
    autoFailover: true,
  });
  const switchingBody = await health(h, 503, {
    status: "switching_to_gcp",
    active_host: null,
    mode: { current: "normal", transition: "failing_over", transition_duration: STR },
    hosts: { sbc: { status: "disconnected", connected_for: ABSENT, failover_in: ABSENT }, gcp: { status: "offline" } },
  });
  dq(rec(switchingBody["hosts"])["gcp"], { status: "offline" });
  await h.stub.patchState({
    mode: "FAILOVER",
    transition: "failing_back",
    transitionStartedAtMs: ago(8_000),
    autoFailover: true,
    recoveredSinceMs: ago(120_000),
    sbcDisconnectedAtMs: null,
  });
  await connectWs(h, "sbc", "203.0.113.94");
  await health(h, 503, {
    status: "switching_to_sbc",
    active_host: null,
    mode: { current: "failover", transition: "failing_back", transition_duration: STR, auto_failover: true },
    hosts: {
      sbc: { status: "recovering", connected_for: ABSENT, stable_for: STR, failback_in: ABSENT },
      gcp: { status: "offline", last_seen_ago: STR },
    },
  });
  const switchingBackEmbed = await emb.buildStatusEmbed(h.env);
  eq(switchingBackEmbed.color, emb.COLOR_AMBER);
  eq(embedText(switchingBackEmbed, "Active"), "🟡 GCP -> SBC");
  ok(embedText(switchingBackEmbed, "SBC").includes("🟡 Recovering ("));
  await h.stub.patchState({ mode: "FAILOVER", transition: null, recoveredSinceMs: null, gcpLastSeenMs: null });
  const manualDownBody = await health(h, 503, {
    status: "down",
    active_host: null,
    hosts: { sbc: { status: "online", connected_for: STR }, gcp: { status: "offline" } },
  });
  dq(rec(manualDownBody["hosts"])["gcp"], { status: "offline" });
  const manualDownEmbed = await emb.buildStatusEmbed(h.env);
  eq(manualDownEmbed.color, emb.COLOR_RED);
  eq(embedText(manualDownEmbed, "Active"), "🔴 DOWN (GCP offline)");
});

test("GCP connect/ping/sys_res persist gcpLastSeenMs", async (t) => {
  createFetchMock(t);
  const h = await createHarness();
  eq((await h.stub.getState()).gcpLastSeenMs, null);
  const res = await h.dispatch(wsRequest("gcp", { token: "metrics-token", ip: "198.51.100.95" }));
  eq(res.status, 101);
  const afterConnect = (await h.stub.getState()).gcpLastSeenMs;
  ok(afterConnect !== null);
  const gcpWs = wsList(h, "gcp")[0];
  ok(gcpWs !== undefined);
  await sleep(15);
  await h.stub.webSocketMessage(gcpWs, "ping");
  const afterPing = (await h.stub.getState()).gcpLastSeenMs;
  ok(afterPing !== null && afterPing >= afterConnect);
  await sleep(15);
  sysReply(gcpWs, h.stub, { host: "gcp", uptimeSec: 60 });
  ok((await h.stub.requestLiveMetrics("gcp", 500)).metrics !== null);
  const afterSysRes = (await h.stub.getState()).gcpLastSeenMs;
  ok(afterSysRes !== null && afterSysRes >= afterPing);
});

test("GCP connect/ping sync GCP_DNS_HOST on IP change", async (t) => {
  const { calls } = createFetchMock(t);
  const h = await seeded({ mode: "FAILOVER" });
  await connectWs(h, "gcp", "198.51.100.101");
  eq((await h.stub.getState()).gcpSyncedIp, "198.51.100.101");
  ok(hasDns(calls, GCP_HOST, "198.51.100.101"));
  const gcpWritesAfterConnect = dnsFor(calls, GCP_HOST).length;
  const gcpWs = wsList(h, "gcp")[0];
  ok(gcpWs !== undefined);
  await h.stub.webSocketMessage(gcpWs, "ping");
  await flush(h);
  eq(dnsFor(calls, GCP_HOST).length, gcpWritesAfterConnect);
  await connectWs(h, "gcp", "198.51.100.102");
  eq((await h.stub.getState()).gcpSyncedIp, "198.51.100.102");
  ok(hasDns(calls, GCP_HOST, "198.51.100.102"));
});

test("GCP connect/ping skips GCP_DNS_HOST unless failover", async (t) => {
  const { calls } = createFetchMock(t);
  const h = await seeded({ mode: "NORMAL", transition: null });
  await connectWs(h, "gcp", IP110);
  await expectState(h, { gcpSyncedIp: null });
  ok(!hasDns(calls, GCP_HOST, IP110));
  const gcpWs = wsList(h, "gcp")[0];
  ok(gcpWs !== undefined);
  await h.stub.webSocketMessage(gcpWs, "ping");
  await flush(h);
  await expectState(h, { gcpSyncedIp: null });
  ok(!hasDns(calls, GCP_HOST, IP110));
  await h.stub.patchState({ mode: "NORMAL", transition: "failing_over", transitionStartedAtMs: Date.now() });
  await h.stub.webSocketMessage(gcpWs, "ping");
  await flush(h);
  await expectState(h, { gcpSyncedIp: IP110 });
  ok(hasDns(calls, GCP_HOST, IP110));
});

test("GCP ping retries DDNS sync after Cloudflare failure", async (t) => {
  let failDns = true;
  createFetchMock(t, {
    dnsWrite: () =>
      failDns ? jsonRes(500, { success: false, errors: [{ message: "transient cf error" }] }) : undefined,
  });
  const h = await seeded({ mode: "FAILOVER" });
  await connectWs(h, "gcp", "198.51.100.80");
  eq((await h.stub.getState()).gcpSyncedIp, null);
  failDns = false;
  const gcpWs = wsList(h, "gcp")[0];
  ok(gcpWs !== undefined);
  await h.stub.webSocketMessage(gcpWs, "ping");
  await flush(h);
  eq((await h.stub.getState()).gcpSyncedIp, "198.51.100.80");
});

for (const c of [
  {
    name: "syncGcpDdns parks resurrected DNS on in-flight mode change",
    seed: { mode: "NORMAL", transition: "failing_over", transitionStartedAtMs: ago(1_000) },
    connectingIp: "198.51.100.130",
    transitionPatch: { mode: "NORMAL", transition: null },
    error: "mode_changed",
    parkingFails: false,
    dnsError: false,
    assertUpdate: true,
    assertNoDelete: true,
  },
  {
    name: "syncGcpDdns records dns_error on parking failure",
    seed: { mode: "NORMAL", transition: "failing_over", transitionStartedAtMs: ago(1_000) },
    connectingIp: "198.51.100.131",
    transitionPatch: { mode: "NORMAL", transition: null },
    error: "mode_changed",
    parkingFails: true,
    dnsError: true,
    assertUpdate: false,
    assertNoDelete: false,
  },
  {
    name: "syncGcpDdns rejects sync once transition becomes failing_back",
    seed: { mode: "FAILOVER", transition: null },
    connectingIp: "198.51.100.140",
    transitionPatch: { mode: "FAILOVER", transition: "failing_back" },
    error: "failing_back",
    parkingFails: false,
    dnsError: false,
    assertUpdate: false,
    assertNoDelete: false,
  },
] as const)
  test(c.name, async (t) => {
    const writeStarted = deferred();
    const writeGate = deferred();
    const { calls } = createFetchMock(t, {
      dnsRecords: { [GCP_HOST]: "203.0.113.1" },
      dnsWrite: async ({ content }) => {
        if (c.parkingFails && content === PARKED)
          return jsonRes(500, { success: false, errors: [{ message: "park failed" }] });
        writeStarted.resolve();
        await writeGate.promise;
      },
    });
    const h = await seeded(c.seed);
    const syncPromise = syncGcp(h, c.connectingIp);
    await writeStarted.promise;
    await h.stub.patchState(c.transitionPatch);
    writeGate.resolve();
    const result = await syncPromise;
    ok(!result.ok);
    eq(result.error, c.error);
    const state = await expectState(h, { gcpSyncedIp: null });
    if (c.dnsError) ok(state.events.some((event) => event.type === "dns_error"));
    if (c.assertUpdate) ok(hasDns(calls, GCP_HOST, c.connectingIp));
    if (c.assertNoDelete) ok(!hasCall(calls, "DELETE", ""));
    expectParked(calls);
  });

test("GCP DNS sync falls back to torii-chan-gcp.t3u.uk when unset", async (t) => {
  const { calls } = createFetchMock(t);
  const h = await createHarness({ overrides: { GCP_DNS_HOST: undefined }, seed: { mode: "FAILOVER" } });
  await connectWs(h, "gcp", "198.51.100.103");
  eq((await h.stub.getState()).gcpSyncedIp, "198.51.100.103");
  ok(hasDns(calls, "torii-chan-gcp.t3u.uk", "198.51.100.103"));
});

test("fresh state emits mode.duration=null and legacy DO storage defaults new timestamp fields to null", async () => {
  const h = await createHarness();
  await health(h, 503, {
    status: "down",
    active_host: null,
    mode: { current: "normal", duration: null, transition: ABSENT, transition_duration: ABSENT },
  });
  h.harness.putRawState({ mode: "FAILOVER", autoFailover: true });
  await expectState(h, { mode: "FAILOVER", modeChangedAtMs: null, gcpLastSeenMs: null, transitionStartedAtMs: null });
});

for (const scenario of [
  {
    name: "performFailback aborts to NORMAL when SBC drops",
    patch: { recoveredSinceMs: null, lastPingMs: ago(120_000) },
    assertAbortEvent: true,
  },
  {
    name: "performFailback aborts on SBC flap within stable window",
    patch: { recoveredSinceMs: ago(1_000), lastPingMs: ago(1_000) },
    assertAbortEvent: false,
  },
]) {
  test(scenario.name, async (t) => {
    const { calls } = createFetchMock(t, { fixedStatus: "TERMINATED" });
    const h = await seeded({
      mode: "FAILOVER",
      sbcIp: IP10,
      gceIp: IP20,
      gcpSyncedIp: IP20,
      recoveredSinceMs: ago(400_000),
      lastPingMs: ago(1_000),
    });
    const snapshot = await h.stub.getState();
    await h.stub.patchState(scenario.patch);
    const outcome = await failback(h, snapshot, { dryRun: false, failoverAfterMs: 30_000, failbackStableMs: 300_000 });
    ok(outcome.action === "noop");
    eq(outcome.reason, "sbc_dropped_during_failback");
    if (scenario.assertAbortEvent) eq(outcome.mode, "NORMAL");
    const state = await expectState(h, {
      mode: "NORMAL",
      transition: null,
      transitionLockUntilMs: null,
      gceIp: null,
      gcpSyncedIp: null,
      recoveredSinceMs: null,
    });
    if (scenario.assertAbortEvent) {
      ok(state.events.some((event) => event.type === "abort_failback"));
      ok(!hasCall(calls, "POST", GCE_START));
      ok(!hasDns(calls, APP_HOST, IP10));
      expectParked(calls);
      ok(!hasCall(calls, "DELETE", ""));
    } else {
      ok(!hasDns(calls, APP_HOST, IP10));
    }
  });
}

test("failback_pending cancels on SBC flap during stable window", async (t) => {
  const { control, calls } = createFetchMock(t);
  control.fixedStatus = "RUNNING";
  const h = await seeded({
    mode: "FAILOVER",
    sbcIp: IP10,
    gceIp: IP20,
    gcpSyncedIp: IP20,
    recoveredSinceMs: ago(400_000),
    lastPingMs: ago(1_000),
  });
  const pending = await drivePending(t, () =>
    failback(h, undefined, { dryRun: false, failoverAfterMs: 30_000, failbackStableMs: 300_000 }),
  );
  fields(pending, { action: "failback_pending", dryRun: false });
  await expectState(h, { mode: "FAILOVER", transition: "failing_back" });
  await h.stub.patchState({ lastPingMs: ago(1_000), recoveredSinceMs: ago(1_000) });
  const recovered = await evaluate(h);
  eq(recovered.action, "noop");
  eq(recovered.mode, "NORMAL");
  await expectState(h, {
    mode: "NORMAL",
    transition: null,
    transitionLockUntilMs: null,
    gceIp: null,
    gcpSyncedIp: null,
    recoveredSinceMs: null,
  });
  expectParked(calls);
});

test("evaluateFailover dryRun leaves failing_back untouched", async (t) => {
  const { calls } = createFetchMock(t, { fixedStatus: "TERMINATED" });
  const h = await seeded({
    mode: "FAILOVER",
    sbcIp: IP10,
    gceIp: IP20,
    gcpSyncedIp: IP20,
    transition: "failing_back",
    transitionStartedAtMs: ago(1_000),
    transitionLockUntilMs: null,
    recoveredSinceMs: ago(400_000),
    lastPingMs: ago(120_000),
  });
  const before = await h.stub.getState();
  const outcome = await evaluate(h, true);
  fields(outcome, { action: "noop", dryRun: true, mode: "FAILOVER" });
  dq(await h.stub.getState(), before);
  eq(calls.length, 0);
});

test("performFailover keeps GCP_DNS_HOST synced when syncAlarm fails", async (t) => {
  const { calls } = createFetchMock(t, { fixedStatus: "RUNNING", natIp: IP77 });
  const h = await seeded({ mode: "NORMAL", sbcIp: IP10, lastPingMs: ago(200_000) });
  h.stub.syncAlarm = async () => {
    throw new Error("alarm scheduling failed");
  };
  await assert.rejects(failover(h));
  await expectState(h, { mode: "FAILOVER", gceIp: IP77, gcpSyncedIp: IP77 });
  ok(!hasDns(calls, GCP_HOST, PARKED));
  ok(hasDns(calls, GCP_HOST, IP77));
});

test("evaluateFailover cancels failing_back, re-acquires new GCE IP", async (t) => {
  const { calls, control } = createFetchMock(t, { fixedStatus: "TERMINATED" });
  const h = await seeded({
    mode: "FAILOVER",
    sbcIp: IP10,
    gceIp: IP20,
    gcpSyncedIp: IP20,
    transition: "failing_back",
    transitionStartedAtMs: ago(1_000),
    transitionLockUntilMs: null,
    recoveredSinceMs: ago(400_000),
    lastPingMs: ago(120_000),
  });
  const cancelled = await evaluate(h);
  eq(cancelled.action, "noop");
  eq(cancelled.reason, "sbc_still_down");
  eq(cancelled.mode, "NORMAL");
  const reset = await expectState(h, {
    mode: "NORMAL",
    transition: null,
    transitionLockUntilMs: null,
    gceIp: null,
    gcpSyncedIp: null,
    recoveredSinceMs: null,
  });
  ok(reset.events.some((event) => event.type === "abort_failback"));
  control.natIp = IP99;
  control.startStatuses = [500];
  control.statusSequence = ["TERMINATED", "RUNNING"];
  await assert.rejects(evaluate(h));
  await expectState(h, { mode: "NORMAL", transition: null, transitionLockUntilMs: null });
  control.startStatuses = [];
  control.statusSequence = ["TERMINATED", "RUNNING"];
  fields(await evaluate(h), { action: "failover", dryRun: false, gceIp: IP99 });
  await expectState(h, { mode: "FAILOVER", gceIp: IP99, gcpSyncedIp: IP99 });
  ok(hasDns(calls, APP_HOST, IP99));
  ok(hasDns(calls, GCP_HOST, IP99));
});

for (const scenario of [
  {
    name: "performFailover rolls back partial PROD_DOMAINS updates to SBC IP",
    mode: "NORMAL" as const,
    status: "RUNNING",
    seed: { mode: "NORMAL", sbcIp: IP10, lastPingMs: ago(200_000) },
    run: (h: Harness) => failover(h),
    expectedWrites: [
      { name: "app1.example.test", content: IP5 },
      { name: "app1.example.test", content: IP10 },
    ],
  },
  {
    name: "performFailback rolls back partial PROD_DOMAINS updates to GCE IP",
    mode: "FAILOVER" as const,
    status: "TERMINATED",
    seed: {
      mode: "FAILOVER",
      sbcIp: IP10,
      gceIp: IP20,
      recoveredSinceMs: ago(400_000),
      lastPingMs: ago(1_000),
    },
    run: (h: Harness) => failback(h, undefined, { dryRun: false, failoverAfterMs: 30_000 }),
    expectedWrites: [
      { name: "app1.example.test", content: IP10 },
      { name: "app1.example.test", content: IP20 },
    ],
  },
]) {
  test(scenario.name, async (t) => {
    const { successfulDnsWrites } = createFetchMock(t, {
      dnsGetDefault: "203.0.113.1",
      fixedStatus: scenario.status,
      dnsWrite: ({ name }) =>
        name === "app2.example.test"
          ? jsonRes(500, { success: false, errors: [{ message: "dns write failed" }] })
          : undefined,
    });
    const h = await seeded(scenario.seed, { PROD_DOMAINS: "app1.example.test,app2.example.test" });
    await assert.rejects(scenario.run(h));
    dq(successfulDnsWrites, scenario.expectedWrites);
    await expectState(h, { mode: scenario.mode, transition: null, transitionLockUntilMs: null });
  });
}

test("mode preserves lock when only autoFailover or gceIp changes", async () => {
  const h = await seeded({
    mode: "NORMAL",
    transition: "failing_over",
    transitionStartedAtMs: ago(1_000),
    transitionLockUntilMs: Date.now() + 45_000,
  });
  const autoRes = await postAdmin(h, MODE, { autoFailover: false });
  eq(autoRes.res.status, 200);
  const afterAuto = await expectState(h, { transition: "failing_over" });
  ok(afterAuto.transitionLockUntilMs !== null);
  ok(afterAuto.transitionLockUntilMs > Date.now());
  await h.stub.patchState({
    mode: "FAILOVER",
    transition: "failing_back",
    transitionStartedAtMs: ago(1_000),
    transitionLockUntilMs: Date.now() + 45_000,
  });
  const lockBefore = (await h.stub.getState()).transitionLockUntilMs;
  const gceRes = await postAdmin(h, MODE, { gceIp: IP9 });
  eq(gceRes.res.status, 200);
  await expectState(h, { gceIp: IP9, transition: "failing_back", transitionLockUntilMs: lockBefore });
});

test("mode clears transition and lock when mode is explicit", async () => {
  const h = await seeded({
    mode: "NORMAL",
    transition: "failing_over",
    transitionStartedAtMs: ago(1_000),
    transitionLockUntilMs: Date.now() + 45_000,
  });
  const res = await postAdmin(h, MODE, { mode: "NORMAL" });
  eq(res.res.status, 200);
  await expectState(h, { mode: "NORMAL", transition: null, transitionLockUntilMs: null });
});

test("closing replaced WS does not abort new socket metrics", async (t) => {
  createFetchMock(t);
  const h = await createHarness();
  const oldWs = await connectWs(h, "sbc", "203.0.113.101");
  const newWs = await connectWs(h, "sbc", "203.0.113.102");
  assert.notEqual(newWs, oldWs);
  sysReply(newWs, h.stub, { host: "sbc-new", uptimeSec: 10 }, 20);
  const pending = h.stub.requestLiveMetrics("sbc", 500);
  await h.stub.webSocketClose(oldWs, 1000, "replaced", true);
  const report = await pending;
  ok(report.connected);
  eq(report.metrics?.host, "sbc-new");
});
