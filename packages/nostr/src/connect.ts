import { type AppKeyGrant, KIND_APP_KEY_GRANT, grantEnd, parseAppKeyGrant, unsignedAppKeyGrant } from "./appkeys";
import { type NostrEvent, buildEvent, verifyEvent } from "./events";
import { getPublicKeyHex } from "./keys";
import { getConversationKey, nip44Decrypt, nip44Encrypt } from "./nip44";
import type { Filter } from "./relay";

/**
 * The APP side of getting a delegated app key (OSP-16 §7).
 *
 * The app makes a key of its own, shows a `nostrconnect://` link, and waits on
 * a relay. The member's wallet app answers, the app asks it to sign one grant
 * for this key, and the member says yes or no on their phone. The app never
 * sees the member's key.
 */

const KIND_REMOTE_SIGNING = 24133;

/** What the handshake needs from a relay. `RelayClient` fits as it is. */
export interface RelayPort {
  publish: (event: NostrEvent) => Promise<{ ok: boolean; message: string }>;
  query: (filters: Filter[]) => Promise<NostrEvent[]>;
  /**
   * Used instead of `query` when present. The handshake messages are of an
   * ephemeral kind, which a relay need not store: an answer sent between two
   * queries can be lost, one sent to an open subscription is not.
   */
  subscribe?: (filters: Filter[], onEvent: (event: NostrEvent) => void, onClose?: () => void) => Promise<() => void>;
}

export interface ConnectLinkInput {
  appKey: string;
  relay: string;
  secret: string;
  name?: string;
  /** Shown to the member. https only; anything else is left out. */
  url?: string;
}

