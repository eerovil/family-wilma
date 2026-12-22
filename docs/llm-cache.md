# The analysis cache

Every Wilma message gets read once by Claude Sonnet. The result is kept so that opening the page
again, or syncing the calendar again, costs nothing.

The calendar tidy-up keeps its own decisions per calendar entry (`calendar_entries`) and hand-made
ticks and unticks (`kept_calendar_sources`, `dropped_calendar_sources`) in the same SQLite file. They
are not part of this cache: changing the tidy-up's prompt never reads a message again.

## The key

```
wilma_account_id + message_id + sha256(relevant_content) + analyzer_version
```

Four parts, each earning its place:

**`wilma_account_id`** — message IDs are only unique within one Wilma instance. In
`@wilm-ai/wilma-client` a message carries `wilmaId`, a number scoped to the instance it came
from, so two accounts will collide without this.

**`message_id`** — the message's own `wilmaId`.

**`sha256(relevant_content)`** — a hash of the parts of the message that actually change the
answer, so that an edited message or a new reply in a thread produces a new key and gets read
again. What exactly goes into the hash is [an open question](open-questions.md): subject and
body clearly, thread replies probably, but `fetchedAt` must not, or nothing would ever hit the
cache.

**`analyzer_version`** — bumped by hand when the prompt or the output schema changes. Without
it, improving the prompt keeps serving old answers for messages already read. That can be the
right choice: a bump pays for the whole 30 days again, and unticked calendar items are remembered
by their position in the old answer. The move to `claude-sonnet-5-6`, and the instructions that leave out
optional events, left it unchanged for that reason: they apply to new messages only.

Note what is *not* in the key: the child. A child-level key breaks the moment two students map
to the same child, and the analysis does not depend on who the message is about. See
[the domain notes](domain.md).

## What Sonnet returns

Roughly:

```json
{
  "calendarItems": [],
  "hasOtherContent": true,
  "summary": "Retki on perjantaina, lupa palautettava torstaina.",
  "todos": [{ "title": "Palauta retkilupa", "deadline": "2027-01-14" }]
}
```

- **`calendarItems`** — the dated things in the message. This is what **Analysoi kaikki ja synkkaa kalenteri**
  turns into Google Calendar events. The per-item shape (title, date, time, location, which
  child) is [not settled yet](open-questions.md).
- **`hasOtherContent`** — true when the message says something beyond the dates. This drives the
  highlight in **Näytä kaikki viestit**: a message that is *only* an event announcement has
  already been fully absorbed by the calendar sync and does not need reading; a message that
  also asks for a permission slip does.
- **`summary`** and **`todos`** — one line and the things to do for the front page. Messages read
  before these existed have neither, and are not read again for them.

Things to do are also copied to their own `todos` table with their done tick, because a deadline
can be later than the 30 days a message is kept. That table is not a cache: deleting it loses ticks.

The analyzer should ask for this shape with structured outputs (`output_config.format` with a
JSON schema, or the SDK's `messages.parse()`), not by describing the JSON in the prompt. The
exact schema is an open question, but the mechanism is not.

## Lifetime

Entries can be deleted at any time — the only cost is re-analysing that message. Which means
there is no backup story here, and no migration story either: if the schema changes awkwardly,
dropping the table is a valid answer.
