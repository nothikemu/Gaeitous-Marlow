// The background daemon. It owns state and jobs; terminals attach over an authenticated localhost API.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { configWarnings, loadConfig } from "../config.ts";
import { createContext, speechStatus, workerStatus } from "../core/context.ts";
import { FIXED_CONVERSATIONS, Orchestrator } from "../core/orchestrator.ts";
import { JobRunner } from "../jobs/runner.ts";
import { log } from "../logger.ts";
import { ensureDirs, paths } from "../paths.ts";
import { inQuietHours } from "../policy/notifications.ts";
import { Scheduler } from "../proactive/scheduler.ts";
import { errorText, maskPhone } from "../redact.ts";
import { newId, Store } from "../storage/store.ts";
import type { Channel, ScheduleKind } from "../types.ts";
import { startGateway } from "../webhooks/gateway.ts";
import type { Gateway } from "../webhooks/gateway.ts";
import { acceptSms } from "../webhooks/inbound.ts";

const SIMULATED_OWNER = "+15550000001";

class HttpError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

function readJson(request: IncomingMessage): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    let text = "";
    request.on("data", (chunk) => {
      text += chunk;
      if (text.length > 256 * 1024) {
        reject(new HttpError(413, "Request too large."));
        request.destroy();
      }
    });
    request.on("end", () => {
      if (!text) return resolve({});
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
        resolve(parsed);
      } catch {
        reject(new HttpError(400, "The request body must be a JSON object."));
      }
    });
    request.on("error", reject);
  });
}

const text = (value: unknown, name: string, max = 8000): string => {
  if (typeof value !== "string" || !value.trim()) throw new HttpError(400, `${name} is required.`);
  return value.slice(0, max);
};

