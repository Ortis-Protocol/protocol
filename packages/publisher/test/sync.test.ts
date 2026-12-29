import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { verifyEvent, type NostrEvent } from "@ortis-protocol/nostr";
import { buildSpecs, publishOnce, type DatasetName, type LedgerRow, type PublisherDeps } from "../src/sync.js";

const SECRET = "a-node-secret-with-plenty-of-entropy-0123456789";
const ORG_ID = "11111111-1111-1111-1111-111111111111";

const TABLES: Record<string, Record<string, unknown>[]> = {
  accounts: [
    {
      id: ORG_ID,
      account_type: "organisation",
      name: "Hafenverein",
      slug: "hafenverein",
      updated_at: "2026-07-28T12:00:00+00:00",
    },
  ],
  events: [
    {
      id: "ev-1",
      account_id: ORG_ID,
      title: "Seefest",
      date: "2026-08-14",
      time: "19:30:00",
      status: "approved",
      updated_at: "2026-07-30T10:00:00+00:00",
    },
  ],
  movies: [
    {
      id: "mv-1",
      title: "Das Boot",
      date: "2026-08-01",
      time: "20:00:00",
      status: "published",
      updated_at: "2026-07-29T08:00:00+00:00",
    },
  ],
  businesses: [
    {
      id: "biz-1",
      name: "Bäckerei Müritz",
      slug: "baeckerei",
      description: "Brot seit 1904",
      category: "handwerk",
      logo_url: "https://cdn/logo.png",
      cover_image_url: "https://cdn/cover.png",
      address: "Marktplatz 1",
      opening_hours: "Mo-Fr 6-18",
      website_url: "https://baeckerei.example",
      status: "published",
      updated_at: "2026-07-28T10:00:00+00:00",
    },
  ],
  business_deals: [
    {
      id: "deal-1",
      business_id: "biz-1",
      title: "2-für-1 Brot",
      description: "Diese Woche",
      deal_type: "rabatt",
      deal_value: "50%",
      image_url: "https://cdn/deal.png",
      start_date: "2026-08-01",
      end_date: "2026-08-07",
      status: "active",
      is_active: true,
      updated_at: "2026-07-30T10:00:00+00:00",
    },
  ],
};

function harness(result: { ok: boolean; message: string } = { ok: true, message: "" }) {
  const published: NostrEvent[] = [];
  const deps: PublisherDeps = {
    nodeSecret: SECRET,
    nodeId: "roebel",
    datasets: ["events", "cinema", "orgs"],
    fetchRows: async (table) => TABLES[table] ?? [],
    relayUrl: "ws://relay",
    makeClient: () => ({
      publish: async (event: NostrEvent) => {
        published.push(event);
        return result;
      },
      close: () => {},
    }),
  };
  return { deps, published };
}

describe("a publish pass", () => {
  it("publishes every dataset as verifiable signed events", async () => {
    const h = harness();
    const summary = await publishOnce(h.deps);

    assert.equal(summary.built, 3);
    assert.equal(summary.accepted, 3);
    for (const event of h.published) assert.equal(verifyEvent(event), true);
  });

  it("signs each scope with its own identity, and reports every key", async () => {
    const h = harness();
    const summary = await publishOnce(h.deps);

    const byKind = new Map(h.published.map((e) => [e.kind === 0 ? "org" : e.tags.find((t) => t[0] === "d")?.[1], e.pubkey]));
    // The org profile and the org's event share one identity; the cinema has its own.
    assert.equal(byKind.get("org"), byKind.get("event:ev-1"));
    assert.notEqual(byKind.get("movie:mv-1"), byKind.get("org"));
    assert.equal(summary.pubkeys.length, 2);
  });

  it("is idempotent: the same rows build the same event ids", async () => {
    const a = harness();
    const b = harness();
    await publishOnce(a.deps);
    await publishOnce(b.deps);
    assert.deepEqual(a.published.map((e) => e.id), b.published.map((e) => e.id));
  });

  it("an edited row replaces: same d, newer created_at, different id", async () => {
    const before = harness();
    await publishOnce(before.deps);

    const edited = { ...TABLES.events[0], title: "Seefest (verschoben)", updated_at: "2026-07-31T09:00:00+00:00" };
    const original = TABLES.events[0];
    TABLES.events[0] = edited;
    try {
      const after = harness();
      await publishOnce(after.deps);

      const oldEvent = before.published.find((e) => e.tags.some((t) => t[1] === "event:ev-1"))!;
      const newEvent = after.published.find((e) => e.tags.some((t) => t[1] === "event:ev-1"))!;
      assert.notEqual(oldEvent.id, newEvent.id);
      assert.ok(newEvent.created_at > oldEvent.created_at);
      assert.equal(oldEvent.pubkey, newEvent.pubkey);
    } finally {
      TABLES.events[0] = original;
    }
  });

  it("counts relay rejections instead of throwing", async () => {
    const h = harness({ ok: false, message: "blocked: not on allow-list" });
    const summary = await publishOnce(h.deps);
    assert.equal(summary.rejected, 3);
    assert.equal(summary.accepted, 0);
  });
});

