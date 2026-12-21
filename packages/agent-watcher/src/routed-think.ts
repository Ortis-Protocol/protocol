import {
  buildRegistry,
  createTelemetry,
  latencyRank,
  matchShape,
  resolve,
  RouteRefusedError,
  type Classification,
  type Engine,
  type LatencyClass,
  type ShapeRule,
  type Telemetry,
} from "@ortis-protocol/router";

export interface RoutedThinkOptions {
  /** The manifest's declared engines. Nothing outside this list is reachable. */
  engines: Engine[];
  /** Class of the data in this channel, from the workspace track (design §1.1a). */
  classification: Classification;
  /** Budget of the surface this question arrived on, not of the question. */
  latencyBudget: LatencyClass;
  telemetry?: Telemetry;
  now?: () => number;
  /** Performs the actual model call. Injected so routing stays pure and testable. */
  call: (engineId: string, question: string) => Promise<string>;
  /**
   * Fast-path shape matcher. Defaults to the router's `matchShape`; injectable
   * for the same reason `call` and `now` are — and specifically so the tighten
   * rule below can be exercised, since every rule in `KNOWN_SHAPES` currently
   * declares "batch" and so nothing real is ever stricter than the surface.
   */
  matchShape?: (text: string) => ShapeRule | null;
}

/**
 * Build a `think()` for the agent watcher that routes before it answers.
 *
 * The watcher already owns the mention→reply loop; this supplies its brain.
 * Returning `null` declines to answer, which is the watcher's existing contract
 * — so a refusal to route degrades to silence rather than to a wrong engine.
 */
export function makeRoutedThink(options: RoutedThinkOptions) {
  const registry = buildRegistry(options.engines);
  const telemetry = options.telemetry ?? createTelemetry();
  const now = options.now ?? (() => Date.now());
  const match = options.matchShape ?? matchShape;

  return async function think(question: string, _event: unknown): Promise<string | null> {
    const matched = match(question);
    // The surface's budget is a hard constraint (design §5.1): a matched shape may
    // TIGHTEN it but never loosen it. A "summarize" request arriving on a live call
    // must not silently relax that call's flash budget to batch.
    const latencyBudget =
      matched && latencyRank(matched.latencyBudget) < latencyRank(options.latencyBudget)
        ? matched.latencyBudget
        : options.latencyBudget;
    const request = {
      shape: matched?.shape ?? null,
      classification: options.classification,
      latencyBudget,
    };

    let decision;
    try {
      decision = resolve(registry, request);
    } catch (error) {
      if (error instanceof RouteRefusedError) {
        telemetry.recordRefusal(request, error.message, now());
        return null;
      }
      throw error;
    }

    telemetry.record(request, decision, now());
    return options.call(decision.engineId, question);
  };
}
