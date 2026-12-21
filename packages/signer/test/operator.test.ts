import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { createSignerServer, type SignerServerOpts } from "../src/api.js";
import { StaticTokenVerifier } from "../src/auth.js";
import { MemoryAuditSink } from "../src/audit.js";
import type { UsageEvent } from "../src/events.js";
import { aggregateUsage, readJsonlEvents } from "../src/operator.js";
import { PolicyEngine } from "../src/policy.js";
import { MemoryKeyStore, Vault } from "../src/vault.js";

const NOW = Date.parse("2026-08-15T12:00:00Z");

function ev(kind: UsageEvent["kind"], subject: string, daysAgo: number, chainId?: number): UsageEvent {
  return {
    at: new Date(NOW - daysAgo * 86_400_000).toISOString(),
    kind,
    subject,
    ...(chainId !== undefined ? { chainId } : {}),
  };
}

describe("aggregateUsage", () => {
  const events: UsageEvent[] = [
    ev("account.created", "a", 0),
    ev("account.created", "b", 2),
    ev("message.signed", "a", 0),
    ev("message.signed", "a", 0),
    ev("userop.signed", "b", 1, 100),
    ev("userop.sponsored", "b", 1, 100),
    ev("userop.sponsored", "c", 10, 8453),
    ev("account.created", "old", 40),
  ];

  it("totals count only events inside the window", () => {
    const m = aggregateUsage(events, { days: 30, now: NOW });
    assert.equal(m.totals.accountsCreated, 2);
    assert.equal(m.totals.messagesSigned, 2);
    assert.equal(m.totals.userOpsSigned, 1);
    assert.equal(m.totals.userOpsSponsored, 2);
  });

  it("counts distinct active subjects for day/week/month — counted, never listed", () => {
    const m = aggregateUsage(events, { days: 30, now: NOW });
    assert.equal(m.activeSubjects.day, 1); // a
    assert.equal(m.activeSubjects.week, 2); // a, b
    assert.equal(m.activeSubjects.month, 3); // a, b, c ("old" is outside)
    // The subjects themselves must not appear anywhere in the output.
    assert.ok(!JSON.stringify(m).includes('"a"'));
  });

  it("buckets per UTC day with zero-filled gaps, oldest first", () => {
    const m = aggregateUsage(events, { days: 3, now: NOW });
    assert.equal(m.daily.length, 3);
    assert.equal(m.daily[2]?.date, "2026-08-15");
    assert.equal(m.daily[2]?.messagesSigned, 2);
    assert.equal(m.daily[1]?.date, "2026-08-14");
    assert.equal(m.daily[1]?.userOpsSponsored, 1);
    assert.equal(m.daily[0]?.userOpsSponsored, 0);
  });

  it("splits sponsored/signed userOps per chain", () => {
    const m = aggregateUsage(events, { days: 30, now: NOW });
    assert.deepEqual(m.sponsoredByChain, [
      { chainId: 100, count: 1 },
      { chainId: 8453, count: 1 },
    ]);
  });
});

describe("readJsonlEvents", () => {
  it("reads events, skipping malformed lines, and returns [] for a missing file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "operator-test-"));
    const path = join(dir, "events.jsonl");
    writeFileSync(
      path,
      `${JSON.stringify(ev("account.created", "a", 0))}\nnot json\n${JSON.stringify(ev("message.signed", "a", 0))}\n`,
    );
    const events = await readJsonlEvents(path);
    assert.equal(events.length, 2);
    assert.deepEqual(await readJsonlEvents(join(dir, "missing.jsonl")), []);
  });
});

async function withServer(
  operator: SignerServerOpts["operator"],
  fn: (url: string) => Promise<void>,
): Promise<void> {
  const server: Server = createSignerServer({
    vault: new Vault({ store: new MemoryKeyStore(), masterKey: randomBytes(32).toString("hex") }),
    policy: new PolicyEngine({}),
    audit: new MemoryAuditSink(),
    verifier: new StaticTokenVerifier({}),
    operator,
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("operator surface", () => {
  // Server-path tests aggregate against the REAL clock (the route passes no
  // `now`), so the fixture event must sit in the actual past, not at the
  // fixed test-NOW (which may still be in the future at run time).
  const operator = {
    token: "op-secret",
    readEvents: async () => [
      { at: new Date(Date.now() - 60_000).toISOString(), kind: "account.created" as const, subject: "a" },
    ],
  };

  it("is 404-closed when no operator config exists", async () => {
    await withServer(undefined, async (url) => {
      for (const path of ["/operator", "/v1/operator/metrics", "/v1/operator/config"]) {
        const res = await fetch(`${url}${path}`);
        assert.equal(res.status, 404, path);
      }
    });
  });

  it("rejects a wrong or missing bearer token on the data endpoints", async () => {
    await withServer(operator, async (url) => {
      const missing = await fetch(`${url}/v1/operator/metrics`);
      assert.equal(missing.status, 401);
      const wrong = await fetch(`${url}/v1/operator/metrics`, {
        headers: { authorization: "Bearer nope" },
      });
      assert.equal(wrong.status, 401);
    });
  });

  it("serves metrics and config with the operator token", async () => {
    await withServer(operator, async (url) => {
      const metrics = await fetch(`${url}/v1/operator/metrics?days=7`, {
        headers: { authorization: "Bearer op-secret" },
      });
      assert.equal(metrics.status, 200);
      const body = (await metrics.json()) as { windowDays: number; totals: { accountsCreated: number } };
      assert.equal(body.windowDays, 7);
      assert.equal(body.totals.accountsCreated, 1);

      const config = await fetch(`${url}/v1/operator/config`, {
        headers: { authorization: "Bearer op-secret" },
      });
      assert.equal(config.status, 200);
      const cfg = (await config.json()) as { accountConfig: { factory: string }; sponsorship: null };
      assert.match(cfg.accountConfig.factory, /^0x/);
      assert.equal(cfg.sponsorship, null);
    });
  });

  it("serves the dashboard HTML shell (no data, no secrets baked in)", async () => {
    await withServer(operator, async (url) => {
      const res = await fetch(`${url}/operator`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type") ?? "", /text\/html/);
      const html = await res.text();
      assert.match(html, /Netizen Account/);
      // The shell must never embed the operator token or any data — the
      // page authenticates client-side against the JSON endpoints.
      assert.ok(!html.includes("op-secret"));
    });
  });

  it("caps the metrics window", async () => {
    await withServer(operator, async (url) => {
      const res = await fetch(`${url}/v1/operator/metrics?days=100000`, {
        headers: { authorization: "Bearer op-secret" },
      });
      const body = (await res.json()) as { windowDays: number };
      assert.ok(body.windowDays <= 365);
    });
  });
});
