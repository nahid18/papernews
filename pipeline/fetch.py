"""Fetch one month's shared candidate pool: peer-reviewed journals from OpenAlex + preprints from bioRxiv (no arXiv)."""
from __future__ import annotations

import hashlib
import html
import json
import os
import re
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import date
from pathlib import Path

import requests

from . import ROOT

_THREAD_LOCAL = threading.local()


def _session() -> requests.Session:
    s = getattr(_THREAD_LOCAL, "session", None)
    if s is None:
        s = requests.Session()
        s.headers["User-Agent"] = "papernews/0.1 (mailto:papernews@users.noreply.github.com)"
        _THREAD_LOCAL.session = s
    return s

HTTP_CACHE = os.environ.get(
    "PIPELINE_HTTP_CACHE",
    "" if os.environ.get("GITHUB_ACTIONS") else str(ROOT / ".cache" / "http"),
)
CACHE_DAYS = float(os.environ.get("PIPELINE_HTTP_CACHE_DAYS", "3"))

INLINE_TAG = re.compile(r"</?(?:i|em|b|strong|sub|sup|sc|scp|p|br|title|sec|jats:[\w-]+)\b[^>]*>", re.I)
STOPWORDS = {
    "a", "an", "the", "of", "in", "on", "for", "to", "and", "or", "with", "by", "from", "at", "as",
    "via", "into", "using", "through", "between", "across", "during", "within", "under", "over",
    "is", "are", "was", "were", "be", "that", "this", "its", "their", "our", "we", "new", "novel",
}


@dataclass
class Paper:
    doi: str
    url: str
    title: str
    authors: list[str]
    venue: str          # stable journal key (e.g. "NatMethods") or "Preprint"
    venue_name: str     # human name (e.g. "Nature Methods" or "bioRxiv")
    journal: str        # short label shown in UI (e.g. "NMeth" or "Preprint")
    date: str           # YYYY-MM-DD
    type: str           # "published" or "preprint"
    abstract: str
    biorxiv_category: str = ""
    published_doi: str = ""

    @property
    def id(self) -> str:
        return self.doi.replace("/", "_") if self.doi else hashlib.sha1(self.title.encode()).hexdigest()[:16]


def clean(text: str | None) -> str:
    """Plain text: decode HTML entities, strip inline XML/HTML tags, collapse whitespace."""
    return " ".join(INLINE_TAG.sub("", html.unescape(text or "")).split())


def norm_doi(doi: str | None) -> str:
    if not doi:
        return ""
    d = re.sub(r"^https?://(dx\.)?doi\.org/", "", doi.strip(), flags=re.I).lower()
    return re.sub(r"(?<![a-z])v\d+$", "", d)


def plain_title(title: str | None) -> str:
    return re.sub(r"[^a-z0-9]+", " ", (title or "").lower()).strip()


def decode_inverted_index(inv: dict[str, list[int]] | None) -> str:
    """Reconstruct OpenAlex abstract_inverted_index into plain text."""
    if not inv:
        return ""
    size = max((pos for positions in inv.values() for pos in positions), default=-1) + 1
    if size <= 0:
        return ""
    words = [""] * size
    for token, positions in inv.items():
        for p in positions:
            if 0 <= p < size:
                words[p] = token
    return clean(" ".join(w for w in words if w))


def make_short_name(journal: str, authors: list[str], pub_date: str, title: str) -> str:
    """Build StatGen-style short name: NMeth_Smith_2026_PerturbSeqGenePrograms."""
    first = authors[0] if authors else "Anon"
    # Handle "Last, First" (bioRxiv) or "First Last" (OpenAlex)
    if "," in first:
        surname = first.split(",", 1)[0].strip()
    else:
        surname = first.strip().split()[-1] if first.strip() else "Anon"
    surname = re.sub(r"[^A-Za-z0-9]", "", surname) or "Anon"
    year = (pub_date or "")[:4] or str(date.today().year)
    words = [w for w in re.findall(r"[A-Za-z0-9]+", title or "") if w.lower() not in STOPWORDS and len(w) > 1]
    slug = "".join(w.capitalize() for w in words[:4])[:36] or "Paper"
    label = re.sub(r"[^A-Za-z0-9]", "", journal) or "Paper"
    return f"{label}_{surname}_{year}_{slug}"


def _fresh(path: Path) -> bool:
    return path.exists() and (time.time() - path.stat().st_mtime) < CACHE_DAYS * 86400


def _redact_secrets(text: str) -> str:
    return re.sub(r"(?i)(api_key|token|authorization)=([^&\s'\"]+)", r"\1=[REDACTED]", text)


