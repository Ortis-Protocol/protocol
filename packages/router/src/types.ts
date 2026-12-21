import { ClassificationSchema, LatencyClassSchema, type Engine } from "@ortis-protocol/protocol";

export type { Engine };

/**
 * ONE source of truth for both vocabularies: the manifest schema.
 *
 * These lists previously existed three times over — the zod enums inside
 * `EngineSchema`, a TS union here, and a literal array here — so a fourth
 * classification could be accepted by the manifest while the router silently
 * refused to rank it. Deriving order and type from the schema's `.options`
 * makes that drift impossible: the schema's member order IS the ranking, least
 * to most (see the ordering note on `ClassificationSchema`).
 */
const CLASSIFICATION_ORDER = ClassificationSchema.options;
const LATENCY_ORDER = LatencyClassSchema.options;

/** How sensitive a payload is. An engine may carry its class or anything below it. */
export type Classification = (typeof CLASSIFICATION_ORDER)[number];

/** How long the *surface* may wait — set by where the request arrives, not by the task. */
export type LatencyClass = (typeof LATENCY_ORDER)[number];

/**
 * Higher rank means more sensitive.
 *
 * Throws on an unrecognised value rather than ranking it. `indexOf` would return
 * -1, which compares as "less sensitive than everything" and would let the
 * cheapest hosted engine serve data whose class we do not understand — a silent
 * §9 leak. A crash is strictly better than a silently wrong route.
 */
export function classificationRank(c: Classification): number {
  const rank = CLASSIFICATION_ORDER.indexOf(c);
  if (rank === -1) throw new RangeError(`unknown classification: ${JSON.stringify(c)}`);
  return rank;
}

/**
 * Higher rank means slower. A flash engine also satisfies an interactive budget.
 *
 * Fails closed for the same reason as `classificationRank`. The comparison here
 * happens to reject everything on -1 rather than admit everything, but relying
 * on that accident would leave the next edit one flipped operator away from a
 * fail-open budget check.
 */
export function latencyRank(l: LatencyClass): number {
  const rank = LATENCY_ORDER.indexOf(l);
  if (rank === -1) throw new RangeError(`unknown latency class: ${JSON.stringify(l)}`);
  return rank;
}

export interface RouteRequest {
  /** Matched fast-path shape, or null when the request must go the slow path. */
  shape: string | null;
  classification: Classification;
  latencyBudget: LatencyClass;
}

export interface RouteDecision {
  engineId: string;
  path: "fast" | "slow";
  /** Human-readable justification, written to telemetry and shown in audit. */
  reason: string;
  /** Blended list price of the chosen engine, for telemetry and budget checks. */
  costScore: number;
}

/**
 * No engine satisfied the request.
 *
 * This is the correct outcome, not a failure to handle: relaxing the
 * classification or the latency budget to find a match would be the §9 leak the
 * whole design exists to prevent.
 */
export class RouteRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RouteRefusedError";
  }
}
