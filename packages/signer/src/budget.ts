/**
 * Per-chain gas budgets: a fail-closed daily spending cap that `/v1/sponsor`
 * (api.ts) checks before it will sign a sponsorship voucher. A chain absent
 * from `budgets` is not "unlimited" — it is refused, exactly like a chain
 * whose cap is already spent for the day. There is no default cap; every
 * sponsored chain must be configured explicitly (`SIGNER_BUDGETS`, cli.ts).
 *
 * Reservation is PESSIMISTIC: `tryReserve` books `costWei` against the day's
 * spend the moment it allows the call, before the caller has actually spent
 * anything on-chain (a voucher can go unused, or the paymaster contract could
 * settle for less than `maxCostWei`). This bounds what the node is willing to
 * *promise* per UTC day, not what was truly spent — reconciling reserved vs.
 * actually-spent arrives with the paymaster contract tranche.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface ChainBudget {
  chainId: number;
  dailyCapWei: bigint;
  /**
   * The most one SUBJECT may reserve against this chain in one UTC day.
   * Without this, the chain's whole cap is really "whoever asks first" —
   * one member (malicious, or just a crashed app retrying) can reserve the
   * entire daily budget in minutes, and the rail is down for everyone else
   * until UTC rollover. Defaults to `dailyCapWei / 5n` (20%) when omitted:
   * chosen so at least 5 distinct subjects must cooperate (or the same
   * subject must return on 5 separate days) to exhaust a chain's budget
   * alone. A node expecting fewer daily sponsees should set this tighter.
   */
  perSubjectDailyCapWei?: bigint;
}

/** One entry per budgeted chain: `day` is the UTC `YYYY-MM-DD` this
 * `spentWei` accrued against; `spentWei` is a decimal string (bigint doesn't
 * survive JSON). An entry whose `day` doesn't match "today" (per the
 * ledger's clock) is stale and is treated as zero spend, not read as-is. */
export interface BudgetState {
  day: string;
  spentWei: string;
  /** Per-subject spend accrued THIS `day`, decimal-string values (same
   * bigint-safety reason as `spentWei`). Only ever written when a caller
   * passes a `subject` to `tryReserve` — a caller that never does (or an
   * on-disk state file from before this field existed) is read correctly as
   * "no subject has spent anything yet," not as a parse error. */
  bySubject?: Record<string, string>;
}

export interface BudgetStore {
  load(): Promise<Record<string, BudgetState>>;
  save(state: Record<string, BudgetState>): Promise<void>;
}

/** In-memory store for tests: nothing survives a restart. */
export class MemoryBudgetStore implements BudgetStore {
  private state: Record<string, BudgetState> = {};

  async load(): Promise<Record<string, BudgetState>> {
    return this.state;
  }

  async save(state: Record<string, BudgetState>): Promise<void> {
    this.state = state;
  }
}

/**
 * JSON-file-backed store, write-then-rename like `vault.ts`'s `FileKeyStore`
 * — a reader (or a crash mid-write) never observes a half-written file, only
 * the old version or the new one. Unlike `FileKeyStore`, this store keeps no
 * in-memory cache: every `load()` re-reads from disk, which is exactly what
 * `BudgetLedger.tryReserve` needs to see another process's (or another
 * `FileBudgetStore` instance's) latest persisted spend.
 */
export class FileBudgetStore implements BudgetStore {
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  async load(): Promise<Record<string, BudgetState>> {
    if (!existsSync(this.path)) return {};
    const raw = readFileSync(this.path, "utf8").trim();
    if (!raw) return {};
    return JSON.parse(raw) as Record<string, BudgetState>;
  }

