"""Hybrid scorer: potion-base-32M embeddings + watch-terms + auto-switching to calibrated logistic regression."""
from __future__ import annotations

import re
from pathlib import Path

import numpy as np
from scipy.special import expit
from sklearn.linear_model import LogisticRegression

from . import MODEL_NAME, POOLS
from .fetch import Paper, plain_title

MIN_POSITIVES_FOR_TRAIN = 15
WINDOW_MONTHS = 12
HALF_LIFE_MONTHS = 6.0


def load_embedding_model():
    from model2vec import StaticModel

    return StaticModel.from_pretrained(MODEL_NAME)


def embed_texts(model, texts: list[str]) -> np.ndarray:
    """Return L2-normalized float32 embeddings of shape (N, D)."""
    if not texts:
        return np.zeros((0, 512), dtype=np.float32)
    emb = np.asarray(model.encode(texts), dtype=np.float32)
    if emb.ndim == 1:
        emb = emb.reshape(1, -1)
    norms = np.linalg.norm(emb, axis=1, keepdims=True)
    return emb / np.maximum(norms, 1e-12)


def embed_papers(model, papers: list[Paper]) -> np.ndarray:
    texts = [f"{p.title}\n{p.abstract}" if p.abstract else p.title for p in papers]
    return embed_texts(model, texts)


def save_shared_pool(month: str, papers: list[Paper], emb: np.ndarray, pools_dir: Path | None = None) -> Path:
    """Save quantized int8 embeddings + metadata for rolling 12-month retraining."""
    dest = pools_dir or POOLS
    dest.mkdir(parents=True, exist_ok=True)
    emb = np.asarray(emb, dtype=np.float32).reshape(len(papers), -1)
    scale = np.maximum(np.abs(emb).max(axis=0), 1e-12) / 127.0 if len(papers) else np.ones(emb.shape[1], dtype=np.float32)
    q = np.round(emb / scale).astype(np.int8) if len(papers) else np.zeros_like(emb, dtype=np.int8)
    out_path = dest / f"{month}.npz"
    np.savez_compressed(
        out_path,
        id=np.array([p.id for p in papers], dtype=str),
        doi=np.array([p.doi for p in papers], dtype=str),
        title=np.array([plain_title(p.title) for p in papers], dtype=str),
        venue=np.array([p.venue for p in papers], dtype=str),
        biorxiv_cat=np.array([p.biorxiv_category for p in papers], dtype=str),
        emb=q,
        scale=scale.astype(np.float32),
    )
    return out_path


def _clean_match_label(pattern: str, matched_text: str) -> str:
    label = re.sub(r"\s+", " ", matched_text.strip().lower())
    return label[:28]


def _compile_must_match(entries: list) -> list[tuple[str | None, re.Pattern]]:
    out: list[tuple[str | None, re.Pattern]] = []
    for item in entries:
        if isinstance(item, (list, tuple)) and len(item) == 2:
            out.append((str(item[0]), re.compile(str(item[1]), re.I)))
        else:
            out.append((None, re.compile(str(item), re.I)))
    return out


def match_watch_terms(
    paper: Paper,
    must_patterns: list[tuple[str | None, re.Pattern]],
    boost_patterns: list[re.Pattern],
) -> tuple[list[str], int]:
    """Return (unique must-match labels, count of soft boost hits) across title + abstract."""
    haystack = f"{paper.title}\n{paper.abstract}"
    must_hits: list[str] = []
    seen: set[str] = set()
    for custom_label, rx in must_patterns:
        m = rx.search(haystack)
        if m:
            label = custom_label or _clean_match_label(rx.pattern, m.group(0))
            if label not in seen:
                seen.add(label)
                must_hits.append(label)
    boost_hits = sum(1 for rx in boost_patterns if rx.search(haystack))
    return must_hits, boost_hits


