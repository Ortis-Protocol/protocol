import type { LatencyClass } from "./types";

export interface ShapeRule {
  shape: string;
  pattern: RegExp;
  latencyBudget: LatencyClass;
}

/**
 * The fast path (Autar design §4.2).
 *
 * Matching here dispatches a request WITHOUT any model call, which is both the
 * largest cost saving and the largest latency saving available — a routing
 * decision that costs no model call also costs no round trip. Rules are
 * deliberately narrow: a false match sends real work to the wrong budget, while
 * a miss merely falls through to the slow path and gets logged. Bilingual
 * because the operator surface is German while the codebase is English.
 *
 * This list GROWS FROM TELEMETRY. Shapes that repeatedly reach the slow path
 * and get routed the same way are the candidates to promote here.
 *
 * EVERY RULE BELOW DECLARES "batch" — the loosest budget. Two consequences that
 * whoever adds the first non-batch shape must know:
 *
 *  1. The tighten rule in `makeRoutedThink` (a matched shape may tighten the
 *     surface's budget, never loosen it) therefore has NO routing effect today.
 *     It is correct and tested, but no production input reaches it. Adding a
 *     stricter shape activates that path for real traffic.
 *  2. A false positive is currently cheap — a wrongly matched request keeps the
 *     surface's own budget and is merely logged under the wrong shape name. Once
 *     a rule declares something stricter than "batch", a false positive starts
 *     narrowing the candidate set and can push a request into a refusal or onto
 *     a different engine. So adding a non-batch shape means re-examining the
 *     precision of these patterns, not just appending one more line.
 */
export const KNOWN_SHAPES: readonly ShapeRule[] = [
  { shape: "summarize", pattern: /\b(summari[sz]e|summary|zusammenfass|fasse\b.*\bzusammen)/i, latencyBudget: "batch" },
  { shape: "transcribe-cleanup", pattern: /(?=.*\b(clean up|tidy|bereinig))(?=.*\b(transcripts?|transkripts?)\b)/i, latencyBudget: "batch" },
  { shape: "translate", pattern: /\btranslate\b|übersetze/i, latencyBudget: "batch" },
  { shape: "classify", pattern: /\b(classify|categori[sz]e|kategorisiere)\b/i, latencyBudget: "batch" },
  { shape: "extract", pattern: /\bextract\b|\bextrahiere\b/i, latencyBudget: "batch" }, // Known: matches noun sense too ("vitamin extract"); accepted tradeoff — narrow by design to avoid false positives
];

/** The first matching rule, or null when the request must take the slow path. */
export function matchShape(text: string): ShapeRule | null {
  return KNOWN_SHAPES.find((rule) => rule.pattern.test(text)) ?? null;
}
