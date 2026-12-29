import type { NostrTag } from "./events";

/**
 * OSP-20: what may be read by whom.
 *
 * A relay hands every event to anyone who asks, and nobody can call a copy
 * back. So the decision is made before publishing, in two steps this file
 * covers: which kinds are readable by named readers only, and whether an event
 * that is about to become public carries something it must not.
 */

/** Who can read an event that is on a relay. */
export type Visibility = "public" | "restricted";

/**
 * Kinds whose content is encrypted for named readers. A relay carries them; an
 * index, a paid export and a federation link never do (OSP-20, section 4).
 *
 * 4 = old direct messages, 13 = seal, 14 = chat rumor, 1059 = gift wrap,
 * 24133 = remote signing.
 */
export const RESTRICTED_KINDS: readonly number[] = [4, 13, 14, 1059, 24133];

export function isRestrictedKind(kind: number): boolean {
  return RESTRICTED_KINDS.includes(kind);
}

export function visibilityOf(event: { kind: number }): Visibility {
  return isRestrictedKind(event.kind) ? "restricted" : "public";
}

export type LeakRule = "secret-key" | "binding" | "account-tag" | "account-address" | "email";

export interface Leak {
  rule: LeakRule;
  /**
   * `never`: do not publish this event. `ask`: publish only after the person it
   * concerns has seen the value and said yes.
   */
  severity: "never" | "ask";
  where: "content" | "tag";
  value: string;
  message: string;
}

const NSEC = /nsec1[023456789acdefghjklmnpqrstuvwxyz]{58}/g;
const ADDRESS = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;

const MESSAGES: Record<LeakRule, string> = {
  "secret-key": "A secret key. Whoever reads it can write as its owner.",
  binding: "The statement that ties a member's key to their account. It goes to the node, never to a relay.",
  "account-tag": "An account identifier in a tag. It links a key to an account for everyone.",
  "account-address":
    "A chain address. If it is a member's own account, publishing it links everything the account did on the chain to this key.",
  email: "An email address.",
};

/**
 * Check an event that is about to be published in the open.
 *
 * Returns what a reader could use to link a key to a person or an account.
 * An empty list means nothing was found, not that the event is harmless: free
 * text can name anybody.
 *
 * It does not look inside encrypted content, and it is not meant for sealed
 * events (`visibilityOf(event) === "restricted"`), which return an empty list.
 */
export function findLeaks(event: { kind: number; content: string; tags: NostrTag[] }): Leak[] {
  if (isRestrictedKind(event.kind)) return [];
  const leaks: Leak[] = [];
  const seen = new Set<string>();
  const add = (rule: LeakRule, severity: Leak["severity"], where: Leak["where"], value: string) => {
    const key = `${rule}:${where}:${value}`;
    if (seen.has(key)) return;
    seen.add(key);
    leaks.push({ rule, severity, where, value, message: MESSAGES[rule] });
  };
  const scan = (text: string, where: Leak["where"]) => {
    for (const m of text.match(NSEC) ?? []) add("secret-key", "never", where, m);
    for (const m of text.match(ADDRESS) ?? []) add("account-address", "ask", where, m);
    for (const m of text.match(EMAIL) ?? []) add("email", "ask", where, m);
  };

  const tags = Array.isArray(event.tags) ? event.tags : [];
  if (tags.some((t) => t[0] === "d" && t[1] === "netizen:binding:v1")) {
    add("binding", "never", "tag", "netizen:binding:v1");
  }
  for (const tag of tags) {
    if (tag[0] === "netizen_account") add("account-tag", "never", "tag", String(tag[1] ?? ""));
    for (const value of tag.slice(1)) if (typeof value === "string") scan(value, "tag");
  }
  scan(typeof event.content === "string" ? event.content : "", "content");
  return leaks;
}
