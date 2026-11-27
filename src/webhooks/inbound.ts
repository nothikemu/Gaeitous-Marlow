// Sender checks shared by the live webhook and the simulator, so both follow the same rules.
import type { Context } from "../core/context.ts";
import type { Orchestrator, Received } from "../core/orchestrator.ts";
import { maskPhone } from "../redact.ts";
import { newId } from "../storage/store.ts";

export interface InboundSms {
  from: string;
  to: string;
  body: string;
  providerEventId: string;
  provider: "twilio" | "simulation";
}

export function acceptSms(ctx: Context, orchestrator: Orchestrator, sms: InboundSms): { accepted: false; reason: string } | ({ accepted: true } & Received) {
  const { ownerNumber, assistantNumber } = ctx.config.phone;
  const live = sms.provider === "twilio";
  const reject = (reason: string) => {
    ctx.store.audit(newId("cor"), sms.provider, "sms.ignored", `${reason} (from ${maskPhone(sms.from)})`);
    return { accepted: false as const, reason };
  };
  if (live && !ownerNumber) return reject("No verified owner number is configured");
  if (ownerNumber && sms.from !== ownerNumber) return reject("Sender is not the verified owner");
  if (live && assistantNumber && sms.to !== assistantNumber) return reject("Not addressed to the assistant's number");
  const received = orchestrator.receive({
    channel: "sms",
    text: sms.body.slice(0, 1600),
    provider: sms.provider,
    providerEventId: sms.providerEventId,
    payload: { from: sms.from },
    simulated: !live,
  });
  return { accepted: true, ...received };
}
