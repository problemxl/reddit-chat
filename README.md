# Reddit Chat Search

A private, local-first web app to search and browse your Reddit chat logs.
The Reddit UI gives you no way to search chat history — this ingests your
Reddit data export into SQLite with a full-text index and gives you an
instant, filterable search UI. **100% local: no accounts, no cloud, no
telemetry, no third-party requests at runtime.**

## Quick start

```bash
# 1. Get your data: request an export at
#    https://www.reddit.com/settings/data-request  (takes up to ~30 days)
# 2. Ingest it (ZIP, extracted folder, or a single chat_history CSV):
python3 ingest.py export_myaccount_20260101.zip
# 3. Search:
python3 serve.py          # opens http://127.0.0.1:<random port>/
```

Defaults to `chat.db` in the current directory; override with
`python3 serve.py --db path/to/chat.db --port 8971 --no-browser`.

Re-run ingest any time you get a fresh export — imports are idempotent
(messages are upserted by id; unchanged rows are skipped, edited ones are
updated).

## Search syntax (SQLite FTS5)

| Syntax | Matches |
| --- | --- |
| `pizza place` | messages containing both words |
| `"exact phrase"` | the phrase in order |
| `tool*` | words starting with `tool` |
| `thread -pizza` | `thread` but not `pizza` (note the space) |
| `-"old topic"` | exclude messages containing the phrase (works by itself) |

Punctuation in ordinary text is safe: `don't`, `why?`, `r/AskReddit`, and
`e-mail` are tokenized as words rather than treated as FTS syntax. An
unfinished quote is recovered as a phrase. Queries made only of punctuation
return no results; they do not fall back to browsing all messages. Results
are ranked by
relevance with highlighted snippets. In a conversation view the search
terms are highlighted in-context, and clicking a result jumps to that
message (loading older history as needed).

## Try it without your own export

```bash
python3 scripts/make_fixture.py                    # synthetic export ZIP
python3 ingest.py data/fixture/export.zip data/fixture/chat.db
python3 serve.py --db data/fixture/chat.db --port 8971 --no-browser
```

## What it ingests

`chat_history*.csv` files (including split parts like `chat_history_1.csv`)
from the export ZIP or folder: message id, timestamps, sender, body,
channel, subreddit, conversation type. Old-style private messages
(`messages_archive.csv`), posts, and comments are not ingested.

## Architecture

- `ingest.py` — CSV → SQLite, idempotent upserts, FTS5 index (stdlib only)
- `serve.py` — localhost-only HTTP server, JSON API + static files
  (stdlib only; read-only DB access)
- `web/` — vanilla-JS single-page UI; Tailwind compiled to a static
  `style.css` (binary + build input are gitignored; rebuild with
  `./web/tailwindcss -i web/input.css -o web/style.css --minify`)
- `scripts/make_fixture.py` — deterministic synthetic export for testing
- `scripts/dev_stub.py` — throwaway API stub used during frontend development

## Development

```bash
python3 -m unittest discover -s tests   # test suite
ruff check ingest.py serve.py scripts/ tests/
node --check web/app.js
```

## Privacy & security

- Server binds to `127.0.0.1` only; nothing leaves your machine.
- DB is opened read-only by the server.
- All message content is rendered via text-only DOM APIs (no innerHTML);
  untrusted message bodies from other Redditors can't execute in the page.
- `chat.db`, export ZIPs, and `data/` are gitignored.
