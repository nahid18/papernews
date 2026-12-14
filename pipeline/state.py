"""Load user feedback (likes & manually added papers) from Cloudflare KV export or local likes.tsv."""
from __future__ import annotations

import os
import sys
from pathlib import Path

import requests

from . import ROOT


def load_user_state() -> dict:
    """Return {'likes': {feed: {paper_id: True}}, 'added': {feed: {month: {sid: paper}}}}."""
    empty = {"likes": {}, "tags": {}, "added": {}}
    export_url = os.environ.get("PAPERNEWS_EXPORT_URL", "").strip()
    write_key = os.environ.get("PAPERNEWS_WRITE_KEY", "").strip()

    if export_url:
        headers = {"User-Agent": "papernews/0.1"}
        if write_key:
            headers["Authorization"] = f"Bearer {write_key}"
        try:
            r = requests.get(export_url, headers=headers, timeout=20)
            if r.status_code == 200:
                data = r.json()
                return {
                    "likes": data.get("likes") or {},
                    "tags": data.get("tags") or {},
                    "added": data.get("added") or {},
                }
            print(f"[state] warning: export endpoint returned HTTP {r.status_code}", file=sys.stderr)
        except requests.RequestException as exc:
            print(f"[state] warning: could not reach export endpoint: {exc}", file=sys.stderr)

    # Optional local seeds file: seeds/{feed}.txt (one DOI or title per line)
    seeds_dir = ROOT / "seeds"
    if seeds_dir.is_dir():
        for path in seeds_dir.glob("*.txt"):
            feed_id = path.stem
            liked = empty["likes"].setdefault(feed_id, {})
            for line in path.read_text(encoding="utf-8").splitlines():
                token = line.strip()
                if not token or token.startswith("#"):
                    continue
                liked[token.lower().replace("/", "_")] = True
    return empty
