import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildAppKeyGrantEvent,
  buildAppKeyGrantRemovalEvent,
  buildDelegatedEvent,
  buildEvent,
  getPublicKeyHex,
  type NostrEvent,
} from "@ortis-protocol/nostr";
import { parseAppKeys, renderAppKeys, resolveAppKeys, syncAppKeys } from "../src/appkeys.js";
import { delegatedIds, deletableIds, removedAppKeys } from "../src/vanish.js";

const key = (n: number) => new Uint8Array(32).fill(n);
const MEMBER_SK = key(21);
const APP_SK = key(22);
const OTHER_SK = key(23);
const MEMBER = getPublicKeyHex(MEMBER_SK);
const APP = getPublicKeyHex(APP_SK);
const OTHER = getPublicKeyHex(OTHER_SK);
const T0 = 1_766_900_000;
const DAY = 86_400;
const members = new Set([MEMBER]);

const grant = (over: Record<string, unknown> = {}, createdAt = T0, sk = MEMBER_SK) =>
  buildAppKeyGrantEvent(sk, { appKey: APP, kinds: [1, 7], from: T0, until: T0 + 30 * DAY, ...over } as never, { createdAt });
const resolve = (grants: NostrEvent[], deletions: NostrEvent[] = [], now = T0 + 60, reservedKinds: number[] = []) =>
  resolveAppKeys({ grants, deletions, members, now, reservedKinds });

describe("the relay's app key list (OSP-16)", () => {
  it("lists a valid grant of a member with its window and kinds", () => {
    const { entries } = resolve([grant()]);
    assert.deepEqual(entries, [{ appKey: APP, member: MEMBER, from: T0, end: T0 + 30 * DAY, kinds: [1, 7] }]);
  });

  it("round-trips through the file format", () => {
    const { entries } = resolve([grant()]);
    assert.deepEqual(parseAppKeys(renderAppKeys(entries)), entries);
    assert.match(renderAppKeys(entries), new RegExp(`\\n${APP} ${MEMBER} ${T0} ${T0 + 30 * DAY} 1,7\\n$`));
  });

  it("does not list a grant by someone who is not a member", () => {
    const { entries, skipped } = resolve([grant({}, T0, OTHER_SK)]);
    assert.deepEqual(entries, []);
    assert.equal(skipped[0].reason, "not-a-member");
  });

  it("the newest version decides: a stop ends the listing at `ended`, then drops it", () => {
    const versions = [grant(), grant({ ended: T0 + DAY }, T0 + DAY)];
    assert.equal(resolve(versions, [], T0 + DAY - 1).entries[0].end, T0 + DAY);
    assert.deepEqual(resolve(versions, [], T0 + DAY).entries, []);
    // An invalid newest version does not fall back to the older valid one.
    const broken = buildEvent(MEMBER_SK, 32120, "", { createdAt: T0 + 5, tags: [["d", APP], ["p", APP], ["k", "0"], ["from", String(T0)], ["until", String(T0 + DAY)]] });
    assert.deepEqual(resolve([grant(), broken]).entries, []);
  });

  it("a removed grant is never listed again, even when granted anew", () => {
    const removal = buildAppKeyGrantRemovalEvent(MEMBER_SK, APP, { createdAt: T0 + 100 });
    assert.deepEqual(resolve([grant()], [removal]).entries, []);
    assert.deepEqual(resolve([grant({}, T0 + 200)], [removal], T0 + 300).entries, []);
  });

  it("ignores a removal signed by someone else", () => {
    const forged = buildEvent(OTHER_SK, 5, "", { createdAt: T0 + 100, tags: [["a", `32120:${MEMBER}:${APP}`]] });
    assert.equal(resolve([grant()], [forged]).entries.length, 1);
  });

  it("refuses a grant that lists a kind the node reserves", () => {
    assert.deepEqual(resolve([grant({ kinds: [1, 2100] })], [], T0 + 60, [2100]).entries, []);
  });

  it("a relay failure leaves the file untouched", async () => {
    let written = false;
    await assert.rejects(
      syncAppKeys({
        query: async () => {
          throw new Error("relay down");
        },
        members,
        appKeysPath: "/nowhere/appkeys.txt",
        write: async () => (written = true),
      }),
    );
    assert.equal(written, false);
  });

  it("asks the relay only for deletions that name a grant it holds", async () => {
    const filters: Record<string, unknown>[] = [];
    let out: unknown;
    const result = await syncAppKeys({
      query: async (f) => {
        filters.push(...f);
        return (f[0].kinds as number[])[0] === 32120 ? [grant()] : [];
      },
      members,
      appKeysPath: "x",
      now: T0 + 60,
      write: async (_p, entries) => ((out = entries), true),
    });
    assert.equal(result.listed, 1);
    assert.deepEqual(filters[1]["#a"], [`32120:${MEMBER}:${APP}`]);
    assert.equal((out as unknown[]).length, 1);
  });
});

describe("deletion rules for delegated events (OSP-16 §4, §5)", () => {
  const mine = buildDelegatedEvent(APP_SK, MEMBER, 1, "für mich", { createdAt: T0 + 60 });
  const others = buildDelegatedEvent(APP_SK, OTHER, 1, "für jemand anderen", { createdAt: T0 + 61 });
  const own = buildEvent(MEMBER_SK, 1, "selbst", { createdAt: T0 + 62 });
  const all = [mine, others, own];
  const del = (sk: Uint8Array, ids: string[]) => buildEvent(sk, 5, "", { tags: ids.map((id) => ["e", id]) });

  it("a member may delete their own events and those written on their behalf", () => {
    assert.deepEqual(deletableIds(del(MEMBER_SK, all.map((e) => e.id)), all).sort(), [mine.id, own.id].sort());
  });

  it("a stranger may delete neither", () => {
    assert.deepEqual(deletableIds(del(key(29), all.map((e) => e.id)), all), []);
  });

  it("an app key may delete only what it signed, never the member's own events", () => {
    const byApp = buildDelegatedEvent(APP_SK, MEMBER, 5, "", { tags: all.map((e) => ["e", e.id]) });
    assert.deepEqual(deletableIds(byApp, all).sort(), [mine.id, others.id].sort());
  });

  it("finds the app keys a removal names, only for the remover's own grants", () => {
    assert.deepEqual(removedAppKeys(buildAppKeyGrantRemovalEvent(MEMBER_SK, APP)), [APP]);
    assert.deepEqual(removedAppKeys(buildEvent(OTHER_SK, 5, "", { tags: [["a", `32120:${MEMBER}:${APP}`]] })), []);
  });

  it("removal covers only what the key wrote for that member", () => {
    assert.deepEqual(delegatedIds(all, MEMBER), [mine.id]);
    assert.deepEqual(delegatedIds(all, MEMBER, T0), []);
  });
});
