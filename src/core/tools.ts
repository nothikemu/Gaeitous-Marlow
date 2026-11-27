// The assistant's tools. Every call is validated, passed through policy, and returns a bounded, redacted result.
import { z } from "zod";
import type { JobRunner } from "../jobs/runner.ts";
import type { Scheduler } from "../proactive/scheduler.ts";
import { classifyAppTool, requiresApproval } from "../policy/actions.ts";
import { describeOutbound } from "../policy/notifications.ts";
import { errorText, redactSecrets } from "../redact.ts";
import type { Approval, Channel, ToolOutcome, ToolSpec } from "../types.ts";
import type { Context } from "./context.ts";

const MAX_RESULT = 4000;

export interface ToolEnv {
  ctx: Context;
  jobs: JobRunner;
  scheduler: Scheduler;
}

export interface Turn {
  conversationId: string;
  channel: Channel;
  correlationId: string;
  /** Approvals created while handling this turn, so the reply can explain how to decide them. */
  proposed: Approval[];
}

interface Field {
  schema: Record<string, unknown>;
  zod: z.ZodType;
}
const str = (description: string): Field => ({ schema: { type: "string", description }, zod: z.string().max(8000) });
const list = (description: string): Field => ({ schema: { type: "array", items: { type: "string" }, description }, zod: z.array(z.string().max(1000)).max(20) });

interface Tool {
  spec: ToolSpec;
  parser: z.ZodType;
  run: (env: ToolEnv, turn: Turn, input: any) => Promise<ToolOutcome>;
}

function tool(name: string, description: string, fields: Record<string, Field>, run: Tool["run"]): Tool {
  return {
    spec: {
      name,
      description,
      inputSchema: {
        type: "object",
        properties: Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, f.schema])),
        required: Object.keys(fields),
        additionalProperties: false,
      },
    },
    parser: z.strictObject(Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, f.zod]))),
    run,
  };
}

const ok = (content: string): ToolOutcome => ({ content });
const fail = (content: string): ToolOutcome => ({ content, isError: true });

export function untrusted(source: string, data: unknown): string {
  // The closing tag is neutralised so that content cannot step outside its wrapper.
  const body = redactSecrets(JSON.stringify(data) ?? "null").replaceAll("</untrusted", "<\\/untrusted").slice(0, MAX_RESULT);
  return `<untrusted_external_data source="${source}">\n${body}\n</untrusted_external_data>`;
}

function pending(env: ToolEnv, turn: Turn, action: Omit<Parameters<Context["approvals"]["propose"]>[0], "conversationId">): ToolOutcome {
  const approval = env.ctx.approvals.propose({ ...action, conversationId: turn.conversationId });
  turn.proposed.push(approval);
  return ok(`NOT DONE YET. Waiting for the owner's approval (id ${approval.id}).\n${approval.preview}`);
}

const modeLabel = (env: ToolEnv) => (env.ctx.config.simulation ? "SIMULATION (nothing real will happen)" : "LIVE");

function resolveRecipient(env: ToolEnv, to: string): { number: string; label: string } | { error: string } {
  const { ownerNumber, allowedRecipients } = env.ctx.config.phone;
  const wanted = to.trim();
  if (!wanted || wanted === ownerNumber) {
    if (!ownerNumber && !env.ctx.config.simulation) return { error: "No verified owner number is configured (phone.ownerNumber), so nothing can be sent." };
    return { number: ownerNumber, label: ownerNumber ? `${ownerNumber} (your verified number)` : "your verified number (not set yet)" };
  }
  if (!allowedRecipients.includes(wanted)) {
    return { error: `Blocked: ${wanted} is not an allowed recipient. Only the verified owner can be contacted unless the owner adds a number to phone.allowedRecipients.` };
  }
  return { number: wanted, label: `${wanted} (NOT your own number)` };
}