def _get_json(url: str, params: dict | None = None, tries: int = 5) -> dict:
    cache_path: Path | None = None
    if HTTP_CACHE:
        safe_params = {k: v for k, v in (params or {}).items() if k != "api_key"}
        key = json.dumps([url, safe_params], sort_keys=True)
        cache_path = Path(HTTP_CACHE) / f"{hashlib.sha256(key.encode()).hexdigest()}.json"
        if _fresh(cache_path):
            return json.loads(cache_path.read_text(encoding="utf-8"))

    last_err = ""
    for attempt in range(tries):
        try:
            r = _session().get(url, params=params, timeout=45)
            if r.status_code == 200:
                data = r.json()
                if cache_path:
                    cache_path.parent.mkdir(parents=True, exist_ok=True)
                    tmp = cache_path.with_suffix(f".{threading.get_ident()}.tmp")
                    tmp.write_text(json.dumps(data), encoding="utf-8")
                    os.replace(tmp, cache_path)
                return data
            last_err = f"HTTP {r.status_code}: {_redact_secrets(r.text[:200])}"
            if r.status_code in (400, 401, 403, 404):
                break
        except requests.RequestException as exc:
            last_err = _redact_secrets(repr(exc))
        time.sleep(min(2**attempt, 16))
    raise RuntimeError(f"GET failed for {_redact_secrets(url)}: {last_err}")


def fetch_biorxiv(start: date, end: date, categories: set[str]) -> list[Paper]:
    """Fetch bioRxiv preprints between start and end (inclusive), per category with concurrent paging."""
    wanted = sorted({c.strip().lower() for c in categories})
    by_doi: dict[str, tuple[int, Paper]] = {}

    for cat in wanted:
        cat_param = cat.replace(" ", "_")
        base_url = f"https://api.biorxiv.org/details/biorxiv/{start.isoformat()}/{end.isoformat()}"
        first = _get_json(f"{base_url}/0", params={"category": cat_param})
        msgs = first.get("messages") or []
        try:
            total = int(msgs[0].get("total", 0)) if msgs else 0
        except (TypeError, ValueError):
            total = 0

        pages = [first.get("collection") or []]
        page_size = len(pages[0])
        if page_size > 0 and total > page_size:
            cursors = list(range(page_size, total, page_size))

            def _fetch_page(c: int) -> list[dict]:
                return _get_json(f"{base_url}/{c}", params={"category": cat_param}).get("collection") or []

            with ThreadPoolExecutor(max_workers=6) as pool:
                pages.extend(pool.map(_fetch_page, cursors))

        cat_count = 0
        for coll in pages:
            for item in coll:
                doi = norm_doi(item.get("doi"))
                if not doi:
                    continue
                try:
                    ver = int(item.get("version") or 1)
                except ValueError:
                    ver = 1
                title = clean(item.get("title"))
                abstract = clean(item.get("abstract"))
                if not title:
                    continue
                raw_authors = item.get("authors") or ""
                authors = [" ".join(reversed(a.split(",", 1))).strip() for a in raw_authors.split(";") if a.strip()]
                pub_doi = norm_doi(item.get("published")) if item.get("published") not in (None, "", "NA") else ""
                item_cat = (item.get("category") or cat).strip().lower()
                if item_cat != cat:
                    continue
                p = Paper(
                    doi=doi,
                    url=f"https://www.biorxiv.org/content/{doi}v{ver}",
                    title=title,
                    authors=authors,
                    venue="Preprint",
                    venue_name="bioRxiv",
                    journal="Preprint",
                    date=(item.get("date") or start.isoformat())[:10],
                    type="preprint",
                    abstract=abstract,
                    biorxiv_category=item_cat,
                    published_doi=pub_doi,
                )
                prev = by_doi.get(doi)
                if prev is None or ver < prev[0]:
                    by_doi[doi] = (ver, p)
                cat_count += 1
        print(f"  [biorxiv] {cat}: {cat_count} items (total={total})", flush=True)

    papers = [pair[1] for pair in by_doi.values()]
    print(f"[fetch] bioRxiv ({start}..{end}): {len(papers)} unique preprints across {wanted}", flush=True)
    return papers