export async function startDaemon(): Promise<{ port: number; close: () => Promise<void> }> {
  ensureDirs();
  const config = loadConfig();
  const store = new Store();
  const ctx = createContext(config, store);
  const jobs = new JobRunner(ctx);
  const scheduler = new Scheduler(ctx);
  const orchestrator = new Orchestrator({ ctx, jobs, scheduler });
  const token = crypto.randomBytes(32).toString("base64url");
  const startedAt = new Date().toISOString();
  const port = config.daemon.port;
  const streams = new Set<ServerResponse>();
  let gateway: Gateway | null = null;
  let closing = false;

  const status = () => {
    const allJobs = store.jobs(undefined, 200);
    return {
      name: config.assistant.name,
      pid: process.pid,
      startedAt,
      simulation: config.simulation,
      paused: store.flag("paused"),
      quiet: store.flag("quiet"),
      smsOptedOut: store.flag("sms_opted_out"),
      selectedConversation: orchestrator.selectedConversation(),
      providers: {
        llm: ctx.llm.status(),
        apps: ctx.apps.status(),
        phone: ctx.phone.status(),
        ...speechStatus(config),
        worker: workerStatus(config),
        webhooks: gateway?.status() ?? { mode: "off", ready: false, detail: "Starting." },
      },
      jobs: {
        running: allJobs.filter((j) => ["starting", "running", "waiting_approval"].includes(j.status)).length,
        queued: allJobs.filter((j) => j.status === "queued").length,
      },
      pendingApprovals: store.approvals("pending").length,
      numbers: { owner: maskPhone(config.phone.ownerNumber), assistant: maskPhone(config.phone.assistantNumber) },
      warnings: configWarnings(config),
    };
  };

  type Handler = (body: Record<string, any>, url: URL, id: string) => unknown;
  const routes: [string, RegExp, Handler][] = [
    ["GET", /^\/status$/, () => status()],
    ["GET", /^\/conversations$/, () => ({ selected: orchestrator.selectedConversation(), conversations: store.conversations() })],
    ["POST", /^\/conversations$/, (body) => {
      const conversation = store.createConversation(text(body.title, "title", 80));
      store.setMeta("selected_conversation", conversation.id);
      ctx.bus.emit({ type: "changed", what: "status" });
      return conversation;
    }],
    ["POST", /^\/conversations\/select$/, (body) => {
      const conversation = store.conversation(text(body.id, "id", 60));
      if (!conversation) throw new HttpError(404, "No such conversation.");
      store.setMeta("selected_conversation", conversation.id);
      ctx.bus.emit({ type: "changed", what: "status" });
      return conversation;
    }],
    ["DELETE", /^\/conversations\/([\w-]+)$/, (_body, _url, id) => {
      if (!store.deleteConversation(id)) throw new HttpError(404, "No such conversation.");
      if (id in FIXED_CONVERSATIONS) store.createConversation(FIXED_CONVERSATIONS[id]!, id);
      ctx.bus.emit({ type: "changed", what: "status" });
      return { message: `Deleted the stored messages of ${id}.` };
    }],
    ["GET", /^\/messages$/, (_body, url) => store.messages(url.searchParams.get("conversation") || orchestrator.selectedConversation(), Math.min(500, Number(url.searchParams.get("limit")) || 100))],
    ["POST", /^\/messages$/, async (body) => {
      const channel: Channel = body.channel === "voice" ? "voice" : "terminal";
      const received = orchestrator.receive({ channel, text: text(body.text, "text"), conversationId: body.conversation });
      if (body.wait) return { conversationId: received.conversationId, reply: await received.reply };
      received.reply.catch((error) => log("error", "turn failed", { error: errorText(error) }));
      return { conversationId: received.conversationId };
    }],
    ["POST", /^\/cancel$/, (body) => {
      orchestrator.cancel(String(body.conversation ?? orchestrator.selectedConversation()));
      return { message: "Cancel requested." };
    }],
    ["GET", /^\/approvals$/, () => {
      ctx.approvals.expire();
      // The one-time code is for the owner's phone only.
      return store.approvals().map(({ code: _code, ...approval }) => approval);
    }],
    ["POST", /^\/approvals\/([\w]+)$/, (body, _url, id) => {
      if (body.decision !== "approve" && body.decision !== "reject") throw new HttpError(400, "decision must be approve or reject.");
      return ctx.approvals.decide(id, body.decision, "terminal");
    }],
    ["GET", /^\/jobs$/, () => store.jobs(undefined, 100)],
    ["GET", /^\/jobs\/([\w]+)$/, (_body, _url, id) => {
      const job = store.job(id);
      if (!job) throw new HttpError(404, "No such job.");
      return { job, transitions: store.transitions(id) };
    }],
    // A job typed by the owner at the terminal is itself the instruction, so it queues directly.
    ["POST", /^\/jobs$/, (body) => jobs.create({
      objective: text(body.objective, "objective", 4000),
      context: String(body.context ?? ""),
      inputFiles: Array.isArray(body.files) ? body.files.map(String) : [],
      deliverable: String(body.deliverable ?? ""),
      conversationId: orchestrator.selectedConversation(),
      channel: "terminal",
    })],
    ["POST", /^\/jobs\/([\w]+)\/cancel$/, async (_body, _url, id) => ({ message: await jobs.cancel(id) })],
    ["POST", /^\/jobs\/([\w]+)\/resume$/, (_body, _url, id) => ({ message: jobs.resume(id) })],
    ["POST", /^\/control$/, (body) => {
      const actions: Record<string, [string, boolean]> = { pause: ["paused", true], resume: ["paused", false], quiet: ["quiet", true], unquiet: ["quiet", false] };
      const action = actions[String(body.action)];
      if (!action) throw new HttpError(400, "action must be pause, resume, quiet or unquiet.");
      store.setFlag(action[0], action[1]);
      store.audit(newId("cor"), "terminal", "control", String(body.action));
      ctx.bus.emit({ type: "changed", what: "status" });
      return status();
    }],
    ["GET", /^\/activity$/, () => ({ events: store.recentEvents(30), outbound: store.outbound(15).map((o) => ({ ...o, recipient: maskPhone(o.recipient), body: o.body.replace(/\b\d{8}\b/g, "[code]") })), audit: store.auditTrail(30) })],
    ["GET", /^\/notifications$/, () => ({
      settings: config.notifications,
      quietHoursActive: inQuietHours(config.notifications.quietStart, config.notifications.quietEnd),
      quietMode: store.flag("quiet"),
      paused: store.flag("paused"),
      smsOptedOut: store.flag("sms_opted_out"),
      liveSms: !config.simulation && config.live.sms,
      liveCalls: !config.simulation && config.live.calls,
    })],
    ["GET", /^\/schedules$/, () => store.schedules()],
    ["POST", /^\/schedules$/, (body) => {
      if (!["daily_brief", "reminder", "app_check"].includes(body.kind)) throw new HttpError(400, "kind must be daily_brief, reminder or app_check.");
      if (body.channel && !["terminal", "sms", "call"].includes(body.channel)) throw new HttpError(400, "channel must be terminal, sms or call.");
      return scheduler.add({ kind: body.kind as ScheduleKind, spec: text(body.spec, "spec", 40), params: body.params ?? {}, channel: body.channel });
    }],
    ["DELETE", /^\/schedules\/([\w]+)$/, (_body, _url, id) => {
      if (!store.deleteSchedule(id)) throw new HttpError(404, "No such schedule.");
      return { message: `Removed ${id}.` };
    }],
    ["GET", /^\/apps$/, async () => ({ status: ctx.apps.status(), connections: ctx.apps.status().ready ? await ctx.apps.connections() : [] })],
    ["POST", /^\/apps\/([a-z0-9_]+)\/connect$/, (_body, _url, toolkit) => ctx.apps.connect(toolkit)],
    ["POST", /^\/apps\/([a-z0-9_]+)\/disconnect$/, async (_body, _url, toolkit) => ({ message: await ctx.apps.disconnect(toolkit) })],
    ["POST", /^\/simulate\/(sms|call|event)$/, async (body, _url, kind) => {
      if (!config.simulation) throw new HttpError(409, "Simulation commands are only available in simulation mode.");
      const eventId = String(body.id || newId("sim"));
      if (kind === "event") {
        const toolkit = String(body.toolkit || "gmail").replace(/[^a-z0-9_]/gi, "").toLowerCase();
        await scheduler.appEvent(toolkit, text(body.text, "text", 500));
        return { message: "SIMULATED app event delivered." };
      }
      if (kind === "call") {
        const received = orchestrator.receive({ channel: "call", text: text(body.text, "text"), provider: "simulation", providerEventId: eventId, simulated: true });
        return received.duplicate ? { message: "Duplicate event ignored." } : { message: "SIMULATED call turn.", reply: await received.reply };
      }
      const owner = config.phone.ownerNumber || SIMULATED_OWNER;
      const from = String(body.from || owner);
      if (from !== owner) {
        store.audit(newId("cor"), "simulation", "sms.ignored", `Sender is not the verified owner (from ${maskPhone(from)})`);
        return { message: "SIMULATED text ignored: the sender is not the verified owner. No reply is sent." };
      }
      const result = acceptSms(ctx, orchestrator, { from, to: config.phone.assistantNumber, body: text(body.text, "text", 1600), providerEventId: eventId, provider: "simulation" });
      if (!result.accepted) return { message: `SIMULATED text ignored: ${result.reason}.` };
      if (result.duplicate) return { message: "Duplicate message ignored." };
      return { message: "SIMULATED inbound text processed.", reply: await result.reply };
    }],
    ["GET", /^\/export$/, () => store.exportAll()],
    ["POST", /^\/delete-data$/, async (body) => {
      if (body.confirm !== "DELETE") throw new HttpError(400, "Deletion needs confirm: DELETE.");
      for (const job of store.jobs(undefined, 1000)) await jobs.cancel(job.id);
      store.deleteAllData();
      fs.rmSync(paths.workspaces(), { recursive: true, force: true });
      fs.rmSync(paths.workerHome(), { recursive: true, force: true });
      fs.rmSync(paths.tmp(), { recursive: true, force: true });
      ensureDirs();
      for (const [id, title] of Object.entries(FIXED_CONVERSATIONS)) store.createConversation(title, id);
      ctx.bus.emit({ type: "changed", what: "status" });
      return { message: "Deleted stored conversations, events, jobs, approvals, schedules and job folders. Configuration and logs remain." };
    }],
    ["POST", /^\/shutdown$/, () => {
      setTimeout(() => void close().then(() => process.exit(0)), 100);
      return { message: "Stopping." };
    }],
  ];

  const authorised = (request: IncomingMessage): boolean => {
    // The Host check blocks DNS-rebinding; the bearer token blocks other local callers.
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(String(request.headers.host))) return false;
    const given = Buffer.from(String(request.headers.authorization ?? ""));
    const wanted = Buffer.from(`Bearer ${token}`);
    return given.length === wanted.length && crypto.timingSafeEqual(given, wanted);
  };

  const server = http.createServer(async (request, response) => {
    const send = (code: number, body: unknown) => {
      response.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      response.end(JSON.stringify(body ?? null));
    };
    try {
      if (!authorised(request)) return send(401, { error: "Not authorised." });
      const url = new URL(request.url ?? "/", "http://daemon");
      if (request.method === "GET" && url.pathname === "/events") {
        response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
        response.write(": connected\n\n");
        const off = ctx.bus.on((signal) => response.write(`data: ${JSON.stringify(signal)}\n\n`));
        const beat = setInterval(() => response.write(": beat\n\n"), 15_000);
        streams.add(response);
        request.on("close", () => {
          off();
          clearInterval(beat);
          streams.delete(response);
        });
        return;
      }
      for (const [method, pattern, handler] of routes) {
        const match = url.pathname.match(pattern);
        if (request.method !== method || !match) continue;
        const body = method === "POST" ? await readJson(request) : {};
        return send(200, await handler(body, url, match[1] ?? ""));
      }
      send(404, { error: "Unknown request." });
    } catch (error) {
      const code = error instanceof HttpError ? error.code : 400;
      log("warn", "daemon request failed", { error: errorText(error), path: request.url ?? "" });
      send(code, { error: errorText(error) });
    }
  });
  server.requestTimeout = 0;

  async function close(): Promise<void> {
    if (closing) return;
    closing = true;
    scheduler.stop();
    jobs.shutdown();
    await gateway?.close();
    for (const stream of streams) stream.end();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    fs.rmSync(paths.daemonInfo(), { force: true });
    store.close();
    log("info", "daemon stopped");
  }

  // Binding the port first means a second daemon fails here before touching any state.
  await new Promise<void>((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) =>
      reject(error.code === "EADDRINUSE" ? new Error(`Port ${port} is in use. Is a daemon already running? Change daemon.port if not.`) : error),
    );
    server.listen(port, "127.0.0.1", () => resolve());
  });
  store.markInterruptedSends();
  jobs.recover();
  ctx.approvals.expire();
  orchestrator.recover();
  try {
    gateway = await startGateway(ctx, orchestrator);
  } catch (error) {
    const detail = `Could not start: ${errorText(error)}`;
    gateway = { status: () => ({ mode: "off", ready: false, detail }), close: async () => {} };
  }
  fs.writeFileSync(paths.daemonInfo(), JSON.stringify({ pid: process.pid, port, token, startedAt }), { mode: 0o600 });
  jobs.start();
  scheduler.start();
  log("info", "daemon started", { port, simulation: config.simulation });
  return { port, close };
}
