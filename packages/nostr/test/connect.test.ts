import { test } from "node:test";
import assert from "node:assert/strict";
import {
  type NostrEvent,
  buildAppKeyGrantEvent,
  buildEvent,
  getConversationKey,
  getPublicKeyHex,
  nip44Decrypt,
  nip44Encrypt,
  signEvent,
} from "../src/index";
import { type RelayPort, connectLink, requestGrant } from "../src/connect";

const NOW = 1_800_000_000;
const key = (fill: number) => {
  const secretKey = new Uint8Array(32).fill(fill);
  return { secretKey, publicKey: getPublicKeyHex(secretKey) };
};
const app = key(2);
const member = key(1);
const stranger = key(3);

/** A relay plus a wallet that reacts to what the app publishes. */
function world(onRequest: (rpc: { id: string; method: string; params: string[] }) => Record<string, unknown> | null) {
  const events: NostrEvent[] = [];
  const say = (from: typeof member, payload: Record<string, unknown>) =>
    events.push(
      buildEvent(from.secretKey, 24133, nip44Encrypt(JSON.stringify(payload), getConversationKey(from.secretKey, app.publicKey)), {
        createdAt: NOW,
        tags: [["p", app.publicKey]],
      }),
    );
  const relay: RelayPort = {
    publish: async (event) => {
      events.push(event);
      if (event.pubkey === app.publicKey) {
        const rpc = JSON.parse(nip44Decrypt(event.content, getConversationKey(member.secretKey, app.publicKey)));
        const answer = onRequest(rpc);
        if (answer) say(member, { id: rpc.id, ...answer });
      }
      return { ok: true, message: "" };
    },
    query: async () => [...events],
  };
  return { relay, say, events };
}

const run = (relay: RelayPort, extra = {}) =>
  requestGrant({
    appSecretKey: app.secretKey,
    secret: "s3cret",
    relay,
    wish: { kinds: [1], seconds: 86_400, name: "Demo" },
    now: () => NOW,
    sleep: async () => undefined,
    timeoutMs: 100,
    pollMs: 1,
    ...extra,
  });

const signAsMember = (rpc: { params: string[] }) => {
  const template = JSON.parse(rpc.params[0]);
  return { result: JSON.stringify(signEvent({ ...template, pubkey: member.publicKey, created_at: NOW }, member.secretKey)) };
};

test("connectLink carries key, relay and secret, and only an https website", () => {
  const link = connectLink({ appKey: app.publicKey, relay: "wss://r.example", secret: "a b", name: "Demo App", url: "http://x.example" });
  assert.equal(link, `nostrconnect://${app.publicKey}?relay=wss%3A%2F%2Fr.example&secret=a%20b&perms=sign_event%3A32120&name=Demo%20App`);
  assert.match(connectLink({ appKey: app.publicKey, relay: "wss://r.example", secret: "s", url: "https://x.example" }), /&url=https%3A%2F%2Fx\.example$/);
});

test("gets a grant from the wallet that echoed the secret", async () => {
  const w = world(signAsMember);
  w.say(member, { id: "hello", result: "s3cret" });
  let told = "";
  // Generous limit: signing can take longer than 100 ms on a busy machine.
  const result = await run(w.relay, { timeoutMs: 10_000, onMember: (m: string) => (told = m) });
  assert.equal(result.status, "granted");
  if (result.status !== "granted") return;
  assert.equal(result.member, member.publicKey);
  assert.equal(told, member.publicKey);
  assert.deepEqual(result.grant.kinds, [1]);
  assert.equal(result.grant.appKey, app.publicKey);
  assert.equal(result.grant.until - result.grant.from, 86_400);
});

test("ignores a wallet that does not know the secret", async () => {
  const w = world(signAsMember);
  w.say(stranger, { id: "hello", result: "guess" });
  assert.deepEqual(await run(w.relay), { status: "timeout", member: undefined });
});

test("reports a no and a refusal apart", async () => {
  const no = world(() => ({ error: "declined" }));
  no.say(member, { id: "hello", result: "s3cret" });
  assert.deepEqual(await run(no.relay), { status: "declined", member: member.publicKey });

  const refused = world(() => ({ error: "refused: too-long" }));
  refused.say(member, { id: "hello", result: "s3cret" });
  assert.deepEqual(await run(refused.relay), { status: "refused", member: member.publicKey, reason: "refused: too-long" });
});

