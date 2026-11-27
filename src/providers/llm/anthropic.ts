// Claude Messages API adapter with a bounded tool-use loop.
import Anthropic from "@anthropic-ai/sdk";
import type { Config } from "../../config.ts";
import { secret } from "../../config.ts";
import type { LLMProvider, LLMRequest, LLMResponse, ProviderStatus, ToolOutcome } from "../../types.ts";

type Params = Parameters<Anthropic["beta"]["messages"]["stream"]>[0];

export class AnthropicProvider implements LLMProvider {
  readonly name = "anthropic";
  private config: Config["llm"];
  private client: Anthropic;
  /** A custom base URL means a proxy or gateway, which may reject newer request fields. */
  private firstParty: boolean;

  constructor(config: Config["llm"]) {
    this.config = config;
    const baseURL = secret("ANTHROPIC_BASE_URL") || undefined;
    this.firstParty = !baseURL || new URL(baseURL).hostname === "api.anthropic.com";
    // API-key authentication only. A consumer subscription login is deliberately not picked up.
    this.client = new Anthropic({
      apiKey: secret("ANTHROPIC_API_KEY"),
      authToken: null,
      baseURL,
      maxRetries: 2,
      timeout: config.timeoutSeconds * 1000,
    });
  }

  status(): ProviderStatus {
    const via = this.firstParty ? "" : " via ANTHROPIC_BASE_URL (not Anthropic's API)";
    return { mode: "live", ready: true, detail: `Messages API, model ${this.config.model}${via}` };
  }

  async respond(request: LLMRequest): Promise<LLMResponse> {
    const messages: Params["messages"] = [
      ...request.history.map((m) => ({ role: m.role, content: m.text })),
      { role: "user" as const, content: request.userText },
    ];
    const tools: NonNullable<Params["tools"]> = request.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
      ...(this.firstParty ? { strict: true } : {}),
    }));
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(this.config.timeoutSeconds * 1000 * 2)]);
    let text = "";
    let toolSteps = 0;
    let dropped = 0;

    for (let turn = 0; turn <= this.config.maxToolSteps; turn++) {
      const params: Params = {
        model: this.config.model,
        max_tokens: this.config.maxTokens,
        system: request.system,
        messages,
        tools,
        ...(this.firstParty
          ? {
              output_config: { effort: this.config.effort },
              betas: ["server-side-fallback-2026-07-01"],
              fallbacks: "default" as const,
            }
          : {}),
      };
      let turnText = "";
      const stream = this.client.beta.messages.stream(params, { signal });
      stream.on("text", (delta) => {
        if (text && !turnText) request.onText("\n");
        turnText += delta;
        request.onText(delta);
      });
      let message: Awaited<ReturnType<typeof stream.finalMessage>>;
      try {
        message = await stream.finalMessage();
      } catch (error) {
        // Retry a dropped stream only if nothing was shown yet; API errors are surfaced as they are.
        if (error instanceof Anthropic.APIError || signal.aborted || turnText || dropped++ >= 2) throw error;
        turn--;
        continue;
      }
      if (turnText) text += (text ? "\n" : "") + turnText;
      const stop = message.stop_reason ?? "unknown";

      if (stop === "refusal") {
        return { text: text || "I can't help with that request.", toolSteps, stopReason: stop };
      }
      if (stop === "pause_turn") {
        messages.push({ role: "assistant", content: message.content });
        continue;
      }
      const calls = message.content.filter((block) => block.type === "tool_use");
      if (calls.length === 0) {
        const note = stop === "max_tokens" ? "\n(Reply cut off at the length limit.)" : "";
        return { text: (text + note).trim(), toolSteps, stopReason: stop };
      }
      if (stop === "max_tokens") {
        return { text: `${text}\nI ran out of room while preparing an action, so nothing was run. Please try a narrower request.`.trim(), toolSteps, stopReason: stop };
      }
      if (toolSteps >= this.config.maxToolSteps) break;
      toolSteps++;

      // The assistant turn is sent back unchanged, and all results go in one user message.
      messages.push({ role: "assistant", content: message.content });
      const results: { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean }[] = [];
      for (const call of calls) {
        if (call.type !== "tool_use") continue;
        const outcome: ToolOutcome = await request.runTool(call.name, call.input);
        results.push({ type: "tool_result", tool_use_id: call.id, content: outcome.content, ...(outcome.isError ? { is_error: true } : {}) });
      }
      messages.push({ role: "user", content: results });
    }
    return {
      text: `${text}\nI stopped after ${this.config.maxToolSteps} tool steps to stay within limits.`.trim(),
      toolSteps,
      stopReason: "tool_limit",
    };
  }
}

export function explainLLMError(error: unknown): string {
  if (error instanceof Anthropic.AuthenticationError) return "Claude rejected the API key. Check ANTHROPIC_API_KEY, then restart the daemon.";
  if (error instanceof Anthropic.PermissionDeniedError) return "Claude refused access for this key or model. Check the key's workspace and llm.model.";
  if (error instanceof Anthropic.NotFoundError) return "Claude could not find that model. Check llm.model in the configuration.";
  if (error instanceof Anthropic.RateLimitError) return "Claude is rate limiting this key. Wait a minute and try again.";
  if (error instanceof Anthropic.APIConnectionError) return "Could not reach Claude (network or timeout). Check your connection and try again.";
  if (error instanceof Anthropic.APIError) return `Claude returned an error (HTTP ${error.status}). Try again; details are in the log.`;
  if (error instanceof Error && error.name === "AbortError") return "That reply was cancelled or took too long.";
  return "Something went wrong while preparing the reply. Details are in the log.";
}
