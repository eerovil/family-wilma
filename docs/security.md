# Security and privacy

This app handles school messages about children, and the credentials that reach them. It is a
single-household self-hosted app, so the rules are short — but they are not optional.

## Never log

**Wilma credentials.** No username, no password, no session cookie, no login form field — not
at debug level, not in an error message, not in a stack trace. `@wilm-ai/wilma-client` takes a
`WilmaProfile` containing the password as a plain field, so anything that dumps a profile object
wholesale leaks it. Log the `baseUrl` if you need to know which account failed; never the
profile.

Note the client's own `debug` flag on `WilmaProfile` and `WilmaSession` — leave it off outside
local debugging, and check what it prints before turning it on.

**Message bodies and child data.** No subjects, no bodies, no student names, no student numbers
in logs. When something fails while processing a message, log the account and the message ID —
enough to find it again in Wilma, and nothing that reveals what it said.

**Secrets of any kind.** The Anthropic API key, the Google OAuth client secret, the refresh
token. Same rule.

## Keep server-side

Every secret stays in the server process. No API key, no OAuth secret, and no Wilma credential
is ever sent to the browser or embedded in a page. The browser talks only to this app; this app
talks to Wilma, Anthropic and Google.

This is the reason the Anthropic SDK is called from the server rather than the client, and it is
not negotiable even though the deployment is a private box.

## Persist as little as possible

Four Wilma-derived datasets are written to disk: the [analysis cache](llm-cache.md), one
replaceable 30-day message snapshot, one replaceable homework snapshot, and the list of things to
do (child, short text, deadline, message title, done time), which stays until deleted by hand. The snapshots avoid
making the family wait for Wilma again after routine application restarts.

Two consequences worth being deliberate about:

- The cache key contains a hash of message content, not the content itself. Keep it that way.
- Whether the *analysis output* is safe to store is a real question, since `calendarItems` will
  contain dates and event titles taken from messages about specific children. It is stored
  because the app cannot work otherwise — but that is the ceiling, not a licence to store more.
- The homework snapshot contains child names, student numbers, subjects, teachers, and raw
  homework text, including the last 14 days of lesson-diary entries. Diary text is written for a
  class rather than for one child, but it is school content about a named child all the same. It
  is kept only in the mode-0600 household SQLite file, replaced after each successful refresh,
  and never logged or sent to Sentry.
- The message snapshot contains the raw bodies of messages from the last 30 days. It has the same
  mode-0600 and no-logging restrictions and is replaced after each successful refresh; it is not
  a historical archive.

Anything that would retain message bodies beyond that bounded snapshot — a search index, a local
archive, or a debug dump — needs a much better reason than convenience.

## Trusted-device PWA cache

An installed browser may store successful authenticated GET pages, including rendered messages
and homework, in its Cache Storage for offline use. This is an explicit trusted-device tradeoff:
OAuth routes, redirects, and every non-GET action are excluded, but signing out does not erase
the device's offline page cache. Clear the site's stored data before sharing or retiring a device.

## Authentication and network boundary

One deployment still serves one household. Every application page and action requires Google
sign-in, and only verified accounts in `GOOGLE_ALLOWED_LOGIN_EMAILS` may sign in.
`GOOGLE_ALLOWED_EMAIL` is the sole Calendar owner: only that account can replace the stored
Calendar credential. Other household members can start the same server-side sync and receive
read-only access to the managed calendars, but their Google tokens are never persisted. The
public health endpoint contains no household data.

One address bypasses Google sign-in: `GET /api/home-assistant/school-days`, for Home Assistant's
wake-up light. It requires `Authorization: Bearer` with `HOME_ASSISTANT_TOKEN`, compared in
constant time, and does not exist while that setting is empty. It returns only each child's name,
the dates from today to a week ahead, the first lesson's start time and an absent flag: no
subjects, teachers, messages or homework. Anyone holding the token can read that, so use a long
random value and keep it only in the server's `.env` and Home Assistant's secrets.

The same token also opens `GET /api/kitchen/homework`, for the family's kitchen voice assistant
(eerovil/eeron-omat-taskit#218; sharing the token was the owner's choice there). It returns the
saved homework, lesson-diary entries, exams and Peda.net class-page homework from the last 14 days
onward: the child's name, the date, the subject and the text. No teachers, student numbers or
messages. The kitchen host reads the token from Home Assistant's secrets, so anyone holding it can
read that homework too.

It also opens `GET /api/kitchen/messages`, for the same assistant and for Home Assistant's daily
phone notice. It returns the saved messages' dates, children's names, titles and AI summaries, and
the open things to do. No message text, senders, accounts or student numbers. Nothing can be
changed through it.

Sessions are random opaque values stored only as SHA-256 hashes in SQLite. They expire one year
after their most recent use and can be revoked by signing out. In production, cookies are
host-only, Secure, HTTP-only and SameSite restricted. Google OAuth attempts are bound to the
browser that started them, expire after ten minutes, and can be used only once. Run the app
behind HTTPS.
