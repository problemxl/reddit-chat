"""Ingest Reddit chat logs (chat_history*.csv) into a searchable SQLite DB.

Accepts either a Reddit data-export ZIP, an extracted directory, or a single
CSV file. Parses rows with the csv module (message bodies can contain quoted
newlines), groups messages into conversations by channel_url (falling back to
channel_name), and upserts idempotently by message_id. Full-text search is a
SQLite FTS5 table kept in sync via triggers.

Usage:
    python3 ingest.py <zip-or-folder-or-csv> [db_path]
"""

from __future__ import annotations

import argparse
import csv
import io
import sqlite3
import sys
import tempfile
import zipfile
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

DEFAULT_DB = Path(__file__).parent / "chat.db"

# CSV columns, in order, as produced by the Reddit data export.
CSV_COLUMNS = [
    "message_id",
    "created_at",
    "updated_at",
    "username",
    "message",
    "thread_parent_message_id",
    "channel_url",
    "subreddit",
    "channel_name",
    "conversation_type",
]

SCHEMA = """
CREATE TABLE IF NOT EXISTS conversations (
    conversation_id INTEGER PRIMARY KEY,
    channel_key     TEXT NOT NULL UNIQUE,
    channel_url     TEXT NOT NULL DEFAULT '',
    channel_name    TEXT NOT NULL DEFAULT '',
    conversation_type TEXT NOT NULL DEFAULT '',
    display_name    TEXT,
    me_username     TEXT
);

CREATE TABLE IF NOT EXISTS messages (
    message_id     TEXT PRIMARY KEY,
    conversation_id INTEGER NOT NULL REFERENCES conversations,
    username       TEXT NOT NULL DEFAULT '',
    message        TEXT NOT NULL DEFAULT '',
    created_at     TEXT,
    created_ts     INTEGER,
    updated_at     TEXT,
    subreddit      TEXT NOT NULL DEFAULT '',
    thread_parent_message_id TEXT NOT NULL DEFAULT '',
    import_id      INTEGER NOT NULL
);

-- One FTS row per message; triggers keep it in sync on insert/update/delete.
-- NOTE: with contentless_delete=1, the 'delete' command syntax is not
-- allowed; plain SQL DELETEs are supported and used below.
CREATE VIRTUAL TABLE IF NOT EXISTS chat_fts USING fts5(
    message,
    content='', contentless_delete=1
);

CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO chat_fts(rowid, message)
    VALUES (new.rowid, new.message);
END;

CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
    DELETE FROM chat_fts WHERE rowid = old.rowid;
END;

CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
    DELETE FROM chat_fts WHERE rowid = old.rowid;
    INSERT INTO chat_fts(rowid, message)
    VALUES (new.rowid, new.message);
END;

CREATE TABLE IF NOT EXISTS imports (
    import_id INTEGER PRIMARY KEY,
    source    TEXT NOT NULL,
    started_at TEXT NOT NULL
);

-- Conversation listing orders by per-conversation max(created_ts); without
-- this index that sort degenerates to a full scan per conversation.
CREATE INDEX IF NOT EXISTS idx_messages_conv_ts
    ON messages(conversation_id, created_ts);
CREATE INDEX IF NOT EXISTS idx_messages_conv_username
    ON messages(conversation_id, username);
"""


@dataclass
class IngestStats:
    """Counts reported after an ingest run."""
    files: int = 0
    inserted: int = 0
    updated: int = 0
    unchanged: int = 0
    skipped: int = 0
    errors: list = field(default_factory=list)

    def __str__(self) -> str:
        parts = [
            f"{self.files} file(s), {self.inserted} inserted, "
            f"{self.updated} updated, {self.unchanged} unchanged, "
            f"{self.skipped} skipped"
        ]
        if self.errors:
            parts.append(f"; {len(self.errors)} error(s)")
        return " ".join(parts)


def parse_utc(text: str) -> tuple[str | None, int | None]:
    """Parse an export timestamp like '2025-01-02 03:04:05 UTC'.

    Returns (created_at, created_ts) where created_at is a normalized
    'YYYY-MM-DD HH:MM:SS' string (or the original text if unparseable,
    or None if empty) and created_ts is the Unix epoch seconds (None if
    unparseable/empty).
    """
    text = (text or "").strip()
    if not text:
        return None, None
    cleaned = text
    if cleaned.endswith(" UTC"):
        cleaned = cleaned[: -len(" UTC")]
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M"):
        try:
            dt = datetime.strptime(cleaned, fmt).replace(tzinfo=timezone.utc)
        except ValueError:
            continue
        try:
            return (dt.strftime("%Y-%m-%d %H:%M:%S"),
                    int(dt.timestamp()))
        except (OSError, OverflowError, ValueError):
            return text, None
    return text, None


