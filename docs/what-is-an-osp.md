# What is an OSP?

**An OSP is a document that describes one part of the Ortis Protocol.** The letters stand for Ortis Specification Proposal. Each OSP has a number that never changes, so "OSP-16" always means the rules for app keys.

If you know other open projects: an OSP is to the Ortis Protocol what an RFC is to the internet, an EIP to Ethereum or a NIP to Nostr.

## Why write rules down?

Two apps built by people who have never met must agree on details: how a post names its town, or who may delete it. An OSP settles such a detail once, in public. You can build from the text alone, without reading anybody's code.

## Do I have to read them?

Usually not. If you use the libraries, they follow the OSPs for you. Read an OSP when you:

- write in a language that has no library,
- need to know exactly what is allowed,
- want to propose a change.

In an OSP, **MUST** means required, **SHOULD** means do it unless you have a good reason not to, and **MAY** means optional.

## The list

| OSP | In one sentence | Status |
|---|---|---|
| [0 Node Manifest](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0000-node-manifest.md) | One file that describes a community's servers | Implemented |
| [1 Identity and Membership](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0001-identity-and-membership.md) | Who is a member and how that is proven | Sketch |
| [2 Governance](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0002-governance.md) | How a community votes | Sketch |
| [3 Fiscal Constitution](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0003-fiscal-constitution.md) | How a community holds and spends money | Sketch |
| [4 Node API](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0004-node-api.md) | How an app reads from and writes to a node | Implemented |
| [5 Mini-App Contract](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0005-mini-app-contract.md) | How a small app runs inside a bigger one | Sketch |
| [6 Agent Charter](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0006-agent-charter.md) | How a community's AI agent is labelled and limited | Sketch |
| [7 Node Services](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0007-node-services.md) | Which services a node runs | Sketch |
| [8 Sovereign AI](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0008-sovereign-ai.md) | Where a node sends its AI requests | Sketch |
| [9 Federation](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0009-federation.md) | How nodes share their public records | Implemented |
| [10 Cross-Node Index](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0010-cross-node-index.md) | Searching the records of several nodes | Sketch |
| [11 Operations](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0011-operations.md) | Running a node | Reserved |
| [12 Public Decision Record](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0012-public-decision-record.md) | How a proposal is followed in public | Implemented |
| [13 Vorhaben Record](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0013-vorhaben-record.md) | What happens after a vote: tasks and payments | Implemented |
| [14 Organisation Identity](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0014-organisation-identity.md) | How a club or business speaks for itself | Implemented |
| [15 Follow Graph](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0015-follow-graph.md) | Following and muting | Implemented |
| [16 Delegated App Keys](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0016-delegated-app-keys.md) | How a member lets an app write for them | Implemented |
| [17 Organisation Membership, Campaigns and Sponsors](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0017-organisation-membership-and-funds.md) | What a club shows of its members and money | Draft |
| [18 Posts and Places](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0018-posts-and-places.md) | Which community and place a post belongs to | Draft |
| [19 Claimed Business Profiles](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0019-claimed-business-profiles.md) | How a business takes over its directory entry | Draft |
| [20 Privacy](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0020-privacy.md) | What is public, what only named readers can open, and what is never published | Draft |

"Vorhaben" is German for a project the community has decided to carry out.

What the status means:

- **Implemented:** the text exists and working software follows it.
- **Draft:** the text exists and can still change. Parts of it may already be built.
- **Sketch:** working software exists, but the text is not written.
- **Reserved:** only the number is taken.

## Proposing a change

Open an issue in the [osps repository](https://github.com/Ortis-Protocol/osps) that describes the problem. You do not need to write spec text first. The specs are in the public domain (CC0): use and copy them freely.
