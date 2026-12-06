#!/usr/bin/env python3
"""Incrementally export Smart Desk native messages (source_key IS NULL) to Claude-compatible JSONL
so existing episodic-memory (epmem-all-watch / epmem-all-sync) and cockpit-fts index them automatically
without duplicating legacy imported messages.
"""
import datetime
import json
import os
import re
import sqlite3
import subprocess
import tempfile

DB_PATH = os.environ.get("SMART_DESK_DB", "/root/work/cockpit-lite/var/cockpit.db")
CURSOR_PATH = os.environ.get("SMART_DESK_EXPORT_CURSOR", "/root/work/cockpit-lite/var/memory-export-cursor.json")
OUT_DIR = os.environ.get("SMART_DESK_EXPORT_DIR", "/root/.claude/projects/-smart-desk")
SYNC_ALL_JS = "/opt/epmem-live/app/dist/sync-all.js"


def load_cursor() -> int:
    try:
        with open(CURSOR_PATH, "r", encoding="utf-8") as f:
            return int(json.load(f).get("last_row_id", 0))
    except Exception:
        return 0


def save_cursor(last_row_id: int) -> None:
    os.makedirs(os.path.dirname(CURSOR_PATH), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(CURSOR_PATH), prefix=".cursor-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump({"last_row_id": last_row_id}, f)
        os.replace(tmp, CURSOR_PATH)
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


def safe_name(chat_id: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]", "_", chat_id)


def main() -> None:
    if not os.path.exists(DB_PATH):
        return
    os.makedirs(OUT_DIR, exist_ok=True)
    last_row_id = load_cursor()

    conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True, timeout=15)
    try:
        rows = conn.execute(
            """
            SELECT m.row_id, m.id, m.chat_id, m.role, m.text, m.created_at, m.sender_kind, c.cwd
            FROM messages m
            LEFT JOIN chats c ON c.id = m.chat_id
            WHERE m.source_key IS NULL
              AND m.bridge_staging <> 2
              AND m.row_id > ?
              AND trim(m.text) != ''
            ORDER BY m.row_id ASC
            """,
            (last_row_id,),
        ).fetchall()
    finally:
        conn.close()

    if not rows:
        return

    grouped: dict[str, list[str]] = {}
    max_row_id = last_row_id
    for row_id, msg_id, chat_id, role, text, created_at, sender_kind, cwd in rows:
        max_row_id = max(max_row_id, int(row_id))
        if role not in ("user", "assistant"):
            continue
        ts = datetime.datetime.fromtimestamp(int(created_at) / 1000.0, tz=datetime.timezone.utc).isoformat().replace("+00:00", "Z")
        if role == "user":
            record = {
                "type": "user",
                "uuid": msg_id,
                "timestamp": ts,
                "sessionId": chat_id,
                "cwd": cwd or "/root/work/cockpit-lite/var/default-cwd",
                "message": {"role": "user", "content": text},
            }
        else:
            record = {
                "type": "assistant",
                "uuid": msg_id,
                "timestamp": ts,
                "sessionId": chat_id,
                "cwd": cwd or "/root/work/cockpit-lite/var/default-cwd",
                "message": {"id": msg_id, "role": "assistant", "content": [{"type": "text", "text": text}]},
            }
        grouped.setdefault(chat_id, []).append(json.dumps(record, ensure_ascii=False))

    written: list[str] = []
    for chat_id, lines in grouped.items():
        target = os.path.join(OUT_DIR, f"{safe_name(chat_id)}.jsonl")
        with open(target, "a", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")
        written.append(target)

    save_cursor(max_row_id)
    print(f"exported={len(rows)} chats={len(grouped)} cursor={max_row_id}")

    if written and os.path.exists(SYNC_ALL_JS):
        env = os.environ.copy()
        env.setdefault("EPISODIC_MEMORY_CONFIG_DIR", "/var/lib/epmem-all/data")
        env.setdefault("EPMEM_SOCKET_PATH", "/run/epmem/search.sock")
        env.setdefault("NODE_PATH", "/opt/epmem-live/app/node_modules")
        script = (
            "const files = JSON.parse(process.argv[1]);"
            "import('/opt/epmem-live/app/dist/sync-all.js')"
            ".then(m => m.runSync({ files, ignoreHuman: true }))"
            ".catch(e => { console.error(e); process.exitCode = 1; });"
        )
        subprocess.run(
            ["/usr/bin/node", "-e", script, json.dumps(written)],
            env=env,
            timeout=120,
            check=False,
        )


if __name__ == "__main__":
    main()