  async save(state: Record<string, BudgetState>): Promise<void> {
    const dir = dirname(this.path);
    if (dir && dir !== ".") mkdirSync(dir, { recursive: true });

    const tmpPath = `${this.path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(state, null, 2), "utf8");
    renameSync(tmpPath, this.path);
  }
}

export interface TryReserveResult {
  ok: boolean;
  reason?: string;
}

export interface BudgetLedgerOpts {
  budgets: ChainBudget[];
  store: BudgetStore;
  /** Injected clock for testability, same pattern as `policy.ts`. Defaults
   * to `Date.now()`. */
  clock?: { now(): number };
}

/** UTC day key, `YYYY-MM-DD`, from an epoch-ms timestamp. */
function utcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export class BudgetLedger {
  private readonly budgets: Map<number, ChainBudget>;
  private readonly store: BudgetStore;
  private readonly clock?: { now(): number };

  /** Serializes every `tryReserve` call on this instance so two overlapping
   * calls (two concurrent `/v1/sponsor` requests hitting the same running
   * process) can never both read the same pre-write snapshot and both
   * succeed past the cap. A single-process promise chain is enough here —
   * there is exactly one `BudgetLedger` per running signer process, so
   * nothing outside this instance can interleave with it. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(opts: BudgetLedgerOpts) {
    this.budgets = new Map(opts.budgets.map((b) => [b.chainId, b]));
    this.store = opts.store;
    this.clock = opts.clock;
  }

  private now(): number {
    return this.clock?.now() ?? Date.now();
  }

  /** Whether `chainId` has a configured budget entry — a cheap, synchronous,
   * no-I/O check, unlike `tryReserve` (which loads/saves the store). Lets a
   * caller (`/v1/sponsor`, api.ts) distinguish "this chain has a budget but
   * no paymaster wired up" (a config gap, answered 404) from "this chain
   * isn't budgeted at all" (`tryReserve`'s own "chain not budgeted" denial,
   * answered 403 `BUDGET_EXHAUSTED`) without keeping a second copy of the
   * budgeted-chainId set outside the ledger. */
  hasChain(chainId: number): boolean {
    return this.budgets.has(chainId);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn, fn);
    // The queue itself must never reject — a failed reservation must not
    // wedge every reservation after it. Each caller still gets `result`'s own
    // rejection (or resolution); only the internal chain swallows it.
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * Reserves `costWei` against `chainId`'s daily cap — and, when `subject`
   * is given, ALSO against that subject's own share of the same cap
   * (`ChainBudget.perSubjectDailyCapWei`, default `dailyCapWei / 5n`). Both
   * checks must pass. Unknown chain -> `{ ok:false, reason:"chain not
   * budgeted" }` without touching the store at all. Otherwise: load current
   * state, roll over to zero (both the chain total and every subject's
   * share) if the stored entry is from a prior UTC day, deny (without
   * persisting) if either cap would be crossed, else persist and allow.
   *
   * `subject` is optional so a caller that doesn't track subjects (or an
   * older caller) still gets the plain per-chain behavior — only the chain
   * cap is enforced, same as before this parameter existed.
   */
  async tryReserve(chainId: number, costWei: bigint, subject?: string): Promise<TryReserveResult> {
    const budget = this.budgets.get(chainId);
    if (budget === undefined) {
      return { ok: false, reason: "chain not budgeted" };
    }

    return this.enqueue(async () => {
      const state = await this.store.load();
      const key = String(chainId);
      const today = utcDayKey(this.now());
      const existing = state[key];
      const sameDay = existing?.day === today;
      const spentSoFar = sameDay ? BigInt(existing!.spentWei) : 0n;
      const bySubjectSoFar = sameDay ? (existing!.bySubject ?? {}) : {};

      const projected = spentSoFar + costWei;
      if (projected > budget.dailyCapWei) {
        return { ok: false, reason: `daily cap exceeded for chain ${chainId}` };
      }

      let nextBySubject = bySubjectSoFar;
      if (subject !== undefined) {
        const perSubjectCap = budget.perSubjectDailyCapWei ?? budget.dailyCapWei / 5n;
        const subjectSpentSoFar = bySubjectSoFar[subject] ? BigInt(bySubjectSoFar[subject]) : 0n;
        const subjectProjected = subjectSpentSoFar + costWei;
        if (subjectProjected > perSubjectCap) {
          return {
            ok: false,
            reason: `per-subject daily cap exceeded for chain ${chainId} (subject cap ${perSubjectCap.toString()} wei)`,
          };
        }
        nextBySubject = { ...bySubjectSoFar, [subject]: subjectProjected.toString() };
      }

      state[key] = {
        day: today,
        spentWei: projected.toString(),
        ...(Object.keys(nextBySubject).length ? { bySubject: nextBySubject } : {}),
      };
      await this.store.save(state);

      return { ok: true };
    });
  }
}
