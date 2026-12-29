import assert from "node:assert/strict";
import { before, beforeEach, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { buildAppKeyGrantEvent, buildDelegatedEvent, buildEvent, getPublicKeyHex, type NostrEvent } from "@ortis-protocol/nostr";
import { ingestSource } from "../src/ingest.js";
import { buildEventQuery } from "../src/query.js";
import { SCHEMA_SQL } from "../src/schema.js";

const key = (n: number) => new Uint8Array(32).fill(n);
const [A, B, APP] = [key(21), key(22), key(23)];
const T = 1_766_900_000;
let db: PGlite;
const query = async (sql: string, v: unknown[]) => (await db.query(sql, v as never[])).rows as Record<string, unknown>[];
let asked: Record<string, unknown>[] = [];

const ingest = (events: NostrEvent[]) =>
  ingestSource({ nodeId: "roebel", relay: "ws://strfry:7777", kinds: [0, 1, 5] }, {
    insert: async (sql, v) => void (await db.query(sql, v as never[])),
    query,
    watermark: async () => null,
    relayUrls: ["wss://relay.example/"],
    makeClient: () => ({ query: async (f: never) => ((asked = f), events), close: () => {} }) as never,
  });
const contents = async () => {
  const q = buildEventQuery({ limit: 200 });
  return (await query(q.text, q.values)).map((r) => String(r.content)).sort();
};
const post = (sk: Uint8Array, text: string, at: number, kind = 1) => buildEvent(sk, kind, text, { createdAt: at });
const vanish = (sk: Uint8Array, at: number, relay = "ALL_RELAYS") =>
  buildEvent(sk, 62, "Konto gelöscht", { createdAt: at, tags: [["relay", relay]] });

before(async () => {
  db = new PGlite();
  await db.exec(SCHEMA_SQL);
});
beforeEach(async () => {
  await db.exec("TRUNCATE nostr_events; TRUNCATE nostr_deletions; TRUNCATE nostr_vanished;");
});

it("always asks the relay for account deletions", async () => {
  await ingest([]);
  assert.ok(asked.some((f) => JSON.stringify(f.kinds) === "[62]" && f.since === undefined));
});

it("drops everything the member wrote up to the request, and nobody else's", async () => {
  await ingest([post(A, "alt", T), post(A, "profil", T, 0), post(B, "fremd", T), post(A, "neu", T + 100)]);
  await ingest([vanish(A, T + 50)]);
  assert.deepEqual(await contents(), ["fremd", "neu"]);
});

it("does not let old events back in, and does not store the request", async () => {
  // Same pass, request last on the wire; then again from a peer later.
  await ingest([post(A, "alt", T), post(A, "profil", T, 0), vanish(A, T + 50)]);
  await ingest([post(A, "alt", T), post(A, "profil", T, 0), post(A, "zurück", T + 60)]);
  assert.deepEqual(await contents(), ["zurück"]);
});

it("covers what an app key wrote on the member's behalf", async () => {
  const grant = buildAppKeyGrantEvent(A, { appKey: getPublicKeyHex(APP), kinds: [1], from: T, until: T + 9999 }, { createdAt: T });
  const byApp = buildDelegatedEvent(APP, getPublicKeyHex(A), 1, "über App", { createdAt: T + 10 });
  await ingest([grant, byApp]);
  assert.ok((await contents()).includes("über App"));
  await ingest([vanish(A, T + 50)]);
  assert.deepEqual(await contents(), []);
  // A fresh grant after rejoining must not resurrect it either.
  const again = buildAppKeyGrantEvent(A, { appKey: getPublicKeyHex(APP), kinds: [1], from: T, until: T + 9999, name: "neu" }, { createdAt: T + 60 });
  await ingest([again, byApp]);
  assert.ok(!(await contents()).includes("über App"));
});

it("honours a request naming this relay and ignores one for another relay", async () => {
  await ingest([post(A, "a", T), post(B, "b", T)]);
  await ingest([vanish(A, T + 50, "wss://relay.example"), vanish(B, T + 50, "wss://other.example")]);
  assert.deepEqual(await contents(), ["b"]);
});
