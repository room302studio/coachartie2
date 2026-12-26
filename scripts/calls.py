#!/usr/bin/env python3
"""What happened on Artie's phone calls (packages/artie/src/shared/call-log.ts). Read-only. On the VPS:

    scripts/calls.py       # the last 3
    scripts/calls.py 20
"""
import datetime
import json
import os
import sqlite3
import statistics
import subprocess
import sys
import time

DATA = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data")
DB = os.environ.get("DATABASE_PATH", os.path.join(DATA, "coachartie.db"))
BAD = {"dial_refused", "gave_up", "not_reached", "crashed", "outcome_unknown", "prompt_failed", "reply_failed", "twilio_error"}
AFTER_MS = 10 * 60_000


def clock(ms):
    return datetime.datetime.fromtimestamp(ms / 1000).strftime("%H:%M:%S")


def line(ms, event, detail, bad=False):
    mark = "○"
    if bad:
        mark = "◆"
    facts = "  ".join("%s=%s" % (k, v) for k, v in detail.items() if v is not None)
    print("  %s %s  %-15s %s" % (mark, clock(ms), event.replace("_", " "), facts))


def ahead():
    """Would a call go through right now, and when is the next one?"""
    try:
        busy = json.load(open(os.path.join(os.path.dirname(DB), "owner-busy.json")))
        age = int((time.time() - busy["at"]) / 60)
        state = "fresh"
        if age >= 30:
            state = "TOO OLD, he won't call EJ"
        print("calendar   %d min old, %s" % (age, state))
    except (OSError, ValueError, KeyError):
        print("calendar   missing, he won't call EJ")
    cron = subprocess.run(["crontab", "-l"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout.decode()
    for row in cron.splitlines():
        if "call-person.sh" in row and not row.startswith("#"):
            print("scheduled  %s (minute hour day month weekday)" % " ".join(row.split()[:5]))


def show(db, run):
    events = db.execute("SELECT ts, user_id, event, detail FROM call_events WHERE run = ? ORDER BY id", (run,)).fetchall()
    user = events[0][1]
    name = db.execute(
        "SELECT display_name FROM user_identities WHERE discord_id = ? OR 'person-' || id = ?", (user, user)).fetchone()
    day = datetime.datetime.fromtimestamp(events[0][0] / 1000).strftime("%a %b %d")
    print("\n%s  %s  run %s" % (day, (name or ["someone"])[0], run))
    first_words = []
    for ts, _, event, text in events:
        detail = json.loads(text)
        if event == "replied":
            first_words.append(detail["firstWordMs"])
        bad = event in BAD or detail.get("ok") is False or detail.get("queued") is False
        line(ts, event, detail, bad)
    # His tools in the turn after the call come from the tool ledger.
    for ts, _, event, text in events:
        if event == "after_call":
            rows = db.execute(
                "SELECT ts, tool, action, outcome, duration_ms FROM tool_call_ledger "
                "WHERE user_id = ? AND ts BETWEEN ? AND ? ORDER BY ts", (user, ts, ts + AFTER_MS))
            for at, tool, action, outcome, ms in rows:
                line(at, "after: " + tool, {"action": action, "outcome": outcome, "ms": ms}, outcome != "ok")
    if first_words:
        print("  first word: typical %d ms, slowest %d ms, %d replies"
              % (statistics.median(first_words), max(first_words), len(first_words)))


def main():
    count = int((sys.argv[1:] or ["3"])[0])
    db = sqlite3.connect("file:%s?mode=ro" % os.path.abspath(DB), uri=True)
    ahead()
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name = 'call_events'").fetchone():
        print("\nno calls logged yet")
        return
    runs = db.execute("SELECT run FROM call_events GROUP BY run ORDER BY max(id) DESC LIMIT ?", (count,)).fetchall()
    for (run,) in reversed(runs):
        show(db, run)


main()
