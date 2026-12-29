import { test } from "node:test";
import assert from "node:assert/strict";
import { hexToBytes } from "@noble/hashes/utils";
import { buildEvent, eventId, signEvent, verifyEvent } from "../src/events";
import { getPublicKeyHex } from "../src/keys";
import { getConversationKey, nip44Decrypt, nip44Encrypt } from "../src/nip44";
import {
  KIND_GIFT_WRAP,
  KIND_GROUP_KEY,
  KIND_SEAL,
  SEALED_TIME_SPREAD_SECONDS,
  KIND_GROUP_INBOX,
  buildGroupInboxEvent,
  createGroupKey,
  openSealed,
  parseGroupInbox,
  readGroupKey,
  sealFor,
  shareGroupKey,
} from "../src/sealed";

const key = (n: number) => hexToBytes(n.toString(16).padStart(64, "0"));
const anna = key(3);
const ben = key(4);
const eve = key(5);
const ANNA = getPublicKeyHex(anna);
const BEN = getPublicKeyHex(ben);
const NOW = 1_800_000_000;

test("the reader opens a sealed event and learns who wrote it", () => {
  const wrap = sealFor(anna, BEN, { kind: 1, content: "Nur für dich", tags: [["t", "x"]] }, { now: NOW });
  const opened = openSealed(ben, wrap);
  assert.ok(opened.ok);
  assert.equal(opened.author, ANNA);
  assert.equal(opened.event.kind, 1);
  assert.equal(opened.event.content, "Nur für dich");
  assert.deepEqual(opened.event.tags, [["t", "x"]]);
  assert.equal(opened.event.created_at, NOW);
  assert.equal(opened.event.id, eventId(opened.event));
  assert.equal(opened.wrapId, wrap.id);
  assert.ok(!("sig" in opened.event), "the inner event is not signed");
});

test("the wrap shows the reader and nothing about the author or the text", () => {
  const wrap = sealFor(anna, BEN, { kind: 1, content: "Geheimnis am Hafen" }, { now: NOW });
  assert.equal(wrap.kind, KIND_GIFT_WRAP);
  assert.deepEqual(wrap.tags, [["p", BEN]]);
  assert.ok(verifyEvent(wrap));
  assert.notEqual(wrap.pubkey, ANNA);
  const raw = JSON.stringify(wrap);
  assert.ok(!raw.includes(ANNA), "the author's key must not appear");
  assert.ok(!raw.includes("Hafen"));
  assert.ok(wrap.created_at <= NOW && wrap.created_at > NOW - SEALED_TIME_SPREAD_SECONDS);
});

test("two wraps of the same text share no key and no content", () => {
  const a = sealFor(anna, BEN, { kind: 1, content: "x" }, { now: NOW });
  const b = sealFor(anna, BEN, { kind: 1, content: "x" }, { now: NOW });
  assert.notEqual(a.pubkey, b.pubkey);
  assert.notEqual(a.content, b.content);
});

test("nobody else can open it", () => {
  const wrap = sealFor(anna, BEN, { kind: 1, content: "x" }, { now: NOW });
  assert.deepEqual(openSealed(eve, wrap), { ok: false, reason: "not-for-this-key" });
  assert.deepEqual(openSealed(anna, wrap), { ok: false, reason: "not-for-this-key" });
});

test("a changed wrap and a wrong kind are refused", () => {
  const wrap = sealFor(anna, BEN, { kind: 1, content: "x" }, { now: NOW });
  assert.deepEqual(openSealed(ben, { ...wrap, content: wrap.content.slice(0, -4) + "AAAA" }), { ok: false, reason: "bad-wrap-signature" });
  assert.deepEqual(openSealed(ben, buildEvent(anna, 1, "hi")), { ok: false, reason: "not-a-wrap" });
});

test("a seal that names another author is refused", () => {
  // Eve seals a rumor that claims to be Anna's.
  const rumor = { pubkey: ANNA, created_at: NOW, kind: 1, tags: [], content: "Ich bin Anna" };
  const seal = signEvent(
    { pubkey: getPublicKeyHex(eve), created_at: NOW, kind: KIND_SEAL, tags: [], content: nip44Encrypt(JSON.stringify({ ...rumor, id: eventId(rumor) }), getConversationKey(eve, BEN)) },
    eve,
  );
  const wrapKey = key(9);
  const wrap = signEvent(
    { pubkey: getPublicKeyHex(wrapKey), created_at: NOW, kind: KIND_GIFT_WRAP, tags: [["p", BEN]], content: nip44Encrypt(JSON.stringify(seal), getConversationKey(wrapKey, BEN)) },
    wrapKey,
  );
  assert.deepEqual(openSealed(ben, wrap), { ok: false, reason: "author-mismatch" });
});

test("a seal with a broken signature is refused", () => {
  const good = sealFor(anna, BEN, { kind: 1, content: "x" }, { now: NOW, wrapSecretKey: key(9) });
  const seal = JSON.parse(nip44Decrypt(good.content, getConversationKey(ben, good.pubkey)));
  seal.created_at += 1; // signature no longer fits
  const wrapKey = key(9);
  const wrap = signEvent(
    { pubkey: getPublicKeyHex(wrapKey), created_at: NOW, kind: KIND_GIFT_WRAP, tags: [["p", BEN]], content: nip44Encrypt(JSON.stringify(seal), getConversationKey(wrapKey, BEN)) },
    wrapKey,
  );
  assert.deepEqual(openSealed(ben, wrap), { ok: false, reason: "bad-seal" });
});

