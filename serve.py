"""Local, read-only HTTP server for the Reddit chat search database."""
from __future__ import annotations

import argparse
import contextlib
import datetime
import json
import mimetypes
import re
import signal
import sqlite3
import sys
import threading
import time
import traceback
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit


ROOT = Path(__file__).resolve().parent
WEB_ROOT = ROOT / "web"
DEFAULT_DB = Path("chat.db")

# These handlers open a fresh read-only SQLite connection for every request.
# SQLite connections are therefore never shared between worker threads.


def _db_uri(db_path: Path) -> str:
    return f"file:{db_path.resolve()}?mode=ro"


def _connect(db_path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(
        _db_uri(db_path), uri=True, timeout=5, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    return conn


def _json_bytes(payload: dict) -> bytes:
    return (json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
            .encode("utf-8"))


def _ok(data) -> dict:
    return {"ok": True, "data": data}


def _error(message: str) -> dict:
    return {"ok": False, "error": message}


def _parse_int(params, name: str, default: int, minimum: int,
              maximum: int | None = None) -> int:
    value = params.get(name, [None])[0]
    if value is None or value == "":
        return default
    try:
        result = int(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{name} must be an integer") from exc
    # Numeric values outside the documented range are clamped. This keeps
    # accidental large page values harmless while rejecting non-numbers.
    if result < minimum:
        result = minimum
    if maximum is not None and result > maximum:
        result = maximum
    return result


def _validate_date(value: str, name: str) -> None:
    try:
        datetime.date.fromisoformat(value)
    except ValueError as exc:
        raise ValueError(f"{name} must be a YYYY-MM-DD date") from exc


def _parse_optional_int(params, name: str) -> int | None:
    value = params.get(name, [None])[0]
    if value is None or value == "":
        return None
    try:
        return int(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{name} must be an integer") from exc


def _row_dict(row: sqlite3.Row) -> dict:
    return dict(row)


def _has_fts_token(text: str) -> bool:
    """Return whether *text* contains a token the unicode FTS tokenizer uses."""
    return any(char == "_" or char.isalnum() for char in text)


def _quote_fts_text(text: str, prefix: bool = False) -> str:
    """Quote text for FTS5, escaping embedded quotes and inert punctuation."""
    text = text.strip()
    if not _has_fts_token(text):
        return ""
    escaped = text.replace('"', '""')
    return '"' + escaped + '"' + ("*" if prefix else "")


def _sanitize_fts_term(term: str) -> str:
    """Quote one bare term so punctuation inside it is inert for FTS5.

    Quoting prevents apostrophes, slashes, colons, and operator-looking words
    from becoming FTS5 syntax. FTS5 still tokenizes the quoted text normally,
    so punctuation does not change ordinary word matching. A trailing ``*``
    remains outside the quotes for prefix search. Terms with no tokenizer
    characters are discarded instead of becoming the invalid ``MATCH ''``.
    """
    prefix = term.endswith("*")
    base = term.rstrip("*") if prefix else term
    return _quote_fts_text(base, prefix)


def _sanitize_fts_phrase(phrase: str, prefix: bool = False) -> str:
    """Quote a user phrase safely, including any embedded quote characters."""
    return _quote_fts_text(phrase, prefix)


def _query_parts(query: str):
    """Yield ``(negative, sanitized_part)`` pairs from the small search syntax."""
    index = 0
    length = len(query)
    while index < length:
        while index < length and query[index].isspace():
            index += 1
        if index >= length:
            break

        negative = (query[index] == "-" and index + 1 < length
                    and not query[index + 1].isspace())
        if negative:
            index += 1

        if index < length and query[index] == '"':
            index += 1
            start = index
            while index < length and query[index] != '"':
                index += 1
            content = query[start:index]
            if index < length:
                index += 1
            prefix = index < length and query[index] == "*"
            if prefix:
                index += 1
            sanitized = _sanitize_fts_phrase(content, prefix)
        else:
            start = index
            while index < length and not query[index].isspace():
                index += 1
            sanitized = _sanitize_fts_term(query[start:index])

        if sanitized:
            yield negative, sanitized


def _prepare_fts_query(query: str) -> tuple[str | None, str | None]:
    """Sanitize a user query into FTS5 syntax that never errors.

    Returns (match_query, exclusion_only_query). Supported user syntax:
      - plain words (any punctuation inside is kept, harmless)
      - "quoted phrases" (as-is once balanced; unbalanced quotes are
        stripped and re-quoted)
      - trailing ``*`` prefix searches
      - ``-word`` / ``-"phrase"`` exclusions
    A query consisting only of exclusions returns (None, query-for-NOT),
    handled by the exclusion search path.
    """
    positives: list[str] = []
    negatives: list[str] = []
    for negative, sanitized in _query_parts(query):
        (negatives if negative else positives).append(sanitized)

    if positives:
        match_query = " ".join(positives)
        if negatives:
            match_query += " NOT " + " NOT ".join(negatives)
        return match_query, None
    if negatives:
        return None, " OR ".join(negatives)
    return "", None


def _fallback_snippet(message: str, query: str) -> str:
    """Provide useful highlighting for the project's contentless FTS table."""
    terms = []
    for match in re.finditer(r'"([^"]+)"|(?<!\S)([^\s]+)', query):
        term = match.group(1) or match.group(2)
        if term.startswith("-") or term.upper() in {"AND", "OR", "NOT"}:
            continue
        prefix = term.endswith("*")
        term = term.rstrip("*")
        if term:
            terms.append((term, prefix))
    terms.sort(key=lambda item: len(item[0]), reverse=True)
    if not terms:
        return message[:160] + ("…" if len(message) > 160 else "")
    pattern = "|".join(
        (re.escape(term) + r"\w*" if prefix else re.escape(term))
        for term, prefix in terms
    )
    highlighted = re.sub(
        pattern,
        lambda match: f"[match]{match.group(0)}[/match]",
        message,
        flags=re.IGNORECASE,
    )
    return highlighted[:160] + ("…" if len(highlighted) > 160 else "")


def _search_filter_values(params: dict[str, list[str]]) -> list[object]:
    conversation = params.get("conversation", [None])[0]
    if conversation == "":
        conversation = None
    if conversation is not None:
        try:
            conversation = int(conversation)
        except ValueError as exc:
            raise ValueError("conversation must be an integer") from exc

    username = params.get("username", [None])[0] or None
    from_date = params.get("from", [None])[0] or None
    to_date = params.get("to", [None])[0] or None
    if from_date is not None:
        _validate_date(from_date, "from")
    if to_date is not None:
        _validate_date(to_date, "to")
        # Date-only input includes the complete requested day.
        to_date += "\x7f"
    # Each optional predicate uses its value twice: once for the NULL check
    # and once for the actual comparison. All values remain SQL parameters.
    return [conversation, conversation, username, username, from_date,
            from_date, to_date, to_date]


def _search_excluding(conn: sqlite3.Connection, exclusion_query: str,
                      filter_values: list, limit: int, offset: int):
    """Search mode: messages NOT matching the FTS query (pure exclusion)."""
    params = [exclusion_query] + filter_values
    try:
        match_count = conn.execute("""
            SELECT COUNT(*)
            FROM messages AS m
            WHERE m.rowid NOT IN (
                SELECT rowid FROM chat_fts WHERE chat_fts MATCH ?
            )
              AND (? IS NULL OR m.conversation_id = ?)
              AND (? IS NULL OR m.username = ?)
              AND (? IS NULL OR m.created_at >= ?)
              AND (? IS NULL OR m.created_at < ?)
        """, params).fetchone()[0]
        params_page = params + [limit, offset]
        rows = conn.execute("""
            SELECT m.message_id, m.conversation_id, m.username, m.message,
                   m.created_at, m.created_ts,
                   COALESCE(c.display_name, c.channel_name, 'Conversation')
                       AS conversation_name,
                   m.subreddit,
                   CASE WHEN length(m.message) > 160
                        THEN substr(m.message, 1, 160) || '…'
                        ELSE m.message END AS snippet
            FROM messages AS m
            JOIN conversations AS c
              ON c.conversation_id = m.conversation_id
            WHERE m.rowid NOT IN (
                SELECT rowid FROM chat_fts WHERE chat_fts MATCH ?
            )
              AND (? IS NULL OR m.conversation_id = ?)
              AND (? IS NULL OR m.username = ?)
              AND (? IS NULL OR m.created_at >= ?)
              AND (? IS NULL OR m.created_at < ?)
            ORDER BY m.created_ts DESC, m.rowid DESC
            LIMIT ? OFFSET ?
        """, params_page).fetchall()
    except sqlite3.OperationalError as exc:
        raise ValueError("invalid FTS query") from exc
    return match_count, rows


def _search_fts(conn: sqlite3.Connection, fts_query: str,
                filter_values: list, limit: int, offset: int):
    """Search mode: FTS match with ranked snippets."""
    params = [fts_query] + filter_values
    try:
        match_count = conn.execute("""
            SELECT COUNT(*)
            FROM messages AS m
            JOIN chat_fts ON chat_fts.rowid = m.rowid
            WHERE chat_fts MATCH ?
              AND (? IS NULL OR m.conversation_id = ?)
              AND (? IS NULL OR m.username = ?)
              AND (? IS NULL OR m.created_at >= ?)
              AND (? IS NULL OR m.created_at < ?)
        """, params).fetchone()[0]
        params_page = params + [limit, offset]
        rows = conn.execute("""
            SELECT m.message_id, m.conversation_id, m.username, m.message,
                   m.created_at, m.created_ts,
                   COALESCE(c.display_name, c.channel_name, 'Conversation')
                       AS conversation_name,
                   m.subreddit,
                   snippet(chat_fts, 0, '[match]', '[/match]', '…', 12)
                       AS snippet
            FROM messages AS m
            JOIN conversations AS c
              ON c.conversation_id = m.conversation_id
            JOIN chat_fts ON chat_fts.rowid = m.rowid
            WHERE chat_fts MATCH ?
              AND (? IS NULL OR m.conversation_id = ?)
              AND (? IS NULL OR m.username = ?)
              AND (? IS NULL OR m.created_at >= ?)
              AND (? IS NULL OR m.created_at < ?)
            ORDER BY chat_fts.rank ASC, m.created_ts DESC, m.rowid DESC
            LIMIT ? OFFSET ?
        """, params_page).fetchall()
    except sqlite3.OperationalError as exc:
        raise ValueError("invalid FTS query") from exc
    return match_count, rows


def _search_browsing(conn: sqlite3.Connection, filter_values: list,
                     limit: int, offset: int):
    """Search mode: no query — browse all messages, newest first."""
    match_count = conn.execute("""
        SELECT COUNT(*)
        FROM messages AS m
        WHERE (? IS NULL OR m.conversation_id = ?)
          AND (? IS NULL OR m.username = ?)
          AND (? IS NULL OR m.created_at >= ?)
          AND (? IS NULL OR m.created_at < ?)
    """, filter_values).fetchone()[0]
    rows = conn.execute("""
        SELECT m.message_id, m.conversation_id, m.username, m.message,
               m.created_at, m.created_ts,
               COALESCE(c.display_name, c.channel_name, 'Conversation')
                   AS conversation_name,
               m.subreddit,
               CASE WHEN length(m.message) > 160
                    THEN substr(m.message, 1, 160) || '…'
                    ELSE m.message END AS snippet
        FROM messages AS m
        JOIN conversations AS c
          ON c.conversation_id = m.conversation_id
        WHERE (? IS NULL OR m.conversation_id = ?)
          AND (? IS NULL OR m.username = ?)
          AND (? IS NULL OR m.created_at >= ?)
          AND (? IS NULL OR m.created_at < ?)
        ORDER BY m.created_ts DESC, m.rowid DESC
        LIMIT ? OFFSET ?
    """, filter_values + [limit, offset]).fetchall()
    return match_count, rows


def _search(conn: sqlite3.Connection, params: dict[str, list[str]]) -> dict:
    limit = _parse_int(params, "limit", 50, 1, 200)
    offset = _parse_int(params, "offset", 0, 0)
    query = params.get("q", [""])[0]
    filter_values = _search_filter_values(params)

    if query.strip():
        fts_query, exclusion_query = _prepare_fts_query(query)
    else:
        fts_query, exclusion_query = None, None

    started = time.perf_counter()
    if exclusion_query is not None:
        match_count, rows = _search_excluding(
            conn, exclusion_query, filter_values, limit, offset)
    elif fts_query == "":
        # Pure punctuation (or a lone minus) is a valid query that matches
        # nothing. In particular, never send MATCH '' to SQLite.
        match_count, rows = 0, []
    elif fts_query is not None:
        match_count, rows = _search_fts(
            conn, fts_query, filter_values, limit, offset)
    else:
        match_count, rows = _search_browsing(
            conn, filter_values, limit, offset)

    query_time_ms = round((time.perf_counter() - started) * 1000, 3)
    results = []
    for row in rows:
        item = _row_dict(row)
        if fts_query is not None and item["snippet"] is None:
            item["snippet"] = _fallback_snippet(item["message"], query)
        results.append(item)
    return _ok({"results": results, "match_count": match_count,
                "query_time_ms": query_time_ms})


def _conversations(conn: sqlite3.Connection, params: dict[str, list[str]]) -> dict:
    limit = _parse_int(params, "limit", 500, 1, 500)
    offset = _parse_int(params, "offset", 0, 0)
    rows = conn.execute("""
        SELECT c.conversation_id, c.channel_key, c.channel_url,
               COALESCE(c.display_name, c.channel_name) AS channel_name,
               c.conversation_type,
               c.me_username,
               COALESCE((SELECT m.subreddit FROM messages m
                         WHERE m.conversation_id = c.conversation_id
                           AND m.subreddit <> ''
                         ORDER BY m.created_ts DESC, m.rowid DESC LIMIT 1), '')
                   AS subreddit,
               COUNT(m.message_id) AS message_count,
               MIN(m.created_ts) AS first_ts, MAX(m.created_ts) AS last_ts
        FROM conversations c
        LEFT JOIN messages m ON m.conversation_id = c.conversation_id
        GROUP BY c.conversation_id
        ORDER BY last_ts IS NULL, last_ts DESC
        LIMIT ? OFFSET ?
    """, (limit, offset)).fetchall()
    participants_by_conversation = {
        row["conversation_id"]: [] for row in rows
    }
    if participants_by_conversation:
        participant_rows = conn.execute(
            "SELECT conversation_id, username FROM messages "
            "GROUP BY conversation_id, username "
            "ORDER BY conversation_id, username"
        ).fetchall()
        for participant in participant_rows:
            conversation_participants = participants_by_conversation.get(
                participant["conversation_id"]
            )
            if conversation_participants is not None:
                conversation_participants.append(participant["username"])

    result = []
    for row in rows:
        item = _row_dict(row)
        item["participants"] = participants_by_conversation[
            row["conversation_id"]
        ]
        result.append(item)
    return _ok(result)



def _messages(conn: sqlite3.Connection, conversation_id: int,
              params: dict[str, list[str]]) -> dict:
    limit = _parse_int(params, "limit", 100, 1, 500)
    offset = _parse_int(params, "offset", 0, 0)
    before = _parse_optional_int(params, "before")
    after = _parse_optional_int(params, "after")
    before_id = params.get("before_id", [None])[0] or None
    after_id = params.get("after_id", [None])[0] or None
    if before_id is not None and before is None:
        raise ValueError("before_id requires before")
    if after_id is not None and after is None:
        raise ValueError("after_id requires after")
    if before is not None and after is not None:
        raise ValueError("before and after cannot be combined")

    exists = conn.execute(
        "SELECT 1 FROM conversations WHERE conversation_id = ?",
        (conversation_id,)).fetchone()
    if exists is None:
        raise LookupError("conversation not found")

    count = conn.execute(
        "SELECT COUNT(*) FROM messages WHERE conversation_id = ?",
        (conversation_id,)).fetchone()[0]

    rows = _fetch_messages(conn, conversation_id, before, before_id,
                           after, after_id, limit, offset)
    return _ok({"conversation_id": conversation_id, "message_count": count,
                "messages": [_row_dict(row) for row in rows]})


def _fetch_messages(conn: sqlite3.Connection, conversation_id: int,
                    before, before_id, after, after_id,
                    limit: int, offset: int) -> list[sqlite3.Row]:
    """Fetch one page of messages, ascending, for the given cursor mode.

    Selects newest-first (DESC) and reverses when fetching the initial
    page or an older page, so LIMIT cuts the right end off.
    """
    if before is not None or after is None:
        rows = _fetch_messages_desc(
            conn, conversation_id, before, before_id, after, after_id,
            limit, offset)
        rows.reverse()
        return rows
    return _fetch_messages_asc(
        conn, conversation_id, before, before_id, after, after_id,
        limit, offset)


def _fetch_messages_desc(conn, conversation_id, before, before_id,
                         after, after_id, limit, offset):
    """Newest-first page (initial or older-than-cursor), reversed for ASC."""
    rows = conn.execute("""
        SELECT message_id, username, message, created_at, created_ts,
               subreddit, thread_parent_message_id
        FROM messages
        WHERE conversation_id = ?
          AND (
              ? IS NULL
              OR (? IS NULL AND created_ts < ?)
              OR (? IS NOT NULL AND
                  (created_ts < ? OR
                   (created_ts = ? AND message_id < ?)))
          )
          AND (
              ? IS NULL
              OR (? IS NULL AND created_ts > ?)
              OR (? IS NOT NULL AND
                  (created_ts > ? OR
                   (created_ts = ? AND message_id > ?)))
          )
        ORDER BY created_ts DESC, message_id DESC LIMIT ? OFFSET ?
    """, (conversation_id,
          before, before_id, before, before_id, before, before, before_id,
          after, after_id, after, after_id, after, after, after_id,
          limit, offset)).fetchall()
    return rows


def _fetch_messages_asc(conn, conversation_id, before, before_id,
                        after, after_id, limit, offset):
    """Newer-than-cursor page, already ascending."""
    rows = conn.execute("""
        SELECT message_id, username, message, created_at, created_ts,
               subreddit, thread_parent_message_id
        FROM messages
        WHERE conversation_id = ?
          AND (
              ? IS NULL
              OR (? IS NULL AND created_ts < ?)
              OR (? IS NOT NULL AND
                  (created_ts < ? OR
                   (created_ts = ? AND message_id < ?)))
          )
          AND (
              ? IS NULL
              OR (? IS NULL AND created_ts > ?)
              OR (? IS NOT NULL AND
                  (created_ts > ? OR
                   (created_ts = ? AND message_id > ?)))
          )
        ORDER BY created_ts ASC, message_id ASC LIMIT ? OFFSET ?
    """, (conversation_id,
          before, before_id, before, before_id, before, before, before_id,
          after, after_id, after, after_id, after, after, after_id,
          limit, offset)).fetchall()
    return rows


def _stats(conn: sqlite3.Connection) -> dict:
    row = conn.execute("""
        SELECT (SELECT COUNT(*) FROM messages) AS messages,
               (SELECT COUNT(*) FROM conversations) AS conversations,
               (SELECT COUNT(DISTINCT username) FROM messages) AS participants,
               (SELECT MIN(created_ts) FROM messages) AS first_ts,
               (SELECT MAX(created_ts) FROM messages) AS last_ts
    """).fetchone()
    return _ok(_row_dict(row))


class ChatRequestHandler(BaseHTTPRequestHandler):
    server_version = "RedditChat/1.0"

    def _send(self, status: int, payload: bytes | None = None,
              content_type: str = "application/json; charset=utf-8",
              headers: dict[str, str] | None = None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("X-Content-Type-Options", "nosniff")
        if headers:
            for name, value in headers.items():
                self.send_header(name, value)
        self.send_header("Content-Length", str(len(payload or b"")))
        self.end_headers()
        if payload and self.command != "HEAD":
            self.wfile.write(payload)
        server = self.server
        if isinstance(server, ChatHTTPServer):
            server.log_request_line(self.command, self.path, status,
                                    len(payload or b""))

    def _json_response(self, status: int, payload: dict):
        self._send(status, _json_bytes(payload))

    def do_HEAD(self):
        self._dispatch()

    def do_GET(self):
        self._dispatch()

    def _dispatch(self):
        parsed = urlsplit(self.path)
        params = parse_qs(parsed.query, keep_blank_values=True)
        try:
            if parsed.path.startswith("/api/"):
                self._api(parsed.path, params)
            else:
                self._static(parsed.path)
        except ValueError as exc:
            self._json_response(400, _error(str(exc)))
        except LookupError as exc:
            self._json_response(404, _error(str(exc)))
        except sqlite3.Error:
            self._json_response(500, _error("database error"))
        except OSError:
            self._json_response(500, _error("server error"))
        except Exception:
            traceback.print_exc(file=sys.stderr)
            self._json_response(500, _error("server error"))

    def do_POST(self):
        self._json_response(405, _error("method not allowed"))

    def do_PUT(self):
        self._json_response(405, _error("method not allowed"))

    def do_DELETE(self):
        self._json_response(405, _error("method not allowed"))

    def _api(self, path: str, params: dict[str, list[str]]):
        server = self.server
        if not isinstance(server, ChatHTTPServer):
            raise OSError("invalid server configuration")
        db_path = server.db_path
        with contextlib.closing(_connect(db_path)) as conn:
            if path == "/api/search":
                self._json_response(200, _search(conn, params))
            elif path == "/api/conversations":
                self._json_response(200, _conversations(conn, params))
            elif path == "/api/stats":
                self._json_response(200, _stats(conn))
            else:
                prefix = "/api/conversations/"
                suffix = "/messages"
                if not (path.startswith(prefix) and path.endswith(suffix)):
                    self._json_response(404, _error("not found"))
                    return
                raw_id = path[len(prefix):-len(suffix)]
                try:
                    conversation_id = int(raw_id)
                except ValueError as exc:
                    raise LookupError("conversation not found") from exc
                self._json_response(200, _messages(conn, conversation_id,
                                                     params))

    def _static(self, path: str):
        if path == "/":
            relative = "index.html"
        else:
            relative = unquote(path.lstrip("/"))
        path_parts = relative.split("/")
        if (not relative or "\\" in relative
                or any(part.startswith(".") and part not in {".", ".."}
                       for part in path_parts)):
            self._send(404, _json_bytes(_error("not found")))
            return
        candidate = (WEB_ROOT / relative).resolve()
        try:
            candidate.relative_to(WEB_ROOT.resolve())
        except ValueError:
            self._send(404, _json_bytes(_error("not found")))
            return
        if not candidate.is_file():
            self._send(404, _json_bytes(_error("not found")))
            return
        content = candidate.read_bytes()
        content_types = {
            ".html": "text/html", ".js": "application/javascript", ".mjs": "application/javascript",
            ".css": "text/css", ".svg": "image/svg+xml",
            ".png": "image/png", ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg", ".webp": "image/webp",
            ".webm": "video/webm", ".mp4": "video/mp4",
            ".woff2": "font/woff2", ".json": "application/json",
            ".txt": "text/plain",
        }
        content_type = content_types.get(
            candidate.suffix.lower(), mimetypes.guess_type(candidate.name)[0]
            or "text/plain")
        if content_type.startswith(("text/", "application/javascript",
                                    "application/json", "image/svg+xml")):
            content_type += "; charset=utf-8"
        headers = {} if candidate.name == "index.html" else {
            "Cache-Control": "public, max-age=3600"
        }
        self._send(200, content, content_type, headers)

    def log_message(self, format, *args):
        # Request logging is emitted exactly once by _send.
        return


class ChatHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address, handler_class, db_path):
        self.db_path = Path(db_path)
        super().__init__(server_address, handler_class)

    def log_request_line(self, method: str, path: str, status: int, bytes_sent: int):
        timestamp = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime())
        print(f"{timestamp} {method} {path} {status} {bytes_sent}",
              file=sys.stderr, flush=True)


def make_server(db_path, port=0):
    """Build a localhost-only server; callers own its serve/shutdown lifecycle."""
    db_path = Path(db_path)
    if not db_path.is_file():
        raise FileNotFoundError(f"database not found: {db_path}")
    # Probe once so a missing/corrupt/inaccessible DB fails at startup.
    with contextlib.closing(_connect(db_path)):
        pass
    return ChatHTTPServer(("127.0.0.1", port), ChatRequestHandler, db_path)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Serve Reddit chat search locally")
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args(argv)
    if not args.db.is_file():
        print(f"error: database not found: {args.db}", file=sys.stderr)
        return 2
    try:
        server = make_server(args.db, args.port)
    except (OSError, sqlite3.Error) as exc:
        print(f"error: cannot open database {args.db}: {exc}", file=sys.stderr)
        return 2
    url = f"http://127.0.0.1:{server.server_port}/"
    print(url, flush=True)
    if not args.no_browser:
        webbrowser.open(url)

    def stop(signum, frame):
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGTERM, stop)
    try:
        server.serve_forever()
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
