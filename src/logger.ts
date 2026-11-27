import fs from "node:fs";
import path from "node:path";
import { paths } from "./paths.ts";
import { sanitize } from "./redact.ts";

type Level = "info" | "warn" | "error";
const PRIVATE_KEYS = /^(text|body|content|prompt|token|secret|key|authorization|password|args|payload|preview)$/i;
const MAX_BYTES = 5 * 1024 * 1024;

/** One JSON object per line. Message content and credentials are never written. */
export function log(level: Level, message: string, fields: Record<string, unknown> = {}): void {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (PRIVATE_KEYS.test(key)) continue;
    safe[key] = typeof value === "string" ? sanitize(value) : value;
  }
  const line = JSON.stringify({ ts: new Date().toISOString(), level, msg: sanitize(message), ...safe });
  try {
    const file = path.join(paths.logs(), "marlow.log");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file) && fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, `${file}.1`);
    fs.appendFileSync(file, `${line}\n`);
  } catch {
    // Logging must never take the assistant down.
  }
}
