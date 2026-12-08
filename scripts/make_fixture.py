"""Generate a synthetic Reddit data-export ZIP for testing.

Produces a deterministic (seeded) export with realistic chat data:
multi-line bodies, emoji, URLs, quotes, unicode, thread replies, one
name-grouped channel (empty channel_url), split chat_history parts, and
distractor files (posts.csv, messages_archive.csv).

Usage:
    python3 scripts/make_fixture.py [output_zip]
    # default: data/fixture/export.zip
"""
from __future__ import annotations

import csv
import io
import random
import sys
import zipfile
from datetime import datetime, timedelta
from pathlib import Path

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

SEED_TEXTS = [
    "Synthetic fixture status: ready.",
    "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>",
    "literal [match] marker remains text",
    "Review topic-one before release.",
    "https://example.invalid/docs/item",
    "Synthetic emoji sample: ✅",
    "Which tool belongs in this fixture?",
    "A longer synthetic message with enough text for search snippets "
    "to wrap across lines while remaining clearly test data.",
    "line one\nline two\n\nand a fourth fixture line after a blank one",
    "The fixture includes a quoted phrase: \"sample text\".",
    "café au lait über alles 🎉",
    "Synthetic schedule note: 15:00 UTC.",
    "The fixture uses punctuation: (sample) [value] {item}.",
    "Example item near the test workspace.",
    "Fixture label: 'alpha'.",
    "Return to the synthetic test case.",
    "✅",
]

CONVERSATIONS = [
    # (channel_url, channel_name, type, participants, subreddit)
    ("https://example.invalid/chat/direct-1", "account-one", "direct",
     ["account-one", "account-local"], "topic-one"),
    ("https://example.invalid/chat/direct-2", "account-two", "direct",
     ["account-two", "account-local"], ""),
    ("https://example.invalid/chat/direct-3", "account-three", "direct",
     ["account-three", "account-local"], "topic-two"),
    ("https://example.invalid/chat/group-1", "team-alpha", "group",
     ["account-one", "account-two", "account-four", "account-five",
      "account-local"], "topic-three"),
    ("https://example.invalid/chat/group-2", "team-beta", "group",
     ["account-three", "account-five", "account-six", "account-local"],
     "topic-four"),
    ("https://example.invalid/chat/mod-1", "moderation-team", "mod",
     ["moderator-one", "moderator-two", "account-local"], "topic-one"),
    ("https://example.invalid/chat/direct-long", "account-four-history",
     "direct", ["account-four", "account-local"], ""),
    ("", "synthetic-name-group", "group",  # groups by channel_name instead
     ["account-five", "account-six", "account-local"], ""),
]


def fmt(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%d %H:%M:%S UTC")


def build_rows(rng: random.Random) -> list[list[str]]:
    rows: list[list[str]] = []
    msg_num = 0
    for chat_i, (url, name, ctype, people, subreddit) in \
            enumerate(CONVERSATIONS):
        # The long-history fixture gets many messages; others a handful to many
        count = 640 if "long" in name else rng.randint(12, 80)
        start = datetime(2023, 1, 15) + timedelta(days=chat_i * 40)
        dt = start
        last_id_in_thread = ""
        for _ in range(count):
            msg_num += 1
            if "long" in name and 100 <= _ < 106:
                dt = dt.replace(microsecond=0)
            else:
                dt += timedelta(hours=rng.uniform(0.5, 30))
            sender = rng.choice(people)
            text = rng.choice(SEED_TEXTS)
            if msg_num == 3:
                message_id = "fixture-msg-123"
            elif msg_num == 4:
                message_id = "msg.colon:1"
            else:
                message_id = f"fixture_msg_{msg_num:06d}"
            if rng.random() < 0.05:
                text += f" (edited v{rng.randint(1, 3)})"
            # occasional thread reply
            parent = last_id_in_thread if rng.random() < 0.15 else ""
            updated = fmt(dt + timedelta(minutes=3)) \
                if "(edited" in text else ""
            rows.append([
                message_id,
                fmt(dt),
                updated,
                sender,
                text,
                parent,
                url,
                subreddit,
                name,
                ctype,
            ])
            last_id_in_thread = rows[-1][0]
    return rows


def _csv_bytes(rows: list[list[str]]) -> bytes:
    """Serialize rows (plus header) to CSV bytes for the ZIP."""
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(HEADER)
    writer.writerows(rows)
    return buf.getvalue().encode("utf-8")


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    out = Path(args[0]) if args else Path("data/fixture/export.zip")
    out.parent.mkdir(parents=True, exist_ok=True)

    rng = random.Random(20250102)  # deterministic
    rows = build_rows(rng)

    # split rows into two parts like real big exports do
    mid = len(rows) // 2
    parts = [rows[:mid], rows[mid:]]

    root = "fixture-export/"
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zf:
        for i, part in enumerate(parts, start=1):
            zf.writestr(f"{root}chat_history_{i}.csv", _csv_bytes(part))
        # distractor files that must NOT be ingested
        zf.writestr(f"{root}posts.csv",
                    "id,permalink,date,ip,subreddit,gildings,title,url,body\n")
        zf.writestr(f"{root}messages_archive.csv",
                    "id,permalink,thread_id,date,ip,from,to,subject,body\n")
        zf.writestr(f"{root}checkfile.csv", "file,checksum\n")

    total = sum(len(p) for p in parts)
    print(f"wrote {out} ({total} messages, {len(CONVERSATIONS)} "
          f"conversations, {len(parts)} parts)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
