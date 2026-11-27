// Action classification. The policy lives in code; nothing a model or a message says can change it.
import crypto from "node:crypto";
import type { ActionClass } from "../types.ts";

const CONSEQUENTIAL = ["SEND", "DELETE", "REMOVE", "TRASH", "PUBLISH", "POST", "SHARE", "INVITE", "PAY", "PURCHASE", "BUY",
  "TRANSFER", "REPLY", "FORWARD", "MERGE", "REVOKE", "GRANT", "CANCEL", "DESTROY", "EMPTY", "PURGE", "PERMISSION", "DEPLOY", "CALL"];
const WRITES = ["CREATE", "UPDATE", "ADD", "SET", "MOVE", "EDIT", "PATCH", "MARK", "MODIFY", "ARCHIVE", "STAR", "INSERT", "APPEND",
  "RENAME", "COPY", "UPLOAD", "ENABLE", "DISABLE", "CLEAR", "RESPOND", "ACCEPT", "DECLINE", "QUICK", "IMPORT", "SUBSCRIBE"];
const READS = ["GET", "LIST", "SEARCH", "FETCH", "FIND", "READ", "COUNT", "CHECK", "LOOKUP", "VIEW", "RETRIEVE", "QUERY"];

/**
 * Classifies a connected-app tool from its slug (TOOLKIT_VERB_NOUN) and provider hints. Hints can only make the
 * result stricter, except that an explicit read-only hint is accepted when no write verb is present.
 * Anything unrecognised is treated as consequential.
 */
export function classifyAppTool(slug: string, tags: string[] = []): ActionClass {
  const words = slug.toUpperCase().split("_").slice(1);
  const has = (list: string[]) => words.some((w) => list.includes(w) || (w.endsWith("S") && list.includes(w.slice(0, -1))));
  if (tags.includes("destructiveHint")) return "consequential_write";
  // The first verb decides intent: CREATE_EMAIL_DRAFT is a draft, SEND_DRAFT is a send.
  if (words.includes("DRAFT") && !has(CONSEQUENTIAL) && has(["CREATE", "UPDATE"])) return "draft";
  const first = words.find((w) => CONSEQUENTIAL.includes(w) || WRITES.includes(w) || READS.includes(w));
  if (first && READS.includes(first) && !tags.some((t) => t === "createHint" || t === "updateHint")) {
    // Nouns such as "posts" or "shared" after a read verb are not actions.
    // A compound such as FIND_OR_CREATE does more than read, so it is not trusted as a read.
    return words.slice(words.indexOf(first) + 1).some((w) => w === "AND" || w === "OR") ? "consequential_write" : "read";
  }
  if (has(CONSEQUENTIAL)) return "consequential_write";
  if (has(WRITES)) return "reversible_write";
  return tags.includes("readOnlyHint") ? "read" : "consequential_write";
}

export function requiresApproval(actionClass: ActionClass, options: { approveDrafts?: boolean } = {}): boolean {
  if (actionClass === "read") return false;
  if (actionClass === "draft") return options.approveDrafts ?? false;
  return true;
}

/** Stable JSON so that the same action always hashes the same way. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export function actionHash(action: { userId: string; tool: string; args: unknown; target: string; expiresAt: string; jobId: string | null }): string {
  return crypto.createHash("sha256").update(canonical(action)).digest("hex");
}
