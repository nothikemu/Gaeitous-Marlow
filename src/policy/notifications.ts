// Every outbound SMS and call goes through here: policy first, then one send attempt, then a recorded outcome.
import type { Config } from "../config.ts";
import type { Store } from "../storage/store.ts";
import { newId, now } from "../storage/store.ts";
import type { NotificationPolicy, NotificationRequest, Outbound, PolicyDecision, TelephonyProvider, Urgency } from "../types.ts";
import { log } from "../logger.ts";
import { errorText } from "../redact.ts";

const RANK: Record<Urgency, number> = { low: 0, normal: 1, high: 2, urgent: 3 };

export function inQuietHours(start: string, end: string, at = new Date()): boolean {
  const minutes = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));
  const current = at.getHours() * 60 + at.getMinutes();
  const from = minutes(start);
  const to = minutes(end);
  if (from === to) return false;
  return from < to ? current >= from && current < to : current >= from || current < to;
}

export class OwnerNotificationPolicy implements NotificationPolicy {
  private config: Config;
  private store: Store;

  constructor(config: Config, store: Store) {
    this.config = config;
    this.store = store;
  }

  evaluate(request: NotificationRequest): PolicyDecision {
    const deny = (reason: string): PolicyDecision => ({ allow: false, reason });
    const settings = this.config.notifications;
    const owner = this.config.phone.ownerNumber;
    const toOwner = this.config.simulation ? !owner || request.recipient === owner : !!owner && request.recipient === owner;
    const unsolicited = request.purpose === "proactive" || request.purpose === "job_update";

    if (!toOwner) {
      if (request.purpose !== "approved_action") return deny("Only the verified owner may be contacted.");
      if (!this.config.phone.allowedRecipients.includes(request.recipient)) return deny("That recipient is not on phone.allowedRecipients.");
    }
    if (!this.config.simulation) {
      if (request.kind === "sms" && !this.config.live.sms) return deny("Live SMS is disabled (live.sms).");
      if (request.kind === "call" && !this.config.live.calls) return deny("Live calls are disabled (live.calls).");
    }
    if (toOwner && request.kind === "sms" && this.store.flag("sms_opted_out") && request.topic !== "opt-out") {
      return deny("The owner opted out of SMS (send START to opt back in).");
    }
    if (!unsolicited) return { allow: true, reason: request.purpose === "reply" ? "Reply to the owner." : "Approved by the owner." };

    if (this.store.flag("paused")) return deny("The assistant is paused.");
    if (request.purpose === "proactive" && !settings.proactive) return deny("Proactive outreach is off (notifications.proactive).");
    if (request.purpose === "job_update" && !settings.smsJobUpdates) return deny("SMS job updates are off (notifications.smsJobUpdates).");
    if (request.kind === "call" && !settings.allowProactiveCalls) return deny("Proactive calls are off (notifications.allowProactiveCalls).");
    if (settings.mutedTopics.includes(request.topic)) return deny(`The topic "${request.topic}" is muted.`);
    const threshold = request.kind === "call" ? settings.minCallUrgency : settings.minSmsUrgency;
    if (RANK[request.urgency] < RANK[threshold]) return deny(`Urgency ${request.urgency} is below the ${request.kind} threshold ${threshold}.`);
    if (this.store.flag("quiet")) return deny("Quiet mode is on.");
    if (inQuietHours(settings.quietStart, settings.quietEnd)) return deny(`Quiet hours (${settings.quietStart}-${settings.quietEnd}).`);
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    const cap = request.kind === "call" ? settings.dailyCallCap : settings.dailySmsCap;
    if (this.store.countUnsolicitedSince(request.kind, midnight.toISOString()) >= cap) return deny(`Daily ${request.kind} cap of ${cap} reached.`);
    if (request.dedupeKey && this.store.recentOutboundExists("dedupeKey", request.dedupeKey, new Date(Date.now() - 86_400_000).toISOString())) {
      return deny("The same notice was already sent in the last 24 hours.");
    }
    if (settings.cooldownMinutes > 0) {
      const since = new Date(Date.now() - settings.cooldownMinutes * 60_000).toISOString();
      if (this.store.recentOutboundExists("topic", request.topic, since)) return deny(`Cooling down for topic "${request.topic}".`);
    }
    return { allow: true, reason: "Allowed by notification policy." };
  }
}

export class Dispatcher {
  private policy: NotificationPolicy;
  private phone: TelephonyProvider;
  private store: Store;
  private config: Config;

  constructor(config: Config, store: Store, policy: NotificationPolicy, phone: TelephonyProvider) {
    this.config = config;
    this.store = store;
    this.policy = policy;
    this.phone = phone;
  }

  async send(request: NotificationRequest): Promise<Outbound> {
    const decision = this.policy.evaluate(request);
    const status = this.phone.status();
    const blockedReason = !decision.allow ? decision.reason : status.mode === "off" || !status.ready ? `Phone provider: ${status.detail}` : "";
    const record: Outbound = {
      id: newId("out"),
      kind: request.kind,
      recipient: request.recipient || this.config.phone.ownerNumber || "owner (no number set)",
      body: request.body.slice(0, 1500),
      purpose: request.purpose,
      topic: request.topic,
      why: request.why,
      urgency: request.urgency,
      status: blockedReason ? "blocked" : "sending",
      providerId: null,
      error: blockedReason,
      dedupeKey: request.dedupeKey ?? null,
      createdAt: now(),
      updatedAt: now(),
    };
    // Recorded before the network call, so an interrupted send is visible and never silently repeated.
    this.store.insertOutbound(record);
    if (blockedReason) return record;
    try {
      const result = request.kind === "sms"
        ? await this.phone.sendSms({ to: request.recipient, body: record.body })
        : await this.phone.placeCall({ to: request.recipient, spokenMessage: record.body });
      record.status = status.mode === "simulated" ? "simulated" : "sent";
      record.providerId = result.providerId;
    } catch (error) {
      record.status = "failed";
      record.error = errorText(error);
      log("warn", "outbound failed", { kind: request.kind, error: record.error });
    }
    this.store.setOutbound(record.id, record.status, record.providerId, record.error);
    return record;
  }
}

export function describeOutbound(o: Outbound): string {
  const what = o.kind === "sms" ? "SMS" : "Call";
  if (o.status === "simulated") return `SIMULATED ${what}: nothing was actually sent.`;
  if (o.status === "blocked") return `${what} not sent. ${o.error}`;
  if (o.status === "failed") return `${what} failed: ${o.error}`;
  return `${what} accepted by the phone provider (status: ${o.status}).`;
}