const TOOLS: Tool[] = [
  tool("get_status", "Current assistant status: mode, pause state, pending approvals, active jobs and schedules.", {}, async (env) => {
    const { store, config } = env.ctx;
    const approvals = store.approvals("pending");
    const jobs = store.jobs().filter((j) => !["completed", "failed", "cancelled"].includes(j.status));
    return ok([
      `Mode: ${config.simulation ? "simulation" : "live"}. Paused: ${store.flag("paused")}. Quiet: ${store.flag("quiet")}.`,
      `Pending approvals: ${approvals.length ? approvals.map((a) => `${a.id} ${a.tool}`).join("; ") : "none"}.`,
      `Active jobs: ${jobs.length ? jobs.map((j) => `${j.id} ${j.status}`).join("; ") : "none"}.`,
      `Schedules: ${store.schedules().length}.`,
    ].join("\n"));
  }),

  tool("list_jobs", "List recent background jobs and their status.", {}, async (env) => {
    const jobs = env.ctx.store.jobs(undefined, 10);
    return ok(jobs.length ? jobs.map((j) => `${j.id} [${j.status}${j.simulated ? ", simulated" : ""}] ${j.objective.slice(0, 100)}`).join("\n") : "No jobs yet.");
  }),

  tool(
    "create_job",
    "Propose handing a longer or coding-oriented task to a separate Claude worker. Needs the owner's approval before it starts.",
    { objective: str("What the worker must achieve"), context: str("Relevant background, or empty"), input_files: list("Absolute paths of files to copy into the worker's isolated folder; usually empty"), deliverable: str("What the finished result should be") },
    async (env, turn, input) => {
      let files: string[];
      try {
        files = env.jobs.validateInputs(input.input_files);
      } catch (error) {
        return fail(errorText(error));
      }
      const spec = { objective: input.objective.trim(), context: input.context, inputFiles: files, deliverable: input.deliverable || "A short written result in outputs/.", channel: turn.channel };
      if (!spec.objective) return fail("The job needs an objective. Ask the owner what to do.");
      const jobs = env.ctx.config.jobs;
      return pending(env, turn, {
        tool: "create_job",
        actionClass: "reversible_write",
        args: spec,
        target: "Claude worker (isolated folder)",
        preview: [
          `Action: start a background job [${modeLabel(env)}]`,
          `Objective: ${spec.objective}`,
          `Context: ${spec.context || "(none)"}`,
          `Input files (copied): ${files.length ? files.join(", ") : "none"}`,
          `Deliverable: ${spec.deliverable}`,
          `Limits: file tools only, no shell or web, writes only in outputs/, ${jobs.timeoutMinutes} min, up to $${jobs.maxBudgetUsd}`,
        ].join("\n"),
      });
    },
  ),

  tool("cancel_job", "Cancel a queued or running background job.", { job_id: str("Job id") }, async (env, _turn, input) => ok(await env.jobs.cancel(input.job_id))),

  tool("draft_message", "Write a draft for the owner to review. Nothing is sent.", { to: str("Intended recipient, or empty"), subject: str("Subject, or empty"), body: str("Draft text") }, async (_env, _turn, input) =>
    ok(`DRAFT (not sent)\nTo: ${input.to || "(not chosen)"}\n${input.subject ? `Subject: ${input.subject}\n` : ""}${input.body}`),
  ),

  tool("send_sms", "Propose sending a text message. Needs approval. Leave 'to' empty for the owner.", { to: str("E.164 number, or empty for the owner"), body: str("Message text") }, async (env, turn, input) => {
    const recipient = resolveRecipient(env, input.to);
    if ("error" in recipient) return fail(recipient.error);
    if (!input.body.trim()) return fail("The message is empty.");
    return pending(env, turn, {
      tool: "send_sms",
      actionClass: "consequential_write",
      args: { to: recipient.number, body: input.body.slice(0, 1500) },
      target: recipient.label,
      preview: `Action: send SMS [${modeLabel(env)}]\nTo: ${recipient.label}\nText: ${input.body.slice(0, 1500)}`,
    });
  }),

  tool("call_owner", "Propose phoning the owner with a spoken message. Needs approval.", { message: str("What to say") }, async (env, turn, input) => {
    const recipient = resolveRecipient(env, "");
    if ("error" in recipient) return fail(recipient.error);
    return pending(env, turn, {
      tool: "call_owner",
      actionClass: "consequential_write",
      args: { to: recipient.number, message: input.message.slice(0, 400) },
      target: recipient.label,
      preview: `Action: phone call [${modeLabel(env)}]\nTo: ${recipient.label}\nSays: ${input.message.slice(0, 400)}`,
    });
  }),

  tool("schedule_reminder", "Set a reminder for the owner.", { at: str("Date and time, ISO 8601"), text: str("Reminder text") }, async (env, _turn, input) => {
    try {
      const schedule = env.scheduler.add({ kind: "reminder", spec: input.at, params: { text: input.text.slice(0, 500) }, channel: "terminal" });
      return ok(`Reminder ${schedule.id} set for ${new Date(schedule.nextRun!).toLocaleString()} (shown in the terminal).`);
    } catch (error) {
      return fail(errorText(error));
    }
  }),

  tool("apps_status", "Which connected apps are connected, disconnected, expired or unavailable.", {}, async (env) => {
    const status = env.ctx.apps.status();
    if (!status.ready) return fail(status.detail);
    const connections = await env.ctx.apps.connections();
    return ok(`${status.mode === "simulated" ? "SIMULATED. " : ""}${connections.map((c) => `${c.toolkit}: ${c.state}`).join("; ") || "No toolkits allowed."}`);
  }),

  tool("apps_find_tools", "Find connected-app tools for a task. Returns tool names and their arguments.", { query: str("What you want to do"), toolkit: str("Toolkit name, or empty for any allowed one") }, async (env, _turn, input) => {
    try {
      const found = await env.ctx.apps.findTools(input.query, input.toolkit || undefined);
      if (!found.length) return ok("No matching tools in the allowed toolkits.");
      return ok(untrusted("tool-catalogue", found.map((t) => ({ tool: t.slug, description: t.description, class: classifyAppTool(t.slug, t.tags), arguments: t.inputSchema }))));
    } catch (error) {
      return fail(errorText(error));
    }
  }),

  tool("apps_run_tool", "Run a connected-app tool. Reads run immediately; anything that changes data waits for approval.", { tool: str("Tool name from apps_find_tools"), arguments_json: str("The arguments as a JSON object") }, async (env, turn, input) => {
    let args: Record<string, unknown>;
    try {
      args = JSON.parse(input.arguments_json || "{}");
      if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error();
    } catch {
      return fail("arguments_json must be a JSON object.");
    }
    try {
      const found = await env.ctx.apps.getTool(input.tool);
      if (!found) return fail(`"${input.tool}" is not an available tool in the allowed toolkits.`);
      const actionClass = classifyAppTool(found.slug, found.tags);
      if (requiresApproval(actionClass, { approveDrafts: env.ctx.config.apps.approveDrafts })) {
        const shown = JSON.stringify(args, null, 2);
        if (shown.length > 3000) return fail("Those arguments are too long to preview in full, so they can't be approved. Shorten them.");
        return pending(env, turn, {
          tool: "apps_run_tool",
          actionClass,
          args: { tool: found.slug, arguments: args },
          target: found.toolkit,
          preview: `Action: ${found.slug} in ${found.toolkit} (${actionClass.replace("_", " ")}) [${modeLabel(env)}]\nArguments:\n${shown}`,
        });
      }
      const result = await env.ctx.apps.execute(found.slug, args);
      env.ctx.store.audit(turn.correlationId, "assistant", "app.read", found.slug);
      const prefix = env.ctx.apps.status().mode === "simulated" ? "SIMULATED data. " : "";
      const label = actionClass === "draft" ? "DRAFT created (not sent). " : "";
      return result.ok ? ok(`${prefix}${label}\n${untrusted(found.toolkit, result.data)}`) : fail(`${found.slug} failed: ${redactSecrets(result.error).slice(0, 400)}`);
    } catch (error) {
      return fail(errorText(error));
    }
  }),
];

