// Opt-in proactive work: reminders, a daily brief and bounded read-only app checks. Nothing runs until the
// owner creates it, every notice says why it was sent, and texts or calls still pass the notification policy.
import crypto from "node:crypto";
import type { Context } from "../core/context.ts";
import { log } from "../logger.ts";
import { classifyAppTool } from "../policy/actions.ts";
import { describeOutbound } from "../policy/notifications.ts";
import { errorText } from "../redact.ts";
import { newId, now } from "../storage/store.ts";
import type { Schedule, ScheduleKind, Urgency } from "../types.ts";

const MIN_CHECK_MINUTES = 15;

export interface ScheduleInput {
  kind: ScheduleKind;
  spec: string;
  params?: Record<string, unknown>;
  channel?: Schedule["channel"];
  topic?: string;
}

export function nextRun(kind: ScheduleKind, spec: string, from = new Date()): string {
  if (kind === "reminder") {
    const at = new Date(spec);
    if (Number.isNaN(at.getTime())) throw new Error("Use a date and time such as 2026-12-01T09:30.");
    return at.toISOString();
  }
  if (kind === "daily_brief") {
    const match = spec.match(/^([01]\d|2[0-3]):([0-5]\d)$/);
    if (!match) throw new Error("Use HH:MM, 24-hour.");
    const at = new Date(from);
    at.setHours(Number(match[1]), Number(match[2]), 0, 0);
    if (at <= from) at.setDate(at.getDate() + 1);
    return at.toISOString();
  }
  const minutes = Number(spec);
  if (!Number.isInteger(minutes) || minutes < MIN_CHECK_MINUTES) throw new Error(`App checks run at most every ${MIN_CHECK_MINUTES} minutes.`);
  return new Date(from.getTime() + minutes * 60_000).toISOString();
}

export class Scheduler {
  private ctx: Context;
  private timer: NodeJS.Timeout | null = null;
  private busy = false;

  constructor(ctx: Context) {
    this.ctx = ctx;
  }

  start(): void {
    this.timer = setInterval(() => void this.tick(), 5000);
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  add(input: ScheduleInput): Schedule {
    if (input.kind === "reminder" && new Date(input.spec).getTime() < Date.now() - 60_000) throw new Error("That time is in the past.");
    const params = input.params ?? {};
    if (input.kind === "app_check") {
      const tool = String(params.tool ?? "");
      if (!tool || classifyAppTool(tool) !== "read") throw new Error("App checks need a read-only tool name.");
    }
    const schedule: Schedule = {
      id: newId("sch"),
      kind: input.kind,
      spec: input.spec,
      params,
      topic: input.topic || input.kind,
      channel: input.channel ?? "terminal",
      enabled: true,
      nextRun: input.kind === "app_check" ? (nextRun(input.kind, input.spec), now()) : nextRun(input.kind, input.spec),
      lastRun: null,
      createdAt: now(),
    };
    this.ctx.store.saveSchedule(schedule);
    return schedule;
  }

  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      this.ctx.approvals.expire();
      if (this.ctx.store.flag("paused")) return;
      for (const schedule of this.ctx.store.schedules()) {
        if (!schedule.enabled || !schedule.nextRun || schedule.nextRun > now()) continue;
        // The next run is saved first, so a crash cannot cause the same notice to repeat.
        const once = schedule.kind === "reminder";
        const updated: Schedule = { ...schedule, lastRun: now(), enabled: !once, nextRun: once ? null : nextRun(schedule.kind, schedule.spec) };
        this.ctx.store.saveSchedule(updated);
        await this.run(updated).catch((error) => log("warn", "schedule failed", { scheduleId: schedule.id, error: errorText(error) }));
      }
    } finally {
      this.busy = false;
    }
  }

  private async run(schedule: Schedule): Promise<void> {
    if (schedule.kind === "reminder") {
      return this.deliver(schedule, `Reminder: ${String(schedule.params.text ?? "")}`, "you set this reminder", "high");
    }
    if (schedule.kind === "daily_brief") return this.deliver(schedule, this.brief(), `your daily brief is set for ${schedule.spec}`, "normal");
    const tool = String(schedule.params.tool);
    const found = await this.ctx.apps.getTool(tool);
    // Re-checked against the provider's own hints at run time.
    if (!found || classifyAppTool(found.slug, found.tags) !== "read") throw new Error(`${tool} is not an available read-only tool.`);
    const result = await this.ctx.apps.execute(found.slug, (schedule.params.args as Record<string, unknown>) ?? {});
    if (!result.ok) throw new Error(result.error);
    const hash = crypto.createHash("sha256").update(JSON.stringify(result.data)).digest("hex");
    const previous = schedule.params.lastHash;
    this.ctx.store.saveSchedule({ ...schedule, params: { ...schedule.params, lastHash: hash } });
    if (previous && previous !== hash) {
      await this.deliver(schedule, `Something changed in ${found.toolkit} (${found.slug}). Ask me to check it.`, `you set an app check every ${schedule.spec} minutes`, "normal");
    }
  }

  private brief(): string {
    const { store } = this.ctx;
    const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
    const jobs = store.jobs(undefined, 100);
    const done = jobs.filter((j) => j.status === "completed" && j.updatedAt > dayAgo).length;
    const failed = jobs.filter((j) => j.status === "failed" && j.updatedAt > dayAgo).length;
    const active = jobs.filter((j) => ["queued", "running", "starting", "waiting_approval"].includes(j.status)).length;
    const reminders = store.schedules().filter((s) => s.kind === "reminder" && s.enabled && s.nextRun && s.nextRun < new Date(Date.now() + 86_400_000).toISOString()).length;
    return `Daily brief: ${store.approvals("pending").length} approval(s) waiting; jobs: ${active} active, ${done} completed and ${failed} failed in the last day; ${reminders} reminder(s) due within a day.`;
  }

  async appEvent(toolkit: string, summary: string): Promise<void> {
    const schedule: Schedule = { id: "app-event", kind: "app_check", spec: "", params: {}, topic: `app-${toolkit}`, channel: this.ctx.config.notifications.proactive ? "sms" : "terminal", enabled: true, nextRun: null, lastRun: null, createdAt: now() };
    await this.deliver(schedule, `Event from ${toolkit}: ${summary.slice(0, 200)}`, "an app event was received", "normal");
  }

  private async deliver(schedule: Schedule, text: string, why: string, urgency: Urgency): Promise<void> {
    const { store, bus, dispatcher, config } = this.ctx;
    const marked = config.simulation ? `[SIMULATED] ${text}` : text;
    const line = `${marked}\nWhy I sent this: ${why}. Topic: ${schedule.topic} (remove ${schedule.id} or mute the topic to stop).`;
    store.createConversation("Updates", "updates");
    bus.emit({ type: "message", message: store.addMessage({ conversationId: "updates", role: "system", channel: "schedule", text: line, correlationId: schedule.id, simulated: config.simulation }) });
    bus.emit({ type: "notice", level: "info", text: marked });
    if (schedule.channel === "terminal") return;
    const record = await dispatcher.send({
      kind: schedule.channel,
      recipient: config.phone.ownerNumber,
      body: `${marked} Why: ${why}.`,
      purpose: "proactive",
      topic: schedule.topic,
      why,
      urgency,
      dedupeKey: `${schedule.id}:${text.slice(0, 120)}:${new Date().toDateString()}`,
    });
    bus.emit({ type: "notice", level: record.status === "failed" ? "error" : "info", text: describeOutbound(record) });
  }
}
