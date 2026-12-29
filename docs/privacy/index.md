# Privacy

**A community's record is public. A person's life is not.** The Ortis Protocol keeps the two apart: what a town says and decides in the open can be read by anyone, and what belongs to one person stays with that person unless they publish it themselves.

This page is the overview. The pages after it explain [how it is achieved](how-it-works.md), how to [build with it](sealed-events.md), and, just as important, [what is not private](limits.md).

## The one idea to remember

A public entry cannot be called back. Once a post is on a relay, anyone may have copied it. Once something is on a blockchain, it stays there for good.

So the protocol does not rely on deleting. **It decides before anything is written where it may go.** Every kind of data has one of three classes:

| Class | Who can read it | Where it is kept | Example |
|---|---|---|---|
| **Public** | Anyone | Relay, index, blockchain | A post, an event in the calendar, the result of a vote |
| **Sealed** | Only the readers it was encrypted for | Relay, as unreadable ciphertext | A message to a club's board, a single ballot, your mute list |
| **Off the record** | The node, or only your own device | The node's own database, or the device | Your email address, which clubs you are in, what you donated |

Two rules decide the class:

1. **A person is private until they speak.** What you publish under your own name is public because you chose that. What others know about you is never published for you.
2. **An organisation is public.** A club, a shop or a town office acts in the open. The people behind it are covered by rule 1.

And one rule decides how it reaches people:

3. **Privacy costs the member nothing.** No key to write down, no setting to find, no extra tap. A protection that gets in the way is switched off or drives people to another app, and then it protects nobody. Everything on these pages is meant to happen in the background.

## What is public and what is not

| Public, readable by anyone | Sealed, readable by named readers | Off the record |
|---|---|---|
| Posts, replies, reactions | A message to one member or one organisation | Which account belongs to which posting key |
| The profile fields you filled in | A post for the members of one group | Your email address, phone number, legal name |
| Events, news, listings, menus | A single ballot in a vote | Who is a member of which club |
| Proposals and results | Whom you muted or stopped following | Who gave how much to a campaign |
| A club's profile, offers and sponsors |  | Answers to a club's join questions |
| Which organisations you follow |  | A membership credential, until you show it |
| Which apps you allowed to post for you |  | Who claimed a business entry, and how |
| That an account is a verified citizen |  | A shop entry that nobody has claimed yet |
| Payments between accounts |  | Direct messages |

Two entries in the first column surprise people, so they are said plainly on the page about [limits](limits.md): payments are public for anyone who knows your account, and everything you post carries the same key, in every app.

## What a member notices

Almost nothing, and that is the point.

| A member does | What happens without them noticing |
|---|---|
| Signs in | Two separate identities are created, and the link between them is stored only on the node |
| Votes with one tap | The ballot is encrypted on the phone before it leaves |
| Mutes someone | The list is encrypted to the member's own key and follows them to any app |
| Writes in a club's members' area | The post is sealed for the group's key and sent as fast as a public one |
| Joins a club | The club's key arrives in the background. The member sees "only members can read this" |
| Allows an app to post | The app gets a limited key of its own, never the member's |

A member is asked only when there is a real decision: making something public that was not, or giving an app permission.

## How it is achieved, in six sentences

- **Separate names.** Your account on the blockchain and the key you post with are two different things, and only your node knows they belong together.
- **You sign, apps borrow.** An app never gets your key. It gets a key of its own that can do only what you allowed, until the date you set, and that you can remove.
- **Secret ballots.** A vote is encrypted on your device. The result is proven correct with mathematics, without anyone opening a single ballot in public.
- **Sealed events.** Something meant for one person or one group is encrypted three times over, so the relay that carries it sees neither the author nor the text.
- **Proof without a list.** A club can confirm that you are a member without publishing its member list: the blockchain holds one fingerprint for the whole batch, and you hold your own proof.
- **A way back where there is one.** You can delete a post, remove an app together with everything it wrote, or ask the node to forget your key entirely.

Each of these is explained in [How privacy is achieved](how-it-works.md).

## Who can see what

| | Anyone | The node's operator | An app you allowed |
|---|---|---|---|
| Your posts and your posting key | yes | yes | yes |
| The text of a sealed event | no | no | no |
| Which account belongs to your key | no | yes | no |
| Your email address | no | yes | only if you sign in there |
| Which clubs you are in | no | yes | no |
| How you voted | no | no | no |
| Your payments, once someone knows your account | yes | yes | yes |

The full table, with attesters and other members, is on the page about [limits](limits.md).

## Where this is written down

The rules are in [OSP-20: Privacy](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0020-privacy.md). It is the one place that says which class every kind of data has, and it points to the spec that defines each one. New to specs? See [What is an OSP?](../what-is-an-osp.md)

## How finished is this?

| Part | State |
|---|---|
| Separate names, app keys, secret ballots, encrypted mute lists, private member lists, deleting and vanishing | Running in Röbel |
| Sealed events and group keys | In the library from version 0.3.0, with tests. No app uses them yet |
| The Röbel relay accepting sealed events from one-time keys | Written and tested, not switched on yet |
| Posting as "a citizen" without saying which one | Not built. [Why, and what it needs](limits.md#speaking-without-a-name) |

## Next

- [How privacy is achieved](how-it-works.md)
- [Send something only some people can read](sealed-events.md)
- [What is not private](limits.md)
