# Send something only some people can read

A post on a relay is public. This guide shows how to put something on the same relay that only one member, one organisation or one group can open. It is called a **sealed event**. The idea behind it is explained in [How privacy is achieved](how-it-works.md#_6-sealed-events).

You need `@ortis-protocol/nostr` version 0.3.0 or newer and Node 22 or newer, or a modern browser.

```bash
npm install @ortis-protocol/nostr
```

> **State on 29 December 2026.** The functions on this page work and are tested. The Röbel relay does not accept sealed events from one-time keys yet; the rule is written and waits to be switched on. Until then you can try everything here against a relay of your own.

## Who can write a sealed event

A sealed event is signed, on the inside, by its author. So it matters which key your code holds:

| Your code holds | The reader sees as author |
|---|---|
| The member's own key (you are building the member's own app) | The member |
| An app key (the member allowed your app to post) | The app key, not the member |

An app key cannot seal in a member's name. A grant covers public posts only. If your app has an app key and nothing else, a sealed event from it reaches the reader as a message from an unknown key.

## 1. Seal something for one reader

```ts
import { RelayClient, sealFor } from "@ortis-protocol/nostr";

// secretKey: the author's key as 32 bytes. readerKey: the reader's public key, 64 hex characters.
const message = {
  kind: 1,
  content: "Kannst du am Samstag die Kasse übernehmen?",
  createdAt: Math.floor(Date.now() / 1000),
};

const wrap = sealFor(secretKey, readerKey, message);

const relay = new RelayClient("wss://relay.example");
const result = await relay.publish(wrap);
if (!result.ok) console.log("refused:", result.message);
relay.close();
```

`sealFor` returns one event of kind `1059`, the gift wrap. It is the only thing that leaves your app. Anyone can fetch it, and they learn that `readerKey` received something. They do not learn who wrote it, what it says, or when it was written: the wrap's own date is a random time within the last two days.

The `kind` inside is yours to choose. `1` is a note. A reader's app treats it like a post from you that nobody else can see.

**Keep a copy you can read.** You cannot open a wrap you sealed for somebody else. To see your own message later, seal the same message a second time for your own key and publish that too:

```ts
import { getPublicKeyHex } from "@ortis-protocol/nostr";

const copy = sealFor(secretKey, getPublicKeyHex(secretKey), message);
```

Use the same `createdAt` in both, as above, so that both copies carry the same id.

## 2. Read what was sealed for you

```ts
import { RelayClient, getPublicKeyHex, openSealed } from "@ortis-protocol/nostr";

const myKey = getPublicKeyHex(secretKey);
const relay = new RelayClient("wss://relay.example");
const wraps = await relay.query([{ kinds: [1059], "#p": [myKey], limit: 200 }]);
relay.close();

for (const wrap of wraps) {
  const opened = openSealed(secretKey, wrap);
  if (!opened.ok) continue; // not for this key, or tampered with
  console.log(opened.author, opened.event.kind, opened.event.content);
}
```

`openSealed` never throws. It returns `ok: false` with a `reason` when the wrap is for another key or was changed on the way.

| Field | Meaning |
|---|---|
| `opened.author` | The public key of whoever wrote it. This is checked: nobody can put another member's name on a sealed event |
| `opened.event` | The message: `kind`, `content`, `tags`, `created_at` (the real time) and `id` |
| `opened.wrapId` | The id of the wrap on the relay. Use it to remember what you have already read |

Three things to know:

- **Do not filter by time the usual way.** A wrap's date is random, up to two days in the past. To fetch what is new, ask for everything since your last check minus two days, and skip the `wrapId`s you already have.
- **The message is not signed.** `opened.event` has no `sig`, and `verifyEvent` does not apply to it. `openSealed` has already checked who wrote it.
- **Never publish what you opened.** Not to a relay, not to an index, not into a log. Show it to the reader and nobody else.

## 3. A group

A group is a key that several people hold. There is nothing else to it: sealing for the group's key is sealing for all of them.

**Create the group, announce it and hand out its key.** Whoever runs the group does this once, and the hand-out once per new member:

```ts
import { buildGroupInboxEvent, createGroupKey, shareGroupKey } from "@ortis-protocol/nostr";

const group = createGroupKey(); // { secretKey, publicKey }

// Tell the relay that this key may receive sealed events. It can take a few minutes to count.
await relay.publish(buildGroupInboxEvent(adminSecretKey, group.publicKey));

for (const member of memberKeys) {
  const share = shareGroupKey(adminSecretKey, member, group, { name: "Vorstand" });
  await relay.publish(share);
}
```

The announcement is public: it says that this key runs a group, and nothing about who is in it. It has to be signed by a key the relay knows, a member's or an organisation's.

Each `share` is itself a sealed event that only that member can open. The list of members never appears anywhere.

**A member picks up the key:**

