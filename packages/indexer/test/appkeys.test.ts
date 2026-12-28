import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import {
  buildAppKeyGrantEvent,
  buildAppKeyGrantRemovalEvent,
  buildDelegatedEvent,
  buildEvent,
  getPublicKeyHex,
  type NostrEvent,
} from "@ortis-protocol/nostr";
import { ingestSource, type Source } from "../src/ingest.js";
import { buildEventQuery } from "../src/query.js";
import { SCHEMA_SQL } from "../src/schema.js";

/**
 * OSP-16 against a real Postgres (PGlite, in process). The rules live half in
 * TypeScript and half in SQL, so a fake database would only test the fake.
 */

const key = (n: number) => new Uint8Array(32).fill(n);
const MEMBER_SK = key(11);
const APP_SK = key(12);
const OTHER_SK = key(13);
const MEMBER = getPublicKeyHex(MEMBER_SK);
const APP = getPublicKeyHex(APP_SK);
const OTHER = getPublicKeyHex(OTHER_SK);
const T0 = 1_766_900_000;
const DAY = 86_400;
const SOURCE: Source = { nodeId: "roebel", relay: "ws://strfry:7777", kinds: [1, 5, 7] };

let db: PGlite;
const query = async (sql: string, values: unknown[]) => (await db.query(sql, values as never[])).rows as Record<string, unknown>[];

async function ingest(events: NostrEvent[]) {
  return ingestSource(SOURCE, {
    insert: async (sql, values) => {
      await db.query(sql, values as never[]);
    },
    query,
    watermark: async () => null,
    makeClient: () => ({ query: async () => events, close: () => {} }) as never,
  });
}

async function ids(filter: Parameters<typeof buildEventQuery>[0] = {}): Promise<string[]> {
  const built = buildEventQuery({ limit: 200, ...filter });
  return (await query(built.text, built.values)).map((r) => String(r.id));
}

const grant = (over: Record<string, unknown> = {}, createdAt = T0) =>
  buildAppKeyGrantEvent(MEMBER_SK, { appKey: APP, kinds: [1, 7], from: T0, until: T0 + 30 * DAY, ...over } as never, { createdAt });
const post = (content: string, at = T0 + 60, kind = 1, sk = APP_SK, member = MEMBER) =>
  buildDelegatedEvent(sk, member, kind, content, { createdAt: at });

before(async () => {
  db = new PGlite();
  await db.exec(SCHEMA_SQL);
});
beforeEach(async () => {
  await db.exec("TRUNCATE nostr_events; TRUNCATE nostr_deletions;");
});

