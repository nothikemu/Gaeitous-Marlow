// Durable job queue: persists every transition, starts isolated worker processes, and recovers after restarts.
import { fork, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { secret } from "../config.ts";
import type { Context } from "../core/context.ts";
import { workerStatus } from "../core/context.ts";
import { log } from "../logger.ts";
import { paths } from "../paths.ts";
import { errorText, sanitize } from "../redact.ts";
import { newId, now } from "../storage/store.ts";
import type { Channel, Job, JobStatus } from "../types.ts";
import { isInside, WORKER_TOOLS } from "./scope.ts";
import type { FromWorker, ToWorker } from "./worker.ts";

const ACTIVE: JobStatus[] = ["starting", "running", "waiting_approval"];
const SENSITIVE_NAMES = /(^\.env|\.pem$|\.key$|\.pfx$|id_rsa|id_ed25519|credentials|daemon\.json$|\.sqlite)/i;

export interface JobSpec {
  objective: string;
  context?: string;
  inputFiles?: string[];
  deliverable?: string;
  conversationId: string | null;
  channel: Channel;
  notify?: boolean;
}

interface Running {
  child: ChildProcess;
  timer: NodeJS.Timeout;
  approvals: Map<string, string>;
}

export function killTree(child: ChildProcess): void {
  if (child.exitCode !== null || !child.pid) return;
  if (process.platform === "win32") spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
  else child.kill("SIGKILL");
}

/** Only what the worker needs to run. Phone, Composio and speech credentials are never passed on. */
export function workerEnv(model: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ["PATH", "Path", "SystemRoot", "windir", "ComSpec", "PATHEXT", "TEMP", "TMP", "LANG", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE"]) {
    if (process.env[name]) env[name] = process.env[name]!;
  }
  // A private home keeps the worker away from the owner's own Claude settings and subscription login.
  const home = paths.workerHome();
  for (const dir of [home, path.join(home, "claude"), path.join(home, "appdata"), path.join(home, "localappdata")]) fs.mkdirSync(dir, { recursive: true });
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, "appdata"),
    LOCALAPPDATA: path.join(home, "localappdata"),
    CLAUDE_CONFIG_DIR: path.join(home, "claude"),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  });
  if (secret("ANTHROPIC_API_KEY")) env.ANTHROPIC_API_KEY = secret("ANTHROPIC_API_KEY");
  if (secret("ANTHROPIC_BASE_URL")) {
    env.ANTHROPIC_BASE_URL = secret("ANTHROPIC_BASE_URL");
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL = model;
  }
  return env;
}

export class JobRunner {
  private ctx: Context;
  private active = new Map<string, Running>();
  private timer: NodeJS.Timeout | null = null;

  constructor(ctx: Context) {
    this.ctx = ctx;
    ctx.approvals.register("job_write", async (a) => {
      this.answer(String(a.args.jobId), String(a.args.requestId), true);
      return "Write allowed.";
    });
    ctx.approvals.onChange((a) => {
      if (a.tool === "job_write" && (a.status === "rejected" || a.status === "expired")) this.answer(String(a.args.jobId), String(a.args.requestId), false);
    });
  }

  start(): void {
    this.timer = setInterval(() => this.tick(), 1000);
  }

  shutdown(): void {
    if (this.timer) clearInterval(this.timer);
    for (const id of [...this.active.keys()]) this.finish(id, "failed", { error: "The daemon stopped while this job was running. Run `marlow jobs resume` to queue it again." });
  }

