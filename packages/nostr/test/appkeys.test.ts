import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  KIND_APP_KEY_GRANT,
  appKeyGrantAddress,
  authorOf,
  buildAppKeyGrantEvent,
  buildAppKeyGrantRemovalEvent,
  buildDelegatedEvent,
  checkDelegatedEvent,
  delegationOf,
  isGrantActive,
  isGrantableKind,
  parseAppKeyGrant,
  unsignedAppKeyGrant,
} from "../src/appkeys";
import { buildEvent, signEvent } from "../src/events";
import { getPublicKeyHex } from "../src/keys";

const key = (n: number) => new Uint8Array(32).fill(n);
const MEMBER_SK = key(1);
const APP_SK = key(2);
const OTHER_SK = key(3);
const MEMBER = getPublicKeyHex(MEMBER_SK);
const APP = getPublicKeyHex(APP_SK);
const OTHER = getPublicKeyHex(OTHER_SK);
const T0 = 1_766_900_000;
const DAY = 86_400;

const grant = (over: Partial<Parameters<typeof buildAppKeyGrantEvent>[1]> = {}, createdAt = T0) =>
  buildAppKeyGrantEvent(MEMBER_SK, { appKey: APP, kinds: [1, 7], from: T0, until: T0 + 30 * DAY, ...over }, { createdAt });

describe("grantable kinds", () => {
  it("allows regular kinds and refuses profile, contacts, deletion, vanish and replaceable kinds", () => {
    assert.equal(isGrantableKind(1), true);
    assert.equal(isGrantableKind(1111), true);
    for (const kind of [0, 3, 5, 62, 10002, 30023, 32120, -1, 1.5]) assert.equal(isGrantableKind(kind), false, String(kind));
  });
  it("refuses kinds the node reserves", () => {
    assert.equal(isGrantableKind(2100, [2100]), false);
  });
});

describe("grant", () => {
  it("round-trips through build and parse", () => {
    const event = grant({ name: "Stadtgespräch", url: "https://example.org", kinds: [7, 1, 1] });
    assert.equal(event.kind, KIND_APP_KEY_GRANT);
    assert.equal(event.content, "");
    const parsed = parseAppKeyGrant(event);
    assert.ok(parsed.valid);
    assert.deepEqual(parsed.grant.kinds, [1, 7]);
    assert.equal(parsed.grant.member, MEMBER);
    assert.equal(parsed.grant.appKey, APP);
    assert.equal(parsed.grant.name, "Stadtgespräch");
    assert.equal(parsed.grant.url, "https://example.org");
  });

  it("the unsigned form signs to the same event", () => {
    const input = { appKey: APP, kinds: [1], from: T0, until: T0 + DAY };
    const signed = signEvent(unsignedAppKeyGrant(MEMBER, input, T0), MEMBER_SK);
    assert.equal(signed.id, buildAppKeyGrantEvent(MEMBER_SK, input, { createdAt: T0 }).id);
  });

  it("refuses to build a grant that could not be valid", () => {
    assert.throws(() => grant({ kinds: [] }));
    assert.throws(() => grant({ kinds: [0] }));
    assert.throws(() => grant({ kinds: [30023] }));
    assert.throws(() => grant({ until: T0 }));
    assert.throws(() => grant({ appKey: MEMBER }));
    assert.throws(() => grant({ appKey: "nope" }));
  });

  const forged = (tags: string[][]) => buildEvent(MEMBER_SK, KIND_APP_KEY_GRANT, "", { createdAt: T0, tags });
  const base = [["d", APP], ["p", APP], ["k", "1"], ["from", String(T0)], ["until", String(T0 + DAY)]];
  const reason = (tags: string[][]) => {
    const parsed = parseAppKeyGrant(forged(tags));
    return parsed.valid ? "valid" : parsed.reason;
  };

  it("rejects hand-made grants that break the rules", () => {
    assert.equal(reason(base), "valid");
    assert.equal(reason([...base, ["k", "0"]]), "kind-not-grantable");
    assert.equal(reason([...base, ["k", "32120"]]), "kind-not-grantable");
    assert.equal(reason([...base, ["k", "abc"]]), "kind-not-grantable");
    assert.equal(reason(base.filter((t) => t[0] !== "k")), "no-kinds");
    assert.equal(reason(base.filter((t) => t[0] !== "until")), "bad-window");
    assert.equal(reason([...base.filter((t) => t[0] !== "until"), ["until", String(T0)]]), "bad-window");
    assert.equal(reason([...base, ["ended", "soon"]]), "bad-window");
    assert.equal(reason([...base, ["expiration", String(T0 + DAY)]]), "has-expiration");
    assert.equal(reason(base.map((t) => (t[0] === "p" ? ["p", OTHER] : t))), "p-tag-mismatch");
    assert.equal(reason(base.map((t) => (t[0] === "d" || t[0] === "p" ? [t[0], MEMBER] : t))), "self-grant");
    assert.equal(reason(base.map((t) => (t[0] === "d" ? ["d", "xyz"] : t))), "bad-app-key");
  });

  it("rejects a node-reserved kind when told which are reserved", () => {
    assert.equal(parseAppKeyGrant(grant({ kinds: [2100] })).valid, true);
    assert.equal(parseAppKeyGrant(grant({ kinds: [2100] }), { reservedKinds: [2100] }).valid, false);
  });

  it("rejects a tampered grant", () => {
    const event = grant();
    const tampered = { ...event, tags: [...event.tags, ["k", "1111"]] };
    const parsed = parseAppKeyGrant(tampered);
    assert.ok(!parsed.valid);
    assert.equal(parsed.reason, "bad-signature");
  });

  it("is active inside its window and not after it is stopped", () => {
    const running = parseAppKeyGrant(grant());
    const stopped = parseAppKeyGrant(grant({ ended: T0 + DAY }));
    assert.ok(running.valid && stopped.valid);
    assert.equal(isGrantActive(running.grant, T0 - 1), false);
    assert.equal(isGrantActive(running.grant, T0), true);
    assert.equal(isGrantActive(running.grant, T0 + 30 * DAY), false);
    assert.equal(isGrantActive(stopped.grant, T0 + DAY - 1), true);
    assert.equal(isGrantActive(stopped.grant, T0 + DAY), false);
  });

  it("removal is a deletion request for the grant's address", () => {
    const removal = buildAppKeyGrantRemovalEvent(MEMBER_SK, APP, { createdAt: T0 });
    assert.equal(removal.kind, 5);
    assert.deepEqual(removal.tags, [["a", `32120:${MEMBER}:${APP}`]]);
    assert.equal(appKeyGrantAddress(MEMBER.toUpperCase(), APP), `32120:${MEMBER}:${APP}`);
  });
});