def iter_csv_files(source: Path) -> Iterable[Path]:
    """Yield chat_history*.csv paths from a ZIP, directory, or single file.

    A single CSV passed explicitly is ingested whatever its name; the
    chat_history* name filter only applies when discovering files inside
    a directory or ZIP.
    """
    if source.is_file():
        if source.suffix.lower() == ".zip":
            yield from _chat_files_in_zips([source])
        elif source.suffix.lower() == ".csv":
            yield source
        return
    if source.is_dir():
        zips = sorted(p for p in source.iterdir()
                      if p.is_file() and p.suffix.lower() == ".zip")
        yield from _chat_files_in_zips(zips)
        for path in sorted(source.iterdir()):
            if path.is_file() and _is_chat_history_csv(path.name):
                yield path


def _is_chat_history_csv(name: str) -> bool:
    if name.lower() != "chat_history.csv":
        return bool(name.lower().startswith("chat_history")
                    and Path(name).suffix.lower() == ".csv")
    return True


def _chat_files_in_zips(zip_paths: list[Path]) -> Iterator[Path]:
    """Extract chat_history*.csv members from zips to temp files."""
    for zp in zip_paths:
        with zipfile.ZipFile(zp) as zf:
            members = sorted(
                m for m in zf.namelist()
                if not m.endswith("/") and _is_chat_history_csv(
                    m.rsplit("/", 1)[-1]))
            for member in members:
                temp_path = None
                try:
                    with tempfile.NamedTemporaryFile(
                            prefix="reddit-chat_", suffix=".csv",
                            delete=False, dir=None) as tmp:
                        temp_path = Path(tmp.name)
                        tmp.write(zf.read(member))
                    yield temp_path
                finally:
                    if temp_path is not None:
                        temp_path.unlink(missing_ok=True)


def iter_rows(f) -> Iterator[dict]:
    """Yield dict rows from an open chat_history CSV file handle."""
    reader = csv.reader(f)
    try:
        header = next(reader)
    except StopIteration:
        return
    header = [h.strip() for h in header]
    for values in reader:
        if not values:
            continue
        row = dict(zip(header, values, strict=False))
        yield {col: (row.get(col) or "") for col in CSV_COLUMNS}


def init_db(conn: sqlite3.Connection) -> None:
    conn.executescript(SCHEMA)
    # Migrations for DBs created before display_name/me_username existed.
    # Column names cannot be query parameters, so the ALTER statements are
    # written out literally and guarded against duplicate-column errors.
    try:
        conn.execute("ALTER TABLE conversations ADD COLUMN display_name TEXT")
    except sqlite3.OperationalError as exc:
        if "duplicate column name" not in str(exc):
            raise
    try:
        conn.execute("ALTER TABLE conversations ADD COLUMN me_username TEXT")
    except sqlite3.OperationalError as exc:
        if "duplicate column name" not in str(exc):
            raise
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")


def ingest_source(db_path: Path, source: Path) -> IngestStats:
    """Ingest every chat_history CSV reachable from source into db_path."""
    conn = sqlite3.connect(db_path)
    try:
        init_db(conn)
        stats = IngestStats()
        import_id = _record_import(conn, source)

        for csv_path in iter_csv_files(source):
            stats.files += 1
            _ingest_one(conn, csv_path, import_id, stats)

        conn.commit()
        me_username = _detect_me(conn, source)
        _recompute_display_names(conn, me_username)
        conn.execute(
            "UPDATE conversations SET me_username = ?", (me_username,))
        conn.commit()
        _optimize_fts(conn)
        return stats
    finally:
        conn.close()


def _record_import(conn: sqlite3.Connection, source: Path) -> int:
    cur = conn.execute(
        "INSERT INTO imports (source, started_at) VALUES (?, ?)",
        (str(source), datetime.now(timezone.utc).isoformat()))
    return _lastrowid(cur)


def _lastrowid(cursor: sqlite3.Cursor) -> int:
    """lastrowid is None for non-insert statements; we always insert."""
    rowid = cursor.lastrowid
    if rowid is None:
        raise sqlite3.IntegrityError("database did not return a rowid")
    return rowid


