"""Owner-authorized Telegram group history reader. No sending, joining, or private chat reads."""
import argparse
import asyncio
import getpass
import json
import os
from pathlib import Path
import re
import sys
from datetime import datetime, timedelta, timezone

HOME = Path(os.environ.get("SNARKROUTE_RADAR_TELEGRAM_HOME") or Path(os.environ.get("LOCALAPPDATA") or Path.home()) / "SnarkRoute" / "TechRadarTelegram")
CONFIG = HOME / "config.json"
SESSION = HOME / "reader.session"
HANDLE = re.compile(r"^(?:[A-Za-z][A-Za-z0-9_]{3,31}|c/[1-9][0-9]{0,14})$")
URL = re.compile(r"https?://[^\s<>\"']+", re.I)
LIMIT = 100

def output(obj):
    print(json.dumps(obj, ensure_ascii=False), flush=True)

def config():
    if not CONFIG.is_file() or not SESSION.is_file():
        raise RuntimeError("NOT_CONFIGURED")
    return json.loads(CONFIG.read_text(encoding="utf-8"))

def client_for(c):
    from telethon import TelegramClient
    return TelegramClient(str(SESSION), int(c["api_id"]), c["api_hash"], flood_sleep_threshold=0, request_retries=1, connection_retries=1, receive_updates=False)

async def group(client, handle):
    from telethon.tl.types import Channel
    if handle.startswith("c/"):
        from telethon.tl.types import PeerChannel
        group_id = int(handle[2:])
        try:
            entity = await client.get_entity(PeerChannel(group_id))
        except ValueError:
            # Populate the normal entity cache from this account’s dialogs; no other chat history is read.
            entity = None
            async for dialog in client.iter_dialogs():
                candidate = dialog.entity
                if isinstance(candidate, Channel) and candidate.id == group_id:
                    entity = candidate
                    break
            if entity is None:
                raise RuntimeError("NOT_MEMBER")
    else:
        entity = await client.get_entity(handle)
    if not isinstance(entity, Channel) or not entity.megagroup:
        raise RuntimeError("NOT_GROUP")
    # No auto-join: the account must already belong to the selected group.
    if getattr(entity, "left", True):
        raise RuntimeError("NOT_MEMBER")
    from telethon.tl.functions.channels import GetParticipantRequest
    from telethon.errors import UserNotParticipantError
    from telethon.tl.types import ChannelParticipantLeft, ChannelParticipantBanned
    try:
        membership = (await client(GetParticipantRequest(entity, await client.get_input_entity("me")))).participant
    except UserNotParticipantError:
        raise RuntimeError("NOT_MEMBER") from None
    if isinstance(membership, ChannelParticipantLeft) or (isinstance(membership, ChannelParticipantBanned) and membership.left):
        raise RuntimeError("NOT_MEMBER")
    return entity

def links(m):
    from telethon.tl.types import MessageEntityTextUrl
    found = list(URL.findall(getattr(m, "raw_text", None) or ""))
    for e in getattr(m, "entities", None) or []:
        if isinstance(e, MessageEntityTextUrl):
            found.append(e.url)
    return list(dict.fromkeys(u.rstrip(".,;!?)]}") for u in found if u.lower().startswith(("http://", "https://"))))[:20]

async def read(handle, cursor):
    if not HANDLE.fullmatch(handle):
        raise RuntimeError("INVALID_HANDLE")
    c = config()
    if handle.lower() not in [str(x).lower() for x in c.get("allowed_groups", [])]:
        raise RuntimeError("GROUP_NOT_ALLOWED")
    client = client_for(c)
    await client.connect()
    try:
        if not await client.is_user_authorized():
            raise RuntimeError("LOGIN_REQUIRED")
        entity = await group(client, handle)
        cutoff = datetime.now(timezone.utc) - timedelta(days=3)
        kwargs = {"min_id": cursor} if cursor else {"offset_date": cutoff}
        rows = []
        async for m in client.iter_messages(entity, limit=LIMIT + 1, reverse=True, **kwargs):
            if m.id <= cursor:
                continue
            rows.append({"id": m.id, "date": m.date.isoformat() if m.date else None, "text": (getattr(m, "raw_text", None) or "")[:1500], "links": links(m)})
        more = len(rows) > LIMIT
        rows = rows[:LIMIT]
        output({"ok": True, "title": entity.title, "messages": rows, "cursor": max([cursor] + [m["id"] for m in rows]), "more": more})
    finally:
        await client.disconnect()

async def login(handle):
    if not HANDLE.fullmatch(handle):
        raise RuntimeError("INVALID_HANDLE")
    HOME.mkdir(parents=True, exist_ok=True)
    if CONFIG.exists():
        c = json.loads(CONFIG.read_text(encoding="utf-8"))
    else:
        c = {"api_id": int(input("Telegram API ID (my.telegram.org): ").strip()), "api_hash": getpass.getpass("Telegram API hash: ").strip(), "allowed_groups": []}
        if not c["api_hash"]:
            raise RuntimeError("API_HASH_REQUIRED")
    client = client_for(c)
    try:
        await client.start()
        entity = await group(client, handle)
        c["allowed_groups"] = sorted(set(c.get("allowed_groups", []) + [handle.lower()]))
        tmp = CONFIG.with_suffix(".tmp")
        tmp.write_text(json.dumps(c), encoding="utf-8")
        os.replace(tmp, CONFIG)
        print("Authorized for group:", entity.title)
    finally:
        await client.disconnect()

def main():
    p = argparse.ArgumentParser()
    p.add_argument("mode", choices=["read", "login"])
    p.add_argument("handle")
    p.add_argument("--cursor", type=int, default=0)
    a = p.parse_args()
    try:
        if a.mode == "login":
            asyncio.run(login(a.handle))
        else:
            asyncio.run(read(a.handle, max(0, a.cursor)))
    except Exception as e:
        # Never print arbitrary exception strings: auth material or phone may occur in them.
        code = str(e) if isinstance(e, RuntimeError) and re.fullmatch(r"[A-Z_]+", str(e)) else type(e).__name__
        if a.mode == "read":
            output({"ok": False, "error": code})
        else:
            print("Setup failed:", code)
        return 1
    return 0

if __name__ == "__main__":
    sys.exit(main())
