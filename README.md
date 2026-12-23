# Family Wilma

Family Wilma is a small self-hosted app for one household. It combines messages from several Wilma accounts into one view, uses Claude Sonnet to pull out calendar-worthy information, highlights messages that contain important non-calendar content, and syncs dated items to Google Calendar.

The front page answers "what do we need to do for school now" without opening a message:

- **Tehtävää** — things to do from the messages, nearest deadline first. One tick is enough for
  the household; ticked things stay under **Tehdyt**, and a thing leaves the day after its deadline.
- **Tulevat kokeet**, and each child's next school morning
- each child's two latest homework days, and the last 7 days' messages as one line each

It says so when messages, homework or the calendar have not been updated or read. **Kotitehtävät**
and **Viestit** open the full views.

**Kotitehtävät** reads each discovered child's Wilma overview and presents one combined
chronological list, newest first, under one weekday-and-date heading per day
(`ke 16.9.2026`). Only the date groups; children and subjects stay interleaved.

Many teachers write the homework into the lesson diary (Tuntipäiväkirja) instead of Wilma's
separate homework field, so the view also reads each child's per-subject group pages and shows
the last 14 days of diary entries, marked with a **Tuntipäiväkirja** pill. A homework row whose
text is already inside the same child's diary row for that day and subject is shown only once. The diary text is
shown exactly as the teacher wrote it — topic and homework together — because splitting the two
apart reliably is not possible. Subjects whose teacher keeps no diary simply do not appear. If
the diary cannot be read, the rest of the homework is still shown and the failure is reported
through the normal error channel.

The card at the top
also reads Einari's latest dated homework block from the configured public Peda.net class page.
If that page contains alternatives for different groups, they are shown verbatim rather than
guessed. A Peda.net failure affects only that card; Wilma homework remains available. A dated
heading whose weekday contradicts its date (`to 1.9.` written for Thursday 1.10.) is moved to the
neighbouring month that fits; if none fits, only that day is left out and reported.

The latest successful Wilma and Peda.net homework responses are stored in the private SQLite
database. Opening the view renders that snapshot immediately and starts one coalesced background
refresh only when a source is at least 15 minutes old. **Päivitä nyt** bypasses that freshness
window. The page updates when the refresh finishes; a failed refresh keeps the last successful
snapshot visible with its saved timestamp. Changing the configured Wilma household
or Peda.net source invalidates the corresponding snapshot. While this or a message refresh runs, only its status updates in
place. If you have scrolled down, opened a message or chosen a filter when it finishes, the page
does not move; a **Uudet tiedot valmiina** bar appears instead and reloads when tapped.

Messages and homework are also refreshed automatically every `BACKGROUND_REFRESH_HOURS` (3 by
default; `0` turns this off), and once at startup when the saved data is older than that. The
jobs run one after another, so Wilma never sees two logins at once. Each automatic refresh then
starts the same analyse-and-sync job as the button: new messages are read with AI, which costs
money, and the calendar is synced. `0` turns that off too. If Wilma asks for a login
code, that refresh is skipped, the old data stays, and the code prompt appears the next time the
page is opened.

The homework refresh also saves each child's coming school mornings: for today and the next seven
days, the first lesson's start time and whether Wilma marks the child absent for it. Only accounts
with lessons enabled are read. Home Assistant reads these from
`GET /api/home-assistant/school-days` with `Authorization: Bearer <HOME_ASSISTANT_TOKEN>` to time
a wake-up light. The reply holds nothing else:

```json
{ "fetchedAt": "2026-10-05T03:00:00.000Z",
  "children": { "Einari": [{ "date": "2026-10-05", "firstLessonStart": "08:30", "absent": false }] } }
```