test("does not accept a grant for another key, or one signed by someone else", async () => {
  const otherKey = world(() => ({
    result: JSON.stringify(buildAppKeyGrantEvent(member.secretKey, { appKey: stranger.publicKey, kinds: [1], from: NOW, until: NOW + 60 }, { createdAt: NOW })),
  }));
  otherKey.say(member, { id: "hello", result: "s3cret" });
  assert.deepEqual(await run(otherKey.relay), { status: "bad-answer", reason: "other-key" });

  const otherSigner = world(() => ({
    result: JSON.stringify(buildAppKeyGrantEvent(stranger.secretKey, { appKey: app.publicKey, kinds: [1], from: NOW, until: NOW + 60 }, { createdAt: NOW })),
  }));
  otherSigner.say(member, { id: "hello", result: "s3cret" });
  assert.deepEqual(await run(otherSigner.relay), { status: "bad-answer", reason: "wrong-member" });
});

test("does not call a grant granted when it covers less than asked, or is over", async () => {
  const answerWith = (kinds: number[], from: number, until: number) => {
    const w = world(() => ({
      result: JSON.stringify(buildAppKeyGrantEvent(member.secretKey, { appKey: app.publicKey, kinds, from, until }, { createdAt: NOW })),
    }));
    w.say(member, { id: "hello", result: "s3cret" });
    return run(w.relay, { timeoutMs: 10_000, wish: { kinds: [1, 7], seconds: 60 } });
  };
  assert.deepEqual(await answerWith([1], NOW, NOW + 60), { status: "bad-answer", reason: "kinds-missing" });
  assert.deepEqual(await answerWith([1, 7], NOW - 60, NOW), { status: "bad-answer", reason: "already-over" });
  assert.equal((await answerWith([1, 7, 1111], NOW, NOW + 30)).status, "granted");
});

/** A relay that stores nothing: a message reaches only who is listening at that moment. */
function forgetfulRelay(options: { dropAfterHello?: boolean } = {}) {
  let listener: { onEvent: (event: NostrEvent) => void; onClose?: () => void } | undefined;
  const log = { opened: 0, stopped: 0 };
  const w = world(() => null);
  const say = (payload: Record<string, unknown>) => {
    w.say(member, payload);
    listener?.onEvent(w.events[w.events.length - 1]);
  };
  const relay: RelayPort = {
    query: async () => [], // too late, always
    publish: async (event) => {
      const rpc = JSON.parse(nip44Decrypt(event.content, getConversationKey(member.secretKey, app.publicKey)));
      setTimeout(() => say({ id: rpc.id, ...signAsMember(rpc) }), 20);
      return { ok: true, message: "" };
    },
    subscribe: async (_filters, onEvent, onClose) => {
      log.opened++;
      const mine = (listener = { onEvent, onClose });
      if (log.opened === 1) {
        setTimeout(() => {
          if (options.dropAfterHello) {
            listener = undefined;
            onClose?.();
            setTimeout(() => say({ id: "hello", result: "s3cret" }), 30);
          } else say({ id: "hello", result: "s3cret" });
        }, 5);
      }
      return () => {
        log.stopped++;
        if (listener === mine) listener = undefined;
      };
    },
  };
  return { relay, log };
}
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

test("hears answers that the relay does not store, without waiting for the next round", async () => {
  const { relay, log } = forgetfulRelay();
  const result = await run(relay, { timeoutMs: 20_000, pollMs: 15_000, sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref()) });
  assert.equal(result.status, "granted");
  assert.deepEqual(log, { opened: 1, stopped: 1 });
});

test("listens again after the connection dropped", async () => {
  const { relay, log } = forgetfulRelay({ dropAfterHello: true });
  const result = await run(relay, { timeoutMs: 10_000, pollMs: 5, sleep: realSleep });
  assert.equal(result.status, "granted");
  assert.deepEqual(log, { opened: 2, stopped: 1 });
});

test("ends the subscription when nobody answers", async () => {
  const log = { stopped: 0 };
  const relay: RelayPort = {
    publish: async () => ({ ok: true, message: "" }),
    query: async () => [],
    subscribe: async () => () => void log.stopped++,
  };
  assert.deepEqual(await run(relay, { timeoutMs: 30, pollMs: 5, sleep: realSleep }), { status: "timeout", member: undefined });
  assert.equal(log.stopped, 1);
});

test("stops when cancelled", async () => {
  assert.deepEqual(await run(world(() => null).relay, { signal: { cancelled: true } }), { status: "cancelled" });
});
