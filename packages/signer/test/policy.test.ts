import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PolicyEngine, MemoryAuditSink } from "../src/index.js";

describe("PolicyEngine", () => {
  it("allows the first sign action within the minute for citizen (default 30/min)", () => {
    const engine = new PolicyEngine({});
    const decision = engine.check("citizen:alice", "citizen", "sign");
    assert.ok(decision.allow, "first sign should be allowed");
  });

  it("allows up to the limit per minute for citizen", () => {
    const clock = { now: () => 1000 };
    const engine = new PolicyEngine({ clock });

    for (let i = 0; i < 30; i++) {
      const decision = engine.check(`citizen:alice`, "citizen", "sign");
      assert.ok(decision.allow, `sign #${i + 1} should be allowed (limit is 30)`);
    }

    // 31st should be denied
    const denied = engine.check("citizen:alice", "citizen", "sign");
    assert.ok(!denied.allow, "31st sign should be denied");
    assert.match(denied.reason || "", /limit|rate/i, "reason should mention limit");
  });

  it("allows up to the limit per minute for agent (default 60/min)", () => {
    const clock = { now: () => 2000 };
    const engine = new PolicyEngine({ clock });

    for (let i = 0; i < 60; i++) {
      const decision = engine.check(`agent:bot`, "agent", "sign");
      assert.ok(decision.allow, `sign #${i + 1} should be allowed (agent limit is 60)`);
    }

    // 61st should be denied
    const denied = engine.check("agent:bot", "agent", "sign");
    assert.ok(!denied.allow, "61st sign should be denied");
    assert.match(denied.reason || "", /limit|rate/i, "reason should mention limit");
  });

  it("allows up to the limit per minute for org (default 30/min)", () => {
    const clock = { now: () => 3000 };
    const engine = new PolicyEngine({ clock });

    for (let i = 0; i < 30; i++) {
      const decision = engine.check(`org:council`, "org", "sign");
      assert.ok(decision.allow, `sign #${i + 1} should be allowed (org limit is 30)`);
    }

    // 31st should be denied
    const denied = engine.check("org:council", "org", "sign");
    assert.ok(!denied.allow, "31st sign should be denied");
    assert.match(denied.reason || "", /limit|rate/i, "reason should mention limit");
  });

  it("allows custom limits via maxPerMinute", () => {
    const clock = { now: () => 4000 };
    const engine = new PolicyEngine({
      maxPerMinute: { citizen: 5, agent: 10, org: 3 },
      clock,
    });

    // Citizen should allow 5
    for (let i = 0; i < 5; i++) {
      const decision = engine.check("citizen:bob", "citizen", "sign");
      assert.ok(decision.allow, `citizen sign #${i + 1} should be allowed (custom limit 5)`);
    }
    const deniedCitizen = engine.check("citizen:bob", "citizen", "sign");
    assert.ok(!deniedCitizen.allow, "6th citizen sign should be denied");

    // Agent should allow 10
    for (let i = 0; i < 10; i++) {
      const decision = engine.check("agent:smartbot", "agent", "sign");
      assert.ok(decision.allow, `agent sign #${i + 1} should be allowed (custom limit 10)`);
    }
    const deniedAgent = engine.check("agent:smartbot", "agent", "sign");
    assert.ok(!deniedAgent.allow, "11th agent sign should be denied");

    // Org should allow 3
    for (let i = 0; i < 3; i++) {
      const decision = engine.check("org:team", "org", "sign");
      assert.ok(decision.allow, `org sign #${i + 1} should be allowed (custom limit 3)`);
    }
    const deniedOrg = engine.check("org:team", "org", "sign");
    assert.ok(!deniedOrg.allow, "4th org sign should be denied");
  });

  it("prunes old timestamps outside the one-minute window", () => {
    const clock = { now: () => 5000 };
    const engine = new PolicyEngine({ maxPerMinute: { citizen: 2, agent: 60, org: 30 }, clock });

    // Two signs at t=5000
    engine.check("citizen:carol", "citizen", "sign");
    engine.check("citizen:carol", "citizen", "sign");

    // Third at t=5000 should be denied
    let denied = engine.check("citizen:carol", "citizen", "sign");
    assert.ok(!denied.allow, "third sign at same time should be denied");

    // Advance clock by 60+ seconds (window expires)
    clock.now = () => 5000 + 61 * 1000;

    // Should allow again — old entries pruned
    const allowed = engine.check("citizen:carol", "citizen", "sign");
    assert.ok(allowed.allow, "should allow after window expires");
  });

  it("kill switch denies everything with reason 'kill switch'", () => {
    const engine = new PolicyEngine({
      killSwitch: () => true,
    });

    const signDecision = engine.check("citizen:dave", "citizen", "sign");
    assert.ok(!signDecision.allow, "kill switch should deny sign");
    assert.equal(signDecision.reason, "kill switch", "reason should be exactly 'kill switch'");

    const createDecision = engine.check("citizen:dave", "citizen", "create");
    assert.ok(!createDecision.allow, "kill switch should deny create");
    assert.equal(createDecision.reason, "kill switch", "reason should be exactly 'kill switch'");

    const exportDecision = engine.check("citizen:dave", "citizen", "export");
    assert.ok(!exportDecision.allow, "kill switch should deny export");
    assert.equal(exportDecision.reason, "kill switch", "reason should be exactly 'kill switch'");
  });

  it("kill switch can be toggled off after being on", () => {
    let killSwitchOn = true;
    const engine = new PolicyEngine({
      killSwitch: () => killSwitchOn,
    });

    const deniedWhenOn = engine.check("citizen:eve", "citizen", "sign");
    assert.ok(!deniedWhenOn.allow, "kill switch on should deny");

    killSwitchOn = false;

    const allowedWhenOff = engine.check("citizen:eve", "citizen", "sign");
    assert.ok(allowedWhenOff.allow, "kill switch off should allow");
  });

  it("export action is always allowed at most once per minute per subject regardless of class", () => {
    const clock = { now: () => 6000 };
    const engine = new PolicyEngine({ clock });

    // First export should be allowed
    const first = engine.check("citizen:frank", "citizen", "export");
    assert.ok(first.allow, "first export should be allowed");

    // Second export immediately after should be denied
    const second = engine.check("citizen:frank", "citizen", "export");
    assert.ok(!second.allow, "second export within one minute should be denied");
    assert.match(second.reason || "", /once per minute|export limit/i, "reason should mention export frequency");

    // Advance clock by 60+ seconds
    clock.now = () => 6000 + 61 * 1000;

    // Should allow again
    const third = engine.check("citizen:frank", "citizen", "export");
    assert.ok(third.allow, "export should be allowed after one minute");
  });

  it("export limit applies per subject, not shared across subjects", () => {
    const clock = { now: () => 7000 };
    const engine = new PolicyEngine({ clock });

    const export1 = engine.check("citizen:grace", "citizen", "export");
    assert.ok(export1.allow, "first export for grace should be allowed");

    const export2 = engine.check("citizen:grace", "citizen", "export");
    assert.ok(!export2.allow, "second export for grace should be denied");

    // But a different subject can export
    const export3 = engine.check("citizen:henry", "citizen", "export");
    assert.ok(export3.allow, "first export for henry should be allowed");
  });

  it("export action is not counted against the sign/create rate limits", () => {
    const clock = { now: () => 8000 };
    const engine = new PolicyEngine({ maxPerMinute: { citizen: 2, agent: 60, org: 30 }, clock });

    // Export twice (each is allowed up to once per minute)
    clock.now = () => 8000;
    engine.check("citizen:iris", "citizen", "export");

    clock.now = () => 8000 + 2000; // 2 seconds later
    engine.check("citizen:iris", "citizen", "export"); // This should deny per export rule

    // But we should still be able to sign twice
    clock.now = () => 8000 + 3000; // 3 seconds later
    const sign1 = engine.check("citizen:iris", "citizen", "sign");
    assert.ok(sign1.allow, "first sign should be allowed (not affected by export attempts)");

    const sign2 = engine.check("citizen:iris", "citizen", "sign");
    assert.ok(sign2.allow, "second sign should be allowed");

    // Third sign should be denied
    const sign3 = engine.check("citizen:iris", "citizen", "sign");
    assert.ok(!sign3.allow, "third sign should be denied (reached sign limit)");
  });

  it("create action respects the class-specific limits like sign", () => {
    const clock = { now: () => 9000 };
    const engine = new PolicyEngine({ maxPerMinute: { citizen: 2, agent: 60, org: 30 }, clock });

    const create1 = engine.check("citizen:jack", "citizen", "create");
    assert.ok(create1.allow, "first create should be allowed");

    const create2 = engine.check("citizen:jack", "citizen", "create");
    assert.ok(create2.allow, "second create should be allowed");

    const create3 = engine.check("citizen:jack", "citizen", "create");
    assert.ok(!create3.allow, "third create should be denied (same limit as sign)");
  });
});

