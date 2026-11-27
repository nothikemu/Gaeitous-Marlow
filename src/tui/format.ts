// Plain-text formatting shared by the terminal UI and the command line.
import { stripControl } from "../redact.ts";
import type { Approval, Job, JobTransition, Schedule } from "../types.ts";

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "-");

export function formatStatus(s: any): string {
  const row = (label: string, p: any) => `  ${label.padEnd(15)} ${p.mode === "off" ? "not configured" : p.mode.padEnd(14)} ${p.detail}`;
  return [
    `${s.name}: ${s.simulation ? "SIMULATION mode" : "LIVE mode"}, daemon pid ${s.pid}, started ${when(s.startedAt)}`,
    `Paused: ${s.paused ? "yes" : "no"}   Quiet: ${s.quiet ? "yes" : "no"}   SMS opted out: ${s.smsOptedOut ? "yes" : "no"}`,
    `Jobs: ${s.jobs.running} running, ${s.jobs.queued} queued   Pending approvals: ${s.pendingApprovals}`,
    `Owner number: ${s.numbers.owner}   Assistant number: ${s.numbers.assistant}`,
    "Providers",
    row("Claude chat", s.providers.llm),
    row("Claude worker", s.providers.worker),
    row("Composio apps", s.providers.apps),
    row("Phone", s.providers.phone),
    row("Webhooks", s.providers.webhooks),
    row("Speech to text", s.providers.stt),
    row("Text to speech", s.providers.tts),
    ...(s.warnings.length ? ["Warnings", ...s.warnings.map((w: string) => `  ! ${w}`)] : []),
  ].join("\n");
}

export function formatApprovals(approvals: Omit<Approval, "code">[]): string {
  const pending = approvals.filter((a) => a.status === "pending");
  const others = approvals.filter((a) => a.status !== "pending").slice(0, 8);
  return [
    pending.length ? `${pending.length} waiting. Approve exactly one with /approve <id> (CLI: marlow approve <id>).` : "Nothing is waiting for approval.",
    ...pending.flatMap((a) => ["", `${a.id}  expires ${when(a.expiresAt)}`, ...stripControl(a.preview).split("\n").map((l) => `  ${l}`)]),
    ...(others.length ? ["", "Recent decisions", ...others.map((a) => `  ${a.id}  ${a.status.padEnd(9)} ${a.tool}  ${a.result ?? ""}`)] : []),
  ].join("\n");
}

export function formatJobs(jobs: Job[]): string {
  if (!jobs.length) return "No jobs yet. Start one with /delegate <objective>.";
  return [
    ...jobs.slice(-15).reverse().map((j) => `${j.id}  ${j.status.padEnd(16)} ${j.simulated ? "[sim] " : ""}${stripControl(j.objective).slice(0, 80)}\n    ${stripControl(j.progress)}`),
    "",
    "/job <id> for details · /cancel <id> · /resume <id>",
  ].join("\n");
}

export function formatJob({ job, transitions }: { job: Job; transitions: JobTransition[] }): string {
  return stripControl([
    `${job.id}  ${job.status}${job.simulated ? " (simulated)" : ""}, attempt ${job.attempts}`,
    `Objective: ${job.objective}`,
    `Context: ${job.context || "-"}`,
    `From: ${job.channel} / ${job.conversationId}`,
    `Folder: ${job.workspace}`,
    `Inputs: ${job.inputFiles.join(", ") || "none"}`,
    `Tools: ${job.allowedTools.join(", ")}`,
    `File scope: ${job.fileScope}`,
    `Network: ${job.networkPolicy}`,
    `Approvals: ${job.approvalRules === "ask_before_write" ? "ask before every write" : "writes under outputs/ allowed"}`,
    `Deliverable: ${job.deliverable}`,
    `Timeout: ${job.timeoutMinutes} min · SMS updates: ${job.notify ? "on" : "off"}`,
    job.summary ? `Summary: ${job.summary}` : "",
    job.artifacts.length ? `Files:\n${job.artifacts.map((a) => `  ${a}`).join("\n")}` : "",
    job.remaining ? `Remaining: ${job.remaining}` : "",
    job.error ? `Error: ${job.error}` : "",
    "History",
    ...transitions.map((t) => `  ${when(t.createdAt)}  ${t.status.padEnd(16)} ${t.note}`),
  ].filter(Boolean).join("\n"));
}

export function formatApps(apps: any): string {
  return [
    `Connected apps (Composio): ${apps.status.mode === "off" ? "not configured" : apps.status.mode}. ${apps.status.detail}`,
    ...apps.connections.map((c: any) => `  ${c.toolkit.padEnd(18)} ${c.state}`),
  ].join("\n");
}

export function formatActivity(activity: any): string {
  return stripControl([
    "Recent events",
    ...activity.events.map((e: any) => `  ${when(e.createdAt)}  [${e.channel}] ${e.type} ${e.status}${e.simulated ? " (simulated)" : ""}${e.lastError ? ` - ${e.lastError}` : ""}`),
    "",
    "Outbound texts and calls",
    ...activity.outbound.map((o: any) => `  ${when(o.createdAt)}  ${o.kind} to ${o.recipient}  ${o.status.toUpperCase()}  ${o.error || ""}\n      why: ${o.why} (topic ${o.topic})`),
    "",
    "Audit",
    ...activity.audit.map((a: any) => `  ${when(a.createdAt)}  ${a.actor}  ${a.action}  ${a.detail}`),
  ].join("\n"));
}

export function formatSchedules(schedules: Schedule[]): string {
  if (!schedules.length) return "No schedules. Proactive behaviour is off until you add one.";
  return schedules.map((s) => `${s.id}  ${s.kind.padEnd(11)} ${s.spec.padEnd(22)} via ${s.channel}  ${s.enabled ? `next ${when(s.nextRun)}` : "done"}`).join("\n");
}

export const UI_HELP = `Talking
  Type and press Enter. Ctrl+R starts recording, Ctrl+R again stops it; check the transcript and press Enter.
  Ctrl+T or /voice on|off turns spoken replies on or off. Esc stops speech or discards a recording.

Approvals and jobs
  /approve <id>  /reject <id>     decide one exact action (a plain "yes" never approves anything)
  /delegate <objective>           queue a background job yourself
  /jobs  /job <id>  /cancel <id>  /resume <job id>

Control
  /pause  /resume                 pause or resume the assistant and proactive work
  /quiet on|off                   hold proactive texts and calls
  /new <title>  /conversations  /switch <id>
  /apps  /connect <toolkit>  /disconnect <toolkit>
  /stop                           cancel the reply being written

Simulation only
  /sms <text>                     pretend the owner texted the assistant
  /call <text>                    pretend the owner said this on a call

Leaving
  Esc, Ctrl+C or /quit closes this window only. The daemon keeps running.`;
