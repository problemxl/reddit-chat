# Faster browser-local import

## Targets and measurement

Measure separately: file read, decompression, CSV parsing, SQLite initialization,
message insertion, full-text indexing, conversation naming, and UI readiness.
Target file reading below 500 ms for the synthetic benchmark archive on the
reference machine. Do not confuse file reading with total searchable readiness,
or promise identical timing on all devices.

Benchmark with deterministic synthetic data only: at least 50,000 messages
spread over 3,000 conversations, plus a long conversation. Record cold and warm
runs, input size, counts, per-stage timings, and time until the first search.

## Improvements to evaluate

1. Reuse prepared SQLite statements instead of parsing SQL per row.
2. Cache conversation IDs and duplicate-message identities in Maps during import.
3. Bulk-load messages in one transaction, preserving last-occurrence duplicate
   semantics, then populate FTS with an INSERT SELECT rather than per-row writes.
4. Build secondary indexes after bulk insertion when benchmarks justify it.
5. Replace per-conversation naming queries with a bounded number of aggregate
   queries and Map lookups. Avoid repeated array filtering in conversation lists.
6. Reduce Worker copying, redundant file reads, and progress event volume.
7. Display accurate stage progress/timings; retain a responsive main thread.

Keep archive data in session memory only. Do not introduce persistence, uploads,
remote services, or changes to image-loading consent. Preserve import limits,
replacement/clear behavior, query semantics, duplicate handling, and safe DOM
rendering.

## Validation

Add correctness regression tests before optimizing. Compare identical synthetic
fixtures before/after in real Chromium with locally served production bundles.
Run JS/browser tests, static build, Python suite, and active source diagnostics.
Publish benchmark results without any personal content. Submit a feature PR;
do not merge or deploy automatically.

## Findings and benchmark (synthetic, 2026-12-08)

The deterministic fixture used for the browser measurement contains 50,000 messages
spread across 3,000 conversations (including a 5,000-message long conversation),
with four CSV parts in a ZIP. It is generated in `/tmp` and is not tracked. The
compressed input was 1,155,664 bytes and the CSV members were about 2.89 MB each.
The reference environment was this repository's production `dist/` bundle served
from a loopback HTTP server, Playwright Chromium 1243 headless, Node 22. The
numbers below are wall-clock medians of three cold browser runs plus one warm
browser run; they are measurements, not CI thresholds.

| run | raw file read | ZIP/CSV parse | SQLite import/index | ready to first search | total to import result |
| --- | ---: | ---: | ---: | ---: | ---: |
| baseline, cold (3-run median) | 4.0 ms | not instrumented | 31,516 ms | 31,747 ms | 32,172 ms |
| optimized, cold (3-run median) | 3.4 ms | 1,250 ms | 1,799 ms | 3,512 ms | 3,336 ms |
| optimized, warm | 3.4 ms | 1,256 ms | 1,750 ms | 3,496 ms | 3,372 ms |

Baseline total-to-import values were 32,645 / 32,172 / 30,165 ms (median
32,172 ms); optimized cold values were 3,328 / 3,336 / 3,413 ms (median
3,336 ms), a 9.6x speedup. Baseline first-search values were 32,142 /
31,747 / 29,653 ms (median 31,747 ms); optimized cold values were 3,448 /
3,512 / 3,530 ms (median 3,512 ms), a 9.0x speedup. The baseline harness did
not instrument parse stages, so its parse cell is intentionally not estimated.
The optimized worker returns separate `decompression_ms`, `csv_parse_ms`,
`parse_ms`, `read_ms`, `dedupe_ms`, message/FTS/index/name timings, and
`index_ms`; the UI reports read, parse, and index values separately. The raw
file read is comfortably below the 500 ms reference target in this run; that
target is deliberately not presented as a universal total-import promise.

The largest improvements came from reusing prepared INSERT statements, caching
conversation IDs and last-occurrence duplicate rows in Maps, inserting FTS rows
with one `INSERT ... SELECT`, creating secondary indexes after bulk insertion,
and replacing per-conversation naming queries with aggregate scans and Maps.
Conversation participant assembly also avoids filtering the full participant list
once for every returned conversation. Import replacement is built in a candidate
in-memory database so parse/index failures preserve the previous session archive.

Correctness coverage includes duplicate last-occurrence FTS replacement, same-
timestamp cursor paging, many-conversation search/filter behavior, clear and
failed-import behavior, timing output, FTS old-token removal, and retry-safe
replacement in `tests/browser-import.test.mjs`. Remaining limitations: CSV parsing,
ZIP decompression, SQLite indexing, and DOM readiness still vary significantly by
browser/device; first-load WASM initialization is reported separately in worker
stats but is not part of the raw file-read target; and the benchmark fixture is
neutral synthetic data only.

## Optional semantic benchmark (synthetic, 2026-12-09; rerun after token-safety fix)

Run `npm run benchmark:semantic` only when network/model weights are available;
it is not part of the default test suite. The script explicitly checks that no
model request occurs before the **Enable meaning search** click, requires the
meaning index to become ready, performs an actual paraphrase retrieval assertion,
and reports fixture counts, cache state, selected backend/model, adapter
metadata, timings, model request URLs, and request-body privacy. Set
`SEMANTIC_BATCH_TUNING=1` to run the same 1,200-message fixture through actual
CPU batches 1, 4, 8, and 16; this does not change the production default.

