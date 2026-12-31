export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface WorkerEnv extends Omit<Env, "GCP_DNS_HOST"> {
  GCP_DNS_HOST?: string;
  GCP_PROJECT_ID: string;
  GCP_SA_KEY: string;
  CF_API_TOKEN: string;
  HEARTBEAT_TOKEN: string;
  METRICS_TOKEN?: string;
  ADMIN_TOKEN: string;
  DISCORD_PUBLIC_KEY?: string;
  DISCORD_BOT_TOKEN?: string;
  DISCORD_NOTIFY_CHANNEL_ID?: string;
  DISCORD_ALLOWED_USER_IDS?: string;
  AGENT_URL?: string;
  AGENT_TOKEN?: string;
}

export type FailoverMode = "NORMAL" | "FAILOVER";
export type TransitionKind = "failing_over" | "failing_back";
export type TransitionState = TransitionKind | null;
export type AgentRole = "sbc" | "gcp";
export type ActiveHost = "sbc" | "gcp" | null;
export type SbcLivenessStatus = "online" | "disconnected" | "offline" | "recovering" | "unknown";
export type GcpLivenessStatus = "online" | "offline";
export type ServiceHealthStatus =
  | "healthy"
  | "failover"
  | "switching_to_gcp"
  | "switching_to_sbc"
  | "down";

interface ServiceHealthCommon {
  mode: FailoverMode;
  gcpStatus: GcpLivenessStatus;
  modeDurationSec: number | null;
  transitionDurationSec: number | null;
  sbcConnectedForSec: number | null;
  gcpConnectedForSec: number | null;
  autoFailover: boolean;
  failoverInSec: number | null;
  lastSeenAgoSec: number | null;
  gcpLastSeenAgoSec: number | null;
}

type SbcHealthFields =
  | {
      sbcStatus: "online";
      recoverStableSec: null;
      failbackInSec: null;
    }
  | {
      sbcStatus: "disconnected" | "offline" | "unknown";
      recoverStableSec: null;
      failbackInSec: null;
    }
  | {
      sbcStatus: "recovering";
      recoverStableSec: number;
      failbackInSec: number | null;
    };

type ServiceHealthBase = ServiceHealthCommon & SbcHealthFields;

export type ServiceHealthState =
  | (ServiceHealthCommon & {
      status: "healthy";
      httpStatus: 200;
      mode: "NORMAL";
      transition: null;
      activeHost: "sbc";
      sbcStatus: "online";
      failoverInSec: null;
      recoverStableSec: null;
      failbackInSec: null;
      lastSeenAgoSec: null;
    })
  | (ServiceHealthBase & {
      status: "failover";
      httpStatus: 200;
      mode: "FAILOVER";
      transition: null;
      activeHost: "gcp";
      gcpStatus: "online";
      failoverInSec: null;
    })
  | (ServiceHealthBase & {
      status: "switching_to_gcp";
      httpStatus: 503;
      transition: "failing_over";
      activeHost: null;
    })
  | (ServiceHealthBase & {
      status: "switching_to_sbc";
      httpStatus: 503;
      transition: "failing_back";
      activeHost: null;
      failoverInSec: null;
    })
  | (ServiceHealthCommon & {
      status: "down";
      httpStatus: 503;
      mode: "NORMAL";
      transition: null;
      activeHost: null;
      sbcStatus: Exclude<SbcLivenessStatus, "online" | "recovering">;
      recoverStableSec: null;
      failbackInSec: null;
    })
  | (ServiceHealthBase & {
      status: "down";
      httpStatus: 503;
      mode: "FAILOVER";
      transition: null;
      activeHost: null;
      gcpStatus: "offline";
      failoverInSec: null;
    });

export type SbcHostHealth =
  | { status: "online"; connected_for?: string }
  | { status: "disconnected"; last_seen_ago?: string; failover_in?: string }
  | { status: "offline"; last_seen_ago?: string }
  | { status: "recovering"; stable_for: string; failback_in?: string }
  | { status: "unknown" };

export type GcpHostHealth =
  | { status: "online"; connected_for?: string }
  | { status: "offline"; last_seen_ago?: string };

export type HealthModeCurrent = "normal" | "failover";

export interface HealthModeInfo {
  current: HealthModeCurrent;
  duration: string | null;
  auto_failover: boolean;
  transition?: TransitionKind;
  transition_duration?: string;
}