def fetch_openalex_journal(
    journal_cfg: dict,
    start: date,
    end: date,
    work_types: list[str],
    api_key: str = "",
) -> list[Paper]:
    """Fetch one journal's papers from OpenAlex for [start, end] (cursor paging with key, page= paging without)."""
    issn = journal_cfg["issn"]
    types_expr = "|".join(work_types)
    papers: list[Paper] = []

    use_cursor = bool(api_key)
    cursor: str | None = "*"
    page = 1
    max_pages = 15  # 3,000 papers/journal/month safety cap

    while True:
        params: dict[str, str | int] = {
            "filter": (
                f"primary_location.source.issn:{issn},"
                f"from_publication_date:{start.isoformat()},"
                f"to_publication_date:{end.isoformat()},"
                f"type:{types_expr}"
            ),
            "per-page": 200,
            "mailto": os.environ.get("OPENALEX_MAILTO", "papernews@users.noreply.github.com"),
            "select": "id,doi,title,publication_date,authorships,abstract_inverted_index,primary_location,type",
        }
        if use_cursor:
            params["cursor"] = cursor or "*"
            params["api_key"] = api_key
        else:
            params["page"] = page

        data = _get_json("https://api.openalex.org/works", params=params)
        results = data.get("results") or []
        for w in results:
            doi = norm_doi(w.get("doi"))
            title = clean(w.get("title"))
            if not title or not doi:
                continue
            authors = []
            for auth in w.get("authorships") or []:
                name = (auth.get("author") or {}).get("display_name")
                if name:
                    authors.append(name.strip())
            abstract = decode_inverted_index(w.get("abstract_inverted_index"))
            loc = w.get("primary_location") or {}
            landing = loc.get("landing_page_url") or f"https://doi.org/{doi}"
            papers.append(
                Paper(
                    doi=doi,
                    url=f"https://doi.org/{doi}" if doi else landing,
                    title=title,
                    authors=authors,
                    venue=journal_cfg["key"],
                    venue_name=journal_cfg["name"],
                    journal=journal_cfg["abbr"],
                    date=(w.get("publication_date") or start.isoformat())[:10],
                    type="published",
                    abstract=abstract,
                )
            )

        if not results:
            break
        meta = data.get("meta") or {}
        if use_cursor:
            next_cursor = meta.get("next_cursor")
            if not next_cursor or next_cursor == cursor:
                break
            cursor = next_cursor
        else:
            total_count = int(meta.get("count") or 0)
            if page * 200 >= total_count or page >= max_pages:
                break
            page += 1

    return papers


def filter_and_dedupe(papers: list[Paper], shared_cfg: dict) -> list[Paper]:
    """Drop junk titles/DOIs and deduplicate preprints against same-month published versions."""
    junk_title_re = [re.compile(pat, re.I) for pat in shared_cfg.get("junk_title", [])]
    junk_doi_re = [re.compile(pat, re.I) for pat in shared_cfg.get("junk_doi", [])]

    cleaned: list[Paper] = []
    for p in papers:
        if any(rx.search(p.title) for rx in junk_title_re):
            continue
        if p.doi and any(rx.search(p.doi) for rx in junk_doi_re):
            continue
        cleaned.append(p)

    # Published papers win over preprints with matching DOI or matching normalized title
    by_doi: dict[str, Paper] = {}
    published_titles: set[str] = set()
    published_dois: set[str] = set()

    for p in cleaned:
        if p.type == "published":
            published_dois.add(p.doi)
            published_titles.add(plain_title(p.title))
            by_doi[p.doi] = p

    for p in cleaned:
        if p.type == "published":
            continue
        if p.doi in by_doi:
            continue
        if p.published_doi and p.published_doi in published_dois:
            continue
        if plain_title(p.title) in published_titles:
            continue
        by_doi[p.doi] = p

    return list(by_doi.values())


def fetch_shared_pool(shared_cfg: dict, start: date, end: date) -> list[Paper]:
    """Fetch all bioRxiv categories and OpenAlex journals once for [start, end]."""
    all_papers: list[Paper] = []

    cats = set(shared_cfg.get("biorxiv_categories", []))
    if cats:
        all_papers.extend(fetch_biorxiv(start, end, cats))

    api_key = os.environ.get("OPENALEX_API_KEY", "").strip()
    work_types = shared_cfg.get("work_types", ["article", "review", "letter", "preprint"])
    journal_total = 0
    for j in shared_cfg.get("journals", []):
        try:
            j_papers = fetch_openalex_journal(j, start, end, work_types, api_key=api_key)
            all_papers.extend(j_papers)
            journal_total += len(j_papers)
            print(f"[fetch] {j['abbr']:10s} ({start}..{end}): {len(j_papers)}", flush=True)
        except RuntimeError as exc:
            print(f"[fetch] warning: failed {j['name']}: {exc}", file=sys.stderr, flush=True)

    deduped = filter_and_dedupe(all_papers, shared_cfg)
    print(f"[fetch] shared pool total: {len(all_papers)} raw -> {len(deduped)} deduped (journals={journal_total})", flush=True)
    return deduped
