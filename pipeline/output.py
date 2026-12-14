"""Write site/data/feeds.json, per-feed index.json, and monthly JSON files."""
from __future__ import annotations

import json
from datetime import date
from pathlib import Path

from . import DATA


def write_feeds_manifest(cfg: dict, data_dir: Path | None = None) -> Path:
    dest = data_dir or DATA
    dest.mkdir(parents=True, exist_ok=True)
    feeds = [
        {
            "id": f["id"],
            "name": f["name"],
            "full_name": f.get("full_name", f["name"]),
            "description": f.get("description", ""),
            "mode": f.get("mode", "custom"),
            "accent": f.get("accent", "#2355d8"),
            "upstream_repo": f.get("upstream_repo", ""),
        }
        for f in cfg.get("feeds", [])
    ]
    out = dest / "feeds.json"
    out.write_text(json.dumps({"feeds": feeds, "updated": date.today().isoformat()}, indent=1) + "\n", encoding="utf-8")
    return out


def write_feed_month(
    feed_id: str,
    month: str,
    papers: list[dict],
    pool_size: int,
    scoring_mode: str,
    in_progress: bool = False,
    added_papers: dict | None = None,
    data_dir: Path | None = None,
) -> Path:
    feed_dir = (data_dir or DATA) / feed_id
    feed_dir.mkdir(parents=True, exist_ok=True)

    payload = {
        "month": month,
        "generated": date.today().isoformat(),
        "in_progress": in_progress,
        "pool": pool_size,
        "scoring_mode": scoring_mode,
        "papers": papers,
        "added": {},
        "added_papers": added_papers or {},
    }
    month_path = feed_dir / f"{month}.json"
    month_path.write_text(json.dumps(payload, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")

    # Rebuild index.json from all YYYY-MM.json files in this feed folder
    months = sorted(p.stem for p in feed_dir.glob("20??-??.json"))
    (feed_dir / "index.json").write_text(json.dumps({"months": months}, indent=1) + "\n", encoding="utf-8")
    return month_path