  /** Files are copied into the job folder, and only from directories the owner listed in jobs.inputRoots. */
  validateInputs(files: string[]): string[] {
    if (!files.length) return [];
    const roots = this.ctx.config.jobs.inputRoots;
    if (!roots.length) throw new Error("Input files are not allowed yet: add a folder to jobs.inputRoots in the configuration.");
    const names = new Set<string>();
    return files.map((file) => {
      const resolved = path.resolve(file);
      if (!path.isAbsolute(file) || !roots.some((root) => isInside(path.resolve(root), resolved))) throw new Error(`Not inside an allowed input folder: ${file}`);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) throw new Error(`Not a file: ${file}`);
      if (fs.statSync(resolved).size > 5_000_000) throw new Error(`Too large (over 5 MB): ${file}`);
      if (SENSITIVE_NAMES.test(path.basename(resolved)) || isInside(paths.home(), resolved)) throw new Error(`Refusing to hand over a file that may hold secrets: ${file}`);
      const name = path.basename(resolved).toLowerCase();
      if (names.has(name)) throw new Error(`Two input files share the name ${name}.`);
      names.add(name);
      return resolved;
    });
  }

  create(spec: JobSpec): Job {
    const { config, store, bus } = this.ctx;
    if (!spec.objective.trim()) throw new Error("A job needs an objective.");
    const files = this.validateInputs(spec.inputFiles ?? []);
    const id = newId("job");
    const job: Job = {
      id,
      conversationId: spec.conversationId,
      channel: spec.channel,
      objective: spec.objective.slice(0, 4000),
      context: (spec.context ?? "").slice(0, 4000),
      inputFiles: files,
      workspace: path.join(paths.workspaces(), id),
      allowedTools: WORKER_TOOLS,
      fileScope: "Read inside the job folder; write only under outputs/.",
      networkPolicy: "No network tools. The worker talks only to the model API.",
      approvalRules: config.jobs.approvalRules,
      deliverable: spec.deliverable || "A short written result in outputs/.",
      timeoutMinutes: config.jobs.timeoutMinutes,
      notify: spec.notify ?? config.notifications.smsJobUpdates,
      status: "queued",
      progress: "Waiting to start.",
      summary: "",
      artifacts: [],
      remaining: "",
      error: "",
      attempts: 0,
      simulated: config.simulation,
      createdAt: now(),
      updatedAt: now(),
    };
    store.insertJob(job);
    bus.emit({ type: "changed", what: "jobs" });
    return job;
  }

  recover(): void {
    for (const job of this.ctx.store.jobs(undefined, 500)) {
      if (!ACTIVE.includes(job.status)) continue;
      const error = "Interrupted by a daemon restart. Run `marlow jobs resume " + job.id + "` to queue it again.";
      this.ctx.store.updateJob(job.id, ACTIVE, { status: "failed", error }, error);
      this.expireJobApprovals(job.id);
      this.announce(job.id);
    }
  }

  tick(): void {
    const { store, config } = this.ctx;
    if (store.flag("paused")) return;
    while (this.active.size < config.jobs.concurrency) {
      const next = store.jobs("queued", 1)[0];
      if (!next) return;
      this.launch(next);
    }
  }

  private launch(job: Job): void {
    const { store, config, bus } = this.ctx;
    // A job queued in one mode must not silently run in the other.
    const status = workerStatus(config);
    if (job.simulated !== config.simulation || !status.ready) {
      const error = !status.ready ? status.detail : `This job was created in ${job.simulated ? "simulation" : "live"} mode. Create it again.`;
      store.updateJob(job.id, ["queued"], { status: "failed", error }, error);
      return this.announce(job.id);
    }
    store.updateJob(job.id, ["queued"], { status: "starting", attempts: job.attempts + 1, progress: "Preparing the job folder." }, "Preparing the job folder.");
    bus.emit({ type: "changed", what: "jobs" });
    try {
      for (const dir of ["inputs", "outputs"]) fs.mkdirSync(path.join(job.workspace, dir), { recursive: true });
      for (const file of this.validateInputs(job.inputFiles)) fs.copyFileSync(file, path.join(job.workspace, "inputs", path.basename(file)));
      const child = fork(fileURLToPath(new URL("./worker.ts", import.meta.url)), [], {
        cwd: job.workspace,
        env: workerEnv(config.jobs.model),
        execArgv: [],
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      const timer = setTimeout(() => this.finish(job.id, "failed", { error: `Timed out after ${job.timeoutMinutes} minutes.` }), job.timeoutMinutes * 60_000);
      this.active.set(job.id, { child, timer, approvals: new Map() });
      child.on("message", (m: FromWorker) => this.handle(job.id, m));
      child.on("error", (error) => this.finish(job.id, "failed", { error: errorText(error) }));
      child.on("exit", (code) => this.finish(job.id, "failed", { error: `The worker stopped unexpectedly (code ${code}).` }));
      child.send({ type: "start", job: store.job(job.id)!, model: config.jobs.model, maxTurns: config.jobs.maxTurns, maxBudgetUsd: config.jobs.maxBudgetUsd } satisfies ToWorker);
    } catch (error) {
      if (this.active.has(job.id)) return this.finish(job.id, "failed", { error: errorText(error) });
      store.updateJob(job.id, ["starting"], { status: "failed", error: errorText(error) }, errorText(error));
      this.announce(job.id);
    }
  }

  private handle(id: string, message: FromWorker): void {
    const { store, bus, approvals } = this.ctx;
    const running = this.active.get(id);
    const job = store.job(id);
    if (!running || !job) return;
    if (message.type === "running") store.updateJob(id, ["starting"], { status: "running", progress: "Working." }, "Worker started.");
    else if (message.type === "progress") {
      const note = sanitize(message.note, 200);
      store.updateJob(id, ACTIVE, { progress: note }, note);
    } else if (message.type === "approval_request") {
      store.updateJob(id, ACTIVE, { status: "waiting_approval", progress: `Waiting for approval: ${message.tool}` }, `Waiting for approval to use ${message.tool}.`);
      const approval = approvals.propose({
        tool: "job_write",
        actionClass: "reversible_write",
        args: { jobId: id, requestId: message.requestId, target: message.target, content: message.preview },
        target: message.target,
        preview: `Job ${id} wants to ${message.tool}:\n${message.target}\n---\n${message.preview}`,
        conversationId: job.conversationId,
        jobId: id,
      });
      running.approvals.set(message.requestId, approval.id);
      this.announce(id);
    } else if (message.type === "done") this.finish(id, "completed", { summary: message.summary, remaining: message.remaining });
    else this.finish(id, "failed", { error: message.error });
    bus.emit({ type: "changed", what: "jobs" });
  }

  private answer(jobId: string, requestId: string, allow: boolean): void {
    const running = this.active.get(jobId);
    if (!running?.approvals.delete(requestId)) return;
    this.ctx.store.updateJob(jobId, ["waiting_approval"], { status: "running", progress: allow ? "Approved; continuing." : "Not approved." }, allow ? "Owner approved." : "Owner did not approve.");
    if (running.child.connected) running.child.send({ type: "approval", requestId, allow } satisfies ToWorker);
    this.ctx.bus.emit({ type: "changed", what: "jobs" });
  }

  private expireJobApprovals(jobId: string): void {
    for (const a of this.ctx.store.approvals("pending", 200)) {
      if (a.jobId === jobId) this.ctx.store.moveApproval(a.id, "pending", "expired", "job-ended");
    }
    this.ctx.bus.emit({ type: "changed", what: "approvals" });
  }

  private artifacts(workspace: string): string[] {
    const dir = path.join(workspace, "outputs");
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).slice(0, 50).map((e) => path.join(e.parentPath, e.name));
  }

  /** The single exit path for a running job; later calls for the same job are ignored. */
  private finish(id: string, status: "completed" | "failed" | "cancelled", patch: Partial<Job>): void {
    const running = this.active.get(id);
    if (!running) return;
    this.active.delete(id);
    clearTimeout(running.timer);
    if (status !== "completed") killTree(running.child);
    const job = this.ctx.store.job(id);
    if (!job) return;
    const note = status === "completed" ? "Completed." : (patch.error ?? "Cancelled by the owner.");
    this.ctx.store.updateJob(id, ACTIVE, { ...patch, status, artifacts: this.artifacts(job.workspace), progress: note }, note);
    this.expireJobApprovals(id);
    log("info", "job finished", { jobId: id, status });
    this.announce(id);
  }

  private announce(id: string): void {
    const { store, bus, dispatcher, config } = this.ctx;
    const job = store.job(id);
    if (!job) return;
    const detail =
      job.status === "completed"
        ? `${job.summary}\nFiles: ${job.artifacts.join(", ") || "none"}${job.remaining ? `\nRemaining: ${job.remaining}` : ""}`
        : job.status === "waiting_approval"
          ? "Needs your approval (see approvals)."
          : job.error;
    const text = `Job ${job.id} ${job.status.replace("_", " ")}${job.simulated ? " (simulated)" : ""}. ${detail}`.trim();
    const conversationId = job.conversationId ?? "updates";
    if (!store.conversation(conversationId)) store.createConversation("Updates", conversationId);
    bus.emit({ type: "message", message: store.addMessage({ conversationId, role: "system", channel: "job", text, correlationId: job.id, simulated: job.simulated }) });
    bus.emit({ type: "changed", what: "jobs" });
    if (job.notify && job.status !== "cancelled") {
      void dispatcher.send({
        kind: "sms",
        recipient: config.phone.ownerNumber,
        body: `${job.simulated ? "[SIMULATED] " : ""}Job ${job.id}: ${job.status.replace("_", " ")}. Details in your terminal. Why: job updates are on.`,
        purpose: "job_update",
        topic: `job-${job.id}-${job.status}`,
        why: "You enabled SMS job updates.",
        urgency: "normal",
        dedupeKey: `job:${job.id}:${job.status}:${job.attempts}`,
      }).catch((error) => log("warn", "job notice failed", { error: errorText(error) }));
    }
  }

  async cancel(id: string): Promise<string> {
    const job = this.ctx.store.job(id);
    if (!job) return `No job ${id}.`;
    if (job.status === "queued") {
      this.ctx.store.updateJob(id, ["queued"], { status: "cancelled", progress: "Cancelled by the owner." }, "Cancelled by the owner.");
      this.announce(id);
      return `Cancelled ${id}.`;
    }
    if (!this.active.has(id)) return `Job ${id} is already ${job.status}.`;
    this.finish(id, "cancelled", {});
    return `Cancelled ${id}.`;
  }

  resume(id: string): string {
    const job = this.ctx.store.job(id);
    if (!job) return `No job ${id}.`;
    const updated = this.ctx.store.updateJob(id, ["failed", "cancelled"], { status: "queued", error: "", summary: "", remaining: "", progress: "Waiting to start again." }, "Queued again by the owner.");
    if (!updated) return `Job ${id} is ${job.status}; only failed or cancelled jobs can be resumed.`;
    this.ctx.bus.emit({ type: "changed", what: "jobs" });
    return `Job ${id} queued again. It restarts from the beginning in the same folder.`;
  }
}
