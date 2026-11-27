import fs from "node:fs";
import { z } from "zod";
import { paths } from "./paths.ts";

const phone = z.string().regex(/^(\+[1-9]\d{6,14})?$/, "use E.164 format (plus sign, country code, number with no spaces) or leave empty");
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "use HH:MM, 24-hour");
const urgency = z.enum(["low", "normal", "high", "urgent"]);

const section = <T extends z.ZodRawShape>(shape: T) => z.strictObject(shape).prefault({} as never);

export const ConfigSchema = z.strictObject({
  simulation: z.boolean().default(true),
  assistant: section({
    name: z.string().min(1).max(40).default("Marlow"),
    style: z.string().max(300).default("calm, direct and warm without being chatty"),
    responseLength: z.enum(["short", "medium", "long"]).default("short"),
    notificationTone: z.string().max(200).default("brief and factual"),
    pronunciation: z.record(z.string(), z.string()).default({}),
  }),
  voice: section({
    stt: z.enum(["auto", "windows", "openai", "off"]).default("auto"),
    tts: z.enum(["auto", "windows", "openai", "off"]).default("auto"),
    voiceId: z.string().max(100).default(""),
    rate: z.number().min(-10).max(10).default(0),
    speakReplies: z.boolean().default(false),
    openaiSttModel: z.string().default("whisper-1"),
    openaiTtsModel: z.string().default("tts-1"),
    maxRecordSeconds: z.number().int().min(5).max(120).default(60),
  }),
  llm: section({
    provider: z.enum(["auto", "anthropic", "simulated"]).default("auto"),
    model: z.string().default("claude-opus-5-5"),
    effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),
    maxTokens: z.number().int().min(256).max(64000).default(16000),
    maxToolSteps: z.number().int().min(1).max(20).default(8),
    timeoutSeconds: z.number().int().min(10).max(600).default(120),
    historyMessages: z.number().int().min(0).max(100).default(20),
  }),
  daemon: section({
    port: z.number().int().min(1024).max(65535).default(4747),
  }),
  phone: section({
    assistantNumber: phone.default(""),
    ownerNumber: phone.default(""),
    allowedRecipients: z.array(phone).default([]),
    // Off by default: caller ID can be forged, and a call can read connected-app data.
    acceptInboundCalls: z.boolean().default(false),
  }),
  live: section({
    sms: z.boolean().default(false),
    calls: z.boolean().default(false),
  }),
  webhooks: section({
    enabled: z.boolean().default(false),
    host: z.enum(["127.0.0.1", "0.0.0.0"]).default("127.0.0.1"),
    port: z.number().int().min(1024).max(65535).default(4748),
    publicBaseUrl: z.string().regex(/^(https:\/\/[^\s/?#]+(\/[^\s?#]*)?)?$/, "must be an https URL or empty").default(""),
    maxCallMinutes: z.number().int().min(1).max(60).default(10),
  }),
  apps: section({
    toolkits: z.array(z.string().regex(/^[a-z0-9_]+$/)).default(["gmail", "googlecalendar"]),
    approveDrafts: z.boolean().default(true),
  }),
  jobs: section({
    model: z.string().default("claude-opus-5-5"),
    inputRoots: z.array(z.string()).default([]),
    approvalRules: z.enum(["workspace_writes", "ask_before_write"]).default("workspace_writes"),
    maxTurns: z.number().int().min(1).max(200).default(30),
    maxBudgetUsd: z.number().min(0.01).max(100).default(2),
    timeoutMinutes: z.number().int().min(1).max(240).default(20),
    concurrency: z.number().int().min(1).max(4).default(1),
  }),
  approvals: section({
    expiryMinutes: z.number().int().min(1).max(1440).default(10),
  }),
  notifications: section({
    proactive: z.boolean().default(false),
    smsJobUpdates: z.boolean().default(false),
    allowProactiveCalls: z.boolean().default(false),
    quietStart: clock.default("22:00"),
    quietEnd: clock.default("07:00"),
    dailySmsCap: z.number().int().min(0).max(100).default(5),
    dailyCallCap: z.number().int().min(0).max(10).default(1),
    cooldownMinutes: z.number().int().min(0).max(1440).default(30),
    minSmsUrgency: urgency.default("normal"),
    minCallUrgency: urgency.default("urgent"),
    mutedTopics: z.array(z.string()).default([]),
  }),
});

export type Config = z.infer<typeof ConfigSchema>;

export function defaultConfig(): Config {
  return ConfigSchema.parse({});
}

/** Loads secrets from <home>/.env without overriding variables that are already set. */
export function loadSecrets(): void {
  if (fs.existsSync(paths.env())) process.loadEnvFile(paths.env());
}

export function secret(name: string): string {
  return (process.env[name] ?? "").trim();
}

export function loadConfig(): Config {
  loadSecrets();
  const file = paths.config();
  if (!fs.existsSync(file)) return defaultConfig();
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
  } catch {
    throw new Error(`Configuration file is not valid JSON: ${file}`);
  }
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) {
    // Report paths and rules only, never the rejected values.
    const problems = parsed.error.issues.map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new Error(`Invalid configuration in ${file}:\n${problems.join("\n")}`);
  }
  return parsed.data;
}

/** Cross-field checks that should be visible to the owner but must not stop text mode. */
export function configWarnings(config: Config): string[] {
  const warnings: string[] = [];
  if (config.simulation && (config.live.sms || config.live.calls)) {
    warnings.push("live.sms/live.calls are set but simulation is on, so nothing is sent.");
  }
  if (!config.simulation && (config.live.sms || config.live.calls)) {
    if (!config.phone.ownerNumber) warnings.push("phone.ownerNumber is required for live SMS or calls.");
    if (!config.phone.assistantNumber) warnings.push("phone.assistantNumber is required for live SMS or calls.");
  }
  if (config.webhooks.enabled && !config.webhooks.publicBaseUrl) {
    warnings.push("webhooks.enabled needs webhooks.publicBaseUrl (a public HTTPS address you control).");
  }
  if (config.webhooks.host === "0.0.0.0") {
    warnings.push("webhooks.host 0.0.0.0 exposes the gateway to your whole network.");
  }
  return warnings;
}