describe("PolicyEngine — sponsor action (Task 3)", () => {
  it("defaults to citizen 20/min, org 20/min, agent 60/min — lower than sign/create for citizen and org", () => {
    const clock = { now: () => 10_000 };
    const engine = new PolicyEngine({ clock });

    for (let i = 0; i < 20; i++) {
      assert.ok(engine.check("citizen:sponsor-a", "citizen", "sponsor").allow, `citizen sponsor #${i + 1} should be allowed`);
    }
    const deniedCitizen = engine.check("citizen:sponsor-a", "citizen", "sponsor");
    assert.ok(!deniedCitizen.allow, "21st citizen sponsor should be denied");
    assert.equal(deniedCitizen.kind, "rate-limit");

    for (let i = 0; i < 20; i++) {
      assert.ok(engine.check("org:sponsor-a", "org", "sponsor").allow, `org sponsor #${i + 1} should be allowed`);
    }
    assert.ok(!engine.check("org:sponsor-a", "org", "sponsor").allow, "21st org sponsor should be denied");

    for (let i = 0; i < 60; i++) {
      assert.ok(engine.check("agent:sponsor-a", "agent", "sponsor").allow, `agent sponsor #${i + 1} should be allowed`);
    }
    assert.ok(!engine.check("agent:sponsor-a", "agent", "sponsor").allow, "61st agent sponsor should be denied");
  });

  it("sponsor's rate limit is tracked separately from sign/create for the same subject", () => {
    const clock = { now: () => 11_000 };
    const engine = new PolicyEngine({ maxPerMinute: { citizen: 1, agent: 60, org: 20 }, clock });

    // Exhaust the (overridden) sign limit — sponsor must be unaffected.
    assert.ok(engine.check("citizen:sponsor-b", "citizen", "sign").allow);
    assert.ok(!engine.check("citizen:sponsor-b", "citizen", "sign").allow, "sign limit of 1 should now be exhausted");

    assert.ok(engine.check("citizen:sponsor-b", "citizen", "sponsor").allow, "sponsor has its own default limit, untouched by sign's override");
  });

  it("sponsorMaxPerMinute overrides the sponsor-specific default without touching sign/create", () => {
    const clock = { now: () => 12_000 };
    const engine = new PolicyEngine({ sponsorMaxPerMinute: { citizen: 2, agent: 60, org: 20 }, clock });

    assert.ok(engine.check("citizen:sponsor-c", "citizen", "sponsor").allow);
    assert.ok(engine.check("citizen:sponsor-c", "citizen", "sponsor").allow);
    assert.ok(!engine.check("citizen:sponsor-c", "citizen", "sponsor").allow, "3rd sponsor should be denied under the 2/min override");

    // sign keeps its own (unrelated) default of 30/min.
    assert.ok(engine.check("citizen:sponsor-c", "citizen", "sign").allow);
  });

  it("kill switch also denies sponsor", () => {
    const engine = new PolicyEngine({ killSwitch: () => true });
    const decision = engine.check("citizen:sponsor-d", "citizen", "sponsor");
    assert.ok(!decision.allow);
    assert.equal(decision.kind, "kill-switch");
  });
});

