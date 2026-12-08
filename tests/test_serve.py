"""Integration tests for the local Reddit chat search server."""
import csv
import http.client
import json
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from urllib.parse import urlencode, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import ingest  # noqa: E402
import serve  # noqa: E402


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


def write_csv(path, rows):
    with open(path, "w", newline="", encoding="utf-8") as f:
        writer = csv.writer(f)
        writer.writerow(HEADER)
        writer.writerows(rows)


def ensure_placeholder_web():
    """Create a tiny static entry point without replacing a frontend file."""
    web_root = Path(__file__).resolve().parent.parent / "web"
    web_root.mkdir(exist_ok=True)
    index = web_root / "index.html"
    if not index.exists():
        index.write_text(
            "<!doctype html><html><body>Reddit chat search</body></html>\n",
            encoding="utf-8",
        )
    return index


def request_raw(url, method="GET"):
    """Request a localhost URL and return status, headers, and raw body."""
    parsed = urlsplit(url)
    if parsed.scheme != "http" or parsed.hostname != "127.0.0.1":
        raise ValueError("tests may only open localhost HTTP URLs")
    connection = http.client.HTTPConnection(parsed.hostname, parsed.port,
                                            timeout=5)
    path = parsed.path
    if parsed.query:
        path += "?" + parsed.query
    try:
        connection.request(method, path)
        response = connection.getresponse()
        headers = {name.lower(): value for name, value in response.getheaders()}
        return response.status, headers, response.read()
    finally:
        connection.close()


def request_json(url, method="GET"):
    """Request a JSON API URL, failing on wrong content type or body shape."""
    status, headers, raw = request_raw(url, method)
    if not headers.get("content-type", "").startswith("application/json"):
        raise AssertionError(
            f"expected JSON content type, got {headers.get('content-type')!r}"
        )
    try:
        body = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise AssertionError(
            f"expected JSON response, got {headers.get('content-type')!r}"
        ) from exc
    if not isinstance(body, dict):
        raise AssertionError(f"expected JSON object, got {type(body).__name__}")
    return status, body


class ServeTestCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.index_path = ensure_placeholder_web()
        cls.tmp = tempfile.TemporaryDirectory()
        cls.tmp_path = Path(cls.tmp.name)
        cls.db_path = cls.tmp_path / "chat.db"
        csv_path = cls.tmp_path / "chat_history.csv"
        write_csv(csv_path, [
            ["m1", "2025-01-01 10:00:00 UTC", "", "account-one",
             "fixture greeting chat", "", "https://example.invalid/chat/room-a",
             "topic-a", "Alpha", "direct"],
            ["m2", "2025-01-02 11:00:00 UTC", "", "account-two",
             "fixture greeting note", "", "https://example.invalid/chat/room-a",
             "topic-a", "Alpha", "direct"],
            ["m3", "2025-01-03 12:00:00 UTC", "", "account-one",
             "exact phrase marker", "m2", "https://example.invalid/chat/room-a",
             "topic-a", "Alpha", "direct"],
            ["m4", "2025-02-01 10:00:00 UTC", "", "account-three",
             "other synthetic topic", "", "https://example.invalid/chat/room-b",
             "topic-b", "Beta", "group"],
            ["m5", "2025-02-02 11:00:00 UTC", "", "account-four",
             "greeting world", "", "https://example.invalid/chat/room-b",
             "topic-b", "Beta", "group"],
            ["m6", "2025-03-01 12:00:00 UTC", "", "account-one",
             "latest phrase", "", "https://example.invalid/chat/room-c",
             "topic-c", "Gamma", "group"],
            ["m7", "2025-03-02 13:00:00 UTC", "", "account-five",
             "newest greeting", "", "https://example.invalid/chat/room-c",
             "topic-c", "Gamma", "group"],
            ["m8", "2025-03-03 14:00:00 UTC", "", "account-five",
             "greeting greeting greeting", "", "https://example.invalid/chat/room-c",
             "topic-c", "Gamma", "group"],
        ])
        ingest.ingest_source(cls.db_path, csv_path)
        cls.server = serve.make_server(cls.db_path, port=0)
        cls.thread = threading.Thread(target=cls.server.serve_forever,
                                      daemon=True)
        cls.thread.start()
        cls.base_url = f"http://127.0.0.1:{cls.server.server_port}"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=5)
        cls.tmp.cleanup()

    def get_json(self, path, **params):
        query = urlencode(params)
        url = self.base_url + path + ("?" + query if query else "")
        return request_json(url)

    def get_conversations(self):
        status, body = self.get_json("/api/conversations")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        return body["data"]


