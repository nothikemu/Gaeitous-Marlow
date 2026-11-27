// The only part meant to be reachable from the internet, through a tunnel or host the owner sets up.
// It verifies Twilio's signature, records the event and returns quickly; it exposes nothing else.
import crypto from "node:crypto";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import twilio from "twilio";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";
import { secret } from "../config.ts";
import type { Context } from "../core/context.ts";
import type { Orchestrator } from "../core/orchestrator.ts";
import { log } from "../logger.ts";
import { speakable } from "../providers/speech/index.ts";
import { errorText } from "../redact.ts";
import { newId, now } from "../storage/store.ts";
import type { OutboundStatus, ProviderStatus } from "../types.ts";
import { acceptSms } from "./inbound.ts";

const MAX_BODY = 64 * 1024;
const TOKEN_TTL = 2 * 60_000;

export interface Gateway {
  status(): ProviderStatus;
  close(): Promise<void>;
}

const xml = (text: string) => text.replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c]!);

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error("too large"));
        request.destroy();
      } else chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function reply(response: ServerResponse, code: number, twiml = ""): void {
  response.writeHead(code, { "Content-Type": twiml ? "text/xml" : "text/plain", "Cache-Control": "no-store" });
  response.end(twiml || http.STATUS_CODES[code]);
}

const off = (detail: string): Gateway => ({ status: () => ({ mode: "off", ready: false, detail }), close: async () => {} });

