import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { orgIdFromUuid } from "@ortis-protocol/protocol";
import { verifyEvent, type NostrEvent } from "@ortis-protocol/nostr";
import { geohash, openingHoursString, orgKeyLookup } from "../src/listings.js";
import { publishOnce, type LedgerRow, type PublisherDeps } from "../src/sync.js";

const ORG = "11111111-1111-1111-1111-111111111111";
const LISTING = "https://www.openstreetmap.org/node/123456";
const T0 = "2026-12-29T10:00:00+00:00";
const T1 = "2026-12-29T11:00:00+00:00";
type Row = Record<string, unknown>;

const claim = (over: Row = {}): Row => ({
  id: "c1", listing_url: LISTING, account_id: ORG, status: "active", claimed_at: T0, updated_at: T1,
  confirmation: "none", confirmation_at: null,
  public_profile: {
    name: "Bäckerei Beispiel", category: "unternehmen", business_category: "einzelhandel", place_ags: "12068468",
    opening_hours: { monday: { open: "06:00", close: "18:00", closed: false } },
  },
  ...over,
});

/** A small database and relay: patches and the ledger stick, so passes can follow each other. */
function world(claims: Row[], over: Partial<PublisherDeps> = {}) {
  const tables: Record<string, Row[]> = {
    listing_claims: claims,
    nostr_publications: [],
    accounts: [{ id: ORG, account_type: "organisation", name: "Interner Name", bio: "nicht bestätigt", slug: "baeckerei", updated_at: T1 }],
  };
  const published: NostrEvent[] = [];
  const logs: string[] = [];
  const deps: PublisherDeps = {
    nodeSecret: "a-node-secret-with-plenty-of-entropy-0123456789",
    nodeId: "roebel",
    datasets: ["orgs", "listings"],
    fetchRows: async (table) => (tables[table] ?? []).map((r) => ({ ...r })),
    updateRow: async (table, query, body) => {
      Object.assign(tables[table].find((r) => query === `id=eq.${String(r.id)}`)!, body);
    },
    recordPublications: async (rows: LedgerRow[]) => {
      tables.nostr_publications = rows as unknown as Row[];
    },
    isOrgKeyAuthorized: async () => true,
    relayUrl: "ws://relay",
    makeClient: () => ({
      publish: async (e: NostrEvent) => {
        published.push(e);
        return { ok: true, message: "" };
      },
      close: () => {},
    }),
    log: (m) => logs.push(m),
    ...over,
  };
  const pass = async () => {
    published.length = 0;
    await publishOnce(deps);
    return [...published];
  };
  return { pass, tables, logs, deps };
}
const kind = (events: NostrEvent[], k: number) => events.filter((e) => e.kind === k);
const tag = (e: NostrEvent, name: string) => e.tags.find((t) => t[0] === name);