class SearchTests(ServeTestCase):
    def test_fts_phrase_browse_pagination_and_match_count(self):
        status, body = self.get_json("/api/search", q="phrase")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertEqual({r["message_id"] for r in body["data"]["results"]},
                         {"m3", "m6"})
        self.assertEqual(body["data"]["match_count"], 2)
        self.assertIn("[match]", body["data"]["results"][0]["snippet"])
        self.assertIn("[/match]", body["data"]["results"][0]["snippet"])
        self.assertIn("query_time_ms", body["data"])

        status, body = self.get_json("/api/search", q='"exact phrase"')
        self.assertEqual(status, 200)
        self.assertEqual([r["message_id"] for r in body["data"]["results"]],
                         ["m3"])

        status, body = self.get_json("/api/search", q="", limit=2, offset=1)
        self.assertEqual(status, 200)
        self.assertEqual([r["message_id"] for r in body["data"]["results"]],
                         ["m7", "m6"])
        self.assertNotIn("[match]", body["data"]["results"][0]["snippet"])
        self.assertNotIn("[/match]", body["data"]["results"][0]["snippet"])
        self.assertEqual(body["data"]["match_count"], 8)

    def test_search_filters_both_dates_conversation_and_username(self):
        conversations = self.get_conversations()
        alpha_id = next(c["conversation_id"] for c in conversations
                        if c["channel_name"] == "Alpha")
        status, body = self.get_json(
            "/api/search", conversation=alpha_id, username="account-one",
            **{"from": "2025-01-01", "to": "2025-01-31"})
        self.assertEqual(status, 200)
        results = body["data"]["results"]
        self.assertEqual([r["message_id"] for r in results], ["m3", "m1"])
        self.assertEqual(body["data"]["match_count"], 2)

    def test_search_relevance_ordering(self):
        status, body = self.get_json("/api/search", q="greeting")
        self.assertEqual(status, 200)
        ids = [r["message_id"] for r in body["data"]["results"]]
        self.assertLess(ids.index("m8"), ids.index("m1"))
        self.assertEqual(body["data"]["match_count"], 5)

    def test_search_filters_and_pagination_apply_to_fts_results(self):
        status, body = self.get_json(
            "/api/search", q="phrase", username="account-one", limit=1, offset=1)
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["data"]["match_count"], 2)
        self.assertEqual(
            [result["message_id"] for result in body["data"]["results"]],
            ["m3"],
        )

    def test_search_recovers_from_unbalanced_quote_and_rejects_bad_limit(self):
        status, body = self.get_json("/api/search", q='"unbalanced')
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["data"]["match_count"], 0)

        status, body = self.get_json("/api/search", limit="many")
        self.assertEqual(status, 400)
        self.assertFalse(body["ok"])


class ConversationTests(ServeTestCase):
    def test_conversations_have_fields_participants_and_sorting(self):
        conversations = self.get_conversations()
        self.assertEqual([c["channel_name"] for c in conversations],
                         ["Gamma", "Beta", "Alpha"])
        expected = {
            "conversation_id", "channel_key", "channel_url", "channel_name",
            "conversation_type", "subreddit", "message_count", "first_ts",
            "last_ts", "participants",
        }
        self.assertTrue(expected.issubset(conversations[0]))
        gamma = conversations[0]
        self.assertEqual(gamma["participants"], ["account-five", "account-one"])
        self.assertEqual(gamma["message_count"], 3)
        self.assertEqual(gamma["subreddit"], "topic-c")

    def test_conversation_pagination(self):
        status, body = self.get_json("/api/conversations", limit=1, offset=1)
        self.assertEqual(status, 200)
        self.assertEqual(len(body["data"]), 1)
        self.assertEqual(body["data"][0]["channel_name"], "Beta")