export async function startGateway(ctx: Context, orchestrator: Orchestrator): Promise<Gateway> {
  const { config, store, bus } = ctx;
  const settings = config.webhooks;
  if (!settings.enabled) return off("Disabled (webhooks.enabled is false). Nothing is exposed.");
  const authToken = secret("TWILIO_AUTH_TOKEN");
  const base = settings.publicBaseUrl.replace(/\/$/, "");
  if (!authToken || !base) return off("Not configured: needs TWILIO_AUTH_TOKEN and webhooks.publicBaseUrl.");
  const socketBase = base.replace(/^https:/, "wss:");
  const callTokens = new Map<string, { callSid: string; expires: number; intro: string }>();
  const owner = () => config.phone.ownerNumber;

  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://gateway");
      if (request.method !== "POST" || !url.pathname.startsWith("/twilio/")) return reply(response, 404);
      if (!String(request.headers["content-type"] ?? "").startsWith("application/x-www-form-urlencoded")) return reply(response, 415);
      const params = Object.fromEntries(new URLSearchParams(await readBody(request)));
      const signature = String(request.headers["x-twilio-signature"] ?? "");
      if (!signature || !twilio.validateRequest(authToken, signature, `${base}${request.url}`, params)) {
        log("warn", "webhook signature rejected", { path: url.pathname });
        return reply(response, 403);
      }

      if (url.pathname === "/twilio/sms") {
        if (!/^(SM|MM)[0-9a-f]{32}$/i.test(params.MessageSid ?? "") || typeof params.From !== "string") return reply(response, 400);
        // Recorded synchronously (deduplicated by MessageSid); the model runs after we have answered Twilio.
        const result = acceptSms(ctx, orchestrator, { from: params.From, to: params.To ?? "", body: params.Body ?? "", providerEventId: params.MessageSid!, provider: "twilio" });
        if (result.accepted) result.reply.catch((error) => log("error", "sms processing failed", { error: errorText(error) }));
        return reply(response, 200, "<Response/>");
      }

      if (url.pathname === "/twilio/status") {
        const sid = params.MessageSid ?? params.CallSid ?? "";
        const state = params.MessageStatus ?? params.CallStatus ?? "";
        const map: Record<string, OutboundStatus> = { sent: "sent", delivered: "delivered", completed: "delivered", undelivered: "failed", failed: "failed", busy: "failed", "no-answer": "failed", canceled: "failed" };
        const status = map[state];
        if (sid && status && store.setOutboundByProviderId(sid, status, status === "failed" ? `Provider reported ${state}.` : "") && status === "failed") {
          bus.emit({ type: "notice", level: "error", text: `A ${params.CallSid ? "call" : "text"} did not get through (${state}).` });
        }
        return reply(response, 200, "<Response/>");
      }

      if (url.pathname === "/twilio/voice") {
        const outgoing = String(params.Direction ?? "").startsWith("outbound");
        const party = outgoing ? params.To : params.From;
        const refused = `<Response><Say>This number is private.</Say><Hangup/></Response>`;
        if (!params.CallSid || !owner() || party !== owner() || (!outgoing && !config.phone.acceptInboundCalls) || store.flag("paused")) {
          store.audit(newId("cor"), "twilio", "call.refused", outgoing ? "outgoing" : "incoming");
          return reply(response, 200, refused);
        }
        const eventId = newId("evt");
        const fresh = store.insertEvent({
          id: eventId, correlationId: newId("cor"), userId: store.userId(), conversationId: "phone", channel: "call", direction: "inbound",
          type: "call.started", provider: "twilio-voice", providerEventId: params.CallSid, text: "", payload: {}, simulated: false, createdAt: now(),
        });
        if (!fresh) return reply(response, 200, refused);
        // A lifecycle record, not a request: it must never be replayed as a message after a restart.
        store.setEventStatus(eventId, "done");
        const token = crypto.randomBytes(24).toString("base64url");
        callTokens.set(token, { callSid: params.CallSid, expires: Date.now() + TOKEN_TTL, intro: outgoing ? (url.searchParams.get("intro") ?? "") : "" });
        const intro = callTokens.get(token)!.intro;
        const greeting = `Hi, this is ${config.assistant.name}, your AI assistant. ${intro || "How can I help?"}`;
        return reply(response, 200, `<Response><Connect><ConversationRelay url="${xml(`${socketBase}/twilio/relay?token=${token}`)}" welcomeGreeting="${xml(greeting)}"/></Connect></Response>`);
      }
      return reply(response, 404);
    } catch (error) {
      log("warn", "webhook request failed", { error: errorText(error) });
      if (!response.headersSent) reply(response, 400);
    }
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;

  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY });
  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", "http://gateway");
    const token = url.searchParams.get("token") ?? "";
    const ticket = callTokens.get(token);
    callTokens.delete(token); // one use only
    const signature = String(request.headers["x-twilio-signature"] ?? "");
    const candidates = [`${socketBase}${request.url}`, `${socketBase}${request.url}/`, `${base}${request.url}`];
    const signed = !!signature && candidates.some((candidate) => twilio.validateRequest(authToken, signature, candidate, {}));
    if (url.pathname !== "/twilio/relay" || !ticket || ticket.expires < Date.now() || !signed) {
      log("warn", "relay connection rejected", { hadTicket: !!ticket, signed });
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    sockets.handleUpgrade(request, socket, head, (ws) => handleCall(ws, ticket.callSid));
  });

  function handleCall(ws: WebSocket, callSid: string): void {
    let ready = false;
    let heard = "";
    let turn = 0;
    const say = (token: string) => ws.readyState === ws.OPEN && ws.send(JSON.stringify({ type: "text", token, last: true }));
    const hangUp = (message: string) => {
      say(message);
      setTimeout(() => ws.readyState === ws.OPEN && ws.send(JSON.stringify({ type: "end" })), 2500);
    };
    const limit = setTimeout(() => hangUp("We've reached the call time limit. Goodbye."), settings.maxCallMinutes * 60_000);
    const idle = setTimeout(() => !ready && ws.close(), 15_000);

    ws.on("message", (data) => {
      let message: Record<string, any>;
      try {
        message = JSON.parse(data.toString());
      } catch {
        return ws.close(1003);
      }
      if (message.type === "setup") {
        ready = message.callSid === callSid;
        if (!ready) ws.close(1008);
        return;
      }
      if (!ready) return;
      if (message.type === "interrupt") {
        turn++; // the caller spoke over us: drop the pending reply
        orchestrator.cancel("phone");
      } else if (message.type === "error") {
        log("warn", "relay error", { description: String(message.description ?? "") });
        bus.emit({ type: "notice", level: "error", text: "The phone call reported a speech error." });
      } else if (message.type === "prompt") {
        heard += String(message.voicePrompt ?? "");
        if (message.last === false) return;
        const text = heard.trim();
        heard = "";
        if (!text) return;
        if (/^(stop|goodbye|bye|hang up)\W*$/i.test(text)) return hangUp("Okay, goodbye.");
        const mine = ++turn;
        orchestrator.receive({ channel: "call", text, provider: "twilio-relay", payload: { callSid } }).reply
          .then((answer) => mine === turn && say(speakable(answer, config).slice(0, 1500)))
          .catch((error) => {
            log("error", "call turn failed", { error: errorText(error) });
            say("Sorry, something went wrong. Please check the terminal.");
          });
      }
    });
    ws.on("close", (code) => {
      clearTimeout(limit);
      clearTimeout(idle);
      orchestrator.cancel("phone");
      bus.emit({ type: "notice", level: ready && code === 1000 ? "info" : "warn", text: ready ? "Phone call ended." : "A phone call failed to connect." });
    });
    ws.on("error", (error) => log("warn", "relay socket error", { error: errorText(error) }));
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(settings.port, settings.host, () => resolve());
  });
  return {
    status: () => ({ mode: config.simulation ? "simulated" : "live", ready: true, detail: `Listening on ${settings.host}:${settings.port}; expects ${base} to forward here.` }),
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of sockets.clients) client.terminate();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