export type HealthResponseBody =
  | {
      status: "healthy";
      active_host: "sbc";
      mode: HealthModeInfo & { current: "normal"; transition?: undefined; transition_duration?: undefined };
      hosts: {
        sbc: { status: "online"; connected_for?: string };
        gcp: GcpHostHealth;
      };
    }
  | {
      status: "failover";
      active_host: "gcp";
      mode: HealthModeInfo & { current: "failover"; transition?: undefined; transition_duration?: undefined };
      hosts: {
        sbc: SbcHostHealth;
        gcp: { status: "online"; connected_for?: string };
      };
    }
  | {
      status: "switching_to_gcp";
      active_host: null;
      mode: HealthModeInfo & { transition: "failing_over" };
      hosts: {
        sbc: SbcHostHealth;
        gcp: GcpHostHealth;
      };
    }
  | {
      status: "switching_to_sbc";
      active_host: null;
      mode: HealthModeInfo & { transition: "failing_back" };
      hosts: {
        sbc: SbcHostHealth;
        gcp: GcpHostHealth;
      };
    }
  | {
      status: "down";
      active_host: null;
      mode: HealthModeInfo & { current: "normal"; transition?: undefined; transition_duration?: undefined };
      hosts: {
        sbc: Exclude<SbcHostHealth, { status: "online" }>;
        gcp: GcpHostHealth;
      };
    }
  | {
      status: "down";
      active_host: null;
      mode: HealthModeInfo & { current: "failover"; transition?: undefined; transition_duration?: undefined };
      hosts: {
        sbc: SbcHostHealth;
        gcp: { status: "offline"; last_seen_ago?: string };
      };
    };

export interface AgentSocketAttachment {
  role: AgentRole;
  ip: string | null;
  connectedAtMs: number;
  lastSeenMs: number;
}

export interface SysReqMessage {
  type: "sys_req";
  id: string;
}

export interface SysResMessage {
  type: "sys_res";
  id: string;
  metrics: unknown;
}

export interface AgentConnectionInfo {
  connected: boolean;
  ip: string | null;
  connectedAtMs: number | null;
  lastSeenMs: number | null;
}

export interface LiveAgentReport extends AgentConnectionInfo {
  metrics: HostMetrics | null;
  timedOut?: boolean;
}

export type NextAction =
  | { kind: "none" }
  | { kind: "failover"; inSec: number; atIso: string }
  | { kind: "failback"; inSec: number; atIso: string }
  | { kind: "auto_resume"; inSec: number; atIso: string }
  | { kind: "transition"; transition: TransitionKind };

export interface LiveDnsRecord {
  name: string;
  ip: string | null;
  expectedIp: string | null;
  synced: boolean;
}

export interface LiveDnsStatus {
  records: LiveDnsRecord[];
  prodSynced: boolean;
  sbcSynced: boolean;
  gcpSynced: boolean;
  error: string | null;
}

export interface LiveSbcStatus {
  status: SbcLivenessStatus;
  connected: boolean;
  ip: string | null;
  connectedAtIso: string | null;
  lastSeenIso: string | null;
  lastPingIso: string | null;
  disconnectedAtIso: string | null;
  ageSec: number | null;
  failoverInSec: number | null;
  recoverStableSec: number | null;
  failbackInSec: number | null;
  metrics: HostMetrics | null;
  metricsTimedOut: boolean;
}

export interface LiveGcpStatus {
  gceStatus: string;
  gceIp: string | null;
  connected: boolean;
  ip: string | null;
  connectedAtIso: string | null;
  lastSeenIso: string | null;
  metrics: HostMetrics | null;
  metricsTimedOut: boolean;
  error: string | null;
}

export interface LiveStatusReport {
  nowIso: string;
  status: ServiceHealthStatus;
  mode: FailoverMode;
  activeHost: ActiveHost;
  modeDurationSec: number | null;
  hostUptimeSec: number | null;
  transition: TransitionState;
  autoFailover: boolean;
  autoResumeAtIso: string | null;
  nextAction: NextAction;
  thresholds: FailoverConfig;
  sbc: LiveSbcStatus;
  gcp: LiveGcpStatus;
  dns: LiveDnsStatus;
  events: EventEntry[];
}

export interface HostMetrics {
  host: string | null;
  uptimeSec: number | null;
  load: number[] | string | null;
  memTotalMb: number | null;
  memAvailMb: number | null;
  diskUsedPct: number | null;
  cpuTempC: number | null;
  services: Record<string, string | boolean> | null;
  reportedAtIso: string;
}

export interface EventEntry {
  ts: number;
  type: string;
  detail: string;
}