class MessageTests(ServeTestCase):
    def setUp(self):
        self.conversations = self.get_conversations()
        self.alpha_id = next(c["conversation_id"] for c in self.conversations
                             if c["channel_name"] == "Alpha")

    def test_messages_are_ascending_and_bounds_are_exclusive(self):
        status, body = self.get_json(
            f"/api/conversations/{self.alpha_id}/messages")
        self.assertEqual(status, 200)
        self.assertEqual(body["data"]["message_count"], 3)
        self.assertEqual([m["message_id"] for m in body["data"]["messages"]],
                         ["m1", "m2", "m3"])
        timestamps = [m["created_ts"] for m in body["data"]["messages"]]

        status, body = self.get_json(
            f"/api/conversations/{self.alpha_id}/messages",
            before=timestamps[2], before_id="m3")
        self.assertEqual(status, 200)
        self.assertEqual([m["message_id"] for m in body["data"]["messages"]],
                         ["m1", "m2"])

        status, body = self.get_json(
            f"/api/conversations/{self.alpha_id}/messages",
            after=timestamps[0], after_id="m1")
        self.assertEqual(status, 200)
        self.assertEqual([m["message_id"] for m in body["data"]["messages"]],
                         ["m2", "m3"])

    def test_initial_page_is_newest_and_compound_cursor_is_stable(self):
        status, body = self.get_json(
            f"/api/conversations/{self.alpha_id}/messages", limit=2)
        self.assertEqual(status, 200)
        self.assertEqual([m["message_id"] for m in body["data"]["messages"]],
                         ["m2", "m3"])

    def test_invalid_message_parameters(self):
        for params in (
            {"before": "bad"}, {"after": "bad"},
            {"before_id": "m1"}, {"after_id": "m1"},
            {"before": "1", "after": "2"},
        ):
            status, body = self.get_json(
                f"/api/conversations/{self.alpha_id}/messages", **params)
            self.assertEqual(status, 400)
            self.assertFalse(body["ok"])

    def test_unknown_conversation_is_not_found(self):
        status, body = self.get_json("/api/conversations/999999/messages")
        self.assertEqual(status, 404)
        self.assertFalse(body["ok"])


class CursorContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.tmp_path = Path(cls.tmp.name)
        cls.db_path = cls.tmp_path / "chat.db"
        csv_path = cls.tmp_path / "chat_history.csv"
        rows = []
        for index in range(125):
            second = index // 5
            rows.append([
                f"msg-{index:03d}",
                f"2025-01-01 00:00:{second:02d} UTC", "", "account-local",
                str(index), "", "https://example.invalid/chat/room-long", "",
                "room-long", "direct",
            ])
        write_csv(csv_path, rows)
        ingest.ingest_source(cls.db_path, csv_path)
        cls.server = serve.make_server(cls.db_path, port=0)
        cls.thread = threading.Thread(target=cls.server.serve_forever,
                                      daemon=True)
        cls.thread.start()
        cls.base_url = f"http://127.0.0.1:{cls.server.server_port}"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=5)
        cls.tmp.cleanup()

    def get_messages(self, **params):
        query = urlencode(params)
        url = self.base_url + "/api/conversations/1/messages?" + query
        status, body = request_json(url)
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        return body["data"]["messages"]

    def test_newest_initial_page_and_compound_cursors_cover_every_message(self):
        newest = self.get_messages(limit=10)
        self.assertEqual([message["message_id"] for message in newest],
                         [f"msg-{index:03d}" for index in range(115, 125)])

        older = []
        page = self.get_messages(limit=7)
        while page:
            older.extend(page)
            first = page[0]
            page = self.get_messages(
                limit=7, before=first["created_ts"],
                before_id=first["message_id"])
        self.assertEqual(
            sorted(message["message_id"] for message in older),
            [f"msg-{index:03d}" for index in range(125)],
        )
        self.assertEqual(len({message["message_id"] for message in older}),
                         125)

        newer = []
        page = self.get_messages(
            limit=7, after=0, after_id="msg-000")
        while page:
            newer.extend(page)
            last = page[-1]
            page = self.get_messages(
                limit=7, after=last["created_ts"],
                after_id=last["message_id"])
        self.assertEqual(
            sorted(message["message_id"] for message in newer),
            [f"msg-{index:03d}" for index in range(125)],
        )
        self.assertEqual(len({message["message_id"] for message in newer}),
                         125)