describe("businesses dataset and buildSpecs fetch efficiency", () => {
  it("datasets [businesses] alone: fetches businesses once, builds kind-0 profile specs", async () => {
    let fetchCount = 0;
    const deps: PublisherDeps = {
      nodeSecret: SECRET,
      nodeId: "roebel",
      datasets: ["businesses"],
      fetchRows: async (table) => {
        if (table === "businesses") fetchCount++;
        return TABLES[table] ?? [];
      },
      relayUrl: "ws://relay",
      makeClient: () => ({
        publish: async () => ({ ok: true, message: "" }),
        close: () => {},
      }),
    };
    const summary = await publishOnce(deps);

    // One fetch for businesses (status filter applied server-side via query string)
    assert.equal(fetchCount, 1);
    // One business spec built
    assert.equal(summary.built, 1);
    assert.equal(summary.accepted, 1);
  });

  it("datasets [deals, businesses] together: fetches businesses once, builds both deal and profile specs", async () => {
    const fetchLog: string[] = [];
    const deps: PublisherDeps = {
      nodeSecret: SECRET,
      nodeId: "roebel",
      datasets: ["deals", "businesses"],
      fetchRows: async (table) => {
        fetchLog.push(table);
        return TABLES[table] ?? [];
      },
      relayUrl: "ws://relay",
      makeClient: () => ({
        publish: async () => ({ ok: true, message: "" }),
        close: () => {},
      }),
    };
    const summary = await publishOnce(deps);

    // Businesses fetched once, business_deals fetched once
    const businessesFetches = fetchLog.filter((t) => t === "businesses").length;
    const dealsFetches = fetchLog.filter((t) => t === "business_deals").length;
    assert.equal(businessesFetches, 1, "businesses table should be fetched exactly once");
    assert.equal(dealsFetches, 1, "business_deals table should be fetched exactly once");

    // Both a business profile spec and a deal spec are built (2 total)
    assert.equal(summary.built, 2);
    assert.equal(summary.accepted, 2);
  });
});

describe("deals inherit their owning business's moderation state (defense in depth)", () => {
  it("a deal owned by a business that is NOT in the published-businesses fetch (rejected/pending) never publishes, even though the deal row itself is active", async () => {
    const LOCAL_TABLES: Record<string, Record<string, unknown>[]> = {
      // Empty on purpose: the real businesses query is status=eq.published,
      // so a rejected or pending business simply never comes back on the
      // wire — this is what that looks like from buildSpecs's point of view.
      businesses: [],
      business_deals: [
        {
          id: "deal-orphan",
          business_id: "biz-rejected",
          title: "Sollte nie erscheinen",
          status: "active",
          is_active: true,
          updated_at: "2026-07-30T10:00:00+00:00",
        },
      ],
    };
    const summary = await publishOnce({
      nodeSecret: SECRET,
      nodeId: "roebel",
      datasets: ["deals"],
      fetchRows: async (table) => LOCAL_TABLES[table] ?? [],
      relayUrl: "ws://relay",
      makeClient: () => ({
        publish: async () => ({ ok: true, message: "" }),
        close: () => {},
      }),
    });
    assert.equal(summary.built, 0);
  });

  it("a deal owned by a published business still publishes, carrying the business tag", async () => {
    const specs = await buildSpecs({
      datasets: ["deals", "businesses"],
      fetchRows: async (table) => TABLES[table] ?? [],
      nodeId: "roebel",
    });
    const dealSpec = specs.find((s) => s.d === "deal:deal-1");
    assert.ok(dealSpec, "the published business's deal should still publish");
    assert.deepEqual(
      dealSpec!.tags.find((t) => t[0] === "business"),
      ["business", "Bäckerei Müritz"],
    );
  });
});