def filter_pool_for_feed(papers: list[Paper], emb: np.ndarray, feed_cfg: dict) -> tuple[list[Paper], np.ndarray]:
    """Select the subset of the shared pool belonging to a feed's configured journals + bioRxiv categories."""
    allowed_journals = set(feed_cfg.get("journals", []))
    allowed_cats = {c.strip().lower() for c in feed_cfg.get("biorxiv_categories", [])}
    idxs = [
        i
        for i, p in enumerate(papers)
        if (p.type == "published" and p.venue in allowed_journals)
        or (p.type == "preprint" and p.biorxiv_category.lower() in allowed_cats)
    ]
    return [papers[i] for i in idxs], emb[idxs] if idxs else np.zeros((0, emb.shape[1]), dtype=np.float32)


def _month_index(m: str) -> int:
    return int(m[:4]) * 12 + int(m[5:7]) - 1


def _try_trained_scores(
    month: str,
    feed_cfg: dict,
    feed_papers: list[Paper],
    feed_emb: np.ndarray,
    liked_ids: set[str],
    pools_dir: Path | None = None,
) -> np.ndarray | None:
    """If >= MIN_POSITIVES_FOR_TRAIN personal likes exist across past pools, fit calibrated L2 logistic regression."""
    if len(liked_ids) < MIN_POSITIVES_FOR_TRAIN:
        return None
    pdir = pools_dir or POOLS
    if not pdir.is_dir():
        return None

    target_idx = _month_index(month)
    allowed_journals = set(feed_cfg.get("journals", []))
    allowed_cats = {c.strip().lower() for c in feed_cfg.get("biorxiv_categories", [])}

    xs, ys, ws = [], [], []
    for npz_path in sorted(pdir.glob("20??-??.npz")):
        m = npz_path.stem
        age = target_idx - _month_index(m)
        if age < 1 or age > WINDOW_MONTHS:
            continue
        pool = np.load(npz_path, allow_pickle=False)
        venues = pool["venue"]
        cats = pool["biorxiv_cat"]
        mask = np.array(
            [(v in allowed_journals) or (v == "Preprint" and c.lower() in allowed_cats) for v, c in zip(venues, cats)],
            dtype=bool,
        )
        if not mask.any():
            continue
        e = pool["emb"][mask].astype(np.float32) * pool["scale"].astype(np.float32)
        ids = pool["id"][mask]
        y = np.array([1 if pid in liked_ids else 0 for pid in ids], dtype=np.int32)
        w = np.full(len(y), 0.5 ** (age / HALF_LIFE_MONTHS), dtype=np.float32)
        xs.append(e)
        ys.append(y)
        ws.append(w)

    if not xs:
        return None
    X = np.vstack(xs)
    y = np.concatenate(ys)
    sample_w = np.concatenate(ws)
    if int(y.sum()) < MIN_POSITIVES_FOR_TRAIN or int((1 - y).sum()) < 20:
        return None

    clf = LogisticRegression(class_weight="balanced", C=1.0, max_iter=500)
    clf.fit(X, y, sample_weight=sample_w)
    raw = clf.decision_function(feed_emb)
    # Calibrate raw margins to base rate using a gentle temperature shift
    base_rate = float(np.clip(y.mean(), 0.01, 0.25))
    prior_logit = float(np.log(base_rate / (1.0 - base_rate)))
    return expit(raw * 0.75 + prior_logit * 0.6)


