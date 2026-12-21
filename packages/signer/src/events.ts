/**
 * Usage events: the countable record behind an operator dashboard (MAU, wallets created,
 * sponsored operations).
 *
 * Deliberately separate from `AuditSink`. The audit trail is a compliance record — hash-only,
 * privacy-preserving, and it answers "was this action allowed"; it cannot answer "how many
 * wallets exist". This sink answers the second question and nothing else, so the closed event
 * set below is the whole vocabulary.
 *
 * PRIVACY RULE, binding on any aggregation layer built on top of this: in sovereign mode these
 * events never leave the node. Only a hosted deployment may export, and only aggregates.
 */
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

/** The closed set of countable actions. Adding a kind is a deliberate act, not a convenience. */
export type UsageEventKind = "account.created" | "message.signed" | "userop.signed" | "userop.sponsored";

export interface UsageEvent {
  /** ISO 8601 timestamp when the event occurred. */
  at: string;
  kind: UsageEventKind;
  /** The verified token subject the action was performed for. */
  subject: string;
  /** Only meaningful for `userop.signed` and `userop.sponsored`. */
  chainId?: number;
}

export interface EventSink {
  record(e: UsageEvent): Promise<void>;
}

/** In-memory sink for tests. Unbounded — never wire this into the running service. */
export class MemoryEventSink implements EventSink {
  events: UsageEvent[] = [];

  async record(e: UsageEvent): Promise<void> {
    this.events.push(e);
  }
}

/**
 * Append-only JSONL, one `UsageEvent` per line — the same durability story as
 * `FileAuditSink`: appends only, so a crash mid-write can corrupt at most the newest record,
 * never history.
 */
export class FileEventSink implements EventSink {
  private readonly path: string;
  private dirEnsured = false;

  constructor(path: string) {
    this.path = path;
  }

  async record(e: UsageEvent): Promise<void> {
    if (!this.dirEnsured) {
      const dir = dirname(this.path);
      if (dir && dir !== ".") await mkdir(dir, { recursive: true });
      this.dirEnsured = true;
    }
    await appendFile(this.path, `${JSON.stringify(e)}\n`, "utf8");
  }
}

/** A sink that drops everything — the default when no event sink is configured. */
export class NullEventSink implements EventSink {
  async record(): Promise<void> {}
}