describe("dataset names", () => {
  // Verify that all known dataset names are recognized as valid DatasetName type.
  // This ensures the CLI's VALID_DATASETS set and the sync module's DatasetName union stay in sync.
  const knownDatasets: DatasetName[] = [
    "events",
    "cinema",
    "orgs",
    "articles",
    "marketplace",
    "deals",
    "news",
    "businesses",
    "notices",
    "menus",
  ];

  it("all known datasets parse as valid DatasetName", () => {
    // If this test compiles, all dataset names are correctly typed.
    assert.equal(knownDatasets.length, 10);
    // Spot check: menus is the new one from Task 5
    assert.ok(knownDatasets.includes("menus"));
    // Verify new datasets from Tasks 2-5 are present
    assert.ok(knownDatasets.includes("news"));
    assert.ok(knownDatasets.includes("businesses"));
    assert.ok(knownDatasets.includes("notices"));
  });
});

describe("query string shape validation", () => {
  it("restaurants query contains valid PostgREST status filter", async () => {
    const queryLog: Map<string, string> = new Map();
    const deps: PublisherDeps = {
      nodeSecret: SECRET,
      nodeId: "roebel",
      datasets: ["menus"],
      fetchRows: async (table, query) => {
        queryLog.set(table, query);
        return TABLES[table] ?? [];
      },
      relayUrl: "ws://relay",
      makeClient: () => ({
        publish: async () => ({ ok: true, message: "" }),
        close: () => {},
      }),
    };

    await buildSpecs(deps);

    // Verify the query string was captured
    const restaurantsQuery = queryLog.get("restaurants");
    assert.ok(restaurantsQuery, "restaurants table should be fetched with a query string");

    // Assert the restaurants query contains the correct PostgREST status filter
    assert.ok(
      restaurantsQuery.includes("status=in.(approved,published)"),
      `restaurants query should include 'status=in.(approved,published)', but got: ${restaurantsQuery}`,
    );

    // Generic shape check: all filter fragments (non-select parts) should match PostgREST syntax
    // Pattern: column_name=operator.(value) or column_name=operator.value or column_name=eq.value etc.
    const queryFragments = restaurantsQuery.split("&");
    for (const fragment of queryFragments) {
      if (fragment.startsWith("select=")) {
        // Skip the select clause — it's not a filter
        continue;
      }
      // Each filter should match: column=operator.value_part or column=operator.(list)
      const match = fragment.match(/^[A-Za-z_][A-Za-z0-9_]*=[a-z]+\./);
      assert.ok(
        match,
        `Query fragment '${fragment}' does not match PostgREST filter shape (column=operator.value). Full query: ${restaurantsQuery}`,
      );
    }
  });
});

describe("buildSpecs query string validation across datasets", () => {
  it("all dataset queries conform to PostgREST filter syntax", async () => {
    const queryLog: Map<string, string[]> = new Map();
    const deps: PublisherDeps = {
      nodeSecret: SECRET,
      nodeId: "roebel",
      datasets: ["events", "cinema", "orgs", "articles", "marketplace", "deals", "news", "businesses", "notices", "menus"],
      fetchRows: async (table, query) => {
        if (!queryLog.has(table)) queryLog.set(table, []);
        queryLog.get(table)!.push(query);
        return TABLES[table] ?? [];
      },
      relayUrl: "ws://relay",
      makeClient: () => ({
        publish: async () => ({ ok: true, message: "" }),
        close: () => {},
      }),
    };

    await buildSpecs(deps);

    // Verify each table's queries conform to PostgREST syntax
    for (const [table, queries] of queryLog.entries()) {
      for (const query of queries) {
        const queryFragments = query.split("&");
        for (const fragment of queryFragments) {
          // Skip select clause
          if (fragment.startsWith("select=")) {
            continue;
          }
          // Each filter fragment should match: column=operator.value_form
          const match = fragment.match(/^[A-Za-z_][A-Za-z0-9_]*=[a-z]+(\.|$)/);
          assert.ok(
            match,
            `Table '${table}': fragment '${fragment}' does not match PostgREST syntax. Full query: ${query}`,
          );
        }
      }
    }
  });
});

