# Build an app on Ortis

This guide takes you from nothing to an app that reads a community's public record and posts in a member's name. You need no approval and no API key: the record is public, and the member decides what your app may write.

You need Node 22 or newer, or any modern browser. New to the words used here? See [What is the Ortis Protocol?](what-is-ortis.md) and the [glossary](glossary.md). If an AI assistant writes the code, give it the [page for AI agents](ai-agents.md) too.

> **Early days.** One community runs on the protocol so far: Röbel/Müritz in Germany. The libraries are 0.x and will change. Things that do not work yet are listed at the [end](#what-does-not-work-yet).

## The idea in one minute

- A **community** runs a **node**: a Nostr relay that stores its public record, and an index that makes the record searchable.
- A **member** owns a key. Everything they publish is signed with it. Your app never sees that key.
- Your app makes **a key of its own**. The member allows that key to write certain things until a certain date. This is called a **grant** ([OSP-16](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0016-delegated-app-keys.md)).
- The member can stop your app at any time, or remove it together with everything it wrote.

For Röbel, the relay is `wss://relay.roebel.app` and the index is `https://index.roebel.app`.

## 1. Install

```bash
mkdir my-app && cd my-app
npm init -y
npm install @ortis-protocol/nostr @ortis-protocol/record-client
```

Save the examples below in a file that ends in `.mjs`, such as `app.mjs`, and run it with `node app.mjs`. They also work unchanged in a TypeScript project. With the ending `.js` it depends on your project's settings whether `import` works.

App keys need version 0.2.0 or newer of both packages. Check what you got with `npm ls @ortis-protocol/nostr`.

## 2. Read the record

Reading needs no key and no sign-in.

```ts
import { authorOf } from "@ortis-protocol/nostr";
import { RecordClient } from "@ortis-protocol/record-client";

const record = new RecordClient("https://index.roebel.app");

const posts = await record.events({ kinds: [1], limit: 20 });
const memberKey = authorOf(posts[0]); // the person's public key, 64 hex characters
const oneMember = await record.events({ kinds: [1], member: [memberKey] });
```

Use `member`, not `authors`, for "everything this person wrote". `authors` only finds what they signed themselves; `member` also finds what apps wrote for them.

To show a post's author, use `authorOf(event)` from `@ortis-protocol/nostr`. For a post written by an app, `event.pubkey` is the app's key, not the person.

| Kind | What it is |
|---|---|
| 0 | Profile |
| 1 | Post |
| 7 | Reaction |
| 11, 1111 | Forum topic, reply or comment |
| 31922, 31923 | Calendar event |
| 30023 | Article |

There are ready-made lists for posts, events, news and more in [`record-client`](reference/record-client.md). In another language, [read over HTTP](read-over-http.md). All filters and endpoints are in [OSP-4](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0004-node-api.md).

## 3. Ask a member for a key

Make one key per member and keep it. It is a secret: whoever has it can write what the member allowed.

```ts
import { RelayClient, connectLink, getPublicKeyHex, randomHex, requestGrant } from "@ortis-protocol/nostr";

const appSecretKey = crypto.getRandomValues(new Uint8Array(32)); // a secret, see below
const secret = randomHex(16);                                    // new for every attempt
const handshakeRelay = "wss://relay.primal.net";                 // a public relay, see below

const link = connectLink({
  appKey: getPublicKeyHex(appSecretKey),
  relay: handshakeRelay,
  secret,
  name: "My app",
  url: "https://my-app.example",
});
// Show `link` as a QR code. The member scans it in the Ortis app:
// Einstellungen → Verbundene Apps → App verbinden.

const relay = new RelayClient(handshakeRelay);
const result = await requestGrant({
  appSecretKey,
  secret,
  relay,
  wish: { kinds: [1], seconds: 30 * 24 * 3600, name: "My app", url: "https://my-app.example" },
});
relay.close();

if (result.status === "granted") {
  // Store result.member (whose name you write in) and result.grant.until.
}
```

`requestGrant` waits up to five minutes for the member. Change that with `timeoutMs`.

**Keep the key.** You need the same key every time the app writes. As text it is easier to store:

```ts
const text = Array.from(appSecretKey, (b) => b.toString(16).padStart(2, "0")).join("");
const again = Uint8Array.from(text.match(/../g) ?? [], (h) => parseInt(h, 16));
```

Put it where you keep other secrets, never in your code. If you lose it, ask the member for a new grant.

The other results are `declined`, `refused` (the member's app did not accept the request), `timeout`, `cancelled`, `bad-answer` and `relay-error`. With `bad-answer`, `reason` says what was wrong: `kinds-missing` means the member allowed less than you asked for, `already-over` that the grant has ended.

If you always get `timeout`, try another public relay. Some are overloaded and drop messages.

**What you may ask for:** kinds below 10000, except profile (0), contacts (3) and account deletion (62), and except kinds the node reserves for itself. At most 366 days. Ask for as little as you need: the member sees the list before deciding.

**Why another relay for the handshake?** A community's relay takes events only from members and from keys they allowed. Your key is not allowed yet, so the handshake needs a relay that is open to everyone. The messages are encrypted; that relay sees which two keys talk, not what they say.

## 4. Post in the member's name

`appSecretKey` is the key from step 3, and `memberKey` is `result.member`. The post is real and public, so show the member the text first.

```ts
import { RelayClient, buildDelegatedEvent } from "@ortis-protocol/nostr";

const node = new RelayClient("wss://relay.roebel.app");
const event = buildDelegatedEvent(appSecretKey, memberKey, 1, "Hello from my app");
const answer = await node.publish(event);
node.close();

if (!answer.ok) console.error(answer.message);
```

**The first post after a grant can be refused for about five minutes**, because the node reads new grants on a schedule. Wait and try again.

| The relay says | What it means |
|---|---|
| `only … members may publish to this relay` | The node does not know your grant: it is new, or the member removed your app |
| `this app's permission has ended` | The end date has passed, or the member stopped your app. Ask again |
| `kind not permitted for this app` | The grant does not list this kind |
| `event time too far from now` | Sign the event when you send it. More than 10 minutes off is refused |
| `citizens only` | This kind is only for verified citizens |
| `rate-limited: slow down` | The member's limit is used up. Your app and the member share it |

To delete something your app wrote, publish a delegated event of kind 5 with an `e` tag naming it. You need no extra permission for that.

## 5. Where a post appears

The Ortis app shows your post in its feed within about four minutes, under the member's name, with "über My app" next to it ("über" is German for "via"). The name comes from the grant. Your app decides these things:

| What | How |
|---|---|
| Community | The node you publish to. A post on `wss://relay.roebel.app` belongs to Röbel |
| Place in the community | Two tags: `["L", "de.ags"]` and `["l", "13071124", "de.ags"]`, with the official number of the municipality. Without them the post belongs to the node's home place |
| Topic | `["t", "lost-and-found"]` or `["t", "help-wanted"]` |
| Pictures | An `imeta` tag, and only for files in the node's own media store. Any other address stays in the text as a link |

The Ortis app applies its own rules too:

- Text is cut at 500 characters.
- Visitors, meaning members who are not verified citizens, can post twice a day.
- A member can post at most three times in 24 hours in towns other than their own.
- An automatic check may hide a post that breaks the community's rules.
- A reply (a post with an `e` tag) is not shown in the feed.

A post that is over a limit is refused for the feed for good. It does not appear later, although it stays in the public record.

The member can see everything your app wrote in the Ortis app, under "Verbundene Apps", and delete single posts there. When a post is deleted, or the member removes your app, it disappears from the feed within a few minutes.

The rules are in [OSP-18](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0018-posts-and-places.md). It is a draft and may change.

## Try it without writing code

[`packages/app-key-demo`](https://github.com/Ortis-Protocol/protocol/tree/main/packages/app-key-demo) is a small page that does steps 3 and 4:

```bash
git clone https://github.com/Ortis-Protocol/protocol && cd protocol
pnpm install
pnpm --filter @ortis-protocol/app-key-demo dev   # http://localhost:8046
```

Posts you make with it are real and public.

## A complete example

[Ortis Lite](https://ortis-lite.vercel.app) is a small client for the public record, in German ([source code](https://github.com/Ortis-Protocol/Roebel-App/tree/main/apps/lite)): static files, no backend, no API key. Reading works for everyone, without an account. It reads from the index, checks every signature in the browser, and writes with an app key. It uses the two libraries from this guide.

## What does not work yet

- **Replies from other apps do not show in the Ortis app.** They are on the relay and in the index.
- **There is no way to upload a picture** to the node's media store from an app yet.
- **There is no test community.** You test against the real Röbel node, and a member of Röbel has to allow your app.
- **Links open the Ortis app only in its newest Android preview.** With other versions, use the QR code, or let the member paste the link.
- **Organisations cannot give keys to apps.** Only people can.
- **Calendar events, articles and listings** cannot be written with an app key.

Something missing or wrong? Open an issue in this repository.
