/**
 * Audit trail: every policy decision recorded for compliance, forensics, and
 * incident response. The audit sink is pluggable; memory-backed for tests,
 * file-backed (below) for a single-node production deploy, Postgres-backed
 * for anything with more than one writer (a later task).
 */
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

export interface AuditEvent {
  /** ISO 8601 timestamp when the event was recorded. */
  at: string;
  /** Subject identifier (e.g., "citizen:alice", "agent:bot1"). */
  subject: string;
  /** Action that was attempted: "create", "sign", or "export". */
  action: string;
  /** Whether the policy allowed the action. */
  allowed: boolean;
  /** Optional reason if denied (e.g., "rate limit exceeded"). */
  reason?: string;
  /** Optional metadata (duration_ms, retries, etc.). */
  meta?: Record<string, unknown>;
}

export interface AuditSink {
  record(e: AuditEvent): Promise<void>;
}

/**
 * In-memory audit sink for tests. Keeps all events in an array — nothing
 * survives a restart, and the array grows without bound, which is exactly
 * why `cli.ts` must never wire this one up for the running service.
 */
export class MemoryAuditSink implements AuditSink {
  events: AuditEvent[] = [];

  async record(e: AuditEvent): Promise<void> {
    this.events.push(e);
  }
}

/**
 * Append-only JSONL file, one `AuditEvent` per line. The production sink for
 * a single-node deploy (`cli.ts`'s default) — durable across restarts, unlike
 * `MemoryAuditSink`, and simple enough to need no external dependency before
 * a Postgres-backed sink exists. Appends only: nothing here ever rewrites or
 * truncates an existing line, so a partial write from a crash mid-append
 * corrupts at most the newest, still-unflushed record, never history.
 */
export class FileAuditSink implements AuditSink {
  private readonly path: string;
  private dirEnsured = false;

  constructor(path: string) {
    this.path = path;
  }

  async record(e: AuditEvent): Promise<void> {
    if (!this.dirEnsured) {
      const dir = dirname(this.path);
      if (dir && dir !== ".") await mkdir(dir, { recursive: true });
      this.dirEnsured = true;
    }
    await appendFile(this.path, `${JSON.stringify(e)}\n`, "utf8");
  }
}
