import { KIND, type NostrEvent, type NostrTag, type UnsignedEvent, buildEvent, verifyEvent } from "./events";
import { getPublicKeyHex, isNostrPubkey } from "./keys";

/**
 * Delegated app keys (OSP-16).
 *
 * A member gives an app a key of its own instead of their Nostr key. The
 * member signs a GRANT naming the app key, the kinds it may write and a time
 * window. The app signs events with its own key and names the member in an
 * `onbehalf` tag. Both halves are needed: the tag alone is a claim anyone can
 * make, the grant alone would let a member claim another member's app key.
 *
 * Everything here is pure: the same checks run in the app, in the relay's
 * list sync and in the index.
 */

/** Parameterised replaceable: one grant per (member, app key). */
export const KIND_APP_KEY_GRANT = 32120;

/** Tag on a delegated event naming the member it speaks for. */
export const ON_BEHALF_TAG = "onbehalf";

/** How far a delegated event's created_at may be from the relay's clock (OSP-16 §6.1 rule 4). */
export const DELEGATED_MAX_SKEW_SECONDS = 600;

/** Regular kinds that can never be granted: profile, contacts, deletion, vanish. */
const NEVER_GRANTABLE = new Set<number>([KIND.profile, 3, KIND.deletion, KIND.vanish]);

/**
 * May a grant list this kind? Regular kinds only (below 10000): a replaceable
 * event belongs to the key that signed it, so the member could not edit it
 * from anywhere else. `reserved` are the kinds a node keeps for its own keys.
 */
export function isGrantableKind(kind: number, reserved: readonly number[] = []): boolean {
  return (
    Number.isInteger(kind) && kind >= 0 && kind < 10000 && !NEVER_GRANTABLE.has(kind) && !reserved.includes(kind)
  );
}

export interface AppKeyGrantInput {
  /** The app key's public key, 64 lowercase hex. */
  appKey: string;
  kinds: number[];
  /** Unix seconds, inclusive. */
  from: number;
  /** Unix seconds, exclusive. */
  until: number;
  /** Unix seconds, exclusive. Set to end the grant early ("stop"). */
  ended?: number;
  name?: string;
  url?: string;
}

function grantTags(input: AppKeyGrantInput): NostrTag[] {
  const appKey = input.appKey.toLowerCase();
  const tags: NostrTag[] = [
    ["d", appKey],
    ["p", appKey],
    ...[...new Set(input.kinds)].sort((a, b) => a - b).map((k) => ["k", String(k)]),
    ["from", String(input.from)],
    ["until", String(input.until)],
  ];
  if (input.ended !== undefined) tags.push(["ended", String(input.ended)]);
  if (input.name) tags.push(["name", input.name]);
  if (input.url) tags.push(["r", input.url]);
  return tags;
}

function assertGrantInput(input: AppKeyGrantInput, member: string): void {
  if (!isNostrPubkey(input.appKey.toLowerCase())) throw new Error("appKey must be a 64-hex nostr pubkey");
  if (input.appKey.toLowerCase() === member.toLowerCase()) throw new Error("a member cannot grant their own key");
  if (input.kinds.length === 0) throw new Error("a grant must list at least one kind");
  for (const kind of input.kinds) {
    if (!isGrantableKind(kind)) throw new Error(`kind ${kind} cannot be granted`);
  }
  if (!Number.isInteger(input.from) || !Number.isInteger(input.until) || input.from >= input.until) {
    throw new Error("from and until must be unix seconds with from < until");
  }
  if (input.ended !== undefined && !Number.isInteger(input.ended)) throw new Error("ended must be unix seconds");
}

/**
 * The grant before it is signed. This is what an app sends to the member's
 * client in a remote-signing request (OSP-16 §7): the app knows the member's
 * public key but, by design, never their secret.
 */
export function unsignedAppKeyGrant(member: string, input: AppKeyGrantInput, createdAt: number): UnsignedEvent {
  assertGrantInput(input, member);
  return { pubkey: member.toLowerCase(), created_at: createdAt, kind: KIND_APP_KEY_GRANT, tags: grantTags(input), content: "" };
}

/** Build and sign a grant with the member's key. */
export function buildAppKeyGrantEvent(
  memberSecretKey: Uint8Array,
  input: AppKeyGrantInput,
  options: { createdAt?: number } = {},
): NostrEvent {
  assertGrantInput(input, getPublicKeyHex(memberSecretKey));
  return buildEvent(memberSecretKey, KIND_APP_KEY_GRANT, "", { createdAt: options.createdAt, tags: grantTags(input) });
}

