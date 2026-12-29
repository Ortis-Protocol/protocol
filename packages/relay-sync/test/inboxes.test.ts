import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildEvent, buildGroupInboxEvent, getPublicKeyHex, sealFor, type NostrEvent } from "@ortis-protocol/nostr";
import { renderInboxes, resolveInboxes, syncInboxes } from "../src/inboxes.js";
import { sealedIdsFor } from "../src/vanish.js";

const key = (n: number) => new Uint8Array(32).fill(n);
const ORG_SK = key(31);
const STRANGER_SK = key(32);
const ORG = getPublicKeyHex(ORG_SK);
const G1 = getPublicKeyHex(key(41));
const G2 = getPublicKeyHex(key(42));
const T0 = 1_766_900_000;
const members = new Set([ORG]);

describe("the relay's group inbox list (OSP-20)", () => {
  it("lists an open inbox announced by a member", () => {
    const r = resolveInboxes({ announcements: [buildGroupInboxEvent(ORG_SK, G1, { createdAt: T0 })], members });
    assert.deepEqual(r.inboxes, [G1]);
  });

  it("the newest version decides: a closed inbox is not listed", () => {
    const open = buildGroupInboxEvent(ORG_SK, G1, { createdAt: T0 });
    const closed = buildGroupInboxEvent(ORG_SK, G1, { closed: true, createdAt: T0 + 10 });
    assert.deepEqual(resolveInboxes({ announcements: [closed, open], members }).inboxes, []);
    assert.deepEqual(resolveInboxes({ announcements: [open, buildGroupInboxEvent(ORG_SK, G1, { createdAt: T0 + 20 }), closed], members }).inboxes, [G1]);
  });

  it("an announcement by someone who is not a member does not count", () => {
    const r = resolveInboxes({ announcements: [buildGroupInboxEvent(STRANGER_SK, G1, { createdAt: T0 })], members });
    assert.deepEqual(r.inboxes, []);
    assert.equal(r.skipped[0].reason, "not-a-member");
  });

  it("a stranger cannot close a member's inbox", () => {
    const open = buildGroupInboxEvent(ORG_SK, G1, { createdAt: T0 });
    const foreign = buildGroupInboxEvent(STRANGER_SK, G1, { closed: true, createdAt: T0 + 10 });
    assert.deepEqual(resolveInboxes({ announcements: [open, foreign], members }).inboxes, [G1]);
  });

  it("a forged or malformed announcement is skipped", () => {
    const good = buildGroupInboxEvent(ORG_SK, G1, { createdAt: T0 });
    const forged = { ...good, tags: [["d", G2], ["status", "open"]] } as NostrEvent;
    const noStatus = buildEvent(ORG_SK, 32150, "", { tags: [["d", G2]], createdAt: T0 });
    assert.deepEqual(resolveInboxes({ announcements: [forged, noStatus], members }).inboxes, []);
  });

  it("a member key is not listed as an inbox", () => {
    const r = resolveInboxes({ announcements: [buildGroupInboxEvent(ORG_SK, ORG, { createdAt: T0 })], members });
    assert.deepEqual(r.inboxes, []);
  });

  it("over the limit, the newest inboxes count", () => {
    const announcements = [1, 2, 3].map((i) => buildGroupInboxEvent(ORG_SK, getPublicKeyHex(key(50 + i)), { createdAt: T0 + i }));
    const r = resolveInboxes({ announcements, members, maxPerOwner: 2 });
    assert.deepEqual(r.inboxes, [getPublicKeyHex(key(52)), getPublicKeyHex(key(53))].sort());
    assert.equal(r.skipped.filter((s) => s.reason === "over-limit").length, 1);
  });

  it("a pass reads kind 32150 and writes the list; a relay failure leaves the file alone", async () => {
    let written: string[] | null = null;
    const r = await syncInboxes({
      query: async (filters) => {
        assert.deepEqual(filters[0].kinds, [32150]);
        return [buildGroupInboxEvent(ORG_SK, G1, { createdAt: T0 })];
      },
      members,
      inboxesPath: "/nowhere",
      write: async (_path, inboxes) => { written = inboxes; return true; },
    });
    assert.deepEqual(written, [G1]);
    assert.equal(r.listed, 1);
    assert.match(renderInboxes([G1]), new RegExp(`\\n${G1}\\n$`));

    written = null;
    await assert.rejects(syncInboxes({ query: async () => { throw new Error("down"); }, members, inboxesPath: "/nowhere", write: async () => { written = []; return true; } }));
    assert.equal(written, null);
  });
});

describe("a request to vanish and sealed events (OSP-20 §5)", () => {
  it("finds the sealed events addressed to the member, and only those", () => {
    const reader = getPublicKeyHex(key(61));
    const forReader = sealFor(key(62), reader, { kind: 1, content: "x" }, { now: T0 });
    const forOther = sealFor(key(62), G1, { kind: 1, content: "x" }, { now: T0 });
    const late = sealFor(key(62), reader, { kind: 1, content: "x" }, { now: T0 + 10 * 86_400 });
    const twoReaders = { ...forReader, id: "a".repeat(64), tags: [["p", reader], ["p", G1]] } as NostrEvent;
    const post = buildEvent(key(62), 1, "hi", { tags: [["p", reader]], createdAt: T0 });
    assert.deepEqual(sealedIdsFor([forReader, forOther, late, twoReaders, post], reader, T0), [forReader.id]);
  });
});
