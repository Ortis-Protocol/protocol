import { schnorr } from "@noble/curves/secp256k1";
import { bytesToHex, hexToBytes, randomBytes } from "@noble/hashes/utils";
import { eventId, signEvent, verifyEvent, type NostrEvent, type NostrTag, type UnsignedEvent } from "./events";
import { getPublicKeyHex, isNostrPubkey } from "./keys";
import { getConversationKey, nip44Decrypt, nip44Encrypt } from "./nip44";

/**
 * OSP-20 sealed events: something only the named reader can open, carried by a
 * relay that anyone can read.
 *
 * The format is NIP-59. Three layers:
 *  - the **rumor**: the real event, with the author's key and an id but NO
 *    signature. Unsigned on purpose: a reader who leaks it cannot prove to
 *    anyone else that the author wrote it;
 *  - the **seal** (kind 13): the rumor, encrypted to the reader and signed by
 *    the author. It never leaves the wrap;
 *  - the **gift wrap** (kind 1059): the seal, encrypted again and signed by a
 *    key made for this one event and thrown away. This is the only layer a
 *    relay sees. It names the reader and nothing else.
 *
 * A group is a key that several people hold. Sealing for the group's public
 * key is sealing for all of them, so groups need no cryptography of their own.
 */
export const KIND_SEAL = 13;
export const KIND_GIFT_WRAP = 1059;
/** Rumor kind that hands a group's key to one member. Never appears outside a wrap. */
export const KIND_GROUP_KEY = 2150;

/** Seal and wrap are dated up to this far in the past, so the time of writing stays hidden. */
export const SEALED_TIME_SPREAD_SECONDS = 2 * 24 * 60 * 60;

/** The event inside a sealed event: complete and with an id, but not signed. */
export interface Rumor extends UnsignedEvent {
  id: string;
}

export interface SealInput {
  kind: number;
  content: string;
  tags?: NostrTag[];
  /** When the author wrote it. Only the reader sees this. Defaults to now. */
  createdAt?: number;
}

export interface SealOptions {
  /** Injectable for tests; defaults to the clock. */
  now?: number;
  /** Injectable for tests; defaults to a fresh random key. */
  wrapSecretKey?: Uint8Array;
}

export type OpenFailure =
  | "not-a-wrap"
  | "bad-wrap-signature"
  | "not-for-this-key"
  | "bad-seal"
  | "bad-rumor"
  | "author-mismatch";

export type OpenResult =
  | { ok: true; author: string; event: Rumor; wrapId: string }
  | { ok: false; reason: OpenFailure };

function unixNow(): number {
  return Math.floor(Date.now() / 1000);
}

/** A time between `now` and two days before it. */
function spreadTime(now: number): number {
  const r = randomBytes(4);
  const n = ((r[0] << 24) | (r[1] << 16) | (r[2] << 8) | r[3]) >>> 0;
  return now - (n % SEALED_TIME_SPREAD_SECONDS);
}

function assertPubkey(value: string, what: string): string {
  const key = value.toLowerCase();
  if (!isNostrPubkey(key)) throw new Error(`${what} must be a public key of 64 hex characters`);
  return key;
}

/**
 * Write an event that only the holder of `recipient` can read.
 *
 * Returns the gift wrap, ready to publish. The relay and everyone who reads it
 * learn that `recipient` got something of roughly this size, and nothing more:
 * not the author, not the kind, not the real time.
 *
 * To read your own message later, seal a second copy for your own key.
 */