class StatsAndStaticTests(ServeTestCase):
    def test_stats_match_database(self):
        status, body = self.get_json("/api/stats")
        self.assertEqual(status, 200)
        self.assertEqual(body["data"]["messages"], 8)
        self.assertEqual(body["data"]["conversations"], 3)
        self.assertEqual(body["data"]["participants"], 5)
        self.assertIsNotNone(body["data"]["first_ts"])
        self.assertIsNotNone(body["data"]["last_ts"])
        self.assertNotIn("db_path", body["data"])

    def test_error_paths_methods_and_static_headers(self):
        for path in (
            "/api/search?conversation=bad",
            "/api/search?from=not-a-date",
            "/api/conversations/not-an-id/messages",
        ):
            status, body = self.get_json(path)
            self.assertIn(status, (400, 404))
            self.assertFalse(body["ok"])

        status, headers, body = request_raw(self.base_url + "/",
                                             method="HEAD")
        self.assertEqual(status, 200)
        self.assertEqual(body, b"")
        self.assertEqual(headers["content-type"], "text/html; charset=utf-8")
        self.assertEqual(headers["x-content-type-options"], "nosniff")
        self.assertNotIn("cache-control", headers)

        status, headers, body = request_raw(self.base_url + "/api/stats",
                                            method="POST")
        self.assertEqual(status, 405)
        self.assertEqual(headers["content-type"],
                         "application/json; charset=utf-8")
        self.assertEqual(json.loads(body)["ok"], False)

    def test_static_root_traversal_dotfiles_and_unknown_api(self):
        status, headers, body = request_raw(self.base_url + "/")
        self.assertEqual(status, 200)
        self.assertIn(b"<!doctype html>", body.lower())
        self.assertEqual(headers["content-type"], "text/html; charset=utf-8")
        self.assertEqual(headers["x-content-type-options"], "nosniff")

        status, headers, body = request_raw(self.base_url + "/app.js")
        self.assertEqual(status, 200)
        self.assertIn(b"const API_BASE", body)
        self.assertEqual(headers["content-type"],
                         "application/javascript; charset=utf-8")
        self.assertEqual(headers["cache-control"], "public, max-age=3600")
        self.assertEqual(headers["x-content-type-options"], "nosniff")

        for path in ("/..%2Fetc%2Fpasswd", "/.secret"):
            status, headers, body = request_raw(self.base_url + path)
            self.assertEqual(status, 404)
            self.assertEqual(json.loads(body)["ok"], False)
            self.assertEqual(headers["x-content-type-options"], "nosniff")

        status, body = self.get_json("/api/not-a-route")
        self.assertEqual(status, 404)
        self.assertFalse(body["ok"])


