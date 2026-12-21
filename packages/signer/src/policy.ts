/**
 * Policy engine: rate limiting and access control for signing operations.
 * Enforces per-subject, per-action sliding-window rate limits with class-aware
 * defaults. Every decision flows to an audit sink for compliance recording.
 */

export type IdentityClass = "citizen" | "agent" | "org";
export type Action = "create" | "sign" | "export" | "sponsor";

export interface PolicyDecision {
  allow: boolean;
  reason?: string;
  /**
   * Machine-readable shape of a denial, for callers (the API layer) that need
   * to pick an `ErrorCode` without re-parsing `reason`'s human sentence.
   * Absent on `allow: true`. `"rate-limit"` covers both the per-class sign/
   * create limits and the once-per-minute export limit; `"kill-switch"` and
   * `"other"` both currently map to the same API error code, but stay
   * distinguished here so a future denial reason (budgets, etc.) has
   * somewhere to plug in without another round of string-sniffing.
   */
  kind?: "rate-limit" | "kill-switch" | "other";
}

export type PolicyEngineOpts = {
  /** Custom rate limits per class for create/sign (default: citizen 30/min, agent 60/min, org 30/min). */
  maxPerMinute?: Partial<Record<IdentityClass, number>>;
  /**
   * Custom rate limits per class for the "sponsor" action (default: citizen
   * 20/min, agent 60/min, org 20/min). Kept separate from `maxPerMinute`
   * rather than folded into it: sponsorship spends real per-chain gas
   * budget, not just node compute, so its default ceiling for citizen/org is
   * deliberately lower, and an operator tuning one must not accidentally
   * retune the other.
   */
  sponsorMaxPerMinute?: Partial<Record<IdentityClass, number>>;
  /** Kill switch: if true, deny all actions. */
  killSwitch?: () => boolean;
  /** Injected clock for testability. Defaults to Date.now(). */
  clock?: { now: () => number };
};

export class PolicyEngine {
  private readonly defaultLimits: Record<IdentityClass, number> = {
    citizen: 30,
    agent: 60,
    org: 30,
  };

  private readonly defaultSponsorLimits: Record<IdentityClass, number> = {
    citizen: 20,
    agent: 60,
    org: 20,
  };

  private readonly limits: Record<IdentityClass, number>;
  private readonly sponsorLimits: Record<IdentityClass, number>;
  private readonly killSwitch?: () => boolean;
  private readonly clock?: { now: () => number };

  /** Tracks (subject + action) -> array of timestamps (ms) of allowed operations. */
  private readonly window = new Map<string, number[]>();

  constructor(opts: PolicyEngineOpts) {
    this.limits = { ...this.defaultLimits, ...(opts.maxPerMinute || {}) };
    this.sponsorLimits = { ...this.defaultSponsorLimits, ...(opts.sponsorMaxPerMinute || {}) };
    this.killSwitch = opts.killSwitch;
    this.clock = opts.clock;
  }

  private now(): number {
    return this.clock?.now() || Date.now();
  }

  check(subject: string, cls: IdentityClass, action: Action): PolicyDecision {
    // Check kill switch first.
    if (this.killSwitch?.()) {
      return { allow: false, reason: "kill switch", kind: "kill-switch" };
    }

    // Export is special: max once per minute per subject, regardless of class.
    if (action === "export") {
      return this.checkExport(subject);
    }

    // sign and create share one per-class limit table; sponsor has its own
    // (lower, for citizen/org) — see checkRateLimit.
    return this.checkRateLimit(subject, cls, action);
  }

  private checkExport(subject: string): PolicyDecision {
    const key = `${subject}:export`;
    const now = this.now();
    const oneMinute = 60 * 1000;

    const timestamps = this.window.get(key) || [];

    // Prune timestamps older than one minute.
    const recent = timestamps.filter((ts) => now - ts < oneMinute);

    if (recent.length > 0) {
      return { allow: false, reason: "export once per minute per subject", kind: "rate-limit" };
    }

    // Record this export.
    recent.push(now);
    this.window.set(key, recent);

    return { allow: true };
  }

  private checkRateLimit(subject: string, cls: IdentityClass, action: Action): PolicyDecision {
    const key = `${subject}:${action}`;
    const now = this.now();
    const oneMinute = 60 * 1000;
    const limit = action === "sponsor" ? this.sponsorLimits[cls] : this.limits[cls];

    const timestamps = this.window.get(key) || [];

    // Prune timestamps older than one minute.
    const recent = timestamps.filter((ts) => now - ts < oneMinute);

    if (recent.length >= limit) {
      return {
        allow: false,
        reason: `rate limit: ${limit} ${action} operations per minute for ${cls}`,
        kind: "rate-limit",
      };
    }

    // Record this operation.
    recent.push(now);
    this.window.set(key, recent);

    return { allow: true };
  }
}