describe("delegated events in the index (OSP-16)", () => {
  it("stores a delegated event only when a grant permits it", async () => {
    const allowed = post("erlaubt");
    const wrongKind = post("falsche Art", T0 + 61, 1111);
    const tooLate = post("zu spät", T0 + 31 * DAY);
    // Order on the wire is not ours to choose: the grant arrives LAST here.
    const result = await ingest([allowed, wrongKind, tooLate, grant()]);
    assert.equal(result.rejected, 2);
    assert.deepEqual(await ids({ kinds: [1, 1111] }), [allowed.id]);
  });

  it("rejects a delegated event with no grant at all", async () => {
    const result = await ingest([post("ohne Erlaubnis")]);
    assert.equal(result.rejected, 1);
    assert.deepEqual(await ids(), []);
  });

  it("does not let a member claim another member's app key", async () => {
    const theft = buildAppKeyGrantEvent(OTHER_SK, { appKey: APP, kinds: [1], from: T0, until: T0 + DAY }, { createdAt: T0 });
    const mine = post("von mir");
    await ingest([grant(), theft, mine]);
    assert.deepEqual(await ids({ members: [OTHER], kinds: [1] }), []);
    assert.deepEqual(await ids({ members: [MEMBER], kinds: [1] }), [mine.id]);
  });

  it("member= finds own and delegated events, authors= only the signing key", async () => {
    const own = buildEvent(MEMBER_SK, 1, "selbst", { createdAt: T0 + 10 });
    const viaApp = post("über die App");
    const stranger = buildEvent(OTHER_SK, 1, "fremd", { createdAt: T0 + 20 });
    await ingest([grant(), own, viaApp, stranger]);
    assert.deepEqual((await ids({ members: [MEMBER], kinds: [1] })).sort(), [own.id, viaApp.id].sort());
    assert.deepEqual(await ids({ authors: [MEMBER], kinds: [1] }), [own.id]);
    assert.deepEqual(await ids({ authors: [APP], kinds: [1] }), [viaApp.id]);
  });

  it("stop keeps what was written before and refuses what comes after", async () => {
    const before = post("vorher", T0 + 60);
    await ingest([grant(), before]);
    const after = post("nachher", T0 + 2 * DAY);
    const result = await ingest([grant({ ended: T0 + DAY }, T0 + DAY), after]);
    assert.equal(result.rejected, 1);
    assert.deepEqual(await ids({ kinds: [1] }), [before.id]);
  });

  it("narrowing a grant prunes events of the removed kind", async () => {
    const note = post("Beitrag", T0 + 60, 1);
    const reaction = post("+", T0 + 61, 7);
    await ingest([grant(), note, reaction]);
    await ingest([grant({ kinds: [1] }, T0 + 100)]);
    assert.deepEqual(await ids({ kinds: [1, 7] }), [note.id]);
  });

  it("an older version of the grant arriving late does not undo a stop", async () => {
    const early = post("früh", T0 + 60);
    const late = post("spät", T0 + 2 * DAY);
    await ingest([grant({ ended: T0 + DAY }, T0 + DAY), early]);
    const result = await ingest([grant({}, T0), late]);
    assert.equal(result.rejected, 1);
    assert.deepEqual(await ids({ kinds: [1] }), [early.id]);
  });

  it("remove deletes everything the app key wrote, and it cannot come back", async () => {
    const a = post("eins");
    const b = post("zwei", T0 + 61);
    const own = buildEvent(MEMBER_SK, 1, "selbst", { createdAt: T0 + 10 });
    await ingest([grant(), a, b, own]);
    await ingest([buildAppKeyGrantRemovalEvent(MEMBER_SK, APP, { createdAt: T0 + 500 })]);
    assert.deepEqual(await ids({ kinds: [1, 32120] }), [own.id]);

    // A mirror offers the old events again, and the member tries a fresh grant for the same key.
    const result = await ingest([a, b, grant({}, T0 + 900), post("neu", T0 + 950)]);
    assert.equal(result.rejected, 4);
    assert.deepEqual(await ids({ kinds: [1, 32120] }), [own.id]);
  });

  it("someone else cannot remove a member's grant", async () => {
    const a = post("bleibt");
    await ingest([grant(), a]);
    const forged = buildEvent(OTHER_SK, 5, "", { createdAt: T0 + 500, tags: [["a", `32120:${MEMBER}:${APP}`]] });
    await ingest([forged]);
    assert.deepEqual(await ids({ kinds: [1] }), [a.id]);
  });

  it("the member can delete one delegated event; nobody else can", async () => {
    const a = post("weg");
    const b = post("bleibt", T0 + 61);
    await ingest([grant(), a, b]);
    await ingest([buildEvent(OTHER_SK, 5, "", { createdAt: T0 + 200, tags: [["e", a.id], ["e", b.id]] })]);
    assert.equal((await ids({ kinds: [1] })).length, 2);
    await ingest([buildEvent(MEMBER_SK, 5, "", { createdAt: T0 + 300, tags: [["e", a.id]] })]);
    assert.deepEqual(await ids({ kinds: [1] }), [b.id]);
    // Offered again by a mirror: stays gone.
    await ingest([a]);
    assert.deepEqual(await ids({ kinds: [1] }), [b.id]);
  });

  it("the app key can delete its own event under a running grant, not after it ended", async () => {
    const a = post("eins");
    const b = post("zwei", T0 + 61);
    await ingest([grant(), a, b]);
    const del = buildDelegatedEvent(APP_SK, MEMBER, 5, "", { createdAt: T0 + 120, tags: [["e", a.id]] });
    await ingest([del]);
    assert.deepEqual(await ids({ kinds: [1] }), [b.id]);
    const lateDel = buildDelegatedEvent(APP_SK, MEMBER, 5, "", { createdAt: T0 + 40 * DAY, tags: [["e", b.id]] });
    const result = await ingest([lateDel]);
    assert.equal(result.rejected, 1);
    assert.deepEqual(await ids({ kinds: [1] }), [b.id]);
  });

  it("rejects an invalid grant and a doubled onbehalf tag", async () => {
    const badGrant = buildEvent(MEMBER_SK, 32120, "", {
      createdAt: T0,
      tags: [["d", APP], ["p", APP], ["k", "0"], ["from", String(T0)], ["until", String(T0 + DAY)]],
    });
    const doubled = buildEvent(APP_SK, 1, "x", { createdAt: T0 + 60, tags: [["onbehalf", MEMBER], ["onbehalf", OTHER]] });
    const result = await ingest([badGrant, doubled, post("ohne gültige Erlaubnis")]);
    assert.equal(result.rejected, 3);
    assert.deepEqual(await ids(), []);
  });

  it("without a way to read grants, every delegated event is rejected", async () => {
    const events = [grant(), post("x")];
    const result = await ingestSource(SOURCE, {
      insert: async (sql, values) => {
        await db.query(sql, values as never[]);
      },
      watermark: async () => null,
      makeClient: () => ({ query: async () => events, close: () => {} }) as never,
    });
    assert.equal(result.rejected, 1);
  });
});
