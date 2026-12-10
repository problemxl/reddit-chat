# Reddit Chat Search

A private, local-first web app to search and browse your Reddit chat logs.
The Reddit UI gives you no way to search chat history — this ingests your
Reddit data export into SQLite with a full-text index and gives you an
instant, filterable search UI. **100% local by default: no accounts, no cloud,
no telemetry, and no third-party requests until you explicitly load an image
preview.**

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

The Python-backed chat archive ingests only `chat_history*.csv` files
(including split parts like `chat_history_1.csv`): message id, timestamps,
sender, body, channel, subreddit, and conversation type. Old-style private
messages (`messages_archive.csv`), posts, comments, and saved links are not
part of that chat database.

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
python3 -m unittest discover -s tests   # Python suite (51 synthetic tests)
ruff check ingest.py serve.py scripts/ tests/
npm test                              # builds static assets once, then runs the JS suite
npm run build:static                  # writes the ignored dist/ artifact
npm run benchmark:browser-import      # neutral 50k/3k Chromium benchmark
node --check web/app.js
```

`npm test` runs the browser tests against one shared build, so parallel test
workers do not overwrite `dist/`. To invoke Node's test runner directly, build
that shared artifact first:

```bash
npm run build:static
node --test tests/*.test.mjs
```

## Static browser-only version

`web/static.html` is the importable entry point for GitHub Pages. The existing
`web/index.html` remains the Python-backed entry point; do not replace it when
running `serve.py`. Build the Pages artifact with:

```bash
npm ci
npm run build:static
python3 -m http.server 8971 --directory dist
# open http://127.0.0.1:8971/
```

The static build bundles the official `@sqlite.org/sqlite-wasm` **3.54.1-build1**
(Apache-2.0) and `fflate` **0.8.4** (MIT), plus the SQLite WASM license text.
SQLite runs in a dedicated Web Worker using an in-memory database and FTS5;
OPFS, shared-memory headers, persistence, and the network are intentionally not
used. ZIP/CSV parsing and all SQL work happen in that worker. Only
`chat_history.csv` / numbered parts and the `account name` field from
`statistics.csv` are read. The importer enforces archive, decompressed member,
member-count, field, and row limits. Import builds the SQLite replacement with
prepared statements, bulk FTS population, and aggregate conversation naming;
the UI reports file-read, parse, and index timings separately. On the measured
synthetic 50,000-message / 3,000-conversation fixture, raw file reading was
under 500 ms; total readiness still depends on browser and device performance.

The browser version has session-only privacy: imported messages disappear when
the page is cleared or the **Clear archive** button is used. Files never leave
the browser, and message text is inserted with text-only DOM APIs. By default,
image previews make no network request. If you explicitly click a preview, the
browser contacts Reddit's allowlisted Matrix media host to load that image; the
original link remains available if the media is expired or requires login. The
static app cannot bypass Reddit authentication or recover unavailable media.

### Links & Media

The browser-local **Links & Media** utility is lazy: it reads a session-only
message snapshot and builds its index only when the tab is opened. It does not
make a network request while indexing. It deduplicates HTTP(S) URLs while
retaining source occurrences, and can filter by exact domain, conversation,
sender, inclusive date range, and text/media type. URL, domain, and recent
sorts are paginated so opening the utility does not render the entire index at
once. Opening a source jumps back to its message; links are opened separately
and media previews remain click-to-load.

### Reddit data explorer

The static browser entry point also has a separate **Reddit data** panel. It
has its own in-memory worker and file picker; importing or clearing it never
changes the chat archive, and chat import never indexes these files. It accepts
a Reddit export ZIP or individual files with these exact basenames (numbered
parts are accepted): `posts.csv`, `comments.csv`, `saved_posts.csv`,
`saved_comments.csv`, and `messages_archive.csv`. `statistics.csv` is optional
and only its account-name value is considered. ZIP members may be nested under
a normal project/account directory, but traversal, absolute/path-trick names,
encrypted archives, corrupt archives, and unsafe decompression sizes are
rejected. Other export files, including IP logs, preferences, financial data,
and unrelated CSVs, are ignored rather than imported.

The five category tabs are Posts, Comments, Saved posts, Saved comments, and
Private messages. Search spans all categories or the selected category and
supports subreddit, date, and optional sender/recipient filters. Results are
sorted chronologically with unknown dates last and rendered in pages of 50 in a
dedicated worker. Old `messages_archive.csv` rows are displayed as private
messages and are deliberately not merged with current `chat_history*.csv`
chats. Saved exports are link inventories only: the explorer retains an ID and
safe permalink, never invents or recovers saved post/comment text or dates.

Before storage, the importer performs a strict per-category field projection:
posts retain ID, permalink, date, subreddit, title, content URL, body, and
export gildings; comments retain ID, permalink, date, subreddit, and body;
saved rows retain only ID and permalink; private messages retain ID,
permalink, thread, date, from, to, subject, and body. IP, email, and unknown
columns are dropped even when they appear in a supported CSV header. Links are
plain text or explicit HTTP(S) anchors only; credentials, `javascript:`,
`data:`, relative URLs, images, avatars, and metadata fetches are rejected or
never requested. Imported values are rendered with text-only DOM APIs.

Safety limits are enforced in the worker: 256 MiB selected input, 1,024 ZIP
members across the import, 512 MiB declared/actual decompressed data, 128 MiB
per member, one million data rows, and 4 MiB per UTF-8 field. The replacement
is atomic: a failed or canceled replacement leaves the prior Reddit data
snapshot available. Data is memory-only and disappears on reload or the
separate **Clear Reddit data** action. No upload, Reddit/API request, external
metadata lookup, or new inference is performed by this utility.

### Private exports

From a conversation, **Download conversation** can create a complete, private
HTML, Markdown, or CSV export. It fetches all messages independently of the
currently rendered/virtualized portion of the conversation; HTML is text-only
and does not embed or load media. From search, **Download loaded search results
(CSV)** exports only the result objects already loaded in the current result
list. It does not silently fetch additional matches, and the UI labels this
loaded-results limit explicitly. CSV fields are quoted safely and formula-like
text is prefixed to reduce spreadsheet formula execution risk. These downloads
contain private chat content: they are generated locally, never uploaded, and
should be handled and shared like the original Reddit export.

**Optional meaning search:** keyword search is the default and does not download
a model. If you explicitly enable meaning search, the browser downloads the
pinned Apache-2.0 `Xenova/all-MiniLM-L6-v2` q8 ONNX model (about 23 MB of weights,
plus tokenizer files) from public Hugging Face hosting. Transformers.js and its WASM/WebGPU-capable ONNX runtime are bundled locally;
no runtime JavaScript CDN is used. The installed Transformers.js 3.8.1 build
uses its pinned `onnxruntime-web` 1.22.0-dev WebGPU execution provider and the
locally copied JSEP `.mjs`/`.wasm` runtime assets. Hugging Face model hosting may redirect to its public object-storage host, so the static
CSP allowlists only the reviewed Hugging Face model hosts. The model itself may
remain in the browser's model cache, but the archive, chunks, and vectors are
never persisted in IndexedDB/localStorage and are never sent to any host.
Meaning indexing is opt-in, asynchronous, cancellable, and rebuilt after
replacement/clear. It uses adjacent same-conversation passages, bounded input
and cosine similarity; long messages are split rather than silently truncated.
Indexing batches up to 8 passages within a conservative 1,024 padded-token
budget on CPU, length-buckets inputs for dynamic padding, normalizes each output
row, and reuses exact duplicate passage text only during that build. The backend
selector supports Auto (try WebGPU q8, then q8 WASM), q8 WASM, explicit q8
WebGPU, and explicit fp16 WebGPU. WebGPU setup performs an adapter probe plus an
actual one-input embedding smoke test before reporting WebGPU; unavailable
adapters, setup failures, inference errors, and device loss fall back to the
pinned q8 WASM model without silently downloading both weight sets. The fp16
option is explicit because its reviewed `model_fp16.onnx` asset is about 45.3 MB
rather than the q8 22.97 MB asset. Adapter metadata is shown, but
SwiftShader/software/fallback adapters and unknown adapter identities never
receive a hardware speed claim. WebGPU batches default to up to 32 passages /
4,096 padded tokens. The optional `npm run benchmark:semantic` command uses
1,200 neutral synthetic messages in 30 conversations by default (override with
`SEMANTIC_BENCHMARK_MESSAGES`), reports selected backend/model, adapter
information, stage timings, and can run actual CPU batch tuning for 1/4/8/16
with `SEMANTIC_BATCH_TUNING=1`. It is a network/model-cache-dependent benchmark,
not a CI threshold; this environment has no `navigator.gpu` adapter, so no GPU
throughput or 10x claim is made.
The tokenizer budget includes rendered usernames, message text, and separators;
whitespace and oversized tokens are preserved across safe splits. Search filters
are evaluated per source message, even when a result's matching passage includes
nearby context from other senders or dates; that context is explanatory and does
not make those out-of-filter messages selectable. Exclusion/phrase syntax is keyword-only;
Meaning and Both do not silently interpret those operators, so use Keywords for
exact FTS syntax. Results are passages/messages, not generated answers, and
scores are similarity ordering rather than percentages. This browser feature is
best-effort CPU/WASM and has no universal relevance or timing guarantee; if model
download/inference fails, keyword search remains available.

A GitHub Pages deployment cannot run Python; use the static build for Pages and
`serve.py` for the local SQLite-backed app. `.github/workflows/pages.yml` is
`workflow_dispatch` only and uploads `dist/` using an explicit generated-artifact
directory, but Pages publishing is not enabled by this repository.


## Privacy & security

- Server binds to `127.0.0.1` only; normal app activity stays on your machine.
- DB is opened read-only by the server.
- All message content is rendered via text-only DOM APIs (no innerHTML);
  untrusted message bodies from other Redditors can't execute in the page.
- `chat.db`, export ZIPs, and `data/` are gitignored.
- Explicitly loading an image preview is an external-media privacy exception: it contacts `matrix.redditspace.com` directly, without a proxy or authentication bypass. No previews are bulk-loaded.
- Explicitly enabling meaning search is a separate public-model download exception: it contacts reviewed Hugging Face model hosting for model files only. Message text and queries remain in browser memory and are not uploaded.