export interface FailoverSnapshot {
  mode: FailoverMode;
  modeChangedAtMs: number | null;
  transition: TransitionState;
  transitionStartedAtMs: number | null;
  transitionLockUntilMs: number | null;
  autoFailover: boolean;
  autoResumeAtMs: number | null;
  lastPingMs: number | null;
  gcpLastSeenMs: number | null;
  sbcDisconnectedAtMs: number | null;
  recoveredSinceMs: number | null;
  sbcIp: string | null;
  sbcSyncedIp: string | null;
  gcpSyncedIp: string | null;
  prodSyncedIp: string | null;
  gceIp: string | null;
  lastDnsErrorNotifyMs: number | null;
  lastAction: string | null;
  lastActionAt: string | null;
  events: EventEntry[];
}

export type FailoverPatch = Partial<FailoverSnapshot>;

export interface TransitionGuardResult {
  ok: boolean;
  state: FailoverSnapshot;
}

export interface FailoverStateMachine {
  fetch(request: Request): Promise<Response>;
  getState(): Promise<FailoverSnapshot>;
  patchState(patch: FailoverPatch): Promise<FailoverSnapshot>;
  tryStartTransition(
    expectedMode: FailoverMode,
    transition: TransitionKind,
    lockTtlMs?: number,
  ): Promise<TransitionGuardResult>;
  appendEvent(type: string, detail: string): Promise<EventEntry[]>;
  getAgentConnection(role: AgentRole): Promise<AgentConnectionInfo>;
  requestLiveMetrics(role: AgentRole, timeoutMs?: number): Promise<LiveAgentReport>;
  closeSockets(role: AgentRole, reason?: string): Promise<void>;
  syncAlarm(): Promise<number | null>;
  claimDiscordInteraction(id: string, ttlMs?: number): Promise<boolean>;
}

export interface FailoverConfig {
  failoverAfterSec: number;
  failbackStableSec: number;
}

export type FailoverOutcome =
  | { action: "failover"; dryRun: true; pingAgeSec: number }
  | { action: "failover"; dryRun: false; gceIp: string }
  | { action: "failback"; dryRun: true; sbcIp: string; stableSec: number }
  | { action: "failback"; dryRun: false; sbcIp: string }
  | { action: "abort_failover"; dryRun: boolean; pingAgeSec?: number }
  | { action: "failover_pending"; dryRun: false; gceStatus: string }
  | { action: "failback_pending"; dryRun: false; gceStatus: string }
  | {
      action: "noop";
      dryRun: boolean;
      mode?: FailoverMode;
      reason?: string;
      autoFailover?: boolean;
      pingAgeSec?: number;
    };

export interface DiscordEmbedField {
  name: string;
  value: string;
  inline: boolean;
}

export interface DiscordEmbed {
  title: string;
  description?: string;
  color: number;
  fields?: DiscordEmbedField[];
  timestamp?: string;
  footer?: { text: string };
}

export interface DiscordNotification {
  title: string;
  description: string | null;
  color?: number;
  fields?: DiscordEmbedField[];
}

export interface DiscordInteractionOption {
  name: string;
  value?: unknown;
  options?: DiscordInteractionOption[];
}

export interface DiscordInteractionData {
  name?: string;
  custom_id?: string;
  options?: DiscordInteractionOption[];
}

export interface DiscordInteraction {
  id: string;
  type: number;
  application_id: string;
  token: string;
  data?: DiscordInteractionData;
  member?: { user?: { id?: string } };
  user?: { id?: string };
}

export interface DiscordCommandChoice {
  name: string;
  value: string;
}

export interface DiscordCommandOption {
  type: number;
  name: string;
  description: string;
  required?: boolean;
  choices?: DiscordCommandChoice[];
  options?: DiscordCommandOption[];
}

export interface DiscordCommandDefinition {
  name: string;
  description: string;
  options: DiscordCommandOption[];
}

export interface DiscordWebhookEditPayload {
  content?: string;
  embeds?: DiscordEmbed[];
  components?: unknown[];
}

export type ConfirmAction = "auto_on" | "auto_off" | "failover";

export interface GcpServiceAccountKey {
  client_email: string;
  private_key: string;
}

export interface GceInstance {
  status: string;
  externalIp: string | null;
}

export function isGcpServiceAccountKey(value: unknown): value is GcpServiceAccountKey {
  return (
    isRecord(value) &&
    typeof value["client_email"] === "string" &&
    typeof value["private_key"] === "string"
  );
}
