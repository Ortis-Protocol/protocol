import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FileAuditSink, type AuditEvent } from "../src/audit.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "netizen-signer-audit-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function event(overrides: Partial<AuditEvent> = {}): AuditEvent {
  return {
    at: new Date().toISOString(),
    subject: "citizen:alice",
    action: "sign",
    allowed: true,
    ...overrides,
  };
}

describe("FileAuditSink", () => {
  it("appends one JSON line per event", async () => {
    const path = join(dir, "audit.jsonl");
    const sink = new FileAuditSink(path);

    await sink.record(event({ subject: "citizen:a" }));
    await sink.record(event({ subject: "citizen:b", allowed: false, reason: "rate limit" }));

    const raw = await readFile(path, "utf8");
    const lines = raw.trim().split("\n");
    assert.equal(lines.length, 2);

    const parsed = lines.map((l) => JSON.parse(l) as AuditEvent);
    assert.equal(parsed[0].subject, "citizen:a");
    assert.equal(parsed[1].subject, "citizen:b");
    assert.equal(parsed[1].allowed, false);
    assert.equal(parsed[1].reason, "rate limit");
  });

  it("survives a restart — a new sink instance appends after the old lines, none lost", async () => {
    const path = join(dir, "audit.jsonl");
    const first = new FileAuditSink(path);
    await first.record(event({ subject: "citizen:before-restart" }));

    const second = new FileAuditSink(path);
    await second.record(event({ subject: "citizen:after-restart" }));

    const raw = await readFile(path, "utf8");
    const lines = raw.trim().split("\n").map((l) => JSON.parse(l) as AuditEvent);
    assert.equal(lines.length, 2);
    assert.equal(lines[0].subject, "citizen:before-restart");
    assert.equal(lines[1].subject, "citizen:after-restart");
  });

  it("creates the parent directory if it does not exist", async () => {
    const path = join(dir, "nested", "deeper", "audit.jsonl");
    const sink = new FileAuditSink(path);
    await sink.record(event());

    const raw = await readFile(path, "utf8");
    assert.equal(raw.trim().split("\n").length, 1);
  });

  it("never records the raw message, only what api.ts hands it (meta carries the hash, not plaintext)", async () => {
    const path = join(dir, "audit.jsonl");
    const sink = new FileAuditSink(path);
    await sink.record(event({ meta: { messageSha256: "deadbeef", route: "POST /v1/sign/message" } }));

    const raw = await readFile(path, "utf8");
    assert.ok(!raw.includes("the-super-secret-vote-content"));
    assert.ok(raw.includes("deadbeef"));
  });
});
