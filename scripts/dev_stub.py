"""Small read-only development server for the fixture DB.

Usage:
    python3 scripts/dev_stub.py
    python3 scripts/dev_stub.py --db data/fixture/chat.db --port 8765

This is a throwaway stand-in for serve.py while the real backend is being built.
"""
from __future__ import annotations

import argparse
import json
import re
import sqlite3
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = ROOT / "web"
DEFAULT_DB = ROOT / "data" / "fixture" / "chat.db"
MAX_SEARCH_LIMIT = 200
MAX_MESSAGE_LIMIT = 500


def as_int(value, default, minimum=None, maximum=None):
    try:
        number = int(value)
    except (TypeError, ValueError):
        number = default
    if minimum is not None:
        number = max(minimum, number)
    if maximum is not None:
        number = min(maximum, number)
    return number


def first(params, key, default=""):
    values = params.get(key, [default])
    return values[0] if values else default


def json_response(handler, payload, status=200):
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json; charset=utf-8")
    handler.send_header("Content-Length", str(len(body)))
    handler.send_header("Cache-Control", "no-store")
    handler.end_headers()
    handler.wfile.write(body)


def error(handler, message, status=400):
    json_response(handler, {"ok": False, "error": message}, status)


def split_fts_query(query):
    """Split the contract's -word exclusions from the FTS query."""
    tokens = re.findall(r'"(?:[^"]|"")*"|\S+', query.strip())
    included = []
    excluded = []
    for token in tokens:
        if token.startswith("-") and len(token) > 1:
            excluded.append(token[1:])
        else:
            included.append(token)
    return " ".join(included), excluded


class ReadOnlyDB:
    def __init__(self, path):
        self.path = Path(path).resolve()

    def connect(self):
        uri = f"file:{self.path}?mode=ro"
        connection = sqlite3.connect(uri, uri=True)
        connection.row_factory = sqlite3.Row
        return connection