/** The NIP-01 address of a grant, as used in a deletion request's `a` tag. */
export function appKeyGrantAddress(member: string, appKey: string): string {
  return `${KIND_APP_KEY_GRANT}:${member.toLowerCase()}:${appKey.toLowerCase()}`;
}

/**
 * "Remove" (OSP-16 §4): a deletion request for the grant itself. From then on
 * nothing the app key wrote for this member is valid.
 */
export function buildAppKeyGrantRemovalEvent(
  memberSecretKey: Uint8Array,
  appKey: string,
  options: { createdAt?: number } = {},
): NostrEvent {
  const member = getPublicKeyHex(memberSecretKey);
  return buildEvent(memberSecretKey, KIND.deletion, "", {
    createdAt: options.createdAt,
    tags: [["a", appKeyGrantAddress(member, appKey)]],
  });
}

export interface AppKeyGrant {
  member: string;
  appKey: string;
  kinds: number[];
  from: number;
  until: number;
  ended?: number;
  name?: string;
  url?: string;
  /** created_at of this version of the grant. */
  createdAt: number;
  id: string;
}

export type GrantFailure =
  | "wrong-kind"
  | "bad-signature"
  | "bad-app-key"
  | "self-grant"
  | "p-tag-mismatch"
  | "no-kinds"
  | "kind-not-grantable"
  | "bad-window"
  | "has-expiration";

export type GrantResult = { valid: true; grant: AppKeyGrant } | { valid: false; reason: GrantFailure };

const UNIX = /^\d{1,12}$/;

function single(event: NostrEvent, name: string): string | undefined {
  return event.tags.find((t) => t[0] === name)?.[1];
}

/** Check a grant event against OSP-16 §2 and read it. Pure, no network. */
export function parseAppKeyGrant(event: NostrEvent, options: { reservedKinds?: readonly number[] } = {}): GrantResult {
  if (event.kind !== KIND_APP_KEY_GRANT) return { valid: false, reason: "wrong-kind" };

  const appKey = single(event, "d");
  if (!appKey || !isNostrPubkey(appKey)) return { valid: false, reason: "bad-app-key" };
  const member = event.pubkey.toLowerCase();
  if (appKey === member) return { valid: false, reason: "self-grant" };
  if (single(event, "p") !== appKey) return { valid: false, reason: "p-tag-mismatch" };
  // A relay that honours NIP-40 would delete an expiring grant, and with it
  // the proof that the app key's old events were permitted.
  if (event.tags.some((t) => t[0] === "expiration")) return { valid: false, reason: "has-expiration" };

  const kinds: number[] = [];
  for (const tag of event.tags) {
    if (tag[0] !== "k") continue;
    const kind = /^\d{1,5}$/.test(tag[1] ?? "") ? Number(tag[1]) : Number.NaN;
    // One kind that may not be granted spoils the whole grant: silently
    // dropping it would leave the member believing they granted something else.
    if (!isGrantableKind(kind, options.reservedKinds)) return { valid: false, reason: "kind-not-grantable" };
    if (!kinds.includes(kind)) kinds.push(kind);
  }
  if (kinds.length === 0) return { valid: false, reason: "no-kinds" };

  const fromRaw = single(event, "from");
  const untilRaw = single(event, "until");
  const endedRaw = single(event, "ended");
  if (!fromRaw || !untilRaw || !UNIX.test(fromRaw) || !UNIX.test(untilRaw)) return { valid: false, reason: "bad-window" };
  if (endedRaw !== undefined && !UNIX.test(endedRaw)) return { valid: false, reason: "bad-window" };
  const from = Number(fromRaw);
  const until = Number(untilRaw);
  if (from >= until) return { valid: false, reason: "bad-window" };

  if (!verifyEvent(event)) return { valid: false, reason: "bad-signature" };

  const name = single(event, "name");
  const url = single(event, "r");
  return {
    valid: true,
    grant: {
      member,
      appKey,
      kinds: kinds.sort((a, b) => a - b),
      from,
      until,
      ...(endedRaw !== undefined ? { ended: Number(endedRaw) } : {}),
      ...(name ? { name } : {}),
      ...(url ? { url } : {}),
      createdAt: event.created_at,
      id: event.id,
    },
  };
}

/** The first moment the grant no longer covers: the earlier of `until` and `ended`. */
export function grantEnd(grant: Pick<AppKeyGrant, "until" | "ended">): number {
  return grant.ended === undefined ? grant.until : Math.min(grant.until, grant.ended);
}