def _ingest_one(conn: sqlite3.Connection, path: Path, import_id: int,
                stats: IngestStats) -> None:
    before_stats = (stats.inserted, stats.updated, stats.unchanged,
                    stats.skipped)
    conn.execute("SAVEPOINT ingest_file")
    try:
        with open(path, newline="", encoding="utf-8-sig") as f:
            for row in iter_rows(f):
                message_id = row["message_id"].strip()
                if not message_id:
                    stats.skipped += 1
                    continue
                _upsert_message(conn, row, message_id, import_id, stats)
        conn.execute("RELEASE SAVEPOINT ingest_file")
        conn.commit()
    except (csv.Error, UnicodeDecodeError, OSError, sqlite3.Error) as exc:
        conn.execute("ROLLBACK TO SAVEPOINT ingest_file")
        conn.execute("RELEASE SAVEPOINT ingest_file")
        (stats.inserted, stats.updated, stats.unchanged,
         stats.skipped) = before_stats
        stats.errors.append(f"{path.name}: {exc}")


def _upsert_message(conn: sqlite3.Connection, row: dict, message_id: str,
                    import_id: int, stats: IngestStats) -> None:
    channel_key = row["channel_url"].strip() or row["channel_name"].strip()
    if not channel_key:
        channel_key = f"_unknown:{message_id}"

    conversation_id = _ensure_conversation(conn, row, channel_key)
    created_at, created_ts = parse_utc(row["created_at"])

    existing = conn.execute(
        "SELECT username, message, created_at, created_ts, updated_at, "
        "subreddit, thread_parent_message_id, conversation_id "
        "FROM messages WHERE message_id = ?", (message_id,)).fetchone()

    values = (
        row["username"].strip(),
        row["message"],
        created_at,
        created_ts,
        parse_utc(row["updated_at"])[0],
        row["subreddit"].strip(),
        row["thread_parent_message_id"].strip(),
        conversation_id,
        import_id,
    )

    params = values + (message_id,)
    if existing is None:
        conn.execute(
            """
            INSERT INTO messages (username, message, created_at,
                created_ts, updated_at, subreddit,
                thread_parent_message_id, conversation_id, import_id,
                message_id)
            VALUES (?,?,?,?,?,?,?,?,?,?)
            """,
            params)
        stats.inserted += 1
        return

    if _changed(existing, values[:8]):
        conn.execute(
            """
            UPDATE messages SET username=?, message=?, created_at=?,
                created_ts=?, updated_at=?, subreddit=?,
                thread_parent_message_id=?, conversation_id=?, import_id=?
            WHERE message_id=?
            """,
            params)
        stats.updated += 1
    else:
        stats.unchanged += 1


def _account_name_from_export(source: Path) -> str | None:
    """Read the account name out of the export's statistics.csv."""
    for zp, member in _iter_export_csvs(source, "statistics.csv"):
        with zipfile.ZipFile(zp) as zf, zf.open(member) as raw:
            text = io.TextIOWrapper(raw, encoding="utf-8-sig", newline="")
            for row in csv.reader(text):
                if len(row) >= 2 and row[0].strip().lower() == "account name":
                    name = row[1].strip()
                    return name or None
    return None


def _iter_export_csvs(source: Path, filename: str):
    """Yield (zip_path, member) pairs whose basename matches filename."""
    candidates: list[Path] = []
    if source.is_file() and source.suffix.lower() == ".zip":
        candidates = [source]
    elif source.is_dir():
        candidates = sorted(p for p in source.iterdir()
                            if p.is_file() and p.suffix.lower() == ".zip")
    for zp in candidates:
        try:
            with zipfile.ZipFile(zp) as zf:
                for member in zf.namelist():
                    if not member.endswith("/") \
                            and member.rsplit("/", 1)[-1].lower() == filename:
                        yield zp, member
        except zipfile.BadZipFile:
            continue


def _strip_u_prefix(username: str) -> str:
    """'/u/Name' -> 'Name'; also accepts 'u/Name'."""
    if username.startswith("/u/"):
        return username[3:]
    if username.startswith("u/"):
        return username[2:]
    return username


def _detect_me(conn: sqlite3.Connection,
               source: Path) -> str | None:
    """Best known identity of the DB's owner, or None if undetectable."""
    account = _account_name_from_export(source)
    if account:
        for candidate in (account, f"/u/{account}", f"u/{account}"):
            hit = conn.execute(
                "SELECT 1 FROM messages WHERE username = ? LIMIT 1",
                (candidate,)).fetchone()
            if hit:
                return candidate
    # Heuristic fallback: the participant present in the most
    # conversations (ties broken by total message count) is the owner.
    row = conn.execute("""
        SELECT username FROM messages
        GROUP BY username
        ORDER BY count(DISTINCT conversation_id) DESC,
                 count(*) DESC
        LIMIT 1
    """).fetchone()
    return row[0] if row else None


