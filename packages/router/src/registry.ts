import {
  classificationRank,
  latencyRank,
  type Classification,
  type Engine,
  type LatencyClass,
} from "./types";

export interface EngineRegistry {
  get(id: string): Engine | undefined;
  all(): readonly Engine[];
  /**
   * Every engine allowed to serve this request, before cost is considered.
   *
   * An engine qualifies when its ceiling is at least as high as the payload's
   * class (so it may legally hold the data) and it is at least as fast as the
   * budget (a flash engine also satisfies a batch budget).
   */
  candidates(classification: Classification, latencyBudget: LatencyClass): readonly Engine[];
}

export function buildRegistry(engines: readonly Engine[]): EngineRegistry {
  // Copy once. `get` snapshots into a Map, so if `all`/`candidates` kept reading
  // the caller's live array the three would disagree the moment anything pushed
  // to it — `candidates` could return an engine `get` has never heard of, and
  // resolving a decision's engineId back to an endpoint would land on undefined.
  const list = [...engines];

  // The §9 invariant, re-asserted at the boundary where engines actually enter
  // the router. `EngineSchema.superRefine` already rejects this, but `Engine` is
  // `z.infer<typeof EngineSchema>` and infer does NOT carry a refinement — so a
  // hand-authored object (which is every input on this path today, since nothing
  // yet goes manifest → registry) is type-valid while violating the one rule the
  // whole design exists to enforce.
  for (const engine of list)
    if (engine.classificationCeiling === "sensitive" && !engine.selfHosted)
      throw new Error(
        `engine "${engine.id}": only a self-hosted engine may carry a sensitive ceiling`,
      );

  const byId = new Map(list.map((e) => [e.id, e]));
  return {
    get: (id) => byId.get(id),
    all: () => list,
    candidates: (classification, latencyBudget) => {
      // Rank the request once, before the filter. It is the same value for every
      // engine, and hoisting it means an unrecognised class throws even when the
      // registry is empty — inside the predicate an empty list would skip the
      // check entirely and quietly report "nothing qualified".
      const minCeiling = classificationRank(classification);
      const maxLatency = latencyRank(latencyBudget);
      return list.filter(
        (e) =>
          classificationRank(e.classificationCeiling) >= minCeiling &&
          latencyRank(e.latencyClass) <= maxLatency,
      );
    },
  };
}
