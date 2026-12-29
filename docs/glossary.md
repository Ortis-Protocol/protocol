# Glossary

Short definitions. Each one is meant to make sense on its own.

| Term | Meaning |
|---|---|
| **AGS** | The eight-digit official number of a German municipality. Röbel/Müritz is `13071124`. Posts use it to say which place they are about |
| **App key** | A key an app makes for itself. A member can allow it to write certain things in their name until a certain date. See [OSP-16](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0016-delegated-app-keys.md) |
| **Attester** | A person the community trusts to confirm that somebody belongs |
| **Citizen** | A member whose belonging has been confirmed. Holds a membership token that cannot be sold or passed on |
| **Client** | Any app that reads or writes a community's record |
| **Community** | The people who share one node, for example a town |
| **Event** | One signed entry in the record. A post is an event, and so is a reaction. **Not** the same as a calendar event, which is one kind of event |
| **Gnosis** | The public blockchain that holds membership, votes and payments |
| **Gift wrap** | The outer layer of a sealed event, and the only part that is published. It names the reader and hides the author, the text and the time. Its kind is `1059` |
| **Grant** | The signed permission a member gives to an app key: what it may write, and until when |
| **Group key** | A key that all members of a group hold. What is sealed for it can be opened by each of them and by nobody else |
| **Index** | The searchable copy of the record, read with ordinary web requests. For Röbel: `https://index.roebel.app` |
| **Kind** | A number that says what an event is. `1` is a post, `7` a reaction, `31923` a calendar event |
| **Manifest** | The file that describes a node: its addresses, its contracts, its settings. Read it at `/manifest` on the index |
| **Member** | A person or organisation the node accepts. Every citizen is a member, but not every member is a citizen |
| **Mini-app** | A small web app that runs inside another app |
| **Node** | The servers of one community |
| **Nostr** | The open standard the record is written in. Its documents are called NIPs |
| **npub** | A public key written so that people can recognise it. It starts with `npub1`. The protocol's interfaces use the hex form |
| **nsec** | A **secret** key in written form. Never ask for one, and never paste one into an app |
| **Off the record** | Kept by the node or on the member's device and never published: an email address, a club's member list, the link between an account and a posting key |
| **OSP** | A document that describes one part of the protocol. See [What is an OSP?](what-is-an-osp.md) |
| **Public key** | The name a key is known by: 64 characters from `0-9a-f`. Safe to share |
| **Record** | Everything public in a community |
| **Relay** | The server that receives and hands out events. For Röbel: `wss://relay.roebel.app` |
| **Sealed event** | An entry on the relay that only the readers it was encrypted for can open. See [Privacy](privacy/index.md) and [OSP-20](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0020-privacy.md) |
| **Secret key** | What a signature is made with. Whoever has it can write as its owner |
| **Tag** | Extra data on an event, as a list such as `["t", "help-wanted"]` |
