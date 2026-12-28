import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { orgIdFromUuid, verifyOrgEvent } from "@ortis-protocol/protocol";
import { MAPPER_VERSION } from "../src/mappers.js";
import { campaignToSpec, campaignTotals, membershipOfferToSpec, membershipStats, ORG_TOOL_KINDS, sponsorsToSpec } from "../src/orgtools.js";
import { buildSpecs } from "../src/sync.js";

const ORG = "11111111-1111-1111-1111-111111111111";
const SPONSOR = "22222222-2222-2222-2222-222222222222";
const PERSON = "33333333-3333-3333-3333-333333333333";
const ORGS = new Set([ORG, SPONSOR]);
const NODE = "roebel";
const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);

const SETTINGS = {
  account_id: ORG,
  enabled: true,
  require_approval: true,
  questions: ["Warum möchtest du mitmachen?", "  "],
  welcome_message: "Schön, dass du da bist. Der Schlüssel liegt unter der Matte.",
  dues_enabled: true,
  dues_amount_cents: 2400,
  dues_interval: "year",
  updated_at: "2026-12-21T10:00:00+00:00",
  updated_by: "0xabc",
};

describe("membership offer", () => {
  it("publishes the offer with the count, never the roster or the welcome message", () => {
    const stats = membershipStats([
      { account_id: ORG, status: "active", created_at: "2026-12-22T08:00:00+00:00", decided_at: "2026-12-23T09:00:00+00:00" },
      { account_id: ORG, status: "pending", created_at: "2026-12-24T08:00:00+00:00", decided_at: null },
      { account_id: ORG, status: "left", created_at: "2026-12-20T08:00:00+00:00", decided_at: "2026-12-25T07:00:00+00:00" },
    ]);
    const spec = membershipOfferToSpec(SETTINGS, ORGS, stats.get(ORG), NODE, "https://www.roebel.app/api/org-members")!;
    assert.equal(spec.kind, ORG_TOOL_KINDS.membershipOffer);
    assert.equal(spec.scope, `org-${ORG}`);
    assert.equal(spec.d, `membership:${ORG}`);
    assert.deepEqual(spec.tags.find((t) => t[0] === "netizen_org"), ["netizen_org", orgIdFromUuid(ORG), NODE]);
    assert.deepEqual(spec.tags.find((t) => t[0] === "status"), ["status", "open"]);
    assert.deepEqual(spec.tags.find((t) => t[0] === "approval"), ["approval", "required"]);
    assert.deepEqual(spec.tags.filter((t) => t[0] === "question"), [["question", "Warum möchtest du mitmachen?"]]);
    assert.deepEqual(spec.tags.find((t) => t[0] === "members"), ["members", "1"]);
    assert.deepEqual(spec.tags.find((t) => t[0] === "dues"), ["dues", "2400", "EUR", "year"]);
    // The newest roster change is later than the settings edit, so it sets created_at.
    assert.equal(spec.createdAt, at("2026-12-25T07:00:00+00:00") + MAPPER_VERSION);
    const serialized = JSON.stringify(spec);
    assert.ok(!serialized.includes("Matte"));
    assert.ok(!serialized.includes("0xabc"));
  });

  it("replaces an open offer with a closed one when the org switches it off", () => {
    const spec = membershipOfferToSpec({ ...SETTINGS, enabled: false }, ORGS, undefined, NODE)!;
    assert.deepEqual(spec.tags.find((t) => t[0] === "status"), ["status", "closed"]);
    assert.equal(spec.tags.find((t) => t[0] === "members"), undefined);
    assert.equal(spec.tags.find((t) => t[0] === "question"), undefined);
  });

  it("refuses accounts that are not organisations", () => {
    assert.equal(membershipOfferToSpec({ ...SETTINGS, account_id: PERSON }, ORGS, undefined, NODE), null);
  });

  it("carries a tag that verifies against the registry once the key is authorised", async () => {
    const spec = membershipOfferToSpec(SETTINGS, ORGS, undefined, NODE)!;
    const pubkey = "a".repeat(64);
    const verdict = await verifyOrgEvent({ pubkey, tags: spec.tags }, async (orgId, key) => orgId === orgIdFromUuid(ORG) && key === pubkey);
    assert.deepEqual(verdict, { ok: true, orgId: orgIdFromUuid(ORG) });
  });
});