The benchmark fixture is deliberately only 2 messages in 2 conversations, using
neutral synthetic text in an in-memory CSV. It is therefore not representative
of a whole archive and must not be compared with the 50,000-message import
benchmark above. The latest fresh Chromium 1243 headless / Node 22 run produced
67 ms import, 2,829 ms model load plus session-only indexing, and a 542 ms
`waterway` query; `waterway` ranked `synthetic-river` first. These are one small-fixture runtime
observations; the model cache was not assumed warm and no cache API state was
recorded. Rerun the real script and replace these numbers only with its emitted
JSON when reviewing a PR. It observed eight model-file GET requests, including
one public object-storage redirect, and no request bodies.

The model is `Xenova/all-MiniLM-L6-v2`, revision
`751bff37182d3f1213fa05d7196b954e230abad9`, q8 ONNX, Apache-2.0. The reviewed q8
weight file is 22,972,370 bytes (~23 MB), plus tokenizer/config files. The
reviewed optional fp16 weight is 45,297,825 bytes (~45.3 MB); it is never fetched
unless the explicit WebGPU fp16 option is selected. The harness captures model
requests and checks that no request body contains fixture or query text; requests
should be public Hugging Face model files and any observed public object-storage
redirect. This does not prove universal semantic relevance or whole-archive
throughput. MiniLM remains the stable supported choice for this feature.

## Semantic indexing optimization (synthetic, 2026-12-09)

The worker now batches feature extraction with dynamic padding (up to 8 passages
and 1,024 padded tokens), sorts only the unique passage texts by tokenizer length,
restores vectors to prepared-chunk order, normalizes each returned tensor row, and
reuses exact duplicate passage text only within the active index build. Chunk
metadata carries long-message fragments so preparation no longer re-renders a
full long message once per character fragment. Count-only tokenizer calls use
array output and an index-local text-count cache. Model operations are serialized;
cancellation is checked before and after each batch and stale vectors are never
committed. The default backend remains one-thread WASM; no GPU speedup is claimed
and no COOP/COEP requirement was added.

The optional benchmark command now defaults to 1,200 messages in 30 conversations,
with 26 long messages and ten topic families, and reports first versus steady
query timings, model request metadata, fixture counts, and request-body privacy.
It is a UI benchmark: model load and index are still combined at the page boundary,
while worker responses separately expose `chunk_ms`, `model_chunk_ms`,
`embedding_ms`, `first_embedding_ms`, `index_ms`, token-cache counters, unique and
duplicate passage counts, and batch counts for instrumentation/debugging. Run
`SEMANTIC_BENCHMARK_MESSAGES=1000 npm run benchmark:semantic` for the minimum
requested scale; the benchmark remains network/model-cache dependent and is not a
CI threshold.

Baseline on the same neutral 1,200-message / 30-conversation fixture (26 long
messages) was 33,980 / 33,980 / 34,486 ms for three fresh Chromium runs, median
33,980 ms for import plus model/index setup (model requests: 8 each). The first
batched implementation measured 31,971 / 31,470 / 32,967 ms, median 31,971 ms;
that is about a 1.06x median improvement, not 10x. A later 32/4096 tuning pass
measured 35,010 ms on one run and was not retained because it was slower. The
retained 8/1024 implementation was rerun three times: cold setup 32,466 /
33,000 / 32,966 ms (median 32,966 ms), with same-page warm rebuilds 30,552 /
29,621 / 29,796 ms (median 29,796 ms). The latest cold worker breakdown ranged
from 2,222–2,854 ms model load, 3–4 ms raw chunking, 216–232 ms model-chunk
preparation, and 29,506–29,791 ms embedding (59 batches; 453 prepared
passages). Single-thread WASM inference remains dominant. A fresh tuning run with
`SEMANTIC_BATCH_TUNING=1` on this same fixture measured CPU index walls of
30,138 ms (batch 1), 29,674 ms (4), 29,821 ms (8), and 29,676 ms (16); batch 4
was the fastest in this run, but the differences are noise-level and do not
support a universal CPU speedup claim. Query UI timings were 40–43 ms first and
47–48 ms steady; worker query embedding/ranking was single-digit milliseconds.
The implementation now offers opt-in/auto WebGPU with q8 and explicit fp16
assets, actual adapter/model smoke validation, larger GPU-only batches, and
fallback reporting. Transformers.js 3.8.1 resolves WebGPU through its pinned
onnxruntime-web 1.22.0-dev JSEP provider; the static build explicitly copies
`ort-wasm-simd-threaded.jsep.mjs` and `.wasm` under `dist/transformers/`, and
local serving now returns `.mjs` as JavaScript. CPU's production default remains
batch 8; batch 4 was modestly faster in one tuning run, but this remains a
conservative choice rather than a claimed universal speedup. This environment reports no `navigator.gpu` adapter, so no
GPU throughput or 10x claim is made. The baseline benchmark did not expose
worker stage components, so no stage-level speedup is invented; exact model
revision/dtype/backend remains pinned.
