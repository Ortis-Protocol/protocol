import { test } from "node:test";
import assert from "node:assert/strict";
import { hexToBytes } from "@noble/hashes/utils";
import { buildBindingEvent } from "../src/binding";
import { nsecEncode } from "../src/keys";
import { RESTRICTED_KINDS, findLeaks, isRestrictedKind, visibilityOf } from "../src/privacy";
import { sealFor } from "../src/sealed";

const sk = hexToBytes("0000000000000000000000000000000000000000000000000000000000000003");
const ACCOUNT = "0x52908400098527886E0F7030069857D2E4169EE7";

test("gift wraps and seals are restricted, posts are public", () => {
  assert.equal(visibilityOf({ kind: 1 }), "public");
  assert.equal(visibilityOf({ kind: 0 }), "public");
  assert.equal(visibilityOf({ kind: 1059 }), "restricted");
  assert.ok(isRestrictedKind(13));
  assert.ok(RESTRICTED_KINDS.includes(24133));
});

test("an ordinary post has no findings", () => {
  assert.deepEqual(findLeaks({ kind: 1, content: "Schlüssel am Hafen verloren, 0x12 Grad.", tags: [["t", "lost-and-found"]] }), []);
});

test("a secret key is never published, in content or in a tag", () => {
  const nsec = nsecEncode(sk);
  const inContent = findLeaks({ kind: 1, content: `mein key ${nsec}`, tags: [] });
  assert.equal(inContent.length, 1);
  assert.equal(inContent[0].rule, "secret-key");
  assert.equal(inContent[0].severity, "never");
  assert.equal(findLeaks({ kind: 1, content: "", tags: [["x", nsec]] })[0].where, "tag");
});

test("the binding event is never published", () => {
  const binding = buildBindingEvent(sk, ACCOUNT);
  const rules = findLeaks(binding).map((l) => l.rule);
  assert.ok(rules.includes("binding"));
  assert.ok(rules.includes("account-tag"));
  assert.ok(findLeaks(binding).some((l) => l.severity === "never"));
});

test("a chain address and an email address need a yes from the person", () => {
  const leaks = findLeaks({ kind: 1, content: `Schreib an anna@example.org oder ${ACCOUNT}, ${ACCOUNT}`, tags: [] });
  assert.deepEqual(leaks.map((l) => [l.rule, l.severity, l.value]), [
    ["account-address", "ask", ACCOUNT],
    ["email", "ask", "anna@example.org"],
  ]);
});

test("a public key or an event id is not mistaken for an address", () => {
  assert.deepEqual(findLeaks({ kind: 1, content: "0x" + "a".repeat(64), tags: [["e", "b".repeat(64)]] }), []);
});

test("sealed events are not scanned", () => {
  const wrap = sealFor(sk, "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798", { kind: 1, content: ACCOUNT });
  assert.deepEqual(findLeaks(wrap), []);
});
