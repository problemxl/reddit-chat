# Reddit Chat Log Search

A small, private, local-first web app to search and browse Reddit chat logs.

The Reddit UI's inbox/chats interface has no real search — this app ingests your
chat logs (from a Reddit data export), indexes every message, and gives you a
fast web interface with full-text search, filters, and conversation browsing.
**100% local: no accounts, no cloud, no telemetry.**

## Source of data

The Reddit **data export** (request at reddit.com/settings/data-request, takes
up to ~30 days). The ZIP contains `chat_history.csv` with columns:

| column | meaning |
| --- | --- |
| `message_id` | unique message id |
| `created_at` | e.g. `2026-05-24 03:19:35 UTC` |
| `updated_at` | edit timestamp (may be empty) |
| `username` | sender |
| `message` | message text (may contain newlines, emoji) |
| `thread_parent_message_id` | parent within a thread (mostly empty) |
| `channel_url` | chat/channel URL — our conversation grouping key |
| `subreddit` | originating subreddit, when applicable |
| `channel_name` | display name of the chat |
| `conversation_type` | DM vs group vs mod-channel |

Notes: large files may be split into parts (`chat_history_1.csv`, ...), all
parts are imported. Multi-line CSV rows (message bodies with newlines) require
a real CSV parser, not naive line-splitting. Private messages (old-style inbox)
live in `messages_archive.csv` — an optional secondary ingest later.

Why not the Reddit API for chats: Reddit is removing public API access (Jan
2027) and chat endpoints are already largely restricted; the export is the
reliable, future-proof source.

## Stack

- **Python 3.12**, stdlib only (no pip deps): http.server, csv, sqlite3.
- **SQLite** with an **FTS5** index for instant full-text search with ranking.
- **Svelte-less, dependency-free vanilla HTML/JS/CSS** for the frontend.

This runs on any machine with Python 3, starts instantly, and the `.db` file
can be backed up or copied anywhere. Stdlib-only = zero maintenance surface.

## Architecture

```text
data/
  <export-zips>/       # drop Reddit export zips here (gitignored)
chat.db                # SQLite DB: messages + FTS5 index (gitignored)
ingest.py              # parse CSVs (in ZIP or extracted) -> chat.db
serve.py               # local web server + JSON API, opens browser
web/ index.html, app.js, style.css   # single-page frontend
tests/ test_ingest.py  # unit tests for the CSV parser & DB writer
```

**Ingest pipeline** (`ingest.py`):
1. Find `chat_history*.csv` files inside a ZIP (or a directory).
2. Parse rows with the `csv` module (handles quoted multi-line bodies).
3. Group into conversations by `channel_url` (fallback: `channel_name`).
4. Upsert messages by `message_id` (re-running an import is idempotent).
5. Rebuild the FTS5 index once, at the end (fast).

**Server** (`serve.py`): `http.server` on a random free port on 127.0.0.1,
with JSON endpoints and a static file handler for `web/`:

| endpoint | purpose |
| --- | --- |
| `GET /api/search?q=...&conversation=&from=&to=&username=&limit=&offset=` | FTS search with filters |
| `GET /api/conversations?limit=&offset=` | list all conversations + counts |
| `GET /api/conversations/<id>/messages?before=&after=&limit=` | page through a chat |
| `GET /api/stats` | DB stats: message, conversation, participant counts |

Search syntax is plain words, quoted phrases ("exact phrase"), and prefixes
(`term*`), thanks to FTS5; snippets around matches are generated server-side.

## UI (single page, `/`)

- **Search bar** front and center — type, results appear (debounced), each
  result shows sender, date, conversation name, and a highlighted snippet.
- **Filters row**: conversation dropdown, sender dropdown, from/to date.
- Click a result (or a conversation) → **conversation view**: chat-bubble
  style, infinite scroll upward (older), jump-to-match highlighting.
- **Sidebar**: all conversations, sorted by most recent activity, with unread
  counts = total messages (searchable/filterable).
- Stats footer (n messages, n conversations).

## Search experience details

- FTS5 default tokenizer handles unicode/emoji well.
- `snippet()` SQL function for highlighted excerpts in results.
- Optional flags (phase 2): `-word` exclusion, `from:user` / `in:channel`
  shorthand filters in the query box itself.

## Non-goals

- No sending/replying to chats — read-only.
- No multi-account merge (single account per DB; a second DB is fine).
- No auth beyond binding to localhost.

## Build plan

1. `ingest.py` + schema + `chat_history.csv` parser (with multi-line and
   split-file handling) + idempotent upserts. Unit tests with synthetic CSV
   fixtures (including messy rows, quoted newlines, duplicate imports).
2. `serve.py` with the four JSON endpoints + static serving. Tests via
   `unittest` + in-memory requests.
3. `web/` frontend: search, filters, conversation list, conversation view.
4. Test manually against a real export; polish (keyboard nav, empty states).

## Open questions

1. Only `chat_history.csv`, or also `messages_archive.csv` (old-style PMs)?
   Recommendation: start with chats only; add PMs later if you miss them.
2. Any need to search posts/comments from the same export later? The schema
   can grow, but I'd keep v1 scoped to chat.

## Privacy & security

- Server binds to `127.0.0.1` only.
- `data/` and `chat.db` are gitignored.
- No external CDNs, fonts, or any third-party requests from the frontend.
