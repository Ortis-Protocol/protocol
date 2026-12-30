import { createServer, type IncomingMessage, type Server } from "node:http";
import { bindingStatement, verifyBindingEvent, verifyEvent, type NostrEvent } from "@ortis-protocol/nostr";
import type { ChainVerifier } from "./types.js";
import { parseVanishRequest } from "./vanish.js";

/**
 * Open sign-up (OSP-4 section 3.2): the node's binding endpoint.
 *
 * A person makes their keys on their own device and sends two signatures, one
 * from the account and one from the Nostr key. No key, password, email or
 * third-party login is involved, and nothing secret reaches the node.
 *
 * Accounts are free to make, so the limits here are what keeps the member list
 * from being filled by a script. They live in memory: a restart resets them,
 * which costs at most one extra day's allowance.
 *
 * The endpoint only ever ADDS a binding. Replacing one would let an old, still
 * valid signature take over a member's write access.
 */

export type StoredBinding = { pubkey_hex: string; revoked_at: string | null };

export interface BindingStore {
  byWallet(wallet: string): Promise<StoredBinding | null>;
  /** False when the account or the Nostr key is already taken. */
  insert(row: { wallet_address: string; pubkey_hex: string; npub: string; eth_signature: string; binding_event: NostrEvent }): Promise<boolean>;
  /** Removes the binding, unless it is revoked. False when a revoked one stays behind. */
  removeByPubkey(pubkey: string): Promise<boolean>;
}

export interface SignupDeps {
  store: BindingStore;
  chain: Pick<ChainVerifier, "verifyWalletSignature">;
  /** This node's public relay URLs: a deletion request has to address one of them. */
  relayUrls: string[];
  /** New accounts per connection and day. */
  perConnection: number;
  /** New accounts per day, all connections together. */
  perDay: number;
  /** Called after the member list has to change. */
  onChange?: () => void;
  now?: () => number;
  log?: (message: string) => void;
}

export type SignupAnswer = { status: number; body: Record<string, unknown> };

/** A signature older than this could have been collected somewhere else. */
export const MAX_AGE_SECONDS = 600;
const MAX_BODY_BYTES = 16_384;
/** Requests per connection and hour, counted before any chain call is made. */
const ATTEMPTS_PER_HOUR = 30;
const DAY = 86_400;

const no = (status: number, error: string): SignupAnswer => ({ status, body: { error } });

/** Counts per key in fixed windows. `take` reserves a place, `giveBack` returns it. */
export class WindowCounter {
  private window = -1;
  private counts = new Map<string, number>();
  constructor(private readonly seconds: number, private readonly now: () => number) {}
  private roll() {
    const current = Math.floor(this.now() / this.seconds);
    if (current !== this.window) {
      this.window = current;
      this.counts.clear();
    }
  }
  take(key: string, max: number): boolean {
    this.roll();
    const used = this.counts.get(key) ?? 0;
    if (used >= max) return false;
    this.counts.set(key, used + 1);
    return true;
  }
  giveBack(key: string): void {
    this.roll();
    const used = this.counts.get(key) ?? 0;
    if (used > 0) this.counts.set(key, used - 1);
  }
}

/** One household has one IPv4 address but a whole IPv6 /64, so count the /64. */
export function connectionKey(ip: string): string {
  const plain = ip.trim().toLowerCase().replace(/^::ffff:(?=\d+\.)/, "");
  if (!plain.includes(":")) return plain;
  const [head = "", tail] = plain.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":");
}

const isEvent = (value: unknown): value is NostrEvent => {
  const e = value as NostrEvent | null;
  return (
    typeof e === "object" && e !== null &&
    typeof e.id === "string" && typeof e.sig === "string" && typeof e.content === "string" &&
    typeof e.pubkey === "string" && /^[0-9a-f]{64}$/.test(e.pubkey) &&
    Number.isInteger(e.kind) && Number.isInteger(e.created_at) &&
    Array.isArray(e.tags) && e.tags.every((t) => Array.isArray(t) && t.every((v) => typeof v === "string"))
  );
};