test("the id is computed by the reader, not taken from the sender", () => {
  const rumor = { pubkey: ANNA, created_at: NOW, kind: 1, tags: [], content: "x", id: "f".repeat(64) };
  const seal = signEvent(
    { pubkey: ANNA, created_at: NOW, kind: KIND_SEAL, tags: [], content: nip44Encrypt(JSON.stringify(rumor), getConversationKey(anna, BEN)) },
    anna,
  );
  const wrapKey = key(9);
  const wrap = signEvent(
    { pubkey: getPublicKeyHex(wrapKey), created_at: NOW, kind: KIND_GIFT_WRAP, tags: [["p", BEN]], content: nip44Encrypt(JSON.stringify(seal), getConversationKey(wrapKey, BEN)) },
    wrapKey,
  );
  const opened = openSealed(ben, wrap);
  assert.ok(opened.ok);
  assert.notEqual(opened.event.id, "f".repeat(64));
});

test("a bad recipient key throws before anything is encrypted", () => {
  assert.throws(() => sealFor(anna, "npub1abc", { kind: 1, content: "x" }), /64 hex/);
});

test("a group: every holder of the group key reads, and sees the real author", () => {
  const group = createGroupKey();
  const wrap = sealFor(anna, group.publicKey, { kind: 1, content: "Training fällt aus" }, { now: NOW });
  assert.deepEqual(wrap.tags, [["p", group.publicKey]]);
  const opened = openSealed(group.secretKey, wrap);
  assert.ok(opened.ok);
  assert.equal(opened.author, ANNA);
  assert.equal(opened.event.content, "Training fällt aus");
});

test("a group key is shared with one member and read back", () => {
  const group = createGroupKey();
  const share = shareGroupKey(anna, BEN, group, { name: "Vorstand" }, { now: NOW });
  assert.equal(share.kind, KIND_GIFT_WRAP);
  const got = readGroupKey(ben, share);
  assert.ok(got);
  assert.equal(got.from, ANNA);
  assert.equal(got.group.publicKey, group.publicKey);
  assert.deepEqual(got.group.secretKey, group.secretKey);
  assert.equal(got.name, "Vorstand");
  assert.equal(got.previous, undefined);
  assert.equal(readGroupKey(eve, share), null);
});

test("after a new key, the member who left reads the old posts and not the new ones", () => {
  const first = createGroupKey();
  const old = sealFor(anna, first.publicKey, { kind: 1, content: "alt" }, { now: NOW });
  const second = createGroupKey();
  const share = shareGroupKey(anna, BEN, second, { previous: first.publicKey }, { now: NOW });
  assert.equal(readGroupKey(ben, share)?.previous, first.publicKey);
  const fresh = sealFor(anna, second.publicKey, { kind: 1, content: "neu" }, { now: NOW });
  // Eve left: she holds the first key only.
  assert.ok(openSealed(first.secretKey, old).ok);
  assert.deepEqual(openSealed(first.secretKey, fresh), { ok: false, reason: "not-for-this-key" });
});

test("an ordinary sealed event is not a group key, and a share must carry the key it announces", () => {
  assert.equal(readGroupKey(ben, sealFor(anna, BEN, { kind: 1, content: "a".repeat(64) }, { now: NOW })), null);
  const other = createGroupKey();
  const fake = sealFor(anna, BEN, { kind: KIND_GROUP_KEY, content: "0".repeat(63) + "7", tags: [["group", other.publicKey]] }, { now: NOW });
  assert.equal(readGroupKey(ben, fake), null);
});

test("a group inbox is announced, read back and closed", () => {
  const group = createGroupKey();
  const open = buildGroupInboxEvent(anna, group.publicKey, { createdAt: NOW });
  assert.equal(open.kind, KIND_GROUP_INBOX);
  assert.equal(open.content, "");
  assert.deepEqual(parseGroupInbox(open), { owner: ANNA, group: group.publicKey, open: true });
  const closed = buildGroupInboxEvent(anna, group.publicKey, { closed: true, createdAt: NOW + 1 });
  assert.equal(parseGroupInbox(closed)?.open, false);
});

test("a changed or malformed announcement is not one", () => {
  const group = createGroupKey();
  const open = buildGroupInboxEvent(anna, group.publicKey, { createdAt: NOW });
  assert.equal(parseGroupInbox({ ...open, tags: [["d", BEN], ["status", "open"]] }), null);
  assert.equal(parseGroupInbox(buildEvent(anna, KIND_GROUP_INBOX, "", { tags: [["d", "x"], ["status", "open"]] })), null);
  assert.equal(parseGroupInbox(buildEvent(anna, KIND_GROUP_INBOX, "", { tags: [["d", group.publicKey]] })), null);
  assert.equal(parseGroupInbox(buildEvent(anna, 1, "hi")), null);
});
