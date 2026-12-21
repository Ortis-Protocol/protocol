import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { BudgetLedger, FileBudgetStore, MemoryBudgetStore } from "../src/budget.js";

/**
 * `BudgetLedger` backs `/v1/sponsor` (api.ts): a fail-closed daily gas budget
 * per chain. A chain absent from `budgets` is refused the same as one whose
 * cap is already spent — there is no "unlimited" default.
 */

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "netizen-signer-budget-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("BudgetLedger — unknown chain", () => {
  it("denies a chainId absent from `budgets`, reason exactly 'chain not budgeted'", async () => {
    const ledger = new BudgetLedger({
      budgets: [{ chainId: 100, dailyCapWei: 1_000n }],
      store: new MemoryBudgetStore(),
    });

    const result = await ledger.tryReserve(999, 1n);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "chain not budgeted");
  });

  it("never touches the store for an unbudgeted chain", async () => {
    const store = new MemoryBudgetStore();
    const ledger = new BudgetLedger({ budgets: [{ chainId: 100, dailyCapWei: 1_000n }], store });

    await ledger.tryReserve(999, 1n);
    assert.deepEqual(await store.load(), {}, "an unbudgeted chain must never persist state");
  });
});

describe("BudgetLedger.hasChain", () => {
  it("is true for a chainId present in the configured budgets", () => {
    const ledger = new BudgetLedger({ budgets: [{ chainId: 100, dailyCapWei: 1_000n }], store: new MemoryBudgetStore() });
    assert.equal(ledger.hasChain(100), true);
  });

  it("is false for a chainId absent from the configured budgets", () => {
    const ledger = new BudgetLedger({ budgets: [{ chainId: 100, dailyCapWei: 1_000n }], store: new MemoryBudgetStore() });
    assert.equal(ledger.hasChain(999), false);
  });

  it("is synchronous — returns a boolean directly, not a Promise, so callers never need to await it", () => {
    const ledger = new BudgetLedger({ budgets: [{ chainId: 100, dailyCapWei: 1_000n }], store: new MemoryBudgetStore() });
    const result = ledger.hasChain(100);
    assert.equal(typeof result, "boolean");
  });
});

describe("BudgetLedger — daily cap", () => {
  it("allows reservations up to the cap, denies the one that would cross it", async () => {
    const clock = { now: () => Date.parse("2026-07-31T10:00:00Z") };
    const ledger = new BudgetLedger({
      budgets: [{ chainId: 100, dailyCapWei: 100n }],
      store: new MemoryBudgetStore(),
      clock,
    });

    const first = await ledger.tryReserve(100, 60n);
    assert.equal(first.ok, true);

    const second = await ledger.tryReserve(100, 41n);
    assert.equal(second.ok, false);
    assert.match(second.reason ?? "", /daily cap/i);
  });

  it("allows a reservation that lands exactly ON the cap (boundary, not off-by-one)", async () => {
    const clock = { now: () => Date.parse("2026-07-31T10:00:00Z") };
    const ledger = new BudgetLedger({
      budgets: [{ chainId: 100, dailyCapWei: 100n }],
      store: new MemoryBudgetStore(),
      clock,
    });

    const first = await ledger.tryReserve(100, 60n);
    assert.equal(first.ok, true);
    const second = await ledger.tryReserve(100, 40n);
    assert.equal(second.ok, true, "spend that totals exactly the cap must be allowed");

    const third = await ledger.tryReserve(100, 1n);
    assert.equal(third.ok, false, "one wei over the now-exhausted cap must be denied");
  });

  it("denials are not recorded — a denied reservation doesn't consume any budget", async () => {
    const clock = { now: () => Date.parse("2026-07-31T10:00:00Z") };
    const store = new MemoryBudgetStore();
    const ledger = new BudgetLedger({ budgets: [{ chainId: 100, dailyCapWei: 100n }], store, clock });

    const denied = await ledger.tryReserve(100, 200n);
    assert.equal(denied.ok, false);

    // The full cap should still be available afterwards.
    const allowed = await ledger.tryReserve(100, 100n);
    assert.equal(allowed.ok, true, "a denied attempt must not have partially spent the budget");
  });

  it("tracks each budgeted chain independently", async () => {
    const clock = { now: () => Date.parse("2026-07-31T10:00:00Z") };
    const ledger = new BudgetLedger({
      budgets: [
        { chainId: 100, dailyCapWei: 100n },
        { chainId: 1, dailyCapWei: 50n },
      ],
      store: new MemoryBudgetStore(),
      clock,
    });

    assert.equal((await ledger.tryReserve(100, 100n)).ok, true);
    // Chain 1's independent cap is untouched by chain 100 being exhausted.
    assert.equal((await ledger.tryReserve(1, 50n)).ok, true);
    assert.equal((await ledger.tryReserve(1, 1n)).ok, false);
  });
});