export function connectLink(input: ConnectLinkInput): string {
  const parts = [`relay=${encodeURIComponent(input.relay)}`, `secret=${encodeURIComponent(input.secret)}`];
  // What the app will ask the wallet to do (NIP-46): sign one grant, nothing else.
  parts.push(`perms=${encodeURIComponent(`sign_event:${KIND_APP_KEY_GRANT}`)}`);
  if (input.name) parts.push(`name=${encodeURIComponent(input.name)}`);
  if (input.url && /^https:\/\//i.test(input.url)) parts.push(`url=${encodeURIComponent(input.url)}`);
  return `nostrconnect://${input.appKey}?${parts.join("&")}`;
}

export function randomHex(bytes: number): string {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  return Array.from(buffer, (b) => b.toString(16).padStart(2, "0")).join("");
}

export interface GrantWish {
  kinds: number[];
  /** How long the key should work, in seconds. */
  seconds: number;
  name?: string;
  url?: string;
}

export type RequestResult =
  | { status: "granted"; member: string; grant: AppKeyGrant; event: NostrEvent }
  | { status: "declined"; member: string }
  | { status: "refused"; member: string; reason: string }
  | { status: "bad-answer"; reason: string }
  | { status: "timeout"; member?: string }
  | { status: "cancelled" }
  | { status: "relay-error"; message: string };

export interface RequestOptions {
  appSecretKey: Uint8Array;
  /** The secret from the link. Only a wallet that read the link can echo it. */
  secret: string;
  relay: RelayPort;
  wish: GrantWish;
  /** Called when the wallet has answered and the question is on the member's screen. */
  onMember?: (member: string) => void;
  signal?: { cancelled: boolean };
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  pollMs?: number;
}

export async function requestGrant(options: RequestOptions): Promise<RequestResult> {
  const { appSecretKey, secret, relay, wish } = options;
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const timeoutMs = options.timeoutMs ?? 300_000;
  const pollMs = options.pollMs ?? 1500;
  const appKey = getPublicKeyHex(appSecretKey);

  const startedAt = now();
  const seen = new Set<string>();
  let member: string | undefined;
  let requestId = "";
  const deadline = Date.now() + timeoutMs;
  const inbox = listen(relay, [{ kinds: [KIND_REMOTE_SIGNING], "#p": [appKey], since: startedAt - 30 }]);

  try {
    while (Date.now() < deadline) {
      if (options.signal?.cancelled) return { status: "cancelled" };
      const events = await inbox.read();
      events.sort((a, b) => a.created_at - b.created_at);

      for (const event of events) {
        if (seen.has(event.id)) continue;
        seen.add(event.id);
        if (event.kind !== KIND_REMOTE_SIGNING || !verifyEvent(event)) continue;
        if (!event.tags.some((t) => t[0] === "p" && t[1] === appKey)) continue;
        if (member && event.pubkey !== member) continue;

        let answer: { id?: unknown; result?: unknown; error?: unknown };
        try {
          answer = JSON.parse(nip44Decrypt(event.content, getConversationKey(appSecretKey, event.pubkey)));
        } catch {
          continue;
        }

        if (!member) {
          // Anyone can write to this key. Only the wallet that read the link knows the secret.
          if (answer.result !== secret) continue;
          member = event.pubkey;
          const from = now();
          const template = unsignedAppKeyGrant(
            member,
            { appKey, kinds: wish.kinds, from, until: from + wish.seconds, name: wish.name, url: wish.url },
            from,
          );
          requestId = randomHex(8);
          const sealed = nip44Encrypt(
            JSON.stringify({ id: requestId, method: "sign_event", params: [JSON.stringify(template)] }),
            getConversationKey(appSecretKey, member),
          );
          let sent: { ok: boolean; message: string };
          try {
            sent = await relay.publish(buildEvent(appSecretKey, KIND_REMOTE_SIGNING, sealed, { createdAt: now(), tags: [["p", member]] }));
          } catch (error) {
            return { status: "relay-error", message: String((error as Error)?.message ?? error) };
          }
          if (!sent.ok) return { status: "relay-error", message: sent.message };
          options.onMember?.(member);
          continue;
        }

        if (answer.id !== requestId) continue;
        if (typeof answer.error === "string") {
          return answer.error === "declined"
            ? { status: "declined", member }
            : { status: "refused", member, reason: answer.error };
        }
        if (typeof answer.result !== "string") return { status: "bad-answer", reason: "no-result" };

        // Never trust the answer: check it is a grant, by this member, for this key.
        let signed: NostrEvent;
        try {
          signed = JSON.parse(answer.result);
        } catch {
          return { status: "bad-answer", reason: "not-json" };
        }
        if (signed?.pubkey !== member) return { status: "bad-answer", reason: "wrong-member" };
        const parsed = parseAppKeyGrant(signed);
        if (!parsed.valid) return { status: "bad-answer", reason: parsed.reason };
        if (parsed.grant.appKey !== appKey) return { status: "bad-answer", reason: "other-key" };
        // A wallet may change what it signs. "granted" means: everything we asked for, usable now.
        if (!wish.kinds.every((kind) => parsed.grant.kinds.includes(kind))) return { status: "bad-answer", reason: "kinds-missing" };
        if (grantEnd(parsed.grant) <= now()) return { status: "bad-answer", reason: "already-over" };
        return { status: "granted", member, grant: parsed.grant, event: signed };
      }
      await Promise.race([sleep(pollMs), inbox.arrival()]);
    }
    return { status: "timeout", member };
  } finally {
    inbox.stop();
  }
}

/** The app's incoming messages: from one open subscription if the relay port has that, else by asking again. */
function listen(relay: RelayPort, filters: Filter[]) {
  let heard: NostrEvent[] = [];
  let stop: (() => void) | undefined;
  let wake: (() => void) | undefined;

  return {
    async read(): Promise<NostrEvent[]> {
      try {
        if (!relay.subscribe) return [...(await relay.query(filters))];
        if (!stop) {
          let closed = false;
          const end = await relay.subscribe(
            filters,
            (event) => {
              heard.push(event);
              wake?.();
            },
            () => {
              closed = true;
              stop = undefined; // opened again on the next round
            },
          );
          if (!closed) stop = end;
        }
      } catch {
        // a dropped connection is retried on the next round
      }
      const events = heard;
      heard = [];
      return events;
    },
    /** Resolves as soon as something new is heard. */
    arrival(): Promise<void> {
      return new Promise((resolve) => {
        wake = resolve;
        if (heard.length > 0) resolve();
      });
    },
    stop: () => stop?.(),
  };
}
