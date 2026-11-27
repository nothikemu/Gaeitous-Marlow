// Phone adapters. Twilio is the live transport; the simulated one never contacts a number.
import crypto from "node:crypto";
import twilio from "twilio";
import type { Config } from "../../config.ts";
import { secret } from "../../config.ts";
import type { ProviderStatus, SendResult, TelephonyProvider } from "../../types.ts";

export class SimulatedPhone implements TelephonyProvider {
  readonly name = "simulated";
  status(): ProviderStatus {
    return { mode: "simulated", ready: true, detail: "No SMS or call leaves this computer." };
  }
  async sendSms(): Promise<SendResult> {
    return { providerId: `SIM-SMS-${crypto.randomBytes(4).toString("hex")}` };
  }
  async placeCall(): Promise<SendResult> {
    return { providerId: `SIM-CALL-${crypto.randomBytes(4).toString("hex")}` };
  }
}

export class UnconfiguredPhone implements TelephonyProvider {
  readonly name = "none";
  private reason: string;
  constructor(reason: string) {
    this.reason = reason;
  }
  status(): ProviderStatus {
    return { mode: "off", ready: false, detail: this.reason };
  }
  async sendSms(): Promise<SendResult> {
    throw new Error(this.reason);
  }
  async placeCall(): Promise<SendResult> {
    throw new Error(this.reason);
  }
}

const xml = (text: string) => text.replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c]!);

export class TwilioPhone implements TelephonyProvider {
  readonly name = "twilio";
  private config: Config;
  private client: ReturnType<typeof twilio>;

  constructor(config: Config) {
    this.config = config;
    this.client = twilio(secret("TWILIO_ACCOUNT_SID"), secret("TWILIO_AUTH_TOKEN"), { autoRetry: false, timeout: 20_000 });
  }

  status(): ProviderStatus {
    const live = [this.config.live.sms ? "SMS on" : "SMS off", this.config.live.calls ? "calls on" : "calls off"].join(", ");
    return { mode: "live", ready: true, detail: `Twilio (${live})` };
  }

  private statusCallback(): string | undefined {
    const base = this.config.webhooks.publicBaseUrl.replace(/\/$/, "");
    return this.config.webhooks.enabled && base ? `${base}/twilio/status` : undefined;
  }

  async sendSms(input: { to: string; body: string }): Promise<SendResult> {
    // A send is attempted exactly once; retrying could deliver the same text twice.
    const message = await this.client.messages.create({
      to: input.to,
      from: this.config.phone.assistantNumber,
      body: input.body,
      statusCallback: this.statusCallback(),
    });
    return { providerId: message.sid };
  }

  async placeCall(input: { to: string; spokenMessage: string }): Promise<SendResult> {
    const intro = `This is ${this.config.assistant.name}, your AI assistant. ${input.spokenMessage}`;
    const base = this.config.webhooks.publicBaseUrl.replace(/\/$/, "");
    // With a public gateway the call connects to the conversation relay; otherwise it is a one-way notice.
    const interactive = this.config.webhooks.enabled && base;
    const call = await this.client.calls.create({
      to: input.to,
      from: this.config.phone.assistantNumber,
      ...(interactive
        ? { url: `${base}/twilio/voice?intro=${encodeURIComponent(input.spokenMessage.slice(0, 400))}`, method: "POST" }
        : { twiml: `<Response><Say>${xml(intro)} This is a one-way notice. Goodbye.</Say><Hangup/></Response>` }),
      statusCallback: this.statusCallback(),
      timeLimit: this.config.webhooks.maxCallMinutes * 60,
      record: false,
    });
    return { providerId: call.sid };
  }
}

export function createPhone(config: Config): TelephonyProvider {
  if (config.simulation) return new SimulatedPhone();
  if (!secret("TWILIO_ACCOUNT_SID") || !secret("TWILIO_AUTH_TOKEN")) {
    return new UnconfiguredPhone("Not configured: set TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN.");
  }
  if (!config.phone.assistantNumber || !config.phone.ownerNumber) {
    return new UnconfiguredPhone("Not configured: set phone.assistantNumber and phone.ownerNumber.");
  }
  return new TwilioPhone(config);
}