describe("BudgetLedger — UTC day rollover", () => {
  it("resets spend when the injected clock crosses into a new UTC day", async () => {
    const clock = { now: () => Date.parse("2026-07-31T23:59:00Z") };
    const store = new MemoryBudgetStore();
    const ledger = new BudgetLedger({ budgets: [{ chainId: 100, dailyCapWei: 100n }], store, clock });

    const day1 = await ledger.tryReserve(100, 100n);
    assert.equal(day1.ok, true);

    // Same day, would cross the cap.
    const stillDay1 = await ledger.tryReserve(100, 1n);
    assert.equal(stillDay1.ok, false);

    // Cross midnight UTC.
    clock.now = () => Date.parse("2026-08-01T00:05:00Z");

    const day2 = await ledger.tryReserve(100, 100n);
    assert.equal(day2.ok, true, "a new UTC day must reset the spent amount to zero");
  });

  it("persists the UTC day key (YYYY-MM-DD) derived from the injected clock", async () => {
    const clock = { now: () => Date.parse("2026-07-31T10:00:00Z") };
    const store = new MemoryBudgetStore();
    const ledger = new BudgetLedger({ budgets: [{ chainId: 100, dailyCapWei: 100n }], store, clock });

    await ledger.tryReserve(100, 10n);
    const state = await store.load();
    assert.equal(state["100"].day, "2026-07-31");
    assert.equal(state["100"].spentWei, "10");
  });
});

describe("MemoryBudgetStore", () => {
  it("round-trips whatever is saved", async () => {
    const store = new MemoryBudgetStore();
    await store.save({ "100": { day: "2026-07-31", spentWei: "5" } });
    assert.deepEqual(await store.load(), { "100": { day: "2026-07-31", spentWei: "5" } });
  });

  it("load() before any save() returns an empty object", async () => {
    const store = new MemoryBudgetStore();
    assert.deepEqual(await store.load(), {});
  });
});

describe("FileBudgetStore", () => {
  it("load() on a path with no file yet returns an empty object, not a throw", async () => {
    const store = new FileBudgetStore(join(dir, "never-written.json"));
    assert.deepEqual(await store.load(), {});
  });

  it("persists across instances — a fresh FileBudgetStore pointed at the same path sees a prior save", async () => {
    const path = join(dir, "budgets.json");
    const writer = new FileBudgetStore(path);
    await writer.save({ "100": { day: "2026-07-31", spentWei: "42" } });

    // A brand-new instance has no in-memory cache — this only passes if
    // save() actually persisted to disk.
    const reader = new FileBudgetStore(path);
    assert.deepEqual(await reader.load(), { "100": { day: "2026-07-31", spentWei: "42" } });
  });

  it("creates the parent directory if it does not exist yet", async () => {
    const nestedPath = join(dir, "nested", "deeper", "budgets.json");
    const store = new FileBudgetStore(nestedPath);
    await store.save({ "100": { day: "2026-07-31", spentWei: "1" } });

    const reader = new FileBudgetStore(nestedPath);
    assert.deepEqual(await reader.load(), { "100": { day: "2026-07-31", spentWei: "1" } });
  });

  it("leaves no leftover .tmp files behind after a successful save", async () => {
    const path = join(dir, "budgets.json");
    const store = new FileBudgetStore(path);
    await store.save({ "100": { day: "2026-07-31", spentWei: "1" } });
    await store.save({ "100": { day: "2026-07-31", spentWei: "2" } });

    const entries = await readdir(dir);
    const tmpFiles = entries.filter((e) => e.includes(".tmp"));
    assert.deepEqual(tmpFiles, []);
    assert.ok(entries.includes("budgets.json"));
  });

  it("a BudgetLedger backed by FileBudgetStore persists reservations across a process restart", async () => {
    const path = join(dir, "budgets.json");
    const clock = { now: () => Date.parse("2026-07-31T10:00:00Z") };
    const budgets = [{ chainId: 100, dailyCapWei: 100n }];

    const ledgerA = new BudgetLedger({ budgets, store: new FileBudgetStore(path), clock });
    assert.equal((await ledgerA.tryReserve(100, 70n)).ok, true);

    // Simulate a restart: a brand-new BudgetLedger + FileBudgetStore over the
    // same on-disk file.
    const ledgerB = new BudgetLedger({ budgets, store: new FileBudgetStore(path), clock });
    const stillEnough = await ledgerB.tryReserve(100, 30n);
    assert.equal(stillEnough.ok, true, "30 more on top of the persisted 70 lands exactly on the 100 cap");

    const overBudget = await ledgerB.tryReserve(100, 1n);
    assert.equal(overBudget.ok, false, "the cap has now been fully spent across both instances");
  });
});