describe("delegated event", () => {
  const post = (over: { kind?: number; at?: number; sk?: Uint8Array; member?: string } = {}) =>
    buildDelegatedEvent(over.sk ?? APP_SK, over.member ?? MEMBER, over.kind ?? 1, "Hallo", { createdAt: over.at ?? T0 + 60 });
  const reason = (event: ReturnType<typeof post>, g: ReturnType<typeof grant> | null) => {
    const result = checkDelegatedEvent(event, g);
    return result.valid ? "valid" : result.reason;
  };

  it("names the member and is signed by the app key", () => {
    const event = post();
    assert.equal(event.pubkey, APP);
    assert.deepEqual(delegationOf(event), { type: "delegated", member: MEMBER });
    assert.equal(authorOf(event), MEMBER);
    assert.equal(authorOf(buildEvent(MEMBER_SK, 1, "x")), MEMBER);
  });

  it("is valid with a matching grant", () => {
    const result = checkDelegatedEvent(post(), grant());
    assert.ok(result.valid);
    assert.equal(result.member, MEMBER);
  });

  it("is invalid without a grant, outside the kinds or outside the window", () => {
    assert.equal(reason(post(), null), "no-grant");
    assert.equal(reason(post({ kind: 1111 }), grant()), "kind-not-granted");
    assert.equal(reason(post({ at: T0 - 1 }), grant()), "outside-window");
    assert.equal(reason(post({ at: T0 + 30 * DAY }), grant()), "outside-window");
  });

  it("stop keeps earlier events valid and refuses later ones", () => {
    const stopped = grant({ ended: T0 + DAY }, T0 + DAY);
    assert.equal(reason(post({ at: T0 + 60 }), stopped), "valid");
    assert.equal(reason(post({ at: T0 + DAY }), stopped), "outside-window");
  });

  it("a grant for another key or by another member does not count", () => {
    assert.equal(reason(post({ sk: OTHER_SK }), grant()), "grant-mismatch");
    // OTHER claims MEMBER's app key: the event names MEMBER, so OTHER's grant is not its grant.
    const theft = buildAppKeyGrantEvent(OTHER_SK, { appKey: APP, kinds: [1], from: T0, until: T0 + DAY }, { createdAt: T0 });
    assert.equal(reason(post(), theft), "grant-mismatch");
  });

  it("an app key may delete under any running grant, but never vanish or edit the profile", () => {
    assert.equal(reason(post({ kind: 5 }), grant()), "valid");
    assert.equal(reason(post({ kind: 5, at: T0 + 31 * DAY }), grant()), "outside-window");
    assert.equal(reason(post({ kind: 62 }), grant()), "kind-not-granted");
    assert.equal(reason(post({ kind: 0 }), grant()), "kind-not-granted");
  });

  it("rejects a malformed or doubled onbehalf tag and a bad signature", () => {
    const doubled = buildEvent(APP_SK, 1, "x", { createdAt: T0 + 60, tags: [["onbehalf", MEMBER], ["onbehalf", OTHER]] });
    assert.equal(reason(doubled, grant()), "malformed-onbehalf");
    const extra = buildEvent(APP_SK, 1, "x", { createdAt: T0 + 60, tags: [["onbehalf", MEMBER, "x"]] });
    assert.equal(reason(extra, grant()), "malformed-onbehalf");
    const junk = buildEvent(APP_SK, 1, "x", { createdAt: T0 + 60, tags: [["onbehalf", "me"]] });
    assert.equal(reason(junk, grant()), "malformed-onbehalf");
    assert.equal(reason(buildEvent(APP_SK, 1, "x", { createdAt: T0 + 60 }), grant()), "not-delegated");
    assert.equal(reason({ ...post(), content: "geändert" }, grant()), "bad-signature");
    assert.throws(() => buildDelegatedEvent(APP_SK, MEMBER, 1, "x", { tags: [["onbehalf", OTHER]] }));
  });
});
