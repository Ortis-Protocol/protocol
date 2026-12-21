import type { EngineRegistry } from "./registry";
import { RouteRefusedError, type Engine, type RouteDecision, type RouteRequest } from "./types";

/**
 * Blended list price, input plus output per MTok.
 *
 * A first approximation on purpose: the honest weighting depends on the
 * input:output ratio of the actual workload, and that ratio is one of the
 * things telemetry exists to measure. Refine it from logged data, not from a
 * guess made before any data existed.
 */
export function costScore(engine: Engine): number {
  return engine.pricePerMTokIn + engine.pricePerMTokOut;
}

/**
 * Resolve one request to one engine (Autar design §5.1).
 *
 * Three axes in fixed order: data classification, then latency budget, then
 * cost. The first two are hard filters applied by the registry; only among what
 * survives both is cost minimised. When nothing survives, this throws — see
 * RouteRefusedError for why that is the correct behaviour.
 */
export function resolve(registry: EngineRegistry, request: RouteRequest): RouteDecision {
  const candidates = registry.candidates(request.classification, request.latencyBudget);

  if (candidates.length === 0)
    throw new RouteRefusedError(
      `no engine satisfies classification "${request.classification}" within latency budget "${request.latencyBudget}"`,
    );

  const chosen = candidates.reduce((best, e) => (costScore(e) < costScore(best) ? e : best));

  return {
    engineId: chosen.id,
    path: request.shape === null ? "slow" : "fast",
    reason:
      `${chosen.id}: cheapest of ${candidates.length} engine(s) meeting ` +
      `classification "${request.classification}" and latency "${request.latencyBudget}"`,
    costScore: costScore(chosen),
  };
}