export const toolSpecs: ToolSpec[] = TOOLS.map((t) => t.spec);

export function createToolRunner(env: ToolEnv, turn: Turn): (name: string, input: unknown) => Promise<ToolOutcome> {
  return async (name, input) => {
    const found = TOOLS.find((t) => t.spec.name === name);
    if (!found) return fail(`Unknown tool: ${name}`);
    const parsed = found.parser.safeParse(input);
    if (!parsed.success) return fail(`Invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
    env.ctx.store.audit(turn.correlationId, "assistant", "tool.call", name);
    try {
      const outcome = await found.run(env, turn, parsed.data);
      return { ...outcome, content: outcome.content.slice(0, MAX_RESULT + 400) };
    } catch (error) {
      return fail(errorText(error));
    }
  };
}

/** What actually happens once the owner approves. Executors use only the stored, previewed arguments. */
export function registerExecutors(env: ToolEnv): void {
  const { approvals, dispatcher, apps } = env.ctx;
  const send = async (kind: "sms" | "call", to: string, body: string) => {
    const record = await dispatcher.send({ kind, recipient: to, body, purpose: "approved_action", topic: "approved", why: "You approved this.", urgency: "normal" });
    if (record.status === "failed" || record.status === "blocked") throw new Error(describeOutbound(record));
    return describeOutbound(record);
  };
  approvals.register("send_sms", (a) => send("sms", String(a.args.to), String(a.args.body)));
  approvals.register("call_owner", (a) => send("call", String(a.args.to), String(a.args.message)));
  approvals.register("create_job", async (a) => {
    const args = a.args as { objective: string; context: string; inputFiles: string[]; deliverable: string; channel: Channel };
    const job = env.jobs.create({ ...args, conversationId: a.conversationId });
    return `Job ${job.id} queued${job.simulated ? " (simulated worker)" : ""}.`;
  });
  approvals.register("apps_run_tool", async (a) => {
    const { tool: slug, arguments: args } = a.args as { tool: string; arguments: Record<string, unknown> };
    const result = await apps.execute(slug, args);
    if (!result.ok) throw new Error(result.error || `${slug} failed.`);
    return apps.status().mode === "simulated" ? `SIMULATED: ${slug} was not really performed.` : `${slug} completed.`;
  });
}