export function createSignup(deps: SignupDeps) {
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const log = deps.log ?? (() => {});
  const attempts = new WindowCounter(3600, now);
  const perConnection = new WindowCounter(DAY, now);
  const total = new WindowCounter(DAY, now);
  const fresh = (event: NostrEvent) => Math.abs(now() - event.created_at) <= MAX_AGE_SECONDS;

  /** What the registry already says about this account, or null when it is new here. */
  async function existing(wallet: string, pubkey: string, npub: string): Promise<SignupAnswer | null> {
    const held = await deps.store.byWallet(wallet);
    if (!held) return null;
    if (held.pubkey_hex.toLowerCase() !== pubkey) return no(409, "account-has-another-key");
    if (held.revoked_at) return no(403, "revoked");
    return { status: 200, body: { status: "exists", npub, pubkey_hex: pubkey } };
  }

  async function register(body: Record<string, unknown>, ip: string): Promise<SignupAnswer> {
    if (!attempts.take(connectionKey(ip), ATTEMPTS_PER_HOUR)) return no(429, "too-many-requests");
    const wallet = typeof body.wallet === "string" ? body.wallet.toLowerCase() : "";
    const signature = body.eth_signature;
    const event = body.binding_event;
    if (!/^0x[0-9a-f]{40}$/.test(wallet)) return no(400, "bad-wallet");
    if (typeof signature !== "string" || !/^0x([0-9a-fA-F]{2})+$/.test(signature)) return no(400, "bad-account-signature");
    if (!isEvent(event) || body.pubkey_hex !== event.pubkey) return no(400, "bad-binding");
    const binding = verifyBindingEvent(event, wallet);
    if (!binding.valid) return no(400, `binding-${binding.reason}`);
    if (!fresh(event)) return no(400, "stale");

    try {
      const signed = await deps.chain.verifyWalletSignature({
        address: wallet,
        message: bindingStatement({ account: wallet, npub: binding.npub }),
        signature,
      });
      if (!signed) return no(400, "bad-account-signature");
      const known = await existing(wallet, binding.pubkey, binding.npub);
      if (known) return known;
      // Asked only after both signatures check out, so this is no way to probe other people's accounts.
      if (body.existing_only === true) return no(404, "unknown-account");
    } catch (error) {
      log(`signup: check failed: ${error instanceof Error ? error.message : error}`);
      return no(503, "try-again");
    }

    // Reserved before the write, so parallel requests cannot slip past the limit together.
    const key = connectionKey(ip);
    if (!perConnection.take(key, deps.perConnection)) return no(429, "connection-limit");
    if (!total.take("all", deps.perDay)) {
      perConnection.giveBack(key);
      return no(429, "node-limit");
    }
    const giveBack = () => {
      perConnection.giveBack(key);
      total.giveBack("all");
    };
    try {
      const stored = await deps.store.insert({
        wallet_address: wallet,
        pubkey_hex: binding.pubkey,
        npub: binding.npub,
        eth_signature: signature,
        binding_event: event,
      });
      if (!stored) {
        giveBack();
        return (await existing(wallet, binding.pubkey, binding.npub)) ?? no(409, "key-has-another-account");
      }
    } catch (error) {
      giveBack();
      log(`signup: write failed: ${error instanceof Error ? error.message : error}`);
      return no(503, "try-again");
    }
    log("signup: one account added");
    deps.onChange?.();
    return { status: 200, body: { status: "registered", npub: binding.npub, pubkey_hex: binding.pubkey } };
  }

  /**
   * Forget the binding of an account whose holder asked to vanish (NIP-62). The
   * relay deletes the events on the same request; this removes the last thing
   * the node still holds, the link between account and Nostr key. A revoked
   * binding stays: without it the same account could simply register again.
   */
  async function forget(body: Record<string, unknown>, ip: string): Promise<SignupAnswer> {
    if (!attempts.take(connectionKey(ip), ATTEMPTS_PER_HOUR)) return no(429, "too-many-requests");
    const event = body.vanish_event;
    if (!isEvent(event) || !parseVanishRequest(event, deps.relayUrls) || !verifyEvent(event)) return no(400, "bad-request-to-vanish");
    if (!fresh(event)) return no(400, "stale");
    try {
      if (!(await deps.store.removeByPubkey(event.pubkey))) return no(403, "revoked");
    } catch (error) {
      log(`signup: removal failed: ${error instanceof Error ? error.message : error}`);
      return no(503, "try-again");
    }
    deps.onChange?.();
    return { status: 200, body: { status: "forgotten" } };
  }

  return { register, forget };
}