The kitchen voice assistant reads the saved homework with the same token from
`GET /api/kitchen/homework` (eerovil/eeron-omat-taskit#218): homework, lesson-diary entries
(`source: "diary"`), exams and Peda.net class-page homework from the last 14 days onward, oldest
first, with only the child, date, subject and text:

```json
{ "fetchedAt": "2026-10-05T03:00:00.000Z",
  "homework": [{ "child": "Einari", "date": "2026-10-02", "subject": "Matematiikka", "text": "s. 40", "source": "homework" }],
  "exams": [{ "child": "Einari", "date": "2026-10-09", "subject": "Biologia", "text": "Kasvit" }],
  "classPageFetchedAt": "2026-10-05T03:01:00.000Z",
  "classPage": [{ "date": "2026-10-05", "heading": "ma 5.10.", "text": "Lue kirjaa" }] }
```

The kitchen assistant and Home Assistant's daily phone notice read the message summaries and the
open things to do with the same token from `GET /api/kitchen/messages` (issue #7): every saved
message, newest first, and the same open list as the front page. `summary` is null when the AI has
not written one. `todosRead` is false while the message's things to do are not known.
`createdAt` tells when a thing to do was first saved, so a reader can pick the new ones. It is null
for those saved before that time was kept, and they are never new:

```json
{ "fetchedAt": "2026-10-05T03:00:00.000Z",
  "messages": [{ "date": "2026-10-04", "children": ["Aino"], "subject": "Retki", "summary": "Retki on perjantaina.", "todosRead": true }],
  "todos": [{ "children": ["Aino"], "title": "Palauta lupa", "deadline": "2026-10-08", "createdAt": "2026-10-04T15:00:00.000Z" }] }
```

The addresses do not exist while `HOME_ASSISTANT_TOKEN` is empty. An absence counts when its mark
falls in or before the first lesson's hour; Wilma only shows absences that have been reported to it.

Family Wilma is installable as a PWA. Its service worker uses the network first and stores
successful application pages on that browser for offline access. OAuth routes and all writes are
never cached. Because cached pages can contain family data, install it only on a trusted device
and remove the site's stored data when that device changes hands.

The latest successful 30-day message snapshot is stored in the private SQLite database and shown
immediately after restarts. Opening the message list refreshes it in the background only when it
is at least 15 minutes old; **Päivitä viestit** bypasses that window. Message loading never starts
AI analysis, and repeated requests reuse the running fetch. A message already in the snapshot is
not opened again, because Wilma messages do not change after sending; notices are always opened,
because they can be edited. Messages older than 30 days are not downloaded by this view. Messages with exactly the same sender, subject, and body on the same
Helsinki calendar date are shown once with every affected child. That logical message is also
analyzed only once, and its shared calendar entries carry all affected child names. There is no
multi-household tenancy, Redis, or external worker.

## Requirements

- Node.js 22.5+ or Docker
- one or more Wilma logins
- an Anthropic API key
- a Google Cloud OAuth web application with Calendar API enabled

## Configuration

Copy `.env.example` to `.env`.

### Wilma accounts and children

`WILMA_ACCOUNTS_JSON` is a JSON array. Family Wilma discovers every student/profile
available to each account and uses the name reported by Wilma as the child name:

```text
wilma account -> Wilma student/profile -> household child
```

Example:

```json
[
  {
    "id": "koulu-a",
    "baseUrl": "https://esimerkki.inschool.fi",
    "username": "huoltaja",
    "password": "..."
  },
  {
    "id": "paivakoti",
    "baseUrl": "https://toinen.inschool.fi",
    "username": "huoltaja2",
    "password": "..."
  }
]
```

The same child can therefore appear in more than one Wilma environment. No student
numbers need to be configured manually. The **Asetukset** page shows the profiles
discovered for each account.

An optional `profiles` array can override a displayed child name. It does not limit which
profiles are fetched; all profiles discovered from Wilma are included:

```json
"profiles": [{ "studentNumber": "12345", "child": "Preferred name" }]
```

Family Wilma uses `@wilm-ai/wilma-client` directly. It only performs the client's read operations for messages/exams; it does not call a mark-read endpoint. Message details have to be fetched for analysis, so if a particular Wilma deployment itself treats opening a message detail as “read”, that server-side behaviour is outside Family Wilma's control and should be verified before relying on unread state.

If Wilma asks for MFA, the request pauses with an MFA form. The submitted one-time code is held only in process memory and consumed by the next login attempt; MFA codes and Wilma cookies are not written to disk.

### Anthropic

Set `ANTHROPIC_API_KEY`. The Sonnet model is intentionally a code constant in `src/analysis.ts`, not an environment override.

Analysis starts after every automatic refresh, or at once with **Analysoi kaikki ja synkkaa kalenteri** on the message view.
Family Wilma submits every currently displayed, uncached logical 30-day message through Anthropic's Message Batches API, whose
requests are priced at 50% of the normal API rates. A batch runs asynchronously and can take up
to 24 hours; its persisted status is refreshed when the message page is opened. Calendar sync
starts only after those message analyses have ended. If reading fails, the sync still runs with
what is already read, the page says so, and the next refresh sends the unread messages again. A
message whose paid answer was unusable three times is left for the button. If the connection broke
while a batch was being sent, it may have been paid for: its messages are never sent again
automatically, and the page says so. Opening or refreshing the page never submits analysis requests. The batch never reads Wilma, so homework and message
refreshes keep working while it runs; only the short calendar step afterwards holds them. That step
uses the saved message snapshot and reads only exams and timetables from Wilma.

When nothing needs analysing the same button reads **Synkkaa kalenteri** and stays usable: it
runs the calendar sync alone, so an unchecked calendar item or exam reaches Google without
waiting for the next automatic refresh. It submits no analysis requests and therefore costs nothing.

Each logical result is cached in SQLite by the exact sender, subject, body, Helsinki date, and
analyzer version. Existing per-child cache entries are reused and promoted when matching messages
are first merged, so this change does not trigger a second analysis charge. An unchanged or
already-pending logical message is not submitted again. Batch bookkeeping stores these identities
and provider request ids, but not Wilma message bodies.

For agent-operated local development, set `ANALYSIS_MODE=manual` and leave
`ANTHROPIC_API_KEY` empty. The same all-message button then writes a private request under
`DATA_DIR/manual-analysis` instead of contacting Anthropic. Request files are mode 0600 and
contain the displayed 30-day messages that still need analysis. An operator or coding agent can process them with:

```sh
npm run manual-analysis -- pending
npm run manual-analysis -- export manual-<id> /private/path/request.json
npm run manual-analysis -- import manual-<id> /path/to/results.json
```

The import file uses `{ "version": 1, "batchId": "manual-<id>", "results": [...] }`; every
result has the request's `customId` and an `analysis` object in the documented format below.
Imports must be complete and valid. After a successful import, the request containing the
message text is deleted and only the normal SQLite analysis cache remains.

The cached structured result is split into:

```json
{
  "calendarItems": [],
  "hasOtherContent": true,
  "summary": "Retki on perjantaina, lupa palautettava torstaina.",
  "todos": [{ "title": "Palauta retkilupa", "deadline": "2027-01-14" }]
}
```

`calendarItems` feeds calendar sync. `hasOtherContent` drives highlighting. `summary` and `todos`
feed the front page; messages read before they existed have neither and show their title. The prompt and parser are deliberately conservative: uncertainty means highlight, not hide.

### Google Calendar

Create an OAuth 2.0 **Web application** in Google Cloud, enable Google Calendar API, and configure this redirect URI:

```text
${APP_BASE_URL}/oauth/google/callback
```

Set:

```text
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
GOOGLE_ALLOWED_EMAIL=you@example.com
GOOGLE_ALLOWED_LOGIN_EMAILS=you@example.com,partner@example.com
APP_BASE_URL=https://family-wilma.example.com
```

Optional server-side error reporting uses `SENTRY_DSN`, with
`SENTRY_ENVIRONMENT=production` and an optional `SENTRY_RELEASE`. Family Wilma sends only
fixed error categories, stack frames, safe status/code metadata, and fixed operation tags: request data, cookies, user identity,
breadcrumbs, local variables, and performance traces are disabled.

Normal Google sign-in requests identity only. `GOOGLE_ALLOWED_EMAIL` is the Calendar owner;
`GOOGLE_ALLOWED_LOGIN_EMAILS` is the comma-separated household allowlist and must include that
owner. The owner separately grants permission to create/manage Family Wilma calendars and their
sharing rules. Calendar credentials remain bound to the owner even when another household member
signs in or starts a sync. Additional allowed members receive read-only access to every managed
calendar. Sessions are revocable, stored as hashed opaque tokens in SQLite, and remain valid for
one year after their most recent use. Sign out from **Asetukset**.

After enabling household sharing, reconnect Google Calendar once so Google can grant both the
managed-calendar and calendar-sharing permissions.

Publish the Google OAuth app (Google Cloud console → **Google Auth Platform → Audience → Publish
app**). While it is in **Testing**, Google lets the Calendar permission lapse after seven days. When
Google reports the permission expired (`invalid_grant`), Family Wilma forgets the stored credentials
and the page asks the owner to **Yhdistä Google Calendar** again. The owner can also sign in to
Google Calendar again at any time with **Kirjaudu Google Calendariin uudelleen** on the message
view and in **Asetukset**.

The first sync creates **Family Wilma – yhteiset** and one **[Child] – Lukujärjestys**
calendar for every discovered child. Their ids are remembered locally. Family Wilma puts a
stable source id and `family-wilma-v1` ownership marker in each event's private
`extendedProperties`. Repeated syncs update existing managed events instead of creating
duplicates, and events not created by Family Wilma are never modified.

## Run locally

```sh
cp .env.example .env
npm install
npm test
npm start
```

For development:

```sh
npm run dev
```

The bare Node process binds to `HOST=127.0.0.1` by default. Docker Compose overrides this
inside the container while publishing only to the host's loopback interface.

The health endpoint is `GET /healthz`.

## Docker Compose

```sh
cp .env.example .env
# edit .env
docker compose up --build -d
```

The compose file binds `HOST_PORT` (3000 by default) to localhost only. Put an HTTPS
reverse proxy in front for remote access. Application pages require the Google account in
`GOOGLE_ALLOWED_EMAIL`; the health endpoint remains public for monitoring.

The named volume stores only:

- `family-wilma.sqlite` — latest message/homework snapshots, Sonnet analysis cache, and batch status/mapping metadata
- `google-oauth-token.json` — Google OAuth token, mode 0600
- `google-calendar-map.json` — ids of the secondary calendars created by Family Wilma, mode 0600

Only one replaceable 30-day message snapshot is retained; grades, attendance, and historical
message archives are not stored locally.

## Calendar inputs

V1 syncs three kinds of source data:

1. six months of Wilma lessons into each child's **Lukujärjestys** calendar
2. structured Wilma exams into **Family Wilma – yhteiset**
3. calendar items Sonnet extracts from current Wilma messages into **Family Wilma – yhteiset**

Each sync fetches lessons from the current week through six months ahead. Future managed lessons
that have disappeared from Wilma are removed from the child calendar; other calendar events are
untouched. Removal is skipped if Wilma returns no valid timetable or malformed lesson data, so
an ambiguous upstream response cannot empty a child calendar. The shared calendar includes only Sonnet results that
have reached the local cache. A one-time
historical backfill is intentionally outside the v1 application workflow and can be handled
manually.

Every message-derived item and every exam has a checkbox: under **Kalenteriin:** on the message
view, and in the **Kokeet** section of **Kotitehtävät**. Unchecking one drops it — the next sync
neither writes it nor leaves an event it wrote earlier, and re-checking the same box brings it
back. The box saves immediately, but nothing reaches Google until the next sync, automatic or
from the message view's button. Dropping is by source id, so it survives re-analysis of the same message and a Wilma
refetch of the same exam. Lessons have no checkbox: they are reconciled against Wilma on every
sync, which would overwrite a drop.

Before each sync a second Sonnet call tidies the coming message entries together: repeats become one
entry for all the children concerned, and entries like the ones unticked earlier, or ones Sonnet is
unsure of, are left out. Entries of the next school year wait until June. Whatever is left out stays
on the message view unticked, with the reason, and one tick adds it; entries whose message is
no longer listed are under **Vanhojen viestien siivotut merkinnät**. A tick or untick made by hand always wins
and is never changed. The call is made only when there are new or changed entries, and past entries
are left alone. If it fails, new entries go to the calendar as they are. After three paid answers
that could not be used, it waits for the next new entry. **Asetukset** has a switch: turned off, the next sync puts back everything but
the entries unticked by hand. With `ANALYSIS_MODE=manual` only the next school year is held back.

Calendar sync runs as an in-process background job. The start request returns immediately, the
message view refreshes while the job is running, and closing the browser does not cancel it. The
last finished run is saved in SQLite and shown on the message view until the next one, also after
a restart: its counts, or what failed (analysis, Wilma, Google not connected, Google permission
expired, or Google refusing the sync). An application restart interrupts an active sync; the
next automatic refresh syncs again, and events are matched by their stored source id, so they are
updated and not doubled. A batch that was out is picked up, not sent again.
If creating a calendar had an uncertain result, the next sync adopts an owned calendar with the
same name when Google lists one, and otherwise creates it again.

Message-derived times are cleaned up before they reach Google: `18.00`, `8:30` and `klo 18`
become `18:00`/`08:30`, a range such as `16:45-17:30` sets the end time, and anything else
becomes an all-day event. An item Google still refuses (HTTP 400) is skipped, counted as
`ohitettu` and logged as `calendar item skipped: <source id> …`; the rest of the sync continues.

Every Wilma request, logins included, fails after 30 seconds instead of waiting forever. Each
finished homework refresh, message refresh, calendar sync and analysis batch writes one line to the
server log with its duration and number of Wilma requests, for example
`message refresh 2.8s (49 Wilma requests)`. These lines carry no names or message text.

## Privacy and logs

Secrets remain server-side. The application never intentionally logs Wilma credentials, message
bodies, child data, Google tokens, or prompts containing private Wilma content. Manual localdev
analysis is the explicit exception to body persistence: selected messages remain in its private
queue until a successful import. Request failures log only a fixed error category and return a
generic browser error page.

## Development checks

- Every page the service worker can save prints when it was generated, so a saved copy cannot pass for a fresh one.
- Use invented names in tests and docs from the first draft.
- When a spoken name filter matches nobody, say so and list the known names. Never answer that there is nothing to do.
- A rule that hides a calendar entry checks which children it covers and that the replacing entry is itself shown. Repeats of a message entry the user unticked stay hidden too. An unticked exam hides nothing.
- Before scheduling a live check of a timed job, read the app's actual start time. The timer restarts with the app.