export function sealFor(
  authorSecretKey: Uint8Array,
  recipient: string,
  input: SealInput,
  options: SealOptions = {},
): NostrEvent {
  const to = assertPubkey(recipient, "recipient");
  const now = options.now ?? unixNow();
  const author = getPublicKeyHex(authorSecretKey);

  const unsigned: UnsignedEvent = {
    pubkey: author,
    created_at: input.createdAt ?? now,
    kind: input.kind,
    tags: input.tags ?? [],
    content: input.content,
  };
  const rumor: Rumor = { ...unsigned, id: eventId(unsigned) };

  const seal = signEvent(
    {
      pubkey: author,
      created_at: spreadTime(now),
      kind: KIND_SEAL,
      tags: [],
      content: nip44Encrypt(JSON.stringify(rumor), getConversationKey(authorSecretKey, to)),
    },
    authorSecretKey,
  );

  const wrapKey = options.wrapSecretKey ?? schnorr.utils.randomPrivateKey();
  return signEvent(
    {
      pubkey: getPublicKeyHex(wrapKey),
      created_at: spreadTime(now),
      kind: KIND_GIFT_WRAP,
      tags: [["p", to]],
      content: nip44Encrypt(JSON.stringify(seal), getConversationKey(wrapKey, to)),
    },
    wrapKey,
  );
}

