import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryEventSink, FileEventSink, type UsageEvent } from "../src/events.js";

const evt: UsageEvent = { at: "2026-08-11T00:00:00.000Z", kind: "account.created", subject: "0xabc" };

test("MemoryEventSink collects events in order", async () => {
  const sink = new MemoryEventSink();
  await sink.record(evt);
  await sink.record({ ...evt, kind: "message.signed" });
  assert.deepEqual(sink.events.map((e) => e.kind), ["account.created", "message.signed"]);
});

test("FileEventSink appends one JSON object per line, creating the directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "netizen-events-"));
  const path = join(dir, "nested", "events.jsonl");
  const sink = new FileEventSink(path);
  await sink.record(evt);
  await sink.record({ ...evt, kind: "userop.sponsored", chainId: 100 });

  const lines = (await readFile(path, "utf8")).trim().split("\n");
  assert.equal(lines.length, 2);
  assert.deepEqual(JSON.parse(lines[0]), evt);
  assert.equal(JSON.parse(lines[1]).chainId, 100);
});
