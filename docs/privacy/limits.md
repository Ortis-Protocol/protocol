# What is not private

A privacy page that lists only strengths is an advertisement. This page lists what the Ortis Protocol does **not** protect, so that members, builders and communities can decide with open eyes.

## The short list

1. **Everything you post carries one key.** In every app and every community.
2. **Payments are public** for anyone who knows your account.
3. **Your node's operator knows which account is yours.**
4. **Attesters know the people they confirmed.**
5. **Three of five key holders together could read ballots.**
6. **A deleted post may live on elsewhere.**
7. **Whoever can read something can pass it on.**
8. **Owning a club is visible on the blockchain.** Being a member is not.

Each is explained below.

## Who can see what

| | Anyone | Another member | An app you allowed | The node's operator | An attester |
|---|---|---|---|---|---|
| A post and its author's key | yes | yes | yes | yes | yes |
| The text of a sealed event | no | only its readers | no | no | no |
| That a key received sealed events, and when | yes | yes | yes | yes | yes |
| Whom you muted | no | no | no | no | no |
| Which account belongs to which key | no | no | no | yes | no |
| Your email address | no | no | only through sign-in | yes | no |
| Who is a member of a club | no | no | no | yes, and the club's owners and admins | no |
| Who gave to a campaign | no | no | no | yes, and the club's owners and admins | no |
| That an account is a verified citizen | yes | yes | yes | yes | yes |
| Who the person behind an account is | no | no | no | the email address, if you gave one | those who confirmed you |
| How an account voted | no | no | no | no | only three of five together |
| A payment between two accounts | yes | yes | yes | yes | yes |

## 1. One key for everything you post

Your posting key is the same in every app and on every node. That is what makes it your name: people can follow you, and a second app shows your posts without asking you to start over.

It also means anyone can put everything you ever posted side by side: the lost-keys note, the comment on a proposal, the reaction to a neighbour's post. There is no second, unlinked name.

**What helps:** write as if the whole town reads it, because it can. For something meant for few people, use a [sealed event](sealed-events.md).

## 2. Payments are public

Payments run on a public blockchain. Anyone can see that one account paid another, how much, and when. What they cannot see is who the accounts belong to, because that link is kept off the record.

The protection is therefore only as strong as that link is secret. The person you pay learns your account, and with it they can read every other payment the account ever made or received.

**What helps:** know this before the first payment. An app has to tell you. There is no private payment in the protocol today.

## 3. The operator knows the link

To check that only members write, the node has to know which posting key belongs to which account. Whoever operates the node can therefore connect your posts with your on-chain history, and with your email address if you signed up with one.

The protocol binds the operator with rules, and it cannot bind them with mathematics here. Removing this trust needs a way to prove "I am a member" without saying which one. See [Speaking without a name](#speaking-without-a-name).

**What helps:** a community should know who runs its node, and can replace them: the record is signed by the members and moves with them. Closing your account makes the node delete the link.

## 4. Attesters know whom they confirmed

A verified citizen is confirmed by attesters, people the community trusts for this. They meet you or know you. So "nobody knows who is behind this account" is not true for them, and it is not meant to be: a community of verified people needs someone who verified them.

What is recorded on the blockchain is that certain attester accounts confirmed a certain account. Not your name, not a document number, nothing about you.

## 5. Three of five could read ballots

Ballots are encrypted to a key that is split among five people. Three must act together for a count. If three of them agreed to misuse it, they could see how each account voted.

No vote can do without someone able to count it. The split makes misuse need a conspiracy and not just one bad actor or one stolen server. A community should choose those five people as carefully as it chooses its treasurer.

## 6. Deleted is not gone everywhere

When you delete a post, your node removes it from its relay and its index, and refuses it if someone offers it again. A node that mirrors your community's record does the same when the request reaches it.

Nobody can reach the copy another server made earlier, the screenshot on a neighbour's phone, or anything on the blockchain. A credential you once made public stays visible in the chain's history even after you give it up.

## 7. A reader can pass it on

Encryption protects a sealed event on its way and on the relay. It does not protect it from the person it was written for. A message to a club's board is as discreet as the board.

One thing is on your side: the message inside a sealed event is not signed. Someone who forwards it cannot prove that you wrote it.

Also visible to everyone: **that** a key received sealed events, how many, and roughly how large. For a group this shows how active it is, and not who takes part.

There is no forward secrecy. If a reader's secret key is stolen years later, old sealed events for that key can be opened by whoever kept the ciphertext.

## 8. Owners are visible, members are not

An organisation is owned through a shared account on the blockchain. Which accounts own it, or hold a role in it, is public. Combined with point 2, someone who knows your account can see that you are an owner.

Ordinary membership is different: it is kept on the node only, and never published.

**What helps:** if you must not be linked to an organisation in public, be a member and not an owner or role holder.

## Other things the network sees

- **Your network address.** The server you connect to sees where the request comes from, like every website. Reading needs no account, so you can read through Tor or a VPN and the node learns nothing about you.
- **Which apps you use.** The grants you sign for apps are public.
- **Which organisations you follow.** That list is public. Whom you muted is not.
- **Statistics and crash reports.** An app may send usage data to a service its maker chose. The protocol requires the node to name such services. It cannot stop an app you chose to install from doing so.

## Speaking without a name

Some things are only said if nobody knows who said them: a warning, criticism of someone powerful in a small town, an embarrassing question. And they are only worth reading if the reader knows a real member wrote them.

The protocol cannot do this today. The relay accepts posts only from keys on its member list, and each of those keys is somebody's lasting name.

It can be built. A member would prove with a zero-knowledge proof that they hold a membership token, without showing which one. The vote already uses this technique. The post would then appear as written by "a citizen of this community".

It is not built yet because the hard questions are not technical. Who may open such a channel? Can the community remove a post, and by what rule? What happens when someone uses it to harm a neighbour who can never answer back? In a town of a few thousand people that is a decision for the community, and the software should follow it, not come first.

## If you need more protection

The protocol is made for the open life of a town. It is not made for people who are in danger if they are identified. If that is you:

- do not link an account to your real name or your main email address,
- read without an account, through Tor,
- use a messenger built for confidential talk for anything sensitive,
- remember that in a small community, what you say identifies you faster than any key.

## Where this is written down

[OSP-20: Privacy](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0020-privacy.md), sections 4.5, 6, 7, 9 and 10, and its list of limitations.