class FtsQuerySanitizerTests(unittest.TestCase):
    """User queries with punctuation must search, not 400."""

    SAN_URL = "https://example.invalid/chat/synthetic"

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.db_path = self.tmp / "chat.db"
        ensure_placeholder_web()
        # corpus covering the problem cases
        rows = [
            ["s1", "2025-01-02 03:04:05 UTC", "", "account-one",
             "Fixture don't token sample", "", self.SAN_URL, "",
             self.SAN_URL, "direct"],
            ["s2", "2025-01-03 03:04:05 UTC", "", "account-two",
             "Fixture why? punctuation sample", "", self.SAN_URL, "",
             self.SAN_URL, "direct"],
            ["s3", "2025-01-04 03:04:05 UTC", "", "account-three",
             "Fixture sample/path token", "",
             self.SAN_URL, "", self.SAN_URL, "direct"],
            ["s4", "2025-01-05 03:04:05 UTC", "", "account-one",
             "Fixture e-mail token for account-local :)", "",
             self.SAN_URL, "", self.SAN_URL, "direct"],
            ["s5", "2025-01-06 03:04:05 UTC", "", "account-two",
             "fixture greeting world", "", self.SAN_URL, "",
             self.SAN_URL, "direct"],
        ]
        write_csv(self.tmp / "chat_history.csv", rows)
        ingest.ingest_source(
            self.db_path, self.tmp / "chat_history.csv")
        self.server = serve.make_server(self.db_path, port=0)
        self.addCleanup(self.server.shutdown)
        self.addCleanup(self.server.server_close)
        self.thread = threading.Thread(
            target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base_url = f"http://127.0.0.1:{self.server.server_port}"

    def search(self, query):
        status, body = request_json(
            self.base_url + "/api/search?" + urlencode({"q": query}))
        return status, body

    def assert_finds(self, query, expected_count):
        status, body = self.search(query)
        self.assertEqual(status, 200, f"{query!r}: {body}")
        self.assertTrue(body["ok"], f"{query!r}: {body}")
        self.assertEqual(
            body["data"]["match_count"], expected_count,
            f"{query!r} -> {body['data']['match_count']} != {expected_count}")

    def test_plain_words(self):
        self.assert_finds("greeting", 1)

    def test_words_with_apostrophes(self):
        # tokenizer splits don't -> don + t; a quoted "don't" also matches
        self.assert_finds("don't", 1)

    def test_words_with_question_mark(self):
        self.assert_finds("why?", 1)  # punctuation is inert; only s2 has why

    def test_words_with_slashes(self):
        # A slash-separated fixture term tokenizes as two words; the phrase
        # matches the same token sequence
        self.assert_finds("sample/path", 1)

    def test_words_with_hyphens(self):
        self.assert_finds("e-mail", 1)

    def test_emoticons(self):
        # :) tokenizes to a smiley token? Actually the unicode tokenizer
        # drops pure punctuation; match_count 0 but MUST NOT 400.
        status, body = self.search(":)")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])

    def test_query_with_operators_still_works(self):
        self.assert_finds("greeting world", 1)

    def test_phrase_query(self):
        self.assert_finds('"greeting world"', 1)

    def test_prefix_query(self):
        self.assert_finds("greet*", 1)

    def test_exclusion_query(self):
        self.assert_finds("greeting -world", 0)

    def test_exclusion_phrase_and_multiple_exclusions(self):
        self.assert_finds('-"greeting world"', 4)
        self.assert_finds("-greeting -why", 3)

    def test_bare_embedded_quote_is_escaped(self):
        # The tokenizer treats the quote as punctuation, but FTS5 must not
        # parse it as an unterminated query delimiter. The escaped query is
        # still tokenized normally, so this spelling has no matching phrase.
        match_query, exclusion_query = serve._prepare_fts_query(
            'sample/pa"th')
        self.assertEqual(match_query, '"sample/pa""th"')
        self.assertIsNone(exclusion_query)
        status, body = self.search('sample/pa"th')
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["data"]["match_count"], 0)

    def test_garbage_punctuation_alone_does_not_error(self):
        for q in ["????", "***", "()", "///", "!!!", "space-dot", "-", "?"]:
            status, body = self.search(q)
            self.assertEqual(status, 200, f"{q!r}: {body}")
            self.assertTrue(body["ok"], f"{q!r}: {body}")
            self.assertEqual(body["data"]["match_count"], 0,
                             f"{q!r}: {body}")
            self.assertEqual(body["data"]["results"], [], f"{q!r}: {body}")

    def test_unbalanced_quote_recovers(self):
        # previously a hard 400; now sanitize to a safe query
        status, body = self.search('"greeting')
        self.assertEqual(status, 200, f"{body}")

    def test_quoted_operator_word_is_searchable(self):
        # OR is FTS syntax; a quoted "OR" is just a word
        status, body = self.search('"OR"')
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])


if __name__ == "__main__":
    unittest.main()
