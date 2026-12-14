"""CLI entrypoint: python -m pipeline [--month YYYY-MM ...] [--skip-statgen] [--skip-custom]."""
from __future__ import annotations

import argparse
import calendar
import re
import tomllib
from datetime import date, timedelta

from . import DATA, FEEDS_TOML
from .fetch import fetch_shared_pool
from .output import write_feed_month, write_feeds_manifest
from .score import embed_papers, load_embedding_model, save_shared_pool, score_feed
from .state import load_user_state
from .sync_statgen import sync_statgen


def default_months(today: date) -> list[str]:
    """Always refresh the current month (weekly in-progress preview); also build/refresh previous month if unlisted or <= 14th."""
    cur = today.strftime("%Y-%m")
    prev = (today.replace(day=1) - timedelta(days=1)).strftime("%Y-%m")
    # Build previous month if it's early in the month (<= 14th) or missing from custom feeds
    months = []
    if today.day <= 14 or not (DATA / "funcgen" / f"{prev}.json").exists():
        months.append(prev)
    months.append(cur)
    return months


def month_bounds(month: str, today: date) -> tuple[date, date, bool]:
    year, mon = map(int, month.split("-"))
    last_day = date(year, mon, calendar.monthrange(year, mon)[1])
    start = date(year, mon, 1)
    end = min(last_day, today)
    in_progress = end < last_day
    return start, end, in_progress


MONTH_RE = re.compile(r"20\d\d-(0[1-9]|1[0-2])")


def _ym_to_idx(ym: str) -> int:
    return int(ym[:4]) * 12 + int(ym[5:7]) - 1


def _idx_to_ym(idx: int) -> str:
    return f"{idx // 12}-{idx % 12 + 1:02d}"


def expand_months(specs: list[str]) -> list[str]:
    """Expand '2026-01:2026-10', '2026-01..2026-10', '2026-01,2026-02', or '2026-11' into sorted unique YYYY-MM strings."""
    out: list[str] = []
    for raw in specs:
        for part in re.split(r"[\s,]+", raw.strip()):
            if not part:
                continue
            sep = ":" if ":" in part else (".." if ".." in part else "")
            if sep:
                a, b = part.split(sep, 1)
                if not (MONTH_RE.fullmatch(a) and MONTH_RE.fullmatch(b)):
                    raise ValueError(f"Invalid month range '{part}', expected YYYY-MM:YYYY-MM")
                ia, ib = _ym_to_idx(a), _ym_to_idx(b)
                if ia > ib:
                    raise ValueError(f"Month range '{part}' is reversed")
                out.extend(_idx_to_ym(i) for i in range(ia, ib + 1))
            else:
                if not MONTH_RE.fullmatch(part):
                    raise ValueError(f"Invalid month '{part}', expected YYYY-MM")
                out.append(part)
    # Deduplicate while preserving chronological order
    return sorted(set(out))


def main() -> None:
    ap = argparse.ArgumentParser(description="Build PaperNews multi-feed lists.")
    ap.add_argument("--month", action="append", help="YYYY-MM, comma list, or range YYYY-MM..YYYY-MM")
    ap.add_argument("--skip-statgen", action="store_true", help="Do not sync upstream StatGenPapers")
    ap.add_argument("--skip-custom", action="store_true", help="Do not build custom feeds (funcgen, compbio)")
    args = ap.parse_args()

    cfg = tomllib.loads(FEEDS_TOML.read_text(encoding="utf-8"))
    write_feeds_manifest(cfg)

    # 1. Sync StatGenPapers feed(s)
    if not args.skip_statgen:
        for feed in cfg.get("feeds", []):
            if feed.get("mode") == "sync_statgen":
                sync_statgen(feed["upstream_repo"], DATA / feed["id"])

    if args.skip_custom:
        return

    today = date.today()
    try:
        months = expand_months(args.month) if args.month else default_months(today)
    except ValueError as exc:
        ap.error(str(exc))

    custom_feeds = [f for f in cfg.get("feeds", []) if f.get("mode") == "custom"]
    if not custom_feeds:
        return

    user_state = load_user_state()
    model = load_embedding_model()

    for month in months:
        start, end, in_progress = month_bounds(month, today)
        if start > end:
            print(f"[pipeline] skipping future month {month}")
            continue

        shared_papers = fetch_shared_pool(cfg["shared"], start, end)
        shared_emb = embed_papers(model, shared_papers)
        save_shared_pool(month, shared_papers, shared_emb)

        for feed in custom_feeds:
            fid = feed["id"]
            liked = set((user_state.get("likes") or {}).get(fid, {}).keys())
            added_for_month = ((user_state.get("added") or {}).get(fid) or {}).get(month) or {}
            # Treat user-added papers as positives too
            for m_adds in ((user_state.get("added") or {}).get(fid) or {}).values():
                for sid, item in (m_adds or {}).items():
                    if item.get("doi"):
                        liked.add(item["doi"].lower().replace("/", "_"))
                    liked.add(sid)

            items, pool_n, mode = score_feed(month, model, feed, shared_papers, shared_emb, liked_ids=liked)
            write_feed_month(
                feed_id=fid,
                month=month,
                papers=items,
                pool_size=pool_n,
                scoring_mode=mode,
                in_progress=in_progress,
                added_papers=added_for_month,
            )
            print(f"[{fid}] {month} ({'in-progress' if in_progress else 'complete'}): {len(items)} papers from pool of {pool_n} ({mode})")


if __name__ == "__main__":
    main()
