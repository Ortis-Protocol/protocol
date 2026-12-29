# @ortis-protocol/nostr

Keys, signed events and a small relay client for the [Ortis Protocol](https://github.com/Ortis-Protocol/protocol/blob/main/docs/what-is-ortis.md). Use it to write posts for a member, to check that a post is genuine, to ask a member for permission, and to send something only named readers can open.

To only read a community's data, use [`@ortis-protocol/record-client`](https://github.com/Ortis-Protocol/protocol/blob/main/packages/record-client/README.md).

```bash
npm install @ortis-protocol/nostr
```

ES modules only. Runs in browsers, React Native and Node 22 or newer. App keys need version 0.2.0 or newer, sealed events 0.3.0 or newer.

Four words you need: an **event** is one signed entry, such as a post. Its **kind** is a number that says what it is (`1` is a post). A **relay** is the server that takes events. A **grant** is a member's signed permission for an app.

## Check that a post is genuine

```ts
import { authorOf, verifyEvent, type NostrEvent } from "@ortis-protocol/nostr";

const response = await fetch("https://index.roebel.app/events?kinds=1&limit=5");
const { events } = (await response.json()) as { events: NostrEvent[] };

for (const event of events) {
  if (!verifyEvent(event)) continue; // changed or forged
  console.log(authorOf(event), event.content);
}
```

`authorOf` returns the person who said it. For a post written by an app that is the member, not the app's key. `verifyEvent` checks the signature of the event itself. Whether the app was allowed to write is a second question: the index has already checked it, and `checkDelegatedEvent` lets you check it yourself.

## Write for a member

Get a grant first, then sign with your app's own key. The [guide](https://github.com/Ortis-Protocol/protocol/blob/main/docs/build-an-app.md) goes through it step by step.

```ts
import { RelayClient, buildDelegatedEvent } from "@ortis-protocol/nostr";

export async function post(appSecretKey: Uint8Array, memberKey: string, text: string) {
  const relay = new RelayClient("wss://relay.roebel.app");
  try {
    const event = buildDelegatedEvent(appSecretKey, memberKey, 1, text);
    const answer = await relay.publish(event);
    if (!answer.ok) throw new Error(answer.message);
    return event.id;
  } finally {
    relay.close();
  }
}
```

To delete that post later, build another delegated event of kind `5` with the tag `["e", "<event id>"]`.

## Send something only one reader can open

```ts
import { openSealed, sealFor } from "@ortis-protocol/nostr";

const wrap = sealFor(secretKey, readerKey, { kind: 1, content: "Nur für dich." });
// publish `wrap`; the reader fetches kind 1059 with their key in "#p", then:
const opened = openSealed(readerSecretKey, wrap);
if (opened.ok) console.log(opened.author, opened.event.content);
```

`sealFor` returns a gift wrap, an event of kind `1059`. A relay and everyone who reads it learn that `readerKey` received something, and not who wrote it or what it says. A group is a key several people hold: seal for the group's public key and every holder can open it. The guide, with groups and the limits, is [Sealed events and groups](https://github.com/Ortis-Protocol/protocol/blob/main/docs/privacy/sealed-events.md).

## Functions

**Ask for permission**

| Function | Does |
|---|---|
| `connectLink({ appKey, relay, secret, name?, url? })` | Makes the link the member opens or scans |
| `requestGrant({ appSecretKey, secret, relay, wish, … })` | Waits for the member's answer. Returns an object with `status`. `granted` means that every kind you asked for is allowed and the grant has not ended |
| `randomHex(bytes)` | A random secret for the link |

**App keys and grants**

| Function | Does |
|---|---|
| `buildDelegatedEvent(appSecretKey, member, kind, content, options?)` | Makes and signs an event in the member's name |
| `authorOf(event)` | The person who said it |
| `delegationOf(event)` | Whether an app wrote it, and for whom |
| `parseAppKeyGrant(event)` | Reads a grant: which app, which kinds, until when |
| `checkDelegatedEvent(event, grantEvent)` | Whether the grant covers this event |
| `isGrantActive(grant, now)`, `grantEnd(grant)` | Whether it still runs, and when it ends. Times are Unix seconds |
| `isGrantableKind(kind)` | Whether a grant may list this kind |

**Sealed events and privacy**

| Function | Does |
|---|---|
| `sealFor(secretKey, reader, { kind, content, tags?, createdAt? })` | Makes a sealed event for one reader or one group. Returns the gift wrap |
| `openSealed(secretKey, wrap)` | Opens it. Returns `{ ok, author, event, wrapId }` or `{ ok: false, reason }`. Never throws |
| `createGroupKey()` | Makes a group's key: `{ secretKey, publicKey }` |
| `shareGroupKey(adminSecretKey, member, group, { name?, previous? })` | Hands the group's key to one member, as a sealed event |
| `readGroupKey(secretKey, wrap)` | Reads a group key somebody shared with you, or `null`. Check `from` before you trust it |
| `buildGroupInboxEvent(secretKey, groupPublicKey, { closed? })` | Announces a group to the relay so it can receive sealed events, or closes it |
| `findLeaks(event)` | Lists what a public event should not carry: a secret key, an account link, an address, an email address |
| `visibilityOf(event)`, `isRestrictedKind(kind)` | Whether a kind is readable by named readers only |

**Events**

| Function | Does |
|---|---|
| `verifyEvent(event)` | `true` if the id and the signature are right. Never throws |
| `buildEvent(secretKey, kind, content, options?)` | Makes and signs any event |
| `buildNoteEvent`, `buildProfileEvent`, `buildDeletionEvent` | The same for a post, a profile, a deletion |
| `parseCalendarEvent(event)` | Reads a calendar entry |
| `isAgentEvent(event)`, `agentOf(event)` | Whether a community's AI agent wrote it, and which one |

**Keys**

| Function | Does |
|---|---|
| `getPublicKeyHex(secretKey)` | The public key, 64 hex characters |
| `npubEncode(hex)`, `npubDecode(npub)` | Between hex and `npub1…` |
| `isNostrPubkey(value)` | Whether it is a public key in hex form |

The package also has functions that only a member's own app or a node needs: deriving a member's key, linking it to their account, encryption, follow lists, forum, organisations and agents. They are described in the types.

## RelayClient

```ts
import { RelayClient } from "@ortis-protocol/nostr";

const relay = new RelayClient("wss://relay.roebel.app", { timeoutMs: 8000 });
const posts = await relay.query([{ kinds: [1], limit: 10 }]);
relay.close();
```

| Method | What to know |
|---|---|
| `publish(event)` | Returns `{ ok, message }`. A refusal by the relay is **not** an exception, so check `ok`. Throws if there is no connection |
| `query(filters)` | Collects events until the relay is done. If time runs out, it returns **what has arrived so far**, without an error |
| `subscribe(filters, onEvent, onClose?)` | Stays open and calls `onEvent` for each event, stored ones first, then new ones as they arrive. Returns a function that ends it. It does not reconnect by itself: `onClose` tells you when it ended |
| `close()` | Closes the connection. Without it, a Node script does not end |

On a system without a built-in `WebSocket`, such as Node 20, pass `webSocketFactory`.

## Keep keys safe

- Your app makes a key **of its own** for each member. Never ask for a member's secret key.
- An app key is a secret. Keep it out of code, logs and URLs.
- Times are Unix **seconds**, not milliseconds.
- What you opened from a sealed event stays on the reader's device. Do not publish it, log it or send it to a server.

## More

Rules behind this package: [OSP-4](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0004-node-api.md) (reading and writing), [OSP-16](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0016-delegated-app-keys.md) (app keys) and [OSP-20](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0020-privacy.md) (privacy and sealed events). Using an AI assistant? Give it the [page for AI agents](https://github.com/Ortis-Protocol/protocol/blob/main/docs/ai-agents.md).

Version 0.x: functions can still change. Licence: MIT.