def score_feed(
    month: str,
    model,
    feed_cfg: dict,
    shared_papers: list[Paper],
    shared_emb: np.ndarray,
    liked_ids: set[str] | None = None,
    pools_dir: Path | None = None,
) -> tuple[list[dict], int, str]:
    """Score one custom feed and return (shortlist_dicts, pool_size, scoring_mode)."""
    feed_papers, feed_emb = filter_pool_for_feed(shared_papers, shared_emb, feed_cfg)
    if not feed_papers:
        return [], 0, "empty"

    must_rx = _compile_must_match(feed_cfg.get("must_match", []))
    boost_rx = [re.compile(pat, re.I) for pat in feed_cfg.get("boost_terms", [])]

    watch_info = [match_watch_terms(p, must_rx, boost_rx) for p in feed_papers]
    boost_counts = np.array([b for _, b in watch_info], dtype=np.float32)
    has_must = np.array([bool(m) for m, _ in watch_info], dtype=bool)

    trained_probs = _try_trained_scores(month, feed_cfg, feed_papers, feed_emb, liked_ids or set(), pools_dir=pools_dir)
    if trained_probs is not None:
        mode = "trained"
        probs = np.clip(trained_probs + np.minimum(boost_counts, 3) * 0.03, 0.001, 0.995)
        raw_scores = np.log(probs / np.maximum(1.0 - probs, 1e-6))
    else:
        mode = "cold_start"
        pos_emb = embed_texts(model, feed_cfg.get("positive_anchors", []))
        neg_emb = embed_texts(model, feed_cfg.get("negative_anchors", []))

        pos_sims = feed_emb @ pos_emb.T  # (N, P)
        # Top-2 average positive similarity gives cleaner specificity than single max
        if pos_sims.shape[1] >= 2:
            top2 = np.partition(pos_sims, -2, axis=1)[:, -2:]
            pos_score = top2.mean(axis=1)
        else:
            pos_score = pos_sims.max(axis=1)

        neg_score = (feed_emb @ neg_emb.T).max(axis=1) if len(neg_emb) else np.zeros(len(feed_papers), dtype=np.float32)

        # Light boost for papers with abstracts and domain boost terms
        has_abs = np.array([1.0 if p.abstract else 0.0 for p in feed_papers], dtype=np.float32)
        raw = pos_score - 0.55 * neg_score + 0.032 * np.minimum(boost_counts, 4) + 0.015 * has_abs

        # Robust z-score within the feed's pool so cold-start scores stay well calibrated across months
        med = float(np.median(raw))
        mad = float(np.median(np.abs(raw - med))) * 1.4826
        spread = max(mad, 0.05)
        z = (raw - med) / spread
        raw_scores = z
        # Map z-score -> probability: z=1.5 -> ~0.35, z=2.5 -> ~0.68, z=3.5 -> ~0.89
        probs = expit(1.35 * (z - 1.95))

    min_p = float(feed_cfg.get("min_pick_chance", 0.30))
    max_papers = int(feed_cfg.get("max_papers", 45))

    ranked: list[tuple[float, int]] = []
    for i, p in enumerate(feed_papers):
        must_labels, _ = watch_info[i]
        prob = float(probs[i])
        # Guaranteed watch-term matches always surface (floor at min_p + 0.05)
        if must_labels:
            prob = max(prob, min(0.95, max(min_p + 0.06, prob + 0.18)))
        if prob >= min_p or must_labels:
            ranked.append((prob, i))

    # Sort descending by probability, then date
    ranked.sort(key=lambda pair: (pair[0], feed_papers[pair[1]].date), reverse=True)
    # Keep all must-match items even if shortlist exceeds max_papers, capping non-must items
    selected: list[tuple[float, int]] = []
    for prob, idx in ranked:
        if len(selected) < max_papers or has_must[idx]:
            selected.append((prob, idx))

    from .fetch import make_short_name

    items: list[dict] = []
    for prob, idx in selected:
        p = feed_papers[idx]
        must_labels, _ = watch_info[idx]
        entry: dict = {
            "id": p.id,
            "doi": p.doi,
            "url": p.url,
            "title": p.title,
            "authors": p.authors,
            "venue": p.venue,
            "venue_name": p.venue_name,
            "journal": p.journal,
            "date": p.date,
            "type": p.type,
            "abstract": p.abstract,
            "short_name": make_short_name(p.journal, p.authors, p.date, p.title),
            "score": round(float(raw_scores[idx]), 3),
            "p_pick": round(float(prob), 3),
        }
        if must_labels:
            entry["match_terms"] = must_labels
        if p.biorxiv_category:
            entry["biorxiv_category"] = p.biorxiv_category
        items.append(entry)

    return items, len(feed_papers), mode