describe("MemoryAuditSink", () => {
  it("records audit events", async () => {
    const sink = new MemoryAuditSink();

    await sink.record({
      at: new Date().toISOString(),
      subject: "citizen:user1",
      action: "sign",
      allowed: true,
    });

    assert.equal(sink.events.length, 1, "should have one event");
    assert.equal(sink.events[0].subject, "citizen:user1");
    assert.equal(sink.events[0].action, "sign");
    assert.ok(sink.events[0].allowed);
  });

  it("records multiple audit events in order", async () => {
    const sink = new MemoryAuditSink();

    await sink.record({
      at: new Date().toISOString(),
      subject: "agent:bot1",
      action: "sign",
      allowed: true,
    });

    await sink.record({
      at: new Date().toISOString(),
      subject: "org:council",
      action: "export",
      allowed: false,
      reason: "rate limited",
    });

    assert.equal(sink.events.length, 2, "should have two events");
    assert.equal(sink.events[0].subject, "agent:bot1");
    assert.equal(sink.events[1].subject, "org:council");
    assert.equal(sink.events[1].reason, "rate limited");
  });

  it("includes optional meta field when provided", async () => {
    const sink = new MemoryAuditSink();

    await sink.record({
      at: new Date().toISOString(),
      subject: "citizen:user2",
      action: "create",
      allowed: true,
      meta: { duration_ms: 42, retries: 0 },
    });

    assert.equal(sink.events.length, 1);
    assert.deepEqual(sink.events[0].meta, { duration_ms: 42, retries: 0 });
  });
});
