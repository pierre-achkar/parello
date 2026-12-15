"""Usage stats, derived entirely from job history -- no new persistence."""

from __future__ import annotations

from datetime import date, datetime, timedelta

from fastapi import APIRouter

from ...jobs import JobStore
from ..deps import DictationHistoryStore, Store

router = APIRouter(tags=["insights"])

INSIGHTS_WINDOW_DAYS = 126  # 18 weeks, matching the daily-activity heatmap


def _dictation_days(history, since: date) -> list[tuple[date, int, float]]:
    """(local day, words, seconds) per dictation since `since`, newest first, bounded pages."""
    out: list[tuple[date, int, float]] = []
    before = None
    for _ in range(50):  # ponytail: 5000 dictations max, raise if heavy users hit it
        page = history.list(before=before, limit=100)
        for item in page["items"]:
            day = datetime.fromisoformat(item["created_at"].replace("Z", "+00:00")).astimezone().date()
            if day < since:
                return out
            words = len((item.get("final_text") or item.get("raw_text") or "").split())
            out.append((day, words, float(item.get("duration_s") or 0)))
        before = page["next_cursor"]
        if not before:
            break
    return out


def compute(store: JobStore, history=None) -> dict:
    jobs_all = store.list()
    done = [j for j in jobs_all if j.status == "done"]

    total_hours = round(sum(j.duration or 0 for j in done) / 3600, 1)
    transcript_only = sum(1 for j in done if j.mode == "transcribe")
    with_speakers = len(done) - transcript_only

    factors = [j.duration / j.elapsed for j in done if j.duration and j.elapsed > 0]
    avg_speed = round(sum(factors) / len(factors), 1) if factors else None

    live_count = sum(1 for j in jobs_all if j.origin == "live")
    upload_count = len(jobs_all) - live_count

    today = date.today()
    counts: dict[date, int] = {}
    for j in jobs_all:
        d = date.fromtimestamp(j.created_at)
        counts[d] = counts.get(d, 0) + 1

    days = [today - timedelta(days=i) for i in range(INSIGHTS_WINDOW_DAYS - 1, -1, -1)]
    daily = [{"date": d.isoformat(), "count": counts.get(d, 0)} for d in days]

    dictations = _dictation_days(history, days[0]) if history is not None else []
    words_by_day: dict[date, int] = {}
    for d, words, _ in dictations:
        words_by_day[d] = words_by_day.get(d, 0) + words
    active = {d for d in counts} | {d for d, _, _ in dictations}

    week_start = today - timedelta(days=6)
    week_jobs = [j for j in jobs_all if date.fromtimestamp(j.created_at) >= week_start]
    week_done = [j for j in week_jobs if j.status == "done"]
    week_dict = [x for x in dictations if x[0] >= week_start]
    week_words = sum(w for _, w, _ in week_dict)
    week_secs = sum(sec for _, _, sec in week_dict)
    minutes: dict[date, float] = {}
    for j in done:
        d = date.fromtimestamp(j.created_at)
        minutes[d] = minutes.get(d, 0) + (j.duration or 0) / 60
    week = {
        "dictation_words": week_words,
        "dictation_seconds": round(week_secs),
        "wpm": round(week_words / (week_secs / 60)) if week_secs >= 30 else None,
        "transcribed_hours": round(sum(j.duration or 0 for j in week_done) / 3600, 3),
        "meetings": sum(1 for j in week_done if j.origin == "live"),
        "imports": sum(1 for j in week_done if j.origin != "live"),
    }
    daily14 = [
        {"date": d.isoformat(), "dictation_words": words_by_day.get(d, 0),
         "transcribed_minutes": round(minutes.get(d, 0), 1)}
        for d in days[-14:]
    ]

    current_streak = 0
    for d in reversed(days):
        if d in active:
            current_streak += 1
        else:
            break

    longest_streak = running = 0
    for d in days:
        running = running + 1 if d in active else 0
        longest_streak = max(longest_streak, running)

    return {
        "total_hours": total_hours,
        "jobs_done": len(done),
        "jobs_transcript_only": transcript_only,
        "jobs_with_speakers": with_speakers,
        "avg_speed": avg_speed,
        "origin": {"live": live_count, "upload": upload_count},
        "daily": daily,
        "week": week,
        "daily14": daily14,
        "streak": {"current": current_streak, "longest": longest_streak},
    }



@router.get("/api/insights")
def insights(store: Store, history: DictationHistoryStore) -> dict:
    return compute(store, history)