function parseEvent(json: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(json);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function isTags(value: unknown): value is NostrTag[] {
  return Array.isArray(value) && value.every((t) => Array.isArray(t) && t.every((v) => typeof v === "string"));
}

/**
 * Open a gift wrap with the reader's key. Never throws: a wrap that is not for
 * this key, or that was tampered with, gives `ok: false` and a reason.
 *
 * `author` is checked: the seal carries the author's signature, and a rumor
 * that names another author is refused. Without that check any member could
 * put somebody else's name on a sealed message.
 */
export function openSealed(readerSecretKey: Uint8Array, wrap: NostrEvent): OpenResult {
  if (!wrap || wrap.kind !== KIND_GIFT_WRAP || typeof wrap.content !== "string") return { ok: false, reason: "not-a-wrap" };
  if (!verifyEvent(wrap)) return { ok: false, reason: "bad-wrap-signature" };

  let sealJson: string;
  try {
    sealJson = nip44Decrypt(wrap.content, getConversationKey(readerSecretKey, wrap.pubkey));
  } catch {
    return { ok: false, reason: "not-for-this-key" };
  }
  const seal = parseEvent(sealJson) as unknown as NostrEvent | null;
  if (!seal || seal.kind !== KIND_SEAL || typeof seal.content !== "string" || !isNostrPubkey(String(seal.pubkey))) {
    return { ok: false, reason: "bad-seal" };
  }
  if (!isTags(seal.tags) || !verifyEvent(seal)) return { ok: false, reason: "bad-seal" };

  let rumorJson: string;
  try {
    rumorJson = nip44Decrypt(seal.content, getConversationKey(readerSecretKey, seal.pubkey));
  } catch {
    return { ok: false, reason: "bad-seal" };
  }
  const r = parseEvent(rumorJson);
  if (
    !r ||
    typeof r.pubkey !== "string" ||
    typeof r.content !== "string" ||
    !Number.isInteger(r.kind) ||
    !Number.isInteger(r.created_at) ||
    !isTags(r.tags)
  ) {
    return { ok: false, reason: "bad-rumor" };
  }
  if (r.pubkey !== seal.pubkey) return { ok: false, reason: "author-mismatch" };
  const unsigned: UnsignedEvent = {
    pubkey: r.pubkey,
    created_at: r.created_at as number,
    kind: r.kind as number,
    tags: r.tags,
    content: r.content,
  };
  // The id is recomputed, never taken from the sender: replies and deletions
  // inside a group refer to it.
  return { ok: true, author: seal.pubkey, event: { ...unsigned, id: eventId(unsigned) }, wrapId: wrap.id };
}

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------

export interface GroupKey {
  secretKey: Uint8Array;
  /** The group's address: sealed events for the group name this key. */
  publicKey: string;
}

/** Make the key of a new group, or the next key of an existing one. */
export function createGroupKey(): GroupKey {
  const secretKey = schnorr.utils.randomPrivateKey();
  return { secretKey, publicKey: getPublicKeyHex(secretKey) };
}

export interface GroupKeyShare {
  /** Who handed out the key. The caller decides whether this key may speak for the group. */
  from: string;
  group: GroupKey;
  name?: string;
  /** The group key this one replaces, if any. */
  previous?: string;
}

/**
 * Hand a group's key to one member, as a sealed event only they can open.
 *
 * To remove somebody from a group, make a new key and share it with everyone
 * who stays, with `previous` set to the old public key. The person who left
 * keeps the old key: they can still read what was written before, and nothing
 * after.
 */
export function shareGroupKey(
  adminSecretKey: Uint8Array,
  member: string,
  group: GroupKey,
  info: { name?: string; previous?: string } = {},
  options: SealOptions = {},
): NostrEvent {
  const tags: NostrTag[] = [["group", group.publicKey]];
  if (info.name) tags.push(["name", info.name]);
  if (info.previous) tags.push(["previous", assertPubkey(info.previous, "previous")]);
  return sealFor(adminSecretKey, member, { kind: KIND_GROUP_KEY, content: bytesToHex(group.secretKey), tags }, options);
}

/** Read a group key somebody shared with this member. `null` when the wrap is something else. */
export function readGroupKey(memberSecretKey: Uint8Array, wrap: NostrEvent): GroupKeyShare | null {
  const opened = openSealed(memberSecretKey, wrap);
  if (!opened.ok || opened.event.kind !== KIND_GROUP_KEY) return null;
  if (!/^[0-9a-f]{64}$/.test(opened.event.content)) return null;
  let secretKey: Uint8Array;
  let publicKey: string;
  try {
    secretKey = hexToBytes(opened.event.content);
    publicKey = getPublicKeyHex(secretKey);
  } catch {
    return null;
  }
  const tag = (name: string) => opened.event.tags.find((t) => t[0] === name)?.[1];
  // The tag must match the key itself, or a share could announce one group and carry another.
  if (tag("group") !== publicKey) return null;
  const previous = tag("previous");
  return {
    from: opened.author,
    group: { secretKey, publicKey },
    name: tag("name"),
    previous: previous && isNostrPubkey(previous) ? previous : undefined,
  };
}

// ---------------------------------------------------------------------------
// Group inboxes (OSP-20, section 4.4)
// ---------------------------------------------------------------------------

/**
 * A relay takes a sealed event only when it knows the reader. A group's key is
 * not a member, so whoever runs the group announces it: an addressable event,
 * one per group key, signed by a member's or an organisation's key.
 *
 * The announcement is public. It says that this key runs a group and nothing
 * about who is in it.
 */
export const KIND_GROUP_INBOX = 32150;

/** Announce a group inbox, or close one with `closed: true`. */
export function buildGroupInboxEvent(
  secretKey: Uint8Array,
  groupPublicKey: string,
  options: { closed?: boolean; createdAt?: number } = {},
): NostrEvent {
  const group = assertPubkey(groupPublicKey, "group");
  return signEvent(
    {
      pubkey: getPublicKeyHex(secretKey),
      created_at: options.createdAt ?? unixNow(),
      kind: KIND_GROUP_INBOX,
      tags: [["d", group], ["status", options.closed ? "closed" : "open"]],
      content: "",
    },
    secretKey,
  );
}

/** Read an announcement. `null` when the event is not a valid one. Checks the signature. */
export function parseGroupInbox(event: NostrEvent): { owner: string; group: string; open: boolean } | null {
  if (!event || event.kind !== KIND_GROUP_INBOX || !verifyEvent(event)) return null;
  const d = event.tags.filter((t) => t[0] === "d");
  const status = event.tags.filter((t) => t[0] === "status");
  if (d.length !== 1 || !isNostrPubkey(d[0][1] ?? "")) return null;
  if (status.length !== 1 || (status[0][1] !== "open" && status[0][1] !== "closed")) return null;
  return { owner: event.pubkey, group: d[0][1], open: status[0][1] === "open" };
}