describe("claimed business profiles (OSP-19)", () => {
  it("publishes only the confirmed fields, under the organisation's key", async () => {
    const events = await world([claim()]).pass();
    const [profile, ...others] = kind(events, 0);
    assert.equal(others.length, 0);
    assert.equal(verifyEvent(profile), true);
    assert.deepEqual(JSON.parse(profile.content), {
      name: "Bäckerei Beispiel", category: "unternehmen", business_category: "einzelhandel", opening_hours: "Mo 06:00-18:00",
    });
    assert.deepEqual(profile.tags, [
      ["netizen_org", orgIdFromUuid(ORG), "roebel"], ["L", "de.ags"], ["l", "12068468", "de.ags"], ["r", LISTING, "listing"],
    ]);
  });

  it("adds the position only when the owner confirmed it", async () => {
    const c = claim();
    Object.assign(c.public_profile as Row, { latitude: 57.64911, longitude: 10.40744, address: "Markt 1" });
    const [profile] = kind(await world([c]).pass(), 0);
    assert.deepEqual(tag(profile, "g"), ["g", "u4pruydqq"]);
    assert.equal(JSON.parse(profile.content).address, "Markt 1");
  });

  it("publishes nothing about a claim that is not confirmed, not even the ordinary profile", async () => {
    const w = world([claim({ public_profile: null, updated_at: T0 })]);
    // The organisation was public before it claimed the listing.
    w.tables.nostr_publications = [{ source_id: ORG, event_id: "a".repeat(64) }];
    assert.deepEqual(await w.pass(), []);
  });

  it("confirms the listing with the town key, and builds the same event on the next pass", async () => {
    const w = world([claim()]);
    const [a] = kind(await w.pass(), 32140);
    const [b] = kind(await w.pass(), 32140);
    assert.equal(a.id, b.id);
    assert.equal(a.content, "");
    assert.deepEqual(a.tags, [["d", LISTING], ["status", "claimed"], ["netizen_org", orgIdFromUuid(ORG), "roebel"]]);
  });

  it("does not confirm without an authorised key, and leaves the state alone when the chain is unreachable", async () => {
    const no = world([claim()], { isOrgKeyAuthorized: async () => false });
    assert.equal(kind(await no.pass(), 32140).length, 0);
    const down = world([claim({ confirmation: "claimed", confirmation_at: T1 })], {
      isOrgKeyAuthorized: async () => { throw new Error("rpc down"); },
    });
    assert.deepEqual(tag(kind(await down.pass(), 32140)[0], "status"), ["status", "claimed"]);
    assert.equal(down.tables.listing_claims[0].confirmation, "claimed");
  });

  it("withdraws the confirmation when the key is no longer authorised", async () => {
    const w = world([claim({ confirmation: "claimed", confirmation_at: T1 })], { isOrgKeyAuthorized: async () => false });
    const [e] = kind(await w.pass(), 32140);
    assert.deepEqual(e.tags, [["d", LISTING], ["status", "withdrawn"]]);
  });

  it("requests deletion of the profile once the owner takes it back", async () => {
    const w = world([claim()]);
    const [profile] = kind(await w.pass(), 0);
    Object.assign(w.tables.listing_claims[0], { status: "withdrawn", public_profile: null, updated_at: "2026-12-29T12:00:00+00:00" });
    const events = await w.pass();
    assert.equal(kind(events, 0).length, 0);
    const [deletion] = kind(events, 5);
    assert.equal(deletion.pubkey, profile.pubkey);
    assert.deepEqual(deletion.tags, [["e", profile.id], ["k", "0"]]);
    assert.deepEqual(tag(kind(events, 32140)[0], "status"), ["status", "withdrawn"]);
  });

  it("speaks for the new holder after a listing changed hands", async () => {
    const other = "22222222-2222-2222-2222-222222222222";
    const w = world([
      claim({ id: "old", account_id: other, status: "withdrawn", public_profile: null, confirmation: "withdrawn", confirmation_at: T1 }),
      claim({ confirmation: "claimed", confirmation_at: T0 }),
    ]);
    const confirmations = kind(await w.pass(), 32140);
    assert.equal(confirmations.length, 1);
    assert.equal(tag(confirmations[0], "netizen_org")?.[1], orgIdFromUuid(ORG));
  });

  it("ends the claim when the organisation's account is gone", async () => {
    const w = world([claim({ confirmation: "claimed", confirmation_at: T1 })]);
    w.tables.accounts = [];
    const events = await w.pass();
    assert.equal(kind(events, 0).length, 0);
    assert.equal(w.tables.listing_claims[0].status, "withdrawn");
    assert.deepEqual(tag(kind(events, 32140)[0], "status"), ["status", "withdrawn"]);
  });

  it("holds back every organisation profile when the claims cannot be read", async () => {
    const w = world([]);
    const fetchRows = w.deps.fetchRows;
    w.deps.fetchRows = async (table, query) => {
      if (table === "listing_claims") throw new Error("503");
      return fetchRows(table, query);
    };
    assert.deepEqual(await w.pass(), []);
    assert.ok(w.logs.some((l) => l.includes("listings load failed")));
  });

  it("leaves organisations without a listing as they were", async () => {
    const [profile] = kind(await world([]).pass(), 0);
    assert.deepEqual(profile.tags, [["netizen_org", "baeckerei", "roebel"]]);
  });
});

describe("helpers", () => {
  it("writes opening hours as OSP-19 rules", () => {
    const day = (open: string, close: string, closed = false) => ({ open, close, closed });
    const week = day("09:00", "17:00");
    assert.equal(
      openingHoursString({ monday: week, tuesday: week, wednesday: week, thursday: day("", "", true), friday: day("18:00", "02:00"), saturday: week, sunday: day("x", "y") }),
      "Mo-We 09:00-17:00; Fr 18:00-02:00; Sa 09:00-17:00",
    );
    assert.equal(openingHoursString({}), null);
    assert.equal(openingHoursString("Mo-Fr"), null);
  });

  it("encodes a known geohash", () => assert.equal(geohash(57.64911, 10.40744, 11), "u4pruydqqvj"));

  it("reads the registry, and throws instead of guessing", async () => {
    const answer = (body: unknown) => (async () => new Response(JSON.stringify(body))) as unknown as typeof fetch;
    const id = orgIdFromUuid(ORG);
    const key = "b".repeat(64);
    assert.equal(await orgKeyLookup("http://rpc", "0x1", answer({ result: `0x${"0".repeat(63)}1` }))(id, key), true);
    assert.equal(await orgKeyLookup("http://rpc", "0x1", answer({ result: `0x${"0".repeat(64)}` }))(id, key), false);
    await assert.rejects(orgKeyLookup("http://rpc", "0x1", answer({ result: "0x" }))(id, key));
    await assert.rejects(orgKeyLookup("http://rpc", "0x1", answer({ error: { message: "limit" } }))(id, key), /limit/);
  });
});
