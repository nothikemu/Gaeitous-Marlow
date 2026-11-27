// SQLite-backed storage and job queue. All state transitions go through here.
import crypto from "node:crypto";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { paths } from "../paths.ts";
import type {
  Approval,
  ApprovalStatus,
  Channel,
  Conversation,
  Job,
  JobStatus,
  JobTransition,
  Message,
  MessageRole,
  NormalizedEvent,
  Outbound,
  OutboundStatus,
  Schedule,
} from "../types.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, conversationId TEXT NOT NULL, role TEXT NOT NULL,
  channel TEXT NOT NULL, text TEXT NOT NULL, correlationId TEXT NOT NULL, simulated INTEGER NOT NULL, createdAt TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS messages_conversation ON messages (conversationId, id);
CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, correlationId TEXT NOT NULL, userId TEXT NOT NULL, conversationId TEXT,
  channel TEXT NOT NULL, direction TEXT NOT NULL, type TEXT NOT NULL, provider TEXT, providerEventId TEXT, text TEXT NOT NULL,
  payload TEXT NOT NULL, simulated INTEGER NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL, lastError TEXT NOT NULL,
  createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS events_provider ON events (provider, providerEventId) WHERE providerEventId IS NOT NULL;
CREATE TABLE IF NOT EXISTS approvals (id TEXT PRIMARY KEY, code TEXT NOT NULL, userId TEXT NOT NULL, conversationId TEXT, jobId TEXT,
  tool TEXT NOT NULL, actionClass TEXT NOT NULL, args TEXT NOT NULL, argsHash TEXT NOT NULL, target TEXT NOT NULL, preview TEXT NOT NULL,
  status TEXT NOT NULL, createdAt TEXT NOT NULL, expiresAt TEXT NOT NULL, decidedAt TEXT, decidedVia TEXT, result TEXT);
CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS job_transitions (id INTEGER PRIMARY KEY AUTOINCREMENT, jobId TEXT NOT NULL, status TEXT NOT NULL, note TEXT NOT NULL, createdAt TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS outbound (id TEXT PRIMARY KEY, kind TEXT NOT NULL, recipient TEXT NOT NULL, body TEXT NOT NULL, purpose TEXT NOT NULL,
  topic TEXT NOT NULL, why TEXT NOT NULL, urgency TEXT NOT NULL, status TEXT NOT NULL, providerId TEXT, error TEXT NOT NULL,
  dedupeKey TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS schedules (id TEXT PRIMARY KEY, kind TEXT NOT NULL, spec TEXT NOT NULL, params TEXT NOT NULL, topic TEXT NOT NULL,
  channel TEXT NOT NULL, enabled INTEGER NOT NULL, nextRun TEXT, lastRun TEXT, createdAt TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, correlationId TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL, createdAt TEXT NOT NULL);
`;

type Row = Record<string, any>;

export const now = (): string => new Date().toISOString();
export const newId = (prefix: string): string => `${prefix}_${crypto.randomBytes(5).toString("hex")}`;

export class Store {
  readonly db: DatabaseSync;

  constructor(file: string = paths.database()) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON;");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  private run(sql: string, ...params: any[]): { changes: number | bigint; lastInsertRowid: number | bigint } {
    return this.db.prepare(sql).run(...params);
  }
  private get(sql: string, ...params: any[]): Row | undefined {
    return this.db.prepare(sql).get(...params) as Row | undefined;
  }
  private all(sql: string, ...params: any[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[];
  }

  // ---- meta and preferences ----
  getMeta(key: string): string | null {
    return (this.get("SELECT value FROM meta WHERE key = ?", key)?.value as string) ?? null;
  }
  setMeta(key: string, value: string): void {
    this.run("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }
  flag(key: string): boolean {
    return this.getMeta(key) === "1";
  }
  setFlag(key: string, value: boolean): void {
    this.setMeta(key, value ? "1" : "0");
  }
  /** A stable internal identifier for the single owner. Never derived from an email or phone number. */
  userId(): string {
    let id = this.getMeta("user_id");
    if (!id) {
      id = `owner_${crypto.randomUUID()}`;
      this.setMeta("user_id", id);
    }
    return id;
  }

  // ---- conversations and messages ----
  createConversation(title: string, id: string = newId("conv")): Conversation {
    const at = now();
    this.run("INSERT OR IGNORE INTO conversations (id, title, createdAt, updatedAt) VALUES (?, ?, ?, ?)", id, title, at, at);
    return this.conversation(id)!;
  }
  conversation(id: string): Conversation | null {
    return (this.get("SELECT * FROM conversations WHERE id = ?", id) as Conversation | undefined) ?? null;
  }
  conversations(): Conversation[] {
    return this.all("SELECT * FROM conversations ORDER BY createdAt") as unknown as Conversation[];
  }
  deleteConversation(id: string): boolean {
    this.run("DELETE FROM messages WHERE conversationId = ?", id);
    this.run("DELETE FROM events WHERE conversationId = ?", id);
    return Number(this.run("DELETE FROM conversations WHERE id = ?", id).changes) > 0;
  }
  addMessage(input: { conversationId: string; role: MessageRole; channel: Channel; text: string; correlationId: string; simulated: boolean }): Message {
    const at = now();
    const result = this.run(
      "INSERT INTO messages (conversationId, role, channel, text, correlationId, simulated, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)",
      input.conversationId, input.role, input.channel, input.text, input.correlationId, input.simulated ? 1 : 0, at,
    );
    this.run("UPDATE conversations SET updatedAt = ? WHERE id = ?", at, input.conversationId);
    return { ...input, id: Number(result.lastInsertRowid), createdAt: at };
  }
  messages(conversationId: string, limit = 100): Message[] {
    return this.all("SELECT * FROM (SELECT * FROM messages WHERE conversationId = ? ORDER BY id DESC LIMIT ?) ORDER BY id", conversationId, limit)
      .map((r) => ({ ...r, simulated: !!r.simulated }) as Message);
  }

  // ---- events ----
  /** Returns false when the provider has already delivered this event (idempotency and replay protection). */
  insertEvent(event: NormalizedEvent): boolean {
    const result = this.run(
      `INSERT OR IGNORE INTO events (id, correlationId, userId, conversationId, channel, direction, type, provider, providerEventId,
        text, payload, simulated, status, attempts, lastError, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', 0, '', ?, ?)`,
      event.id, event.correlationId, event.userId, event.conversationId, event.channel, event.direction, event.type, event.provider,
      event.providerEventId, event.text, JSON.stringify(event.payload), event.simulated ? 1 : 0, event.createdAt, event.createdAt,
    );
    return Number(result.changes) > 0;
  }
  setEventStatus(id: string, status: "received" | "processing" | "done" | "failed" | "ignored", error = ""): void {
    this.run(
      "UPDATE events SET status = ?, lastError = ?, attempts = attempts + ?, updatedAt = ? WHERE id = ?",
      status, error, status === "processing" ? 1 : 0, now(), id,
    );
  }
  unfinishedEvents(): (NormalizedEvent & { status: string; attempts: number })[] {
    return this.all("SELECT * FROM events WHERE status IN ('received','processing') ORDER BY createdAt")
      .map((r) => ({ ...r, payload: JSON.parse(r.payload), simulated: !!r.simulated }) as any);
  }
  recentEvents(limit = 20): Row[] {
    return this.all("SELECT id, correlationId, channel, direction, type, provider, simulated, status, lastError, createdAt FROM events ORDER BY createdAt DESC LIMIT ?", limit);
  }

  // ---- approvals ----
  insertApproval(a: Approval): void {
    this.run(
      `INSERT INTO approvals (id, code, userId, conversationId, jobId, tool, actionClass, args, argsHash, target, preview, status,
        createdAt, expiresAt, decidedAt, decidedVia, result) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      a.id, a.code, a.userId, a.conversationId, a.jobId, a.tool, a.actionClass, JSON.stringify(a.args), a.argsHash, a.target,
      a.preview, a.status, a.createdAt, a.expiresAt, a.decidedAt, a.decidedVia, a.result,
    );
  }
  approval(idOrCode: string): Approval | null {
    const row = this.get("SELECT * FROM approvals WHERE id = ? OR (code = ? AND status = 'pending')", idOrCode, idOrCode);
    return row ? ({ ...row, args: JSON.parse(row.args) } as Approval) : null;
  }
  approvals(status?: ApprovalStatus, limit = 30): Approval[] {
    const rows = status
      ? this.all("SELECT * FROM approvals WHERE status = ? ORDER BY createdAt DESC LIMIT ?", status, limit)
      : this.all("SELECT * FROM approvals ORDER BY createdAt DESC LIMIT ?", limit);
    return rows.map((r) => ({ ...r, args: JSON.parse(r.args) }) as Approval);
  }
  /** Atomic transition: succeeds only if the approval is still in the expected state. */
  moveApproval(id: string, from: ApprovalStatus, to: ApprovalStatus, via: string | null, result: string | null = null): boolean {
    const outcome = this.run(
      "UPDATE approvals SET status = ?, decidedVia = COALESCE(?, decidedVia), decidedAt = COALESCE(decidedAt, ?), result = COALESCE(?, result) WHERE id = ? AND status = ?",
      to, via, now(), result, id, from,
    );
    return Number(outcome.changes) > 0;
  }
  expireApprovals(): string[] {
    const due = this.all("SELECT id FROM approvals WHERE status = 'pending' AND expiresAt <= ?", now()).map((r) => r.id as string);
    return due.filter((id) => this.moveApproval(id, "pending", "expired", "timeout"));
  }

  // ---- jobs ----
  insertJob(job: Job): void {
    this.run("INSERT INTO jobs (id, status, createdAt, updatedAt, data) VALUES (?, ?, ?, ?, ?)", job.id, job.status, job.createdAt, job.updatedAt, JSON.stringify(job));
    this.addTransition(job.id, job.status, "created");
  }
  job(id: string): Job | null {
    const row = this.get("SELECT data FROM jobs WHERE id = ?", id);
    return row ? (JSON.parse(row.data) as Job) : null;
  }
  jobs(status?: JobStatus, limit = 50): Job[] {
    const rows = status
      ? this.all("SELECT data FROM jobs WHERE status = ? ORDER BY createdAt LIMIT ?", status, limit)
      : this.all("SELECT data FROM (SELECT data, createdAt FROM jobs ORDER BY createdAt DESC LIMIT ?) ORDER BY createdAt", limit);
    return rows.map((r) => JSON.parse(r.data) as Job);
  }
  /** Updates a job only while it is in one of the expected states, and records the transition. */
  updateJob(id: string, from: JobStatus[], patch: Partial<Job>, note: string): Job | null {
    const job = this.job(id);
    if (!job || !from.includes(job.status)) return null;
    const next: Job = { ...job, ...patch, updatedAt: now() };
    this.run("UPDATE jobs SET status = ?, updatedAt = ?, data = ? WHERE id = ?", next.status, next.updatedAt, JSON.stringify(next), id);
    this.addTransition(id, patch.status && patch.status !== job.status ? patch.status : "progress", note);
    return next;
  }
  addTransition(jobId: string, status: JobStatus | "progress", note: string): void {
    this.run("INSERT INTO job_transitions (jobId, status, note, createdAt) VALUES (?, ?, ?, ?)", jobId, status, note, now());
  }
  transitions(jobId: string): JobTransition[] {
    return this.all("SELECT jobId, status, note, createdAt FROM job_transitions WHERE jobId = ? ORDER BY id", jobId) as unknown as JobTransition[];
  }

  // ---- outbound messages and calls ----
  insertOutbound(o: Outbound): void {
    this.run(
      `INSERT INTO outbound (id, kind, recipient, body, purpose, topic, why, urgency, status, providerId, error, dedupeKey, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      o.id, o.kind, o.recipient, o.body, o.purpose, o.topic, o.why, o.urgency, o.status, o.providerId, o.error, o.dedupeKey, o.createdAt, o.updatedAt,
    );
  }
  setOutbound(id: string, status: OutboundStatus, providerId: string | null, error = ""): void {
    this.run("UPDATE outbound SET status = ?, providerId = COALESCE(?, providerId), error = ?, updatedAt = ? WHERE id = ?", status, providerId, error, now(), id);
  }
  setOutboundByProviderId(providerId: string, status: OutboundStatus, error = ""): boolean {
    // A late "sent" callback must not undo a final delivery state.
    const result = this.run(
      "UPDATE outbound SET status = ?, error = ?, updatedAt = ? WHERE providerId = ? AND status NOT IN ('delivered','failed')",
      status, error, now(), providerId,
    );
    return Number(result.changes) > 0;
  }
  outbound(limit = 20): Outbound[] {
    return this.all("SELECT * FROM outbound ORDER BY createdAt DESC LIMIT ?", limit) as unknown as Outbound[];
  }
  countUnsolicitedSince(kind: "sms" | "call", since: string): number {
    return Number(this.get(
      "SELECT COUNT(*) AS n FROM outbound WHERE kind = ? AND purpose IN ('proactive','job_update') AND status IN ('sending','simulated','sent','delivered','unknown') AND createdAt >= ?",
      kind, since,
    )!.n);
  }
  recentOutboundExists(field: "dedupeKey" | "topic", value: string, since: string): boolean {
    return !!this.get(
      `SELECT 1 FROM outbound WHERE ${field === "dedupeKey" ? "dedupeKey" : "topic"} = ? AND purpose IN ('proactive','job_update')
       AND status IN ('sending','simulated','sent','delivered','unknown') AND createdAt >= ? LIMIT 1`,
      value, since,
    );
  }
  /** After a crash a send in flight may or may not have happened. It is never retried automatically. */
  markInterruptedSends(): number {
    return Number(this.run("UPDATE outbound SET status = 'unknown', error = 'Interrupted by a restart; delivery unknown, not retried.', updatedAt = ? WHERE status = 'sending'", now()).changes);
  }

  // ---- schedules ----
  saveSchedule(s: Schedule): void {
    this.run(
      `INSERT INTO schedules (id, kind, spec, params, topic, channel, enabled, nextRun, lastRun, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET params = excluded.params, enabled = excluded.enabled, nextRun = excluded.nextRun, lastRun = excluded.lastRun`,
      s.id, s.kind, s.spec, JSON.stringify(s.params), s.topic, s.channel, s.enabled ? 1 : 0, s.nextRun, s.lastRun, s.createdAt,
    );
  }
  schedules(): Schedule[] {
    return this.all("SELECT * FROM schedules ORDER BY createdAt").map((r) => ({ ...r, params: JSON.parse(r.params), enabled: !!r.enabled }) as Schedule);
  }
  deleteSchedule(id: string): boolean {
    return Number(this.run("DELETE FROM schedules WHERE id = ?", id).changes) > 0;
  }

  // ---- audit, export, deletion ----
  audit(correlationId: string, actor: string, action: string, detail: string): void {
    this.run("INSERT INTO audit (correlationId, actor, action, detail, createdAt) VALUES (?, ?, ?, ?, ?)", correlationId, actor, action, detail, now());
  }
  auditTrail(limit = 50): Row[] {
    return this.all("SELECT * FROM audit ORDER BY id DESC LIMIT ?", limit);
  }
  exportAll(): Record<string, unknown> {
    const tables = ["conversations", "messages", "events", "approvals", "jobs", "job_transitions", "outbound", "schedules", "audit"];
    const data: Record<string, unknown> = { exportedAt: now() };
    for (const table of tables) data[table] = this.all(`SELECT * FROM ${table}`);
    data.preferences = this.all("SELECT * FROM meta");
    return data;
  }
  deleteAllData(): void {
    for (const table of ["conversations", "messages", "events", "approvals", "jobs", "job_transitions", "outbound", "schedules", "audit", "meta"]) {
      this.run(`DELETE FROM ${table}`);
    }
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE); VACUUM;");
  }
}

export type StorageProvider = Store;
