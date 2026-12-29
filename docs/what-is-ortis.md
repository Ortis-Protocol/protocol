# What is the Ortis Protocol?

**The Ortis Protocol is a set of open rules for the online space of a local community.** If two apps follow the same rules, they show the same community: the same members, the same posts, the same events.

Email works like this. Nobody owns email. There are rules for how a message is sent, and any mail app that follows them can talk to any other. The Ortis Protocol does this for the public life of a town.

## Why it exists

Most towns organise themselves in apps that belong to a company. The company decides who sees what, and if it closes, everything is gone. With the Ortis Protocol:

- **the community runs its own server,** and can move it,
- **each member signs what they say,** so nobody can change it unnoticed, not even the server's operator,
- **anyone can build another app** for the same community, and members do not start from zero.

## Four things that are easy to mix up

| Name | What it is | Compare with |
|---|---|---|
| **Ortis Protocol** | The rules, and free libraries that follow them | The rules of email |
| **Ortis app** | One app that uses the protocol | One mail app among many |
| **Community** | The people, for example the town of Röbel/Müritz | The people at an organisation |
| **Node** | The servers one community runs | That organisation's mail server |

The **Röbel app** is another app: the one for the first community. [Ortis Lite](https://github.com/Ortis-Protocol/Roebel-App/tree/main/apps/lite) is a third, small and read-mostly, made to show how little a client needs.

## The parts

**Members and keys.** A member has a key, a long secret number kept on their device. The app uses it to sign everything they publish. Anyone can check a signature, and only the holder of the key can make one.

**Verified membership.** A member can become a verified citizen. People the community trusts with this, called attesters, confirm that the person belongs. The proof is recorded on a blockchain (Gnosis), where no single company can alter it.

**The record.** Everything public: posts, reactions, events, news, listings, decisions. Each entry is a signed message called an **event**. The format is [Nostr](https://github.com/nostr-protocol/nips), an existing open standard.

**The relay and the index.** The node has two doors to the record. The **relay** receives new events and hands them out. The **index** is a searchable copy that answers ordinary web requests. Apps usually read from the index and write to the relay.

**Votes.** A community can vote. Single ballots stay secret, and the result is published.

**Privacy.** The record is public, and a person's life is not. Each kind of data has a fixed place: public, sealed for named readers, or kept off the record. [Privacy](privacy/index.md) explains which is which and how it is ensured.

## What happens when somebody posts

1. Anna writes "Lost my keys at the harbour" in an app.
2. The app signs the text with Anna's key, or with a key of its own that Anna has allowed.
3. The app sends it to the community's relay. The relay checks that the signature is right and that Anna is a member.
4. Within about two minutes the index has it too.
5. Every app that reads this community can show the post, with Anna as the author.

If Anna deletes the post, the relay and the index delete it as well. Copies that others have already made are beyond anyone's control.

## What is public and what is not

| Public, readable by anyone | Not in the public record |
|---|---|
| Posts, replies, reactions | Direct messages between members |
| Public profiles | Who voted for what |
| Events, news, listings, menus | Email addresses and phone numbers from accounts |
| Proposals and results | Which wallet address belongs to which posting key |
| Which apps a member has allowed to post | Who is a member of which club |

Between the two there is a third kind: **sealed** entries, which are on the relay and can be opened only by the readers they were encrypted for. A message to a club's board is one, a single ballot is another.

Not everything is as private as people expect. Payments are public for anyone who knows a member's account, and everything a member posts carries the same key. [What is not private](privacy/limits.md) lists all of it.

## Common questions

**Do I need a blockchain or a wallet to build an app?** No. Reading needs nothing at all, and posting needs a key that your app makes itself. The blockchain is used for membership, votes and payments.

**Do I need permission or an API key?** No. Members decide what your app may write in their name.

**Does it cost anything?** Reading and posting are free. The code is open source, and each repository names its licence.

**Can my town use it?** The software is open. There is no step-by-step guide for running a node yet, and so far one town does.

**Why do I see the name "Netizen" in the code?** That was the protocol's name until December 2026. Some identifiers keep it because they are stored or signed, and changing them would break existing data.

## Next

- [What is an OSP?](what-is-an-osp.md)
- [Privacy](privacy/index.md)
- [Build an app](build-an-app.md)