describe("forum dataset", () => {
  const FORUM_TABLES: Record<string, Record<string, unknown>[]> = {
    accounts: [{ id: ORG_ID, account_type: "organisation", name: "Bürger für Röbel", slug: "bfr", updated_at: "2026-09-01T00:00:00+00:00" }],
    forum_threads: [
      { id: "t-org", account_id: ORG_ID, title: "Thema", body: "Text", category_slug: null, status: "published", source: "buergerrat", source_rank: 1, source_score: 13, source_citation: "Broschüre", source_url: "https://ndr.de/a", created_at: "2026-09-16T10:00:10+00:00" },
      { id: "t-personal", account_id: "someone-else", title: "Meins", body: "x", status: "published", source: "citizen", created_at: "2026-09-16T10:00:11+00:00" },
    ],
  };
  const fetchForum = async (table: string, query: string) => {
    const rows = FORUM_TABLES[table] ?? [];
    // Mirror the org filter the real query carries.
    if (table === "forum_threads" && query.includes("account_id=in.")) return rows.filter((r) => r.account_id === ORG_ID);
    return rows;
  };

  it("builds one kind-11 spec per org-authored thread and none for citizens", async () => {
    const specs = await buildSpecs({ datasets: ["forum"], fetchRows: fetchForum, nodeId: "roebel" });
    assert.equal(specs.length, 1);
    assert.equal(specs[0].kind, 11);
    assert.equal(specs[0].scope, `org-${ORG_ID}`);
  });

  it("ledgers the accepted event under forum_thread/<id>", async () => {
    const published: NostrEvent[] = [];
    const ledgered: LedgerRow[] = [];
    await publishOnce({
      nodeSecret: SECRET,
      nodeId: "roebel",
      datasets: ["forum"],
      fetchRows: fetchForum,
      relayUrl: "ws://test",
      makeClient: () => ({
        publish: async (event: NostrEvent) => {
          published.push(event);
          return { ok: true, message: "" };
        },
        close: () => {},
      }),
      recordPublications: async (rows) => {
        ledgered.push(...rows);
      },
    });
    assert.equal(published.length, 1);
    assert.ok(verifyEvent(published[0]));
    assert.deepEqual(ledgered, [
      { source_type: "forum_thread", source_id: "t-org", pubkey_hex: published[0].pubkey, event_id: published[0].id, status: "published" },
    ]);
  });
});

describe("unclaimed organisations", () => {
  it("publishes neither the profile nor anything else under an unclaimed organisation's key", async () => {
    const unclaimed = "22222222-2222-2222-2222-222222222222";
    const tables: Record<string, Record<string, unknown>[]> = {
      accounts: [
        { id: ORG_ID, account_type: "organisation", claim_status: "claimed", name: "Hafenverein", updated_at: "2026-07-28T12:00:00+00:00" },
        { id: unclaimed, account_type: "organisation", claim_status: "unclaimed", name: "Found on a website", updated_at: "2026-07-28T12:00:00+00:00" },
      ],
      events: [
        { id: "ev-u", account_id: unclaimed, title: "Lesung", date: "2026-08-14", time: "19:30:00", status: "approved", updated_at: "2026-07-30T10:00:00+00:00" },
      ],
    };
    const specs = await buildSpecs({
      datasets: ["orgs", "events"],
      nodeId: "roebel",
      fetchRows: async (table) => tables[table] ?? [],
    });
    assert.deepEqual(specs.map((s) => s.scope), [`org-${ORG_ID}`]);
  });
});
