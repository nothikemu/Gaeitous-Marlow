// Approvals are bound to one exact user, tool, argument set, target and expiry, and can be used once.
import crypto from "node:crypto";
import type { Store } from "../storage/store.ts";
import { newId, now } from "../storage/store.ts";
import type { ActionClass, Approval } from "../types.ts";
import { errorText, sanitize } from "../redact.ts";
import { actionHash } from "./actions.ts";

export type ApprovalExecutor = (approval: Approval) => Promise<string>;

export interface ProposedAction {
  tool: string;
  actionClass: ActionClass;
  args: Record<string, unknown>;
  target: string;
  preview: string;
  conversationId: string | null;
  jobId?: string | null;
}

export class ApprovalService {
  private executors = new Map<string, ApprovalExecutor>();
  private listeners: ((approval: Approval) => void)[] = [];
  private store: Store;
  private expiryMinutes: number;

  constructor(store: Store, expiryMinutes: number) {
    this.store = store;
    this.expiryMinutes = expiryMinutes;
  }

  register(tool: string, executor: ApprovalExecutor): void {
    this.executors.set(tool, executor);
  }

  onChange(listener: (approval: Approval) => void): void {
    this.listeners.push(listener);
  }

  private changed(id: string): void {
    const approval = this.store.approval(id);
    if (approval) for (const listener of this.listeners) listener(approval);
  }

  propose(action: ProposedAction): Approval {
    const userId = this.store.userId();
    const expiresAt = new Date(Date.now() + this.expiryMinutes * 60_000).toISOString();
    const jobId = action.jobId ?? null;
    const approval: Approval = {
      id: newId("apr"),
      code: String(crypto.randomInt(0, 100_000_000)).padStart(8, "0"),
      userId,
      conversationId: action.conversationId,
      jobId,
      tool: action.tool,
      actionClass: action.actionClass,
      args: action.args,
      argsHash: actionHash({ userId, tool: action.tool, args: action.args, target: action.target, expiresAt, jobId }),
      target: action.target,
      preview: action.preview,
      status: "pending",
      createdAt: now(),
      expiresAt,
      decidedAt: null,
      decidedVia: null,
      result: null,
    };
    this.store.insertApproval(approval);
    this.store.audit(approval.id, "assistant", "approval.requested", `${approval.tool} (${approval.actionClass})`);
    this.changed(approval.id);
    return approval;
  }

  expire(): void {
    for (const id of this.store.expireApprovals()) {
      this.store.audit(id, "system", "approval.expired", "");
      this.changed(id);
    }
  }

  /** `idOrCode` is an approval id or the one-time code. `via` records where the owner decided. */
  async decide(idOrCode: string, decision: "approve" | "reject", via: string): Promise<{ ok: boolean; message: string }> {
    this.expire();
    const approval = this.store.approval(idOrCode.trim());
    if (!approval) return { ok: false, message: "No pending action matches that id or code." };
    if (approval.status !== "pending") return { ok: false, message: `That action is already ${approval.status}.` };
    if (approval.userId !== this.store.userId()) return { ok: false, message: "That approval belongs to a different user." };

    if (decision === "reject") {
      if (!this.store.moveApproval(approval.id, "pending", "rejected", via)) return { ok: false, message: "That action was just decided." };
      this.store.audit(approval.id, via, "approval.rejected", approval.tool);
      this.changed(approval.id);
      return { ok: true, message: `Rejected ${approval.id}. Nothing was done.` };
    }

    const expected = actionHash({ userId: approval.userId, tool: approval.tool, args: approval.args, target: approval.target, expiresAt: approval.expiresAt, jobId: approval.jobId });
    if (expected !== approval.argsHash) {
      this.store.moveApproval(approval.id, "pending", "rejected", "system", "The stored action no longer matches what was previewed.");
      this.changed(approval.id);
      return { ok: false, message: "The action changed after it was previewed, so it was rejected." };
    }
    const executor = this.executors.get(approval.tool);
    if (!executor) return { ok: false, message: `No executor is available for ${approval.tool}.` };
    if (!this.store.moveApproval(approval.id, "pending", "approved", via)) return { ok: false, message: "That action was just decided." };
    this.store.audit(approval.id, via, "approval.approved", approval.tool);
    this.changed(approval.id);

    try {
      const result = sanitize(await executor(approval), 600);
      this.store.moveApproval(approval.id, "approved", "executed", null, result);
      this.store.audit(approval.id, "system", "action.executed", approval.tool);
      this.changed(approval.id);
      return { ok: true, message: result };
    } catch (error) {
      // Never retried: a failed external write may still have happened.
      const message = errorText(error);
      this.store.moveApproval(approval.id, "approved", "failed", null, message);
      this.store.audit(approval.id, "system", "action.failed", `${approval.tool}: ${message}`);
      this.changed(approval.id);
      return { ok: false, message: `The approved action failed and was not retried: ${message}` };
    }
  }
}