def _recompute_display_names(conn: sqlite3.Connection,
                             me_username: str | None) -> None:
    """Name conversations for humans: the other participant when known.

    Rules (in order):
      - group/modmail/titled chats keep their channel_name (already human)
      - direct chat with a non-deleted other participant -> that name
      - direct chat whose other participant is [deleted] -> 'Deleted user'
      - direct chat with no other participant (no replies) -> preview of
        the owner's first message in the conversation
      - otherwise keep channel_name
    """
    participants = conn.execute("""
        SELECT conversation_id, username, count(*) AS msg_count
        FROM messages GROUP BY conversation_id, username
    """).fetchall()
    by_conversation: dict[int, list[tuple[str, int]]] = {}
    for conversation_id, username, msg_count in participants:
        by_conversation.setdefault(conversation_id, []).append((username, msg_count))

    named = []
    for conversation_id, people in by_conversation.items():
        others = [u for u, _ in people if u != me_username]
        row = conn.execute(
            "SELECT conversation_type, channel_name FROM conversations "
            "WHERE conversation_id = ?", (conversation_id,)).fetchone()
        if row is None:
            continue
        conversation_type, channel_name = row
        human_name = _display_name_for(
            conversation_type, channel_name, others, people,
            me_username, conn, conversation_id)
        named.append((human_name, conversation_id))

    for human_name, conversation_id in named:
        conn.execute(
            "UPDATE conversations SET display_name = ? "
            "WHERE conversation_id = ?",
            (human_name, conversation_id))


def _display_name_for(conversation_type, channel_name, others, people,
                      me_username, conn, conversation_id):
    is_direct = conversation_type in ("direct", "reddit_titled_direct",
                                      "classic_admin", "mod_staff")
    if not is_direct or not channel_name.startswith("http"):
        return channel_name
    non_deleted = [u for u in others if u != "/u/[deleted]"
                   and not u.endswith("/[deleted]")]
    if non_deleted:
        # Most active other participant wins; stable on ties by name.
        counts = {u: n for u, n in people if u in non_deleted}
        best = sorted(non_deleted, key=lambda u: (-counts.get(u, 0), u))[0]
        return _strip_u_prefix(best)
    if others:
        return "Deleted user"
    # No other participant at all: preview the owner's first message.
    if me_username:
        first = conn.execute("""
            SELECT message FROM messages
            WHERE conversation_id = ? AND username = ?
            ORDER BY created_ts ASC, rowid ASC LIMIT 1
        """, (conversation_id, me_username)).fetchone()
        if first and first[0]:
            preview = " ".join(first[0].split())
            if len(preview) > 40:
                return preview[:40].rstrip() + "…"
            return preview
    return channel_name


def _ensure_conversation(conn: sqlite3.Connection, row: dict,
                         channel_key: str) -> int:
    existing = conn.execute(
        "SELECT conversation_id FROM conversations WHERE channel_key=?",
        (channel_key,)).fetchone()
    if existing:
        return existing[0]
    cur = conn.execute(
        "INSERT INTO conversations (channel_key, channel_url, "
        "channel_name, conversation_type) VALUES (?,?,?,?)",
        (channel_key, row["channel_url"].strip(),
         row["channel_name"].strip() or channel_key,
         row["conversation_type"].strip()))
    return _lastrowid(cur)


def _changed(existing: tuple, new: tuple) -> bool:
    """A message changed if any user-visible field differs."""
    return tuple(existing) != tuple(new)


def _optimize_fts(conn: sqlite3.Connection) -> None:
    conn.execute("INSERT INTO chat_fts(chat_fts) VALUES ('optimize')")
    conn.commit()


def main(argv: Iterable[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Ingest Reddit chat_history CSVs into a searchable DB.")
    parser.add_argument("source", type=Path,
                        help="Reddit export ZIP, extracted folder, or CSV")
    parser.add_argument("db", nargs="?", type=Path, default=DEFAULT_DB,
                        help=f"SQLite DB path (default: {DEFAULT_DB})")
    args = parser.parse_args(list(argv) if argv is not None else None)

    if not args.source.exists():
        print(f"error: source not found: {args.source}", file=sys.stderr)
        return 2

    stats = ingest_source(args.db, args.source)
    print(f"Ingested into {args.db}: {stats}")
    for error in stats.errors:
        print(f"  {error}", file=sys.stderr)
    return 0 if not stats.errors else 1


if __name__ == "__main__":
    sys.exit(main())
