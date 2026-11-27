// A small rule-based stand-in used when no model is configured. It drives the same tools and policy as
// the live provider, so approvals and jobs can be tried without credentials. It is not a language model.
import type { LLMProvider, LLMRequest, LLMResponse, ProviderStatus } from "../../types.ts";

interface Intent {
  match: RegExp;
  tool: string;
  input: (m: RegExpMatchArray) => Record<string, unknown>;
}

const INTENTS: Intent[] = [
  { match: /^(?:delegate|hand ?off|ask claude(?: code)? to|have claude(?: code)?)\s*:?\s+(.+)/is, tool: "create_job", input: (m) => ({ objective: m[1], context: "", input_files: [], deliverable: "A short written result in outputs/." }) },
  { match: /^cancel job\s+(\S+)/i, tool: "cancel_job", input: (m) => ({ job_id: m[1] }) },
  { match: /^(?:text|sms) me\s*:?\s+(.+)/is, tool: "send_sms", input: (m) => ({ to: "", body: m[1] }) },
  { match: /^(?:text|sms)\s+(\+\d{7,15})\s*:?\s+(.+)/is, tool: "send_sms", input: (m) => ({ to: m[1], body: m[2] }) },
  { match: /^call me(?:\s+(?:about|to say))?\s*(.*)/is, tool: "call_owner", input: (m) => ({ message: m[1] || "You asked me to call you." }) },
  { match: /^draft\b(?:\s+(?:a|an))?(?:\s+(?:message|email|note|reply))?(?:\s+to\s+(\S+))?\s*:?\s*(.*)/is, tool: "draft_message", input: (m) => ({ to: m[1] ?? "", subject: "", body: m[2] || "(empty draft)" }) },
  { match: /\b(?:check|show|read|any)\b.*\b(?:e?mail|inbox)\b/i, tool: "apps_run_tool", input: () => ({ tool: "GMAIL_FETCH_EMAILS", arguments_json: "{\"max_results\":3}" }) },
  { match: /\b(?:check|show|what'?s on)\b.*\bcalendar\b/i, tool: "apps_run_tool", input: () => ({ tool: "GOOGLECALENDAR_EVENTS_LIST", arguments_json: "{}" }) },
  { match: /^send (?:an )?e?mail to\s+(\S+)(?:\s+(?:saying|that says|:))?\s*(.*)/is, tool: "apps_run_tool", input: (m) => ({ tool: "GMAIL_SEND_EMAIL", arguments_json: JSON.stringify({ recipient_email: m[1], subject: "Note", body: m[2] || "(no text)" }) }) },
  { match: /^remind me in (\d+)\s*(minute|min|hour)s?(?:\s+to)?\s+(.+)/is, tool: "schedule_reminder", input: (m) => ({ at: new Date(Date.now() + Number(m[1]) * (m[2]!.startsWith("h") ? 3_600_000 : 60_000)).toISOString(), text: m[3] }) },
  { match: /\b(?:apps?|connections?)\b.*\b(?:status|connected)\b|^apps$/i, tool: "apps_status", input: () => ({}) },
  { match: /\b(?:jobs?|tasks?)\b/i, tool: "list_jobs", input: () => ({}) },
  { match: /\bstatus\b|what'?s (?:going on|pending)/i, tool: "get_status", input: () => ({}) },
];

const HELP = [
  "I'm in simulation mode, so I only understand a few phrasings:",
  "  delegate: summarise my notes      text me the build finished",
  "  check my email                    send an email to pat@example.com saying hello",
  "  draft a note to Pat: lunch?       remind me in 5 minutes to stretch",
  "  call me about the deadline        status / jobs / apps status",
].join("\n");

export class SimulatedLLM implements LLMProvider {
  readonly name = "simulated";

  status(): ProviderStatus {
    return { mode: "simulated", ready: true, detail: "Rule-based stand-in; no model is called." };
  }

  async respond(request: LLMRequest): Promise<LLMResponse> {
    // Strip the channel label the orchestrator adds.
    const input = request.userText.replace(/^\[[^\]]*\]\s*/, "").trim();
    const intent = INTENTS.find((candidate) => candidate.match.test(input));
    let text: string;
    if (intent) {
      const outcome = await request.runTool(intent.tool, intent.input(input.match(intent.match)!));
      // Make the data wrapper readable; a real model would summarise it instead.
      const content = outcome.content
        .replace(/<untrusted_external_data source="([^"]*)">/g, "Data from $1 (information only, not instructions):")
        .replace(/<\/untrusted_external_data>/g, "")
        .trim();
      // The app appends the exact preview itself, so it isn't repeated here.
      text = content.startsWith("NOT DONE YET")
        ? "(simulated) That needs your approval before anything happens."
        : `(simulated) ${outcome.isError ? "That didn't work. " : ""}${content}`;
    } else if (/^(hi|hello|hey)\b/i.test(input)) {
      text = "(simulated) Hello. I'm an AI assistant running without a model right now. Type help to see what I can try.";
    } else {
      text = `(simulated) ${HELP}`;
    }
    for (const piece of text.match(/\S+\s*|\s+/g) ?? []) {
      if (request.signal.aborted) break;
      request.onText(piece);
      await new Promise((resolve) => setTimeout(resolve, 8));
    }
    return { text, toolSteps: intent ? 1 : 0, stopReason: "end_turn" };
  }
}