const CAMPAIGN = {
  id: "44444444-4444-4444-4444-444444444444",
  account_id: ORG,
  title: "Neues Dach fürs Bootshaus",
  description: "Das Dach ist undicht.",
  goal_cents: 500000,
  ends_on: "2027-03-31",
  status: "active",
  media: [
    { type: "image", url: "https://cdn.example/dach.jpg" },
    { type: "image", url: "http://insecure.example/x.jpg" },
    { type: "video", url: "https://videodelivery.example/abc/manifest/video.m3u8" },
  ],
  created_by: "0xabc",
  updated_at: "2026-12-22T10:00:00+00:00",
  closed_at: null,
};

describe("campaign", () => {
  const supports = [
    { campaign_id: CAMPAIGN.id, amount_cents: 2500, status: "paid", livemode: true, paid_at: "2026-12-23T12:00:00+00:00", display_name: "Erika Musterfrau", message: "Viel Erfolg" },
    { campaign_id: CAMPAIGN.id, amount_cents: 5000, status: "paid", livemode: true, paid_at: "2026-12-24T12:00:00+00:00" },
    { campaign_id: CAMPAIGN.id, amount_cents: 9900, status: "paid", livemode: false, paid_at: "2026-12-26T12:00:00+00:00" },
    { campaign_id: CAMPAIGN.id, amount_cents: 700, status: "pending", livemode: true, paid_at: null },
  ];

  it("publishes totals only, and counts live paid supports only", () => {
    const totals = campaignTotals(supports);
    const spec = campaignToSpec(CAMPAIGN, ORGS, totals.get(CAMPAIGN.id), NODE, "https://www.roebel.app/")!;
    assert.equal(spec.kind, ORG_TOOL_KINDS.campaign);
    assert.equal(spec.d, `campaign:${CAMPAIGN.id}`);
    assert.equal(spec.content, "Das Dach ist undicht.");
    assert.deepEqual(spec.tags.find((t) => t[0] === "goal"), ["goal", "500000", "EUR"]);
    assert.deepEqual(spec.tags.find((t) => t[0] === "raised"), ["raised", "7500", "EUR"]);
    assert.deepEqual(spec.tags.find((t) => t[0] === "supporters"), ["supporters", "2"]);
    assert.deepEqual(spec.tags.find((t) => t[0] === "ends"), ["ends", "2027-03-31"]);
    assert.deepEqual(spec.tags.filter((t) => t[0] === "image"), [["image", "https://cdn.example/dach.jpg"]]);
    assert.equal(spec.tags.filter((t) => t[0] === "video").length, 1);
    assert.deepEqual(spec.tags.find((t) => t[0] === "r"), ["r", `https://www.roebel.app/aktion/${CAMPAIGN.id}`]);
    assert.equal(spec.createdAt, at("2026-12-24T12:00:00+00:00") + MAPPER_VERSION);
    const serialized = JSON.stringify(spec);
    assert.ok(!serialized.includes("Musterfrau"));
    assert.ok(!serialized.includes("Viel Erfolg"));
    assert.ok(!serialized.includes("0xabc"));
  });

  it("marks an ended campaign closed", () => {
    const spec = campaignToSpec({ ...CAMPAIGN, status: "closed", closed_at: "2026-12-27T08:00:00+00:00" }, ORGS, undefined, NODE)!;
    assert.deepEqual(spec.tags.find((t) => t[0] === "status"), ["status", "closed"]);
    assert.equal(spec.createdAt, at("2026-12-27T08:00:00+00:00") + MAPPER_VERSION);
  });
});

