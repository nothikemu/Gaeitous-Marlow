// Shared types and the provider interfaces. Core logic depends only on these shapes;
// provider-specific payloads stay inside src/providers.

export type Channel = "terminal" | "voice" | "sms" | "call" | "app" | "schedule" | "job" | "system";
export type Direction = "inbound" | "outbound" | "internal";
export type ProviderMode = "live" | "simulated" | "off";

export interface ProviderStatus {
  mode: ProviderMode;
  ready: boolean;
  detail: string;
}

export interface NormalizedEvent {
  id: string;
  correlationId: string;
  userId: string;
  conversationId: string | null;
  channel: Channel;
  direction: Direction;
  type: string;
  provider: string | null;
  providerEventId: string | null;
  text: string;
  payload: Record<string, unknown>;
  simulated: boolean;
  createdAt: string;
}

export type MessageRole = "user" | "assistant" | "system";

export interface Message {
  id: number;
  conversationId: string;
  role: MessageRole;
  channel: Channel;
  text: string;
  correlationId: string;
  simulated: boolean;
  createdAt: string;
}

export interface Conversation {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export type ActionClass = "read" | "draft" | "reversible_write" | "consequential_write";

export type ApprovalStatus = "pending" | "approved" | "executed" | "failed" | "rejected" | "expired";

export interface Approval {
  id: string;
  code: string;
  userId: string;
  conversationId: string | null;
  jobId: string | null;
  tool: string;
  actionClass: ActionClass;
  args: Record<string, unknown>;
  argsHash: string;
  target: string;
  preview: string;
  status: ApprovalStatus;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  decidedVia: string | null;
  result: string | null;
}

export type JobStatus =
  | "queued"
  | "starting"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "cancelled";

export interface Job {
  id: string;
  conversationId: string | null;
  channel: Channel;
  objective: string;
  context: string;
  inputFiles: string[];
  workspace: string;
  allowedTools: string[];
  fileScope: string;
  networkPolicy: string;
  approvalRules: "workspace_writes" | "ask_before_write";
  deliverable: string;
  timeoutMinutes: number;
  notify: boolean;
  status: JobStatus;
  progress: string;
  summary: string;
  artifacts: string[];
  remaining: string;
  error: string;
  attempts: number;
  simulated: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface JobTransition {
  jobId: string;
  status: JobStatus | "progress";
  note: string;
  createdAt: string;
}

export type OutboundStatus =
  | "sending"
  | "simulated"
  | "sent"
  | "delivered"
  | "failed"
  | "blocked"
  | "unknown";

export type Urgency = "low" | "normal" | "high" | "urgent";

export interface Outbound {
  id: string;
  kind: "sms" | "call";
  recipient: string;
  body: string;
  purpose: "reply" | "proactive" | "job_update" | "approved_action";
  topic: string;
  why: string;
  urgency: Urgency;
  status: OutboundStatus;
  providerId: string | null;
  error: string;
  dedupeKey: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ScheduleKind = "daily_brief" | "reminder" | "app_check";

export interface Schedule {
  id: string;
  kind: ScheduleKind;
  spec: string;
  params: Record<string, unknown>;
  topic: string;
  channel: "terminal" | "sms" | "call";
  enabled: boolean;
  nextRun: string | null;
  lastRun: string | null;
  createdAt: string;
}

// ---- Provider interfaces ----

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required: string[]; additionalProperties: false };
}

export interface ToolOutcome {
  content: string;
  isError?: boolean;
}

export interface LLMRequest {
  system: string;
  history: { role: "user" | "assistant"; text: string }[];
  userText: string;
  tools: ToolSpec[];
  runTool: (name: string, input: unknown) => Promise<ToolOutcome>;
  onText: (delta: string) => void;
  signal: AbortSignal;
}

export interface LLMResponse {
  text: string;
  toolSteps: number;
  stopReason: string;
}

export interface LLMProvider {
  readonly name: string;
  status(): ProviderStatus;
  respond(request: LLMRequest): Promise<LLMResponse>;
}

export interface VoiceProfile {
  voiceId: string;
  rate: number;
}

export interface SpeechToTextProvider {
  readonly name: string;
  status(): ProviderStatus;
  transcribe(wavPath: string, signal?: AbortSignal): Promise<string>;
}

export interface TextToSpeechProvider {
  readonly name: string;
  status(): ProviderStatus;
  speak(text: string, profile: VoiceProfile, signal?: AbortSignal): Promise<void>;
}

export interface SendResult {
  providerId: string;
}

export interface TelephonyProvider {
  readonly name: string;
  status(): ProviderStatus;
  sendSms(input: { to: string; body: string }): Promise<SendResult>;
  placeCall(input: { to: string; spokenMessage: string }): Promise<SendResult>;
}

export type ConnectionState = "connected" | "disconnected" | "expired" | "unavailable";

export interface AppConnection {
  toolkit: string;
  state: ConnectionState;
}

export interface AppTool {
  slug: string;
  toolkit: string;
  description: string;
  tags: string[];
  inputSchema: unknown;
}

export interface ConnectedAppsProvider {
  readonly name: string;
  status(): ProviderStatus;
  connections(): Promise<AppConnection[]>;
  connect(toolkit: string): Promise<{ url: string | null; note: string }>;
  disconnect(toolkit: string): Promise<string>;
  findTools(query: string, toolkit?: string): Promise<AppTool[]>;
  getTool(slug: string): Promise<AppTool | null>;
  execute(slug: string, args: Record<string, unknown>): Promise<{ ok: boolean; data: unknown; error: string }>;
}

export interface NotificationRequest {
  kind: "sms" | "call";
  recipient: string;
  body: string;
  purpose: Outbound["purpose"];
  topic: string;
  why: string;
  urgency: Urgency;
  dedupeKey?: string;
}

export interface PolicyDecision {
  allow: boolean;
  reason: string;
}

export interface NotificationPolicy {
  evaluate(request: NotificationRequest): PolicyDecision;
}

// Messages from the daemon to attached terminals.
export type DaemonSignal =
  | { type: "message"; message: Message }
  | { type: "delta"; conversationId: string; text: string }
  | { type: "thinking"; conversationId: string; active: boolean }
  | { type: "notice"; level: "info" | "warn" | "error"; text: string }
  | { type: "changed"; what: "jobs" | "approvals" | "status" | "events" };
