"""Tests for ingest.py — CSV parsing, schema, FTS sync, idempotency."""
import csv
import sqlite3
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import ingest  # noqa: E402

HEADER = [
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


def write_csv(path, rows, header=HEADER):
    with open(path, "w", newline="", encoding="utf-8") as f:
        writer = csv.writer(f)
        writer.writerow(header)
        for row in rows:
            writer.writerow(row)


class IngestTestCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.db_path = self.tmp / "chat.db"

    def ingest(self, source):
        return ingest.ingest_source(self.db_path, Path(source))


class BasicIngestTests(IngestTestCase):
    def test_ingests_rows_and_creates_conversations(self):
        csv_path = self.tmp / "chat_history.csv"
        write_csv(csv_path, [
            ["m1", "2025-01-02 03:04:05 UTC", "", "account-one",
             "The launch checklist is ready", "",
             "https://example.invalid/chat/room-a", "topic-one", "room-a",
             "direct"],
            ["m2", "2025-01-02 03:05:06 UTC", "", "account-local",
             "The review notes are ready", "",
             "https://example.invalid/chat/room-a", "topic-one", "room-a",
             "direct"],
            ["m3", "2025-02-03 04:05:06 UTC", "", "account-two",
             "A separate synthetic note", "",
             "https://example.invalid/chat/room-b", "", "room-b", "group"],
        ])

        stats = self.ingest(csv_path)

        self.assertEqual(stats.files, 1)
        self.assertEqual(stats.inserted, 3)
        self.assertEqual(stats.updated, 0)
        self.assertEqual(stats.unchanged, 0)

        conn = sqlite3.connect(self.db_path)
        conversations = conn.execute(
            "SELECT channel_url, channel_name, conversation_type "
            "FROM conversations ORDER BY conversation_id").fetchall()
        self.assertEqual(conversations, [
            ("https://example.invalid/chat/room-a", "room-a", "direct"),
            ("https://example.invalid/chat/room-b", "room-b", "group"),
        ])

        rows = conn.execute(
            "SELECT message_id, created_at, created_ts, username, message "
            "FROM messages ORDER BY message_id").fetchall()
        self.assertEqual(
            [r[0] for r in rows], ["m1", "m2", "m3"])
        self.assertEqual(rows[0][1], "2025-01-02 03:04:05")
        self.assertEqual(rows[0][3], "account-one")
        self.assertEqual(rows[0][4], "The launch checklist is ready")
        self.assertEqual(rows[2][4], "A separate synthetic note")

        # timestamps normalized to UTC epoch
        from datetime import datetime, timezone
        expected = datetime(2025, 1, 2, 3, 4, 5,
                            tzinfo=timezone.utc).timestamp()
        self.assertEqual(rows[0][2], int(expected))

    def test_multi_line_message_preserved(self):
        csv_path = self.tmp / "chat_history.csv"
        write_csv(csv_path, [
            ["m1", "2025-01-02 03:04:05 UTC", "", "account-one",
             "fixture line one\nfixture line two\n\nfixture line four",
             "", "https://example.invalid/chat/room-a", "", "room-a",
             "direct"],
        ])

        self.ingest(csv_path)

        conn = sqlite3.connect(self.db_path)
        body = conn.execute(
            "SELECT message FROM messages").fetchone()[0]
        self.assertEqual(body, "fixture line one\nfixture line two\n\nfixture line four")

    def test_ingests_split_parts(self):
        write_csv(self.tmp / "chat_history_1.csv", [
            ["m1", "2025-01-02 03:04:05 UTC", "", "account-one",
             "First synthetic note", "",
             "https://example.invalid/chat/room-a", "", "room-a", "direct"],
        ])
        write_csv(self.tmp / "chat_history_2.csv", [
            ["m2", "2025-01-02 03:05:05 UTC", "", "account-local",
             "Second synthetic note", "",
             "https://example.invalid/chat/room-a", "", "room-a", "direct"],
        ])

        stats = self.ingest(self.tmp)

        self.assertEqual(stats.files, 2)
        self.assertEqual(stats.inserted, 2)
        conn = sqlite3.connect(self.db_path)
        self.assertEqual(
            conn.execute("SELECT count(*) FROM messages").fetchone()[0], 2)

    def test_only_chat_history_files_are_ingested(self):
        write_csv(self.tmp / "chat_history.csv", [
            ["m1", "2025-01-02 03:04:05 UTC", "", "account-one",
             "Synthetic chat row", "",
             "https://example.invalid/chat/room-a", "", "room-a", "direct"],
        ])
        write_csv(self.tmp / "messages_archive.csv", [
            ["archive-row", "2024-01-01 00:00:00 UTC", "", "https://example.invalid/archive",
             "synthetic thread", "2024-01-01 00:00:00 UTC", "fixture-ip",
             "account-one", "account-two", "synthetic subject",
             "synthetic archive body"],
        ])
        write_csv(self.tmp / "posts.csv", [
            ["fixture-post", "https://example.invalid/post", "date",
             "fixture-ip", "topic-one", "", "synthetic title",
             "https://example.invalid/item", "synthetic body"],
        ])

        stats = self.ingest(self.tmp)

        self.assertEqual(stats.files, 1)
        self.assertEqual(stats.inserted, 1)

    def test_rows_with_missing_optional_fields_get_defaults(self):
        csv_path = self.tmp / "chat_history.csv"
        write_csv(csv_path, [
            ["m1", "2025-01-02 03:04:05 UTC", "", "account-one",
             "Short synthetic row", "", "https://example.invalid/chat/room-a"],
        ])

        stats = self.ingest(csv_path)

        self.assertEqual(stats.inserted, 1)
        conn = sqlite3.connect(self.db_path)
        row = conn.execute(
            "SELECT subreddit, channel_name, conversation_type, "
            "thread_parent_message_id, updated_at "
            "FROM messages JOIN conversations USING (conversation_id)"
        ).fetchone()
        self.assertEqual(row, ("", "https://example.invalid/chat/room-a", "", "", None))
        # channel_name fell back to the grouping key (channel_url)
        conv_name = conn.execute(
            "SELECT channel_name FROM conversations").fetchone()[0]
        self.assertEqual(conv_name, "https://example.invalid/chat/room-a")

    def test_row_without_message_id_is_skipped(self):
        csv_path = self.tmp / "chat_history.csv"
        write_csv(csv_path, [
            ["", "2025-01-02 03:04:05 UTC", "", "account-one",
             "Synthetic row without an id", "",
             "https://example.invalid/chat/room-a", "", "room-a", "direct"],
            ["m1", "2025-01-02 03:04:05 UTC", "", "account-one",
             "Synthetic row with an id", "",
             "https://example.invalid/chat/room-a", "", "room-a", "direct"],
        ])

        stats = self.ingest(csv_path)

        self.assertEqual(stats.inserted, 1)
        self.assertEqual(stats.skipped, 1)


class TimestampTests(IngestTestCase):
    def test_unparseable_date_stored_with_null_ts(self):
        csv_path = self.tmp / "chat_history.csv"
        write_csv(csv_path, [
            ["m1", "not a date", "", "account-one", "Synthetic timestamp case",
             "", "https://example.invalid/chat/room-a", "", "room-a", "direct"],
        ])

        self.ingest(csv_path)

        conn = sqlite3.connect(self.db_path)
        created_at, created_ts = conn.execute(
            "SELECT created_at, created_ts FROM messages").fetchone()
        self.assertEqual(created_at, "not a date")
        self.assertIsNone(created_ts)

    def test_empty_date_stored_with_null_ts(self):
        csv_path = self.tmp / "chat_history.csv"
        write_csv(csv_path, [
            ["m1", "", "", "account-one", "Synthetic empty timestamp",
             "", "https://example.invalid/chat/room-a", "", "room-a", "direct"],
        ])

        self.ingest(csv_path)

        conn = sqlite3.connect(self.db_path)
        created_ts = conn.execute(
            "SELECT created_ts FROM messages").fetchone()[0]
        self.assertIsNone(created_ts)


class IdempotencyTests(IngestTestCase):
    def test_reimport_same_file_is_idempotent(self):
        csv_path = self.tmp / "chat_history.csv"
        write_csv(csv_path, [
            ["m1", "2025-01-02 03:04:05 UTC", "", "account-one",
             "Synthetic stable message", "", "https://example.invalid/chat/room-a",
             "", "room-a", "direct"],
        ])

        first = self.ingest(csv_path)
        second = self.ingest(csv_path)

        self.assertEqual((first.inserted, first.updated, first.unchanged),
                         (1, 0, 0))
        self.assertEqual((second.inserted, second.updated, second.unchanged),
                         (0, 0, 1))

        conn = sqlite3.connect(self.db_path)
        self.assertEqual(
            conn.execute("SELECT count(*) FROM messages").fetchone()[0], 1)
        fts_hits = conn.execute(
            "SELECT count(*) FROM chat_fts WHERE chat_fts MATCH 'stable'"
        ).fetchone()[0]
        self.assertEqual(fts_hits, 1)

    def test_changed_message_updates_row_and_fts(self):
        old_csv = self.tmp / "old.csv"
        write_csv(old_csv, [
            ["m1", "2025-01-02 03:04:05 UTC", "", "account-one",
             "initial fixture message", "", "https://example.invalid/chat/room-a",
             "", "room-a", "direct"],
        ])
        new_csv = self.tmp / "new.csv"
        write_csv(new_csv, [
            ["m1", "2025-01-02 03:04:05 UTC", "2025-01-03 00:00:00 UTC",
             "account-one", "revised fixture message",
             "", "https://example.invalid/chat/room-a", "", "room-a", "direct"],
        ])

        self.ingest(old_csv)
        stats = self.ingest(new_csv)

        self.assertEqual(stats.inserted, 0)
        self.assertEqual(stats.updated, 1)
        self.assertEqual(stats.unchanged, 0)

        conn = sqlite3.connect(self.db_path)
        self.assertEqual(
            conn.execute("SELECT count(*) FROM messages").fetchone()[0], 1)
        self.assertEqual(
            conn.execute("SELECT message FROM messages").fetchone()[0],
            "revised fixture message")
        self.assertEqual(
            conn.execute("SELECT updated_at FROM messages").fetchone()[0],
            "2025-01-03 00:00:00")
        self.assertEqual(conn.execute(
            "SELECT count(*) FROM chat_fts WHERE chat_fts MATCH 'initial'"
        ).fetchone()[0], 0)
        self.assertEqual(conn.execute(
            "SELECT count(*) FROM chat_fts WHERE chat_fts MATCH 'revised'"
        ).fetchone()[0], 1)


class ZipTests(IngestTestCase):
    def test_ingests_from_zip_with_nested_folder(self):
        zip_path = self.tmp / "export.zip"
        with zipfile.ZipFile(zip_path, "w") as zf:
            zf.writestr(
                "fixture-export/checkfile.csv", "file,checksum\n")
            zf.writestr(
                "fixture-export/chat_history.csv",
                ",".join(HEADER) + "\n"
                "m1,2025-01-02 03:04:05 UTC,,account-one,synthetic zip note,,"
                "https://example.invalid/chat/room-a,,room-a,direct\n")
            zf.writestr(
                "fixture-export/posts.csv",
                "id,permalink,date,ip,subreddit,gildings,title,url,body\n")

        stats = self.ingest(zip_path)

        self.assertEqual(stats.files, 1)
        self.assertEqual(stats.inserted, 1)
        conn = sqlite3.connect(self.db_path)
        self.assertEqual(
            conn.execute("SELECT message FROM messages").fetchone()[0],
            "synthetic zip note")

    def test_ingests_split_parts_from_zip(self):
        zip_path = self.tmp / "export.zip"
        with zipfile.ZipFile(zip_path, "w") as zf:
            zf.writestr(
                "fixture-export/chat_history_1.csv",
                ",".join(HEADER) + "\n"
                "m1,2025-01-02 03:04:05 UTC,,account-one,first fixture note,,"
                "https://example.invalid/chat/room-a,,room-a,direct\n")
            zf.writestr(
                "fixture-export/chat_history_2.csv",
                ",".join(HEADER) + "\n"
                "m2,2025-01-02 03:05:05 UTC,,account-local,second fixture note,,"
                "https://example.invalid/chat/room-a,,room-a,direct\n")

        stats = self.ingest(zip_path)

        self.assertEqual(stats.files, 2)
        self.assertEqual(stats.inserted, 2)

    def test_directory_mode_finds_zips_inside(self):
        data_dir = self.tmp / "data"
        data_dir.mkdir()
        zip_path = data_dir / "export.zip"
        with zipfile.ZipFile(zip_path, "w") as zf:
            zf.writestr(
                "fixture-export/chat_history.csv",
                ",".join(HEADER) + "\n"
                "m1,2025-01-02 03:04:05 UTC,,account-one,from fixture zip,,"
                "https://example.invalid/chat/room-a,,room-a,direct\n")
        write_csv(data_dir / "chat_history.csv", [
            ["m2", "2025-01-02 04:04:05 UTC", "", "account-local",
             "from fixture file", "", "https://example.invalid/chat/room-a",
             "", "room-a", "direct"],
        ])

        stats = self.ingest(data_dir)

        self.assertEqual(stats.files, 2)
        self.assertEqual(stats.inserted, 2)


class ConversationGroupingTests(IngestTestCase):
    def test_empty_channel_url_falls_back_to_channel_name(self):
        csv_path = self.tmp / "chat_history.csv"
        write_csv(csv_path, [
            ["m1", "2025-01-02 03:04:05 UTC", "", "account-one",
             "Synthetic first group note", "", "", "topic-one",
             "synthetic group", "group"],
            ["m2", "2025-01-02 03:05:05 UTC", "", "account-two",
             "Synthetic second group note", "", "", "topic-one",
             "synthetic group", "group"],
        ])

        self.ingest(csv_path)

        conn = sqlite3.connect(self.db_path)
        self.assertEqual(
            conn.execute("SELECT count(*) FROM conversations").fetchone()[0],
            1)
        self.assertEqual(
            conn.execute("SELECT count(*) FROM messages").fetchone()[0], 2)


class DisplayNameTests(unittest.TestCase):
    """Conversation display names derived from participants and content."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.db_path = self.tmp / "chat.db"

    def make_export(self, rows, account_name="account-local"):
        """Build a mini export ZIP with statistics.csv + chat_history.csv."""
        zip_path = self.tmp / "export.zip"
        with zipfile.ZipFile(zip_path, "w") as zf:
            zf.writestr("export/statistics.csv",
                        f"statistic,value\naccount name,{account_name}\n")
            zf.writestr("export/chat_history.csv",
                        ",".join(HEADER) + "\n" + "\n".join(
                            ",".join(r) for r in rows) + "\n")
        return zip_path

    def msg(self, mid, ts, sender, body,
            url="https://example.invalid/chat/room-x",
            name="https://example.invalid/chat/room-x", ctype="direct"):
        return [mid, ts, "", sender, body, "", url, "", name, ctype]

    def get_names(self):
        conn = sqlite3.connect(self.db_path)
        try:
            return conn.execute(
                "SELECT conversation_id, display_name, me_username "
                "FROM conversations ORDER BY conversation_id").fetchall()
        finally:
            conn.close()

    def test_direct_chat_named_after_other_participant(self):
        rows = [
            self.msg("m1", "2025-01-02 03:04:05 UTC", "/u/account-local",
                     "Synthetic greeting"),
            self.msg("m2", "2025-01-02 04:04:05 UTC", "/u/account-other",
                     "Synthetic reply"),
        ]
        ingest.ingest_source(self.db_path, self.make_export(rows))
        names = self.get_names()
        self.assertEqual(names[0][1], "account-other")
        self.assertEqual(names[0][2], "/u/account-local")

    def test_deleted_other_named_deleted_user(self):
        rows = [
            self.msg("m1", "2025-01-02 03:04:05 UTC", "/u/account-local",
                     "Synthetic greeting"),
            self.msg("m2", "2025-01-02 04:04:05 UTC", "/u/[deleted]",
                     "Archived synthetic note"),
        ]
        ingest.ingest_source(self.db_path, self.make_export(rows))
        self.assertEqual(self.get_names()[0][1], "Deleted user")

    def test_me_only_chat_named_from_my_first_message(self):
        rows = [self.msg("m1", "2025-01-02 03:04:05 UTC", "/u/account-local",
                         "The launch checklist is ready")]
        ingest.ingest_source(self.db_path, self.make_export(rows))
        self.assertEqual(self.get_names()[0][1],
                         "The launch checklist is ready")

    def test_me_only_preview_truncates_long_messages(self):
        rows = [self.msg("m1", "2025-01-02 03:04:05 UTC", "/u/account-local",
                         "x" * 100)]
        ingest.ingest_source(self.db_path, self.make_export(rows))
        name = self.get_names()[0][1]
        self.assertEqual(len(name), 41)  # 40 chars + ellipsis
        self.assertTrue(name.endswith("…"))
        self.assertEqual(name, "x" * 40 + "…")

    def test_group_keeps_channel_name(self):
        rows = [
            self.msg("m1", "2025-01-02 03:04:05 UTC", "/u/account-one",
                     "Synthetic group note one", name="team-alpha",
                     ctype="private_group"),
            self.msg("m2", "2025-01-02 04:04:05 UTC", "/u/account-two",
                     "Synthetic group note two", name="team-alpha",
                     ctype="private_group"),
        ]
        ingest.ingest_source(self.db_path, self.make_export(rows))
        self.assertEqual(self.get_names()[0][1], "team-alpha")

    def test_fallback_without_me_detection_uses_top_speaker(self):
        # no statistics.csv: the dominant participant is treated as "me"
        rows = [
            self.msg("m1", "2025-01-02 03:04:05 UTC", "/u/account-one",
                     "Synthetic note a"),
            self.msg("m2", "2025-01-02 04:04:05 UTC", "/u/account-one",
                     "Synthetic note b"),
            self.msg("m3", "2025-01-02 05:04:05 UTC", "/u/account-two",
                     "Synthetic note c"),
        ]
        zip_path = self.tmp / "export.zip"
        with zipfile.ZipFile(zip_path, "w") as zf:
            zf.writestr("export/chat_history.csv",
                        ",".join(HEADER) + "\n" + "\n".join(
                            ",".join(r) for r in rows) + "\n")
        ingest.ingest_source(self.db_path, zip_path)
        names = self.get_names()
        # No statistics.csv: the heuristic picks the dominant participant
        # as "me" (most conversations, ties by message count), so the
        # conversation is named after the other participant.
        self.assertEqual(names[0][1], "account-two")
        self.assertEqual(names[0][2], "/u/account-one")

    def test_reingest_recomputes_display_name(self):
        rows = [self.msg("m1", "2025-01-02 03:04:05 UTC", "/u/account-local",
                         "Synthetic greeting")]
        ingest.ingest_source(self.db_path, self.make_export(rows))
        self.assertIn("Synthetic greeting", self.get_names()[0][1])


if __name__ == "__main__":
    unittest.main()
