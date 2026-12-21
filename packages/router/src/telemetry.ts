import type { RouteDecision, RouteRequest } from "./types";

/**
 * One routing decision, as logged.
 *
 * This is the dataset that makes the router smarter (design §4.2, STRATEGY
 * §12d): shapes that keep reaching the slow path and getting routed the same
 * way are the candidates to promote into the fast path. Refusals are recorded
 * with equal weight — a refusal usually means the engine registry is missing a
 * self-hosted tier, which is a manifest gap worth seeing.
 */
export interface RoutingRecord {
  at: number;
  shape: string | null;
  classification: RouteRequest["classification"];
  latencyBudget: RouteRequest["latencyBudget"];
  path: RouteDecision["path"] | null;
  engineId: string | null;
  costScore: number | null;
  refused: boolean;
  reason: string;
}

export interface Telemetry {
  record(request: RouteRequest, decision: RouteDecision, at: number): RoutingRecord;
  recordRefusal(request: RouteRequest, reason: string, at: number): RoutingRecord;
  entries(): readonly RoutingRecord[];
}

/** Records retained in memory when the caller names no other bound. */
const DEFAULT_MAX_RECORDS = 1000;

/**
 * In-memory telemetry with an optional sink.
 *
 * The sink is where a caller forwards records to durable storage — a Nostr
 * event on the private relay, per the audit rule in design §8. Keeping the
 * default in-memory means the router stays a pure, testable dependency.
 *
 * @param sink Called with every record as it is written. This is the path to
 * durable storage; the in-memory buffer is a rolling window, not an archive, so
 * anything that must survive belongs in the sink.
 * @param maxRecords How many records the in-memory buffer retains, oldest
 * dropped first once exceeded. Defaults to {@link DEFAULT_MAX_RECORDS}. The
 * bound is not optional in practice: the agent watcher is a long-running daemon
 * that appends one record per mention forever, so an uncapped buffer is a slow
 * memory leak in the process that matters most. Must be a positive integer.
 */
export function createTelemetry(
  sink?: (record: RoutingRecord) => void,
  maxRecords: number = DEFAULT_MAX_RECORDS,
): Telemetry {
  if (!Number.isInteger(maxRecords) || maxRecords < 1)
    throw new RangeError(`maxRecords must be a positive integer, got ${JSON.stringify(maxRecords)}`);

  const records: RoutingRecord[] = [];

  function push(record: RoutingRecord): RoutingRecord {
    // Frozen BEFORE it is shared. The same object reference goes to the buffer,
    // to the sink and back to the caller; a sink that buffers and serialises
    // later would otherwise emit whatever someone else mutated in the meantime.
    Object.freeze(record);
    records.push(record);
    if (records.length > maxRecords) records.splice(0, records.length - maxRecords);
    sink?.(record);
    return record;
  }

  return {
    record: (request, decision, at) =>
      push({
        at,
        shape: request.shape,
        classification: request.classification,
        latencyBudget: request.latencyBudget,
        path: decision.path,
        engineId: decision.engineId,
        costScore: decision.costScore,
        refused: false,
        reason: decision.reason,
      }),
    recordRefusal: (request, reason, at) =>
      push({
        at,
        shape: request.shape,
        classification: request.classification,
        latencyBudget: request.latencyBudget,
        path: null,
        engineId: null,
        costScore: null,
        refused: true,
        reason,
      }),
    // A copy: handing out the live array lets a caller's `.push`/`.sort` rewrite
    // the audit log in place, and the `readonly` return type is compile-time only.
    entries: () => [...records],
  };
}
