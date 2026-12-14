"""Sync the upstream StatGenPapers feed (index, monthly lists, curated tags) into site/data/statgen/."""
from __future__ import annotations

import json
import sys
import time
from pathlib import Path

import requests

from . import DATA

SESSION = requests.Session()
SESSION.headers["User-Agent"] = "papernews/0.1"


def _get(url: str, tries: int = 4) -> requests.Response:
    last_err = ""
    for attempt in range(tries):
        try:
            r = SESSION.get(url, timeout=30)
            if r.status_code == 200:
                return r
            last_err = f"HTTP {r.status_code}"
            if r.status_code in (400, 403, 404):
                break
        except requests.RequestException as exc:
            last_err = repr(exc)
        time.sleep(2**attempt)
    raise RuntimeError(f"Failed to fetch {url}: {last_err}")


def sync_statgen(upstream_repo: str = "statgenpapers/statgenpapers.github.io", dest_dir: Path | None = None) -> list[str]:
    """Mirror StatGenPapers' public JSON lists and tags.tsv into site/data/statgen/."""
    dest = dest_dir or (DATA / "statgen")
    dest.mkdir(parents=True, exist_ok=True)
    raw_base = f"https://raw.githubusercontent.com/{upstream_repo}/main/site/data"

    index_resp = _get(f"{raw_base}/index.json")
    index_data = index_resp.json()
    months: list[str] = index_data.get("months", [])

    # Sync tags.tsv (optional)
    try:
        tags_resp = _get(f"{raw_base}/tags.tsv")
        (dest / "tags.tsv").write_text(tags_resp.text, encoding="utf-8")
    except RuntimeError as exc:
        print(f"[statgen] warning: could not fetch tags.tsv: {exc}", file=sys.stderr)

    synced = 0
    for month in months:
        target = dest / f"{month}.json"
        # Always refresh the latest 2 months in case upstream updated/corrected them; skip older if already cached locally
        is_recent = month in months[-2:]
        if target.exists() and not is_recent:
            continue
        resp = _get(f"{raw_base}/{month}.json")
        # Validate JSON before writing
        parsed = resp.json()
        target.write_text(json.dumps(parsed, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
        synced += 1

    (dest / "index.json").write_text(json.dumps({"months": months}, indent=1) + "\n", encoding="utf-8")
    print(f"[statgen] synced {synced} month file(s); total {len(months)} months available ({months[0] if months else 'none'}..{months[-1] if months else 'none'})")
    return months