class StubHandler(BaseHTTPRequestHandler):
    db = ReadOnlyDB(DEFAULT_DB)

    def log_message(self, format, *args):
        print(f"{self.address_string()} - {format % args}")

    def do_GET(self):  # noqa: N802 - required by BaseHTTPRequestHandler
        parsed = urlparse(self.path)
        try:
            if parsed.path == "/api/stats":
                self.stats()
            elif parsed.path == "/api/search":
                self.search(parse_qs(parsed.query))
            elif parsed.path == "/api/conversations":
                self.conversations(parse_qs(parsed.query))
            elif re.fullmatch(r"/api/conversations/\d+/messages", parsed.path):
                self.messages(int(parsed.path.split("/")[3]), parse_qs(parsed.query))
            else:
                self.static_file(parsed.path)
        except sqlite3.Error as exc:
            error(self, f"Database error: {exc}", 500)
        except (OSError, ValueError) as exc:
            error(self, str(exc), 400)

    def stats(self):
        with self.db.connect() as connection:
            row = connection.execute(
                "SELECT COUNT(*) AS messages, COUNT(DISTINCT conversation_id) AS conversations, "
                "COUNT(DISTINCT username) AS participants, MIN(created_ts) AS first_ts, "
                "MAX(created_ts) AS last_ts FROM messages"
            ).fetchone()
        json_response(self, {"ok": True, "data": {**dict(row), "db_path": str(self.db.path)}})

    def search(self, params):
        query = first(params, "q").strip()
        conversation = first(params, "conversation")
        username = first(params, "username")
        from_date = first(params, "from")
        to_date = first(params, "to")
        limit = as_int(first(params, "limit"), 50, 1, MAX_SEARCH_LIMIT)
        offset = as_int(first(params, "offset"), 0, 0)
        start = time.perf_counter()
        included_query, excluded_queries = split_fts_query(query)
        connection = self.db.connect()
        try:
            included_ids = None
            if included_query:
                included_ids = {row[0] for row in connection.execute(
                    "SELECT rowid FROM chat_fts WHERE chat_fts MATCH ?", (included_query,)
                )}
            excluded_ids = set()
            for excluded_query in excluded_queries:
                excluded_ids.update(row[0] for row in connection.execute(
                    "SELECT rowid FROM chat_fts WHERE chat_fts MATCH ?", (excluded_query,)
                ))
            all_rows = connection.execute(
                "SELECT m.rowid, m.message_id, m.conversation_id, m.username, m.message, "
                "m.created_at, m.created_ts, c.channel_name AS conversation_name, m.subreddit "
                "FROM messages AS m JOIN conversations AS c ON c.conversation_id = m.conversation_id "
                "ORDER BY m.created_ts DESC, m.rowid DESC"
            ).fetchall()
        finally:
            connection.close()

        def is_match(row):
            if included_ids is not None and row["rowid"] not in included_ids:
                return False
            if row["rowid"] in excluded_ids:
                return False
            if conversation and row["conversation_id"] != as_int(conversation, -1):
                return False
            if username and row["username"] != username:
                return False
            if from_date and (row["created_at"] is None or row["created_at"][:10] < from_date):
                return False
            return not (to_date and (row["created_at"] is None or row["created_at"][:10] > to_date))

        matching_rows = [row for row in all_rows if is_match(row)]
        page_rows = matching_rows[offset:offset + limit]
        results = []
        for row in page_rows:
            result = dict(row)
            result.pop("rowid", None)
            result["snippet"] = make_snippet(result["message"], query) if query else result["message"][:180]
            results.append(result)
        json_response(self, {"ok": True, "data": {
            "results": results, "match_count": len(matching_rows),
            "query_time_ms": round((time.perf_counter() - start) * 1000, 2),
        }})

    def conversations(self, params):
        limit = as_int(first(params, "limit"), 100, 1, 200)
        offset = as_int(first(params, "offset"), 0, 0)
        with self.db.connect() as connection:
            rows = connection.execute(
                "SELECT c.conversation_id, c.channel_key, c.channel_url, c.channel_name, "
                "c.conversation_type, MAX(m.subreddit) AS subreddit, COUNT(m.message_id) AS message_count, "
                "MIN(m.created_ts) AS first_ts, MAX(m.created_ts) AS last_ts "
                "FROM conversations c LEFT JOIN messages m ON m.conversation_id = c.conversation_id "
                "GROUP BY c.conversation_id ORDER BY last_ts DESC LIMIT ? OFFSET ?",
                (limit, offset),
            ).fetchall()
            result = []
            for row in rows:
                conversation = dict(row)
                participants = connection.execute(
                    "SELECT DISTINCT username FROM messages WHERE conversation_id = ? ORDER BY username",
                    (conversation["conversation_id"],),
                ).fetchall()
                conversation["participants"] = [participant[0] for participant in participants]
                result.append(conversation)
        json_response(self, {"ok": True, "data": result})

    def messages(self, conversation_id, params):
        before = first(params, "before")
        before_id = first(params, "before_id")
        after = first(params, "after")
        after_id = first(params, "after_id")
        limit = as_int(first(params, "limit"), 100, 1, MAX_MESSAGE_LIMIT)
        offset = as_int(first(params, "offset"), 0, 0)
        before_ts = as_int(before, 0) if before else None
        after_ts = as_int(after, 0) if after else None
        if before_id and before_ts is None:
            raise ValueError("before_id requires before")
        if after_id and after_ts is None:
            raise ValueError("after_id requires after")
        if before_ts is not None and after_ts is not None:
            raise ValueError("before and after cannot be combined")
        connection = self.db.connect()
        try:
            count = connection.execute(
                "SELECT COUNT(*) FROM messages WHERE conversation_id = ?", (conversation_id,)
            ).fetchone()[0]
            columns = (
                "SELECT message_id, username, message, created_at, created_ts, "
                "subreddit, thread_parent_message_id "
                "FROM messages WHERE conversation_id = ?"
            )
            if before_ts is not None:
                cursor_clause = " AND created_ts < ?"
                cursor_values = [before_ts]
                if before_id:
                    cursor_clause = " AND (created_ts < ? OR (created_ts = ? AND message_id < ?))"
                    cursor_values = [before_ts, before_ts, before_id]
                rows = connection.execute(
                    f"{columns}{cursor_clause} "
                    "ORDER BY created_ts DESC, message_id DESC LIMIT ? OFFSET ?",
                    [conversation_id, *cursor_values, limit, offset],
                ).fetchall()
                rows = list(reversed(rows))
            elif after_ts is not None:
                cursor_clause = " AND created_ts > ?"
                cursor_values = [after_ts]
                if after_id:
                    cursor_clause = " AND (created_ts > ? OR (created_ts = ? AND message_id > ?))"
                    cursor_values = [after_ts, after_ts, after_id]
                rows = connection.execute(
                    f"{columns}{cursor_clause} "
                    "ORDER BY created_ts ASC, message_id ASC LIMIT ? OFFSET ?",
                    [conversation_id, *cursor_values, limit, offset],
                ).fetchall()
            else:
                rows = connection.execute(
                    f"{columns} ORDER BY created_ts DESC, message_id DESC LIMIT ? OFFSET ?",
                    (conversation_id, limit, offset),
                ).fetchall()
                rows = list(reversed(rows))
        finally:
            connection.close()
        json_response(self, {"ok": True, "data": {
            "conversation_id": conversation_id, "message_count": count,
            "messages": [dict(row) for row in rows],
        }})

    def static_file(self, request_path):
        relative = unquote(request_path.lstrip("/")) or "index.html"
        candidate = (WEB_ROOT / relative).resolve()
        if WEB_ROOT not in candidate.parents and candidate != WEB_ROOT:
            error(self, "Not found", 404)
            return
        if not candidate.is_file():
            candidate = WEB_ROOT / "index.html"
        content = candidate.read_bytes()
        content_types = {".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml"}
        self.send_response(200)
        self.send_header("Content-Type", f"{content_types.get(candidate.suffix, 'application/octet-stream')}; charset=utf-8")
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        self.wfile.write(content)


def make_snippet(message, query):
    terms = []
    for match in re.finditer(r'"([^"]+)"|(-?\S+)', query):
        term = (match.group(1) or match.group(2) or "").lstrip("-").rstrip("*")
        if term and term not in terms:
            terms.append(term)
    if not terms:
        return message[:180]
    pattern = re.compile("|".join(re.escape(term) for term in terms), re.IGNORECASE)
    match = pattern.search(message)
    start = max(0, (match.start() if match else 0) - 75)
    end = min(len(message), start + 180)
    snippet = message[start:end]
    if start:
        snippet = "…" + snippet
    if end < len(message):
        snippet += "…"
    return pattern.sub(lambda found: f"[match]{found.group(0)}[/match]", snippet)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    StubHandler.db = ReadOnlyDB(args.db)
    server = ThreadingHTTPServer((args.host, args.port), StubHandler)
    print(f"Serving Reddit Chat UI at http://{args.host}:{args.port}/")
    print(f"Read-only database: {StubHandler.db.path}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