describe("BudgetLedger — per-subject daily share (I1)", () => {
  it("denies a subject's reservation that would exceed the default 20% (dailyCapWei/5) share, even though the chain cap has room", async () => {
    const clock = { now: () => Date.parse("2026-07-31T10:00:00Z") };
    const ledger = new BudgetLedger({
      // dailyCapWei/5 = 20 — one subject requesting 21 must be denied even
      // though the chain's 100-wei cap is nowhere near exhausted.
      budgets: [{ chainId: 100, dailyCapWei: 100n }],
      store: new MemoryBudgetStore(),
      clock,
    });

    const result = await ledger.tryReserve(100, 21n, "citizen:alice");
    assert.equal(result.ok, false);
    assert.match(result.reason ?? "", /per-subject/i);
  });

  it("allows a subject's reservation landing exactly on the default per-subject share (boundary)", async () => {
    const clock = { now: () => Date.parse("2026-07-31T10:00:00Z") };
    const ledger = new BudgetLedger({
      budgets: [{ chainId: 100, dailyCapWei: 100n }],
      store: new MemoryBudgetStore(),
      clock,
    });

    const result = await ledger.tryReserve(100, 20n, "citizen:alice");
    assert.equal(result.ok, true);
    const overShare = await ledger.tryReserve(100, 1n, "citizen:alice");
    assert.equal(overShare.ok, false, "one wei over the subject's own exhausted share must be denied");
  });

  it("an explicit perSubjectDailyCapWei overrides the default 20% fraction", async () => {
    const clock = { now: () => Date.parse("2026-07-31T10:00:00Z") };
    const ledger = new BudgetLedger({
      budgets: [{ chainId: 100, dailyCapWei: 100n, perSubjectDailyCapWei: 5n }],
      store: new MemoryBudgetStore(),
      clock,
    });

    const first = await ledger.tryReserve(100, 5n, "citizen:bob");
    assert.equal(first.ok, true);
    const second = await ledger.tryReserve(100, 1n, "citizen:bob");
    assert.equal(second.ok, false, "the explicit 5-wei per-subject cap, not the default 20-wei fraction, must apply");
  });

  it("tracks each subject's share independently — one subject exhausting theirs does not block another", async () => {
    const clock = { now: () => Date.parse("2026-07-31T10:00:00Z") };
    const ledger = new BudgetLedger({
      budgets: [{ chainId: 100, dailyCapWei: 100n }],
      store: new MemoryBudgetStore(),
      clock,
    });

    assert.equal((await ledger.tryReserve(100, 20n, "citizen:carol")).ok, true);
    assert.equal((await ledger.tryReserve(100, 1n, "citizen:carol")).ok, false, "carol's own share is now spent");
    assert.equal((await ledger.tryReserve(100, 20n, "citizen:dave")).ok, true, "dave's independent share is untouched");
  });

  it("a subject's share resets on UTC day rollover, same as the chain total", async () => {
    const clock = { now: () => Date.parse("2026-07-31T23:59:00Z") };
    const ledger = new BudgetLedger({
      budgets: [{ chainId: 100, dailyCapWei: 100n }],
      store: new MemoryBudgetStore(),
      clock,
    });

    assert.equal((await ledger.tryReserve(100, 20n, "citizen:erin")).ok, true);
    assert.equal((await ledger.tryReserve(100, 1n, "citizen:erin")).ok, false);

    clock.now = () => Date.parse("2026-08-01T00:05:00Z");
    assert.equal((await ledger.tryReserve(100, 20n, "citizen:erin")).ok, true, "a new UTC day resets erin's own share too");
  });

  it("omitting `subject` enforces only the chain-wide cap — unchanged, backward-compatible behavior", async () => {
    const clock = { now: () => Date.parse("2026-07-31T10:00:00Z") };
    const ledger = new BudgetLedger({
      budgets: [{ chainId: 100, dailyCapWei: 100n }],
      store: new MemoryBudgetStore(),
      clock,
    });

    // No subject given: 60 wei (well over the 20-wei default per-subject
    // share) is still allowed, because no subject is being tracked here.
    assert.equal((await ledger.tryReserve(100, 60n)).ok, true);
  });
});

describe("BudgetLedger — concurrent reservations on one instance are serialized", () => {
  it("two overlapping tryReserve calls never both succeed past the cap", async () => {
    const clock = { now: () => Date.parse("2026-07-31T10:00:00Z") };
    const ledger = new BudgetLedger({
      budgets: [{ chainId: 100, dailyCapWei: 100n }],
      store: new MemoryBudgetStore(),
      clock,
    });

    const [a, b] = await Promise.all([ledger.tryReserve(100, 60n), ledger.tryReserve(100, 60n)]);
    const okCount = [a, b].filter((r) => r.ok).length;
    assert.equal(okCount, 1, "only one of two concurrent 60-wei reservations against a 100-wei cap may succeed");
  });
});