describe("sponsors", () => {
  const orgs = new Map([
    [ORG, { name: "Ruderverein", updatedAt: at("2026-12-26T10:00:00+00:00") }],
    [SPONSOR, { name: "Bäckerei Schmidt", updatedAt: 0 }],
  ]);
  const pubkeyOf = (uuid: string) => (uuid === SPONSOR ? "b".repeat(64) : null);
  const rows = [
    { account_id: ORG, sponsor_account_id: null, name: "Autohaus Meier", website_url: "https://meier.example", perk: "Trikots", position: 2, created_at: "2026-12-22T10:00:00+00:00" },
    { account_id: ORG, sponsor_account_id: SPONSOR, name: null, website_url: null, perk: null, position: 1, created_at: "2026-12-22T11:00:00+00:00" },
    { account_id: ORG, sponsor_account_id: PERSON, name: null, website_url: null, perk: null, position: 3, created_at: "2026-12-22T12:00:00+00:00" },
  ];

  it("lists sponsors in the org's order and tags linked orgs by pubkey", () => {
    const spec = sponsorsToSpec(ORG, rows, orgs, NODE, pubkeyOf)!;
    assert.equal(spec.kind, ORG_TOOL_KINDS.sponsors);
    assert.deepEqual(spec.tags.filter((t) => t[0] === "sponsor"), [
      ["sponsor", "Bäckerei Schmidt", "", "", "b".repeat(64)],
      ["sponsor", "Autohaus Meier", "https://meier.example", "Trikots", ""],
    ]);
    assert.deepEqual(spec.tags.filter((t) => t[0] === "p"), [["p", "b".repeat(64)]]);
    // The org row's updated_at is newer than any sponsor row: it carries removals and re-ordering.
    assert.equal(spec.createdAt, at("2026-12-26T10:00:00+00:00") + MAPPER_VERSION);
    assert.deepEqual(spec.ledger, { sourceType: "org_sponsors", sourceId: ORG });
  });

  it("builds an empty list that replaces the old one", () => {
    const spec = sponsorsToSpec(ORG, [], orgs, NODE, pubkeyOf)!;
    assert.equal(spec.tags.filter((t) => t[0] === "sponsor").length, 0);
  });
});

describe("orgtools dataset", () => {
  const tables: Record<string, Record<string, unknown>[]> = {
    accounts: [
      { id: ORG, account_type: "organisation", name: "Ruderverein", updated_at: "2026-12-26T10:00:00+00:00" },
      { id: SPONSOR, account_type: "organisation", name: "Bäckerei Schmidt", updated_at: "2026-12-01T10:00:00+00:00" },
    ],
    org_membership_settings: [SETTINGS],
    org_memberships: [],
    org_campaigns: [CAMPAIGN],
    org_campaign_supports: [],
    org_sponsors: [],
    nostr_publications: [{ source_id: ORG }],
  };

  it("builds one event per offer, campaign and previously published sponsor list", async () => {
    const specs = await buildSpecs({
      datasets: ["orgtools"],
      nodeId: NODE,
      nodeSecret: "test-secret",
      fetchRows: async (table) => tables[table] ?? [],
    });
    assert.deepEqual(specs.map((s) => s.kind).sort(), [32130, 32131, 32132]);
  });

  it("never selects wallets, answers, names or messages", async () => {
    const queries: string[] = [];
    await buildSpecs({
      datasets: ["orgtools"],
      nodeId: NODE,
      nodeSecret: "test-secret",
      fetchRows: async (table, query) => {
        queries.push(`${table}?${query}`);
        return tables[table] ?? [];
      },
    });
    const all = queries.filter((q) => !q.startsWith("accounts")).join("\n");
    for (const forbidden of ["wallet", "answers", "display_name", "message", "stripe", "created_by", "updated_by"]) {
      assert.ok(!all.includes(forbidden), `query selects ${forbidden}`);
    }
  });

  it("keeps the other datasets alive when its tables fail", async () => {
    const logs: string[] = [];
    const specs = await buildSpecs({
      datasets: ["orgs", "orgtools"],
      nodeId: NODE,
      nodeSecret: "test-secret",
      log: (m) => logs.push(m),
      fetchRows: async (table) => {
        if (table === "org_campaigns") throw new Error("org_campaigns: PostgREST 400");
        return tables[table] ?? [];
      },
    });
    assert.deepEqual(specs.map((s) => s.kind), [0, 0]);
    assert.equal(logs.length, 1);
  });
});
