# Read the record over HTTP

You can read a community's public record with plain web requests, in any language. No key, no account, no library.

The base address for Röbel/Müritz is `https://index.roebel.app`. The full definition is [OSP-4](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0004-node-api.md).

| Path | Returns |
|---|---|
| `/events` | Entries that match a query |
| `/stats` | How many entries of each kind there are |
| `/manifest` | The node's description: relay address, contracts, settings |
| `/media/<sha256>` | A picture or other file |
| `/health` | Whether the index is running |

## Ask for events

```bash
# The five newest posts
curl "https://index.roebel.app/events?kinds=1&limit=5"

# Everything that contains the word "Hafen"
curl "https://index.roebel.app/events?q=Hafen"

# Calendar entries, newest published first
curl "https://index.roebel.app/events?kinds=31923&limit=20"
```

| Parameter | Finds |
|---|---|
| `kinds` | These kinds (see the table below) |
| `member` | Everything these people wrote, also through apps |
| `authors` | Only what these keys signed themselves |
| `ids` | These events |
| `e`, `p`, `a` | Events that refer to this event, person or address |
| `d` | The replaceable event with this name |
| `since`, `until` | A time range, in **seconds** since 1970 |
| `q` | Full-text search. Every word must occur, exactly as written |
| `node` | Events from this node only, when nodes share their records |
| `limit` | How many. Default 50, at most 200 |

Give several values separated by commas: `kinds=1,7`. Several values in one parameter mean "or"; several parameters mean "and".

A value the index cannot read is ignored and does not cause an error. If you get far more than you expected, look for a typo in a parameter.

## The answer

```json
{
  "node": "roebel",
  "count": 1,
  "maxLimit": 200,
  "source": "index",
  "events": [
    {
      "id": "64 hex characters",
      "pubkey": "64 hex characters: the key that signed it",
      "kind": 1,
      "created_at": 1766900000,
      "content": "The text",
      "tags": [["t", "help-wanted"]],
      "sig": "128 hex characters",
      "node_id": "roebel",
      "source": "the relay it came from"
    }
  ]
}
```

**Who wrote it?** Look for a tag `["onbehalf", "<key>"]`. If there is one, an app wrote the post for that person, and the person is the author. If there is none, the author is `pubkey`.

**What is the author's name?** Ask for their profile with `kinds=0&authors=<key>`. Its `content` is JSON with `name`, `about` and `picture`. A person without a profile has no name in the record.

**Is it a reply?** A post with an `e` tag is a reply to that event.

## Kinds in use

| Kind | What it is | Where the details are |
|---|---|---|
| 0 | Profile | `content` is JSON |
| 1 | Post or reply | `content` is the text. Pictures are often web addresses at its end |
| 5 | Deletion request | `e` and `a` tags name what is deleted |
| 7 | Reaction | `content` is `+` or an emoji |
| 11, 1111 | Forum topic, reply or comment | `content` is the text |
| 30018 | Marketplace listing | `content` is JSON |
| 30023 | Article or news | `content` is Markdown, `title` tag |
| 30402 | Offer from a business | `content` is the text, `title`, `price` and `status` tags |
| 31922, 31923 | Calendar entry: all day, or at a time | `title`, `start`, `end`, `location` tags |
| 32100 | Proposal | [OSP-12](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0012-public-decision-record.md) |
| 32101 | Restaurant menu | `content` is JSON, `title` is the restaurant |
| 32102 | Town notice | `content` is the text |
| 32108, 32110, 32111, 2101 | Tasks and payments after a decision | [OSP-13](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0013-vorhaben-record.md) |
| 32120 | Permission for an app | [OSP-16](https://github.com/Ortis-Protocol/osps/blob/main/osps/osp-0016-delegated-app-keys.md) |

`/stats` shows which kinds the node holds right now. A calendar entry's `created_at` is when it was published. The date of the calendar entry itself is in its `start` tag.

## Get more than 200

There are no page numbers. Results come newest first, so ask again from where you stopped:

1. Ask with `limit=200`.
2. Take the `created_at` of the last event.
3. Ask again with `until=<that number>`, and skip the ids you already have.
4. Stop when a page brings nothing new.

## Be a good guest

- New entries reach the index about every two minutes, and answers may be cached for 15 seconds. Asking more often than every 30 seconds brings nothing.
- For live updates, keep a connection to the relay open instead.
- To be sure that a post is genuine, [check its signature](reference/nostr.md). Then you do not have to trust the server.
- Real people wrote this. When they delete something, delete your copy too.