```ts
import { readGroupKey } from "@ortis-protocol/nostr";

for (const wrap of wraps) {
  const share = readGroupKey(secretKey, wrap);
  if (!share) continue; // something else
  if (share.from !== keyITrustForThisGroup) continue;
  saveGroupKey(share.group, share.name);
}
```

Check `share.from`. Anyone can send you a key and call it "Vorstand". Accept a group key only from a key that may speak for the group. For an organisation that is a key its owners have authorised: `verifyOrgEvent` in `@ortis-protocol/protocol` does that check against the blockchain.

**Post to the group and read it:**

```ts
const wrap = sealFor(secretKey, group.publicKey, { kind: 1, content: "Training fällt heute aus." });
await relay.publish(wrap);

const posts = await relay.query([{ kinds: [1059], "#p": [group.publicKey], limit: 200 }]);
for (const post of posts) {
  const opened = openSealed(group.secretKey, post);
  if (opened.ok) console.log(opened.author, opened.event.content);
}
```

Every member opens the post with the group's secret key and sees the real author. Because every member can read every post, nobody needs a second copy for themselves.

**When someone leaves,** you cannot take the key back. Make a new one and hand it to everyone who stays:

```ts
const next = createGroupKey();
await relay.publish(buildGroupInboxEvent(adminSecretKey, next.publicKey));
await relay.publish(buildGroupInboxEvent(adminSecretKey, group.publicKey, { closed: true }));
for (const member of remainingMembers) {
  await relay.publish(shareGroupKey(adminSecretKey, member, next, { name: "Vorstand", previous: group.publicKey }));
}
```

From then on members post to `next.publicKey`. Keep the old key to read old posts. The person who left can still read what was written before, and nothing after.

**Do all of this for the member.** Your app runs these steps in the background. A club's admin taps "open a members' area", a member taps "join". Nobody should ever see a key.

## Check before you publish

This part is for public events, not sealed ones. Before your app publishes anything a person typed or your code assembled, check it:

```ts
import { findLeaks } from "@ortis-protocol/nostr";

const leaks = findLeaks(event);
if (leaks.some((leak) => leak.severity === "never")) throw new Error(leaks[0].message);
for (const leak of leaks) {
  // severity "ask": show leak.value to the person and publish only after a yes
}
```

| Finds | Severity |
|---|---|
| A secret key (`nsec1…`) | `never` |
| The statement that links a key to an account | `never` |
| An account identifier in a tag | `never` |
| A blockchain address | `ask` |
| An email address | `ask` |

A blockchain address is `ask` and not `never`, because the address of a club's treasury is fine to post and a member's own account is not. Your app usually cannot tell them apart, so the person decides.

An empty list means nothing was found. It does not mean the text is harmless: `findLeaks` cannot know that a post names a neighbour.

## Rules for your app

1. **Privacy costs the member nothing.** No key to copy, no setting to switch on, no extra step, no waiting. If the private way and the public way give the same result, take the private one without asking.
2. Sign the gift wrap with the one-time key the library makes. Never with a member's key: that would show everyone who writes to whom.
3. Never store or log the opened message on a server. It was meant for the reader's device.
4. Ask only for a real decision: show a member what becomes public before it does, and never pre-select the public option.
5. Tell the member that a reader can pass a message on. Encryption protects the way there, not the reader's discretion.

## What does not work yet

- The Röbel relay does not take sealed events from one-time keys yet.
- Group announcements are not switched on at the Röbel relay yet either.
- The relay lets anyone ask how many sealed events a key has received, and when they arrived. The content stays unreadable.
- There is no forward secrecy. Whoever gets a reader's secret key later can open everything that was ever sealed for it. For a chat that needs more, use a messaging protocol made for it.
- A message can hold about 14 000 bytes of text: that many plain letters, fewer when the text has umlauts or emoji, which take two to four bytes each. The relay's limit for a sealed event is 32 768 bytes, and two layers of encryption double the size.

## Functions

| Function | Does |
|---|---|
| `sealFor(secretKey, reader, { kind, content, tags?, createdAt? })` | Makes a sealed event for one reader or one group. Returns the gift wrap |
| `openSealed(secretKey, wrap)` | Opens it. Returns `{ ok, author, event, wrapId }` or `{ ok: false, reason }` |
| `createGroupKey()` | Makes a group's key |
| `shareGroupKey(adminSecretKey, member, group, { name?, previous? })` | Hands the group's key to one member, sealed |
| `readGroupKey(secretKey, wrap)` | Reads a key somebody shared with you, or `null` |
| `buildGroupInboxEvent(secretKey, groupPublicKey, { closed? })` | Announces a group to the relay, or closes it |
| `findLeaks(event)` | Lists what a public event should not carry |
| `visibilityOf(event)`, `isRestrictedKind(kind)` | Whether a kind is readable by named readers only |

The rules behind them are in [OSP-20](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0020-privacy.md), section 4.