/** Is the grant running at this moment? What a relay asks before accepting a new event. */
export function isGrantActive(grant: AppKeyGrant, now: number): boolean {
  return now >= grant.from && now < grantEnd(grant);
}

export type Delegation =
  | { type: "none" }
  /** More than one `onbehalf` tag, or one that is not a pubkey. Never valid. */
  | { type: "malformed" }
  | { type: "delegated"; member: string };

/** Whom, if anyone, an event claims to speak for. */
export function delegationOf(event: Pick<NostrEvent, "tags">): Delegation {
  const tags = (event.tags ?? []).filter((t) => t[0] === ON_BEHALF_TAG);
  if (tags.length === 0) return { type: "none" };
  // Exactly ["onbehalf", <key>]: the relay's write policy matches this shape
  // literally, and the two must never disagree about what counts.
  if (tags.length !== 1 || tags[0].length !== 2 || !isNostrPubkey(tags[0][1] ?? "")) return { type: "malformed" };
  return { type: "delegated", member: tags[0][1] };
}

/** Build and sign an event with the app key, on behalf of a member. */
export function buildDelegatedEvent(
  appSecretKey: Uint8Array,
  member: string,
  kind: number,
  content: string,
  options: { createdAt?: number; tags?: NostrTag[] } = {},
): NostrEvent {
  if (!isNostrPubkey(member.toLowerCase())) throw new Error("member must be a 64-hex nostr pubkey");
  if ((options.tags ?? []).some((t) => t[0] === ON_BEHALF_TAG)) {
    throw new Error("the onbehalf tag is set by buildDelegatedEvent");
  }
  return buildEvent(appSecretKey, kind, content, {
    createdAt: options.createdAt,
    tags: [...(options.tags ?? []), [ON_BEHALF_TAG, member.toLowerCase()]],
  });
}

export type DelegatedFailure =
  | "not-delegated"
  | "malformed-onbehalf"
  | "bad-signature"
  | "no-grant"
  | "grant-mismatch"
  | "grant-invalid"
  | "kind-not-granted"
  | "outside-window";

export type DelegatedResult =
  | { valid: true; member: string; grant: AppKeyGrant }
  | { valid: false; reason: DelegatedFailure };

/**
 * Is this a valid delegated event (OSP-16 §3.1)?
 *
 * `grantEvent` is the NEWEST grant by the named member for the signing key,
 * or null when there is none or the member removed it. Finding it is the
 * caller's job; this function decides with the two events alone.
 *
 * One kind is special: an app key may delete what it wrote (kind 5) under any
 * grant that covers the request's own timestamp, without the grant listing it
 * (§5). Whether the targets are really its own is NIP-09's rule, applied by
 * whoever executes the deletion.
 */
export function checkDelegatedEvent(
  event: NostrEvent,
  grantEvent: NostrEvent | null,
  options: { reservedKinds?: readonly number[] } = {},
): DelegatedResult {
  const delegation = delegationOf(event);
  if (delegation.type === "none") return { valid: false, reason: "not-delegated" };
  if (delegation.type === "malformed") return { valid: false, reason: "malformed-onbehalf" };
  if (!verifyEvent(event)) return { valid: false, reason: "bad-signature" };
  if (!grantEvent) return { valid: false, reason: "no-grant" };

  const parsed = parseAppKeyGrant(grantEvent, options);
  if (!parsed.valid) return { valid: false, reason: "grant-invalid" };
  const grant = parsed.grant;
  if (grant.member !== delegation.member || grant.appKey !== event.pubkey.toLowerCase()) {
    return { valid: false, reason: "grant-mismatch" };
  }
  if (event.created_at < grant.from || event.created_at >= grantEnd(grant)) {
    return { valid: false, reason: "outside-window" };
  }
  if (event.kind !== KIND.deletion && !grant.kinds.includes(event.kind)) {
    return { valid: false, reason: "kind-not-granted" };
  }
  return { valid: true, member: grant.member, grant };
}

/**
 * The public key a reader should show as the author: the member for a
 * delegated event, the signer otherwise. Only meaningful for events that
 * already passed `checkDelegatedEvent` (or came from an index that checks).
 */
export function authorOf(event: Pick<NostrEvent, "pubkey" | "tags">): string {
  const delegation = delegationOf(event);
  return delegation.type === "delegated" ? delegation.member : event.pubkey;
}
