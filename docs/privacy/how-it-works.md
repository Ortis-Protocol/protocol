# How privacy is achieved

The [overview](index.md) says what is private. This page says how, one mechanism at a time, and names the spec behind each. None of them depends on trusting a company's promise: each is either mathematics, or a rule that anyone can check a node against.

One rule stands above all of them: **privacy must cost the member nothing.** A person who has to manage keys or work through settings to be protected will not be protected, and may not use the app at all. So each mechanism below runs in the background. The member sees a normal app.

## 1. Deciding before writing

A relay gives every entry to anyone who asks, and nobody can collect the copies again. Deleting therefore cannot be the protection.

The protection is that each kind of data has a class before it exists: **public**, **sealed** or **off the record**. A spec that adds a new kind of data has to name its class, and anything without one is off the record.

Software enforces part of this:

- A node's index is configured with a list of kinds it may store. A configuration that lists a sealed kind is refused as invalid. The same holds for the list of kinds a node shares with another node.
- Before an app publishes, the library can check the event for things that must never be public: a secret key, the statement that links a key to an account, an account identifier. See [`findLeaks`](sealed-events.md#check-before-you-publish).

Spec: [OSP-20](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0020-privacy.md), sections 1 to 3.

## 2. Separate names

A member has two identities that do different jobs:

| | The account | The posting key |
|---|---|---|
| Where it acts | On the blockchain | On the relay |
| What it does | Holds the membership token, votes, pays | Signs posts, reactions, profiles |
| What the public sees | An address such as `0x52…9EE7` | A key such as `79be…1798` |

The posting key is made from a signature of the account, so the member gets the same key on every device. From outside, nobody can tell which key came from which account.

The node has to know the link, because it checks on every post that the author is a member. It stores that link in its own database and never publishes it. The rules that keep it there:

- the statement that links the two goes to the node directly and never to a relay,
- lists that name people use an internal reference inside encrypted content, not a key,
- a node may not publish two facts that together give the link away, for example a post's id next to the account that wrote it,
- an app never shows an account address as a person's name.

The effect: your posts do not lead to your payments, and your payments do not lead to your posts.

Spec: [OSP-4](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0004-node-api.md), section 3, and OSP-20, section 3.

## 3. You sign, apps borrow

In many systems an app that posts for you gets your password or a token that can do everything. Here it gets neither.

An app makes a key of its own. You sign a **grant** that says which kinds of entry that key may write and until when. The relay and the index check the grant on every entry.

- The app never sees your key.
- It cannot change your profile, delete your own posts, vote, pay or give permissions to others.
- You can **stop** it: nothing new is accepted, the old posts stay.
- You can **remove** it: the node deletes everything that key ever wrote.

A stolen app key is therefore a limited problem with a known fix, not a lost identity.

Spec: [OSP-16](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0016-delegated-app-keys.md). Guide: [Build an app](../build-an-app.md).

## 4. Secret ballots

A community votes on the blockchain, where everything is public. Three things together keep a ballot secret anyway:

1. **The ballot is encrypted on the member's device,** to a key that belongs to the vote's coordinator. What reaches the blockchain is ciphertext.
2. **The count is proven, not shown.** The coordinator publishes the result together with a zero-knowledge proof: a mathematical proof that the result is the correct sum of the encrypted ballots. Anyone can check it. Nobody has to see a ballot.
3. **The coordinator's key is not in one place.** In Röbel it is split into five parts, held by five people the community trusts. Any three can put it together for a count. The assembled key exists only in memory for the few minutes a count takes, and is erased afterwards.

What remains visible: that an account took part. What three of the five could do if they agreed to break the rule: read how accounts voted. That is stated plainly under [limits](limits.md).

The technique is called MACI. Spec: OSP-2, whose text is not written yet.

## 5. Lists only you can read

Whom you follow among organisations is public: it is a recommendation. Whom you muted or stopped following is nobody's business.

Those lists are stored on the relay like everything else, so they follow you to any app. Their content is encrypted with your own key, to yourself. Other people and other apps see that a list exists and nothing in it.

Spec: [OSP-15](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0015-follow-graph.md).

## 6. Sealed events

Sometimes a member wants to send something to one person, or to one club, through the same public relay. A sealed event does that with three layers:

| Layer | What it is | Who can see it |
|---|---|---|
| The message | The real entry, with its author and time, **unsigned** | Only the reader |
| The seal | The message, encrypted for the reader and signed by the author | Only the reader |
| The gift wrap | The seal, encrypted again and signed by a key that is used once and thrown away | Everyone, as ciphertext |

Only the gift wrap is published. It carries the reader's key and nothing else: no author, no kind, no subject. Even its date is set to a random time within the last two days, so the moment of writing stays hidden.

Why three layers and not one?

- The **seal** proves to the reader who wrote the message. Without it, anybody could put any name on it.
- The **gift wrap** hides the author from everyone else. A message signed with the author's own key would tell the world who writes to whom.
- The message is **unsigned** on purpose. A reader who passes it on cannot prove to a third person that the author really wrote it.

The relay cannot check who sent a gift wrap, because the sender's key is new every time. It checks the reader instead: a sealed event is accepted when it names exactly one member, and there is a limit on how many each member can receive.

The format is an existing open standard (NIP-59 with NIP-44 encryption), so other Nostr software can read and write it.

Spec: OSP-20, section 4. Guide: [Send something only some people can read](sealed-events.md).

## 7. Groups

A group is a key that several people hold. Whatever is sealed for the group's key can be opened by all of them, and by nobody else.

- The club makes a group key and hands it to each member in a sealed event of their own.
- A member posts by sealing for the group's key. The other members see who wrote it. Outsiders do not.
- When someone leaves, the club makes a new key and hands it to those who stay. The person who left can still read the old posts and none of the new ones.

The member list of the group never appears on the relay. Outsiders learn that a group exists and how often something is posted there, and not who is in it or how many they are.

None of this is visible to a member. Opening a members' area is one action for the club, joining is one for the member, and the app makes, hands out and replaces the keys itself.

Spec: OSP-20, section 4.4.

## 8. Proof without a list

A club may want to give its members something they can show: "this person is a member of the rowing club". Putting the member list on a blockchain would make it public for ever.

Instead the blockchain holds one number for a whole batch of members: a fingerprint (a Merkle root) and how many entries it covers. Each member holds a short proof that their own entry is part of that fingerprint.

- A member who wants to show it hands over the proof. The verifier checks it against the blockchain, without asking the club or the node.
- A member who shows it to nobody has revealed nothing. No name or address was ever written.
- The member has to ask for the credential first. A club cannot issue one on its own.

A member can also choose to make their credential public. That choice is theirs alone, and it cannot be undone: the blockchain remembers.

Spec: [OSP-17](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0017-organisation-membership-and-funds.md), sections 1 and 8.

## 9. Nothing is published for you

A node can fill its directory with shops from an open map. Nobody at those shops asked for that. So such an entry stays in the node's own database and is never sent to a relay, where it could not be called back.

It becomes a public profile only when the business takes it over, and then field by field: the owner confirms each one before it is published, because a sole trader's phone number is often their private one. Who made the claim and how it was proven is never published.

The same rule runs through the protocol: counts may be public (a club has 84 members, a campaign has 31 supporters), names are not.

Spec: [OSP-19](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0019-claimed-business-profiles.md) and OSP-17, section 1.

## 10. A way back where there is one

| You | The node |
|---|---|
| Delete a post | Removes it from the relay and the index, and refuses it if someone offers it again |
| Remove an app | Deletes everything that app's key wrote for you |
| Ask to vanish | Deletes everything your key published up to that moment |
| Close your account | Deletes what it holds about you, including the link between your account and your key |

That last row matters more than it looks. Once the node has forgotten the link, what remains on the blockchain is an address that leads to nobody.

The honest limit: the node can only clean its own servers. Copies that other people or other servers made are out of reach, and the blockchain forgets nothing. This is why the classes in section 1 come first and deletion comes last.

Spec: OSP-20, section 5.

## 11. A node with duties

A node is run by people, and it sees things: the link between account and key, an email address if you gave one, the network address of every request. The protocol does not pretend otherwise. It sets rules for the node instead:

- nothing off the record is sold or handed to another node,
- a member can keep their posts out of the data a node sells in bulk,
- no advertising and no cross-site tracking,
- any statistics or crash-report service is named, with what it receives,
- network addresses are not kept longer than a week and not joined with accounts, except to stop abuse,
- on request, a member gets a copy of what the node holds, and it is deleted.

And one structural protection: **a community can leave its operator.** The record is signed by the members, not by the server, so a community that no longer trusts whoever runs its node can move to another one and take its record along.

Spec: OSP-20, section 7.

## Next

- [Send something only some people can read](sealed-events.md)
- [What is not private](limits.md)