/** The proxy in front of us appends the address it saw, so only the last entry is to be believed. */
export function clientAddress(req: Pick<IncomingMessage, "headers" | "socket">): string {
  const forwarded = req.headers["x-forwarded-for"];
  const list = (Array.isArray(forwarded) ? forwarded.join(",") : forwarded ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return list.at(-1) ?? req.socket.remoteAddress ?? "unknown";
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function createSignupServer(signup: ReturnType<typeof createSignup>): Server {
  return createServer(async (req, res) => {
    const cors = {
      // Any client may offer sign-up: the request proves itself, there is no cookie to protect.
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "content-type",
    };
    const send = ({ status, body }: SignupAnswer) => {
      if (res.headersSent) return;
      res.writeHead(status, { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method === "OPTIONS") {
        res.writeHead(204, { ...cors, "Access-Control-Max-Age": "86400" });
        res.end();
        return;
      }
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      const handle = path === "/signup" ? signup.register : path === "/signup/forget" ? signup.forget : null;
      if (!handle) return send(no(404, "not-found"));
      if (req.method !== "POST") return send(no(405, "post-only"));
      const body = await readJson(req);
      send(body ? await handle(body, clientAddress(req)) : no(400, "bad-json"));
    } catch {
      send(no(500, "failed"));
    }
  });
}

/** The private registry over PostgREST, for the three things sign-up does with it. */
export function createSupabaseBindingStore(options: { url: string; serviceKey: string; fetchImpl?: typeof fetch }): BindingStore {
  const doFetch = options.fetchImpl ?? fetch;
  const endpoint = `${options.url.replace(/\/$/, "")}/rest/v1/nostr_identities`;
  const headers = { apikey: options.serviceKey, Authorization: `Bearer ${options.serviceKey}`, "Content-Type": "application/json" };
  const request = (query: string, init: RequestInit = {}) =>
    doFetch(`${endpoint}${query}`, { ...init, headers: { ...headers, ...(init.headers as Record<string, string>) }, signal: AbortSignal.timeout(10_000) });
  return {
    async byWallet(wallet) {
      const res = await request(`?select=pubkey_hex,revoked_at&wallet_address=eq.${wallet}&limit=1`);
      if (!res.ok) throw new Error(`registry read failed: ${res.status}`);
      return ((await res.json()) as StoredBinding[])[0] ?? null;
    },
    async insert(row) {
      const res = await request("", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify(row) });
      if (res.status === 409) return false;
      if (!res.ok) throw new Error(`registry write failed: ${res.status}`);
      return true;
    },
    async removeByPubkey(pubkey) {
      const res = await request(`?pubkey_hex=eq.${pubkey}&revoked_at=is.null`, { method: "DELETE", headers: { Prefer: "return=minimal" } });
      if (!res.ok) throw new Error(`registry delete failed: ${res.status}`);
      const left = await request(`?select=revoked_at&pubkey_hex=eq.${pubkey}&limit=1`);
      if (!left.ok) throw new Error(`registry read failed: ${left.status}`);
      return ((await left.json()) as unknown[]).length === 0;
    },
  };
}
