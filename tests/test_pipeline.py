"""Unit tests for the PaperNews fetch, dedupe, watch-term, and hybrid scoring pipeline."""
from __future__ import annotations

import numpy as np

from pipeline.fetch import (
    Paper,
    clean,
    decode_inverted_index,
    filter_and_dedupe,
    make_short_name,
    norm_doi,
)
from pipeline.score import match_watch_terms, score_feed


class DummyModel:
    """Deterministic bag-of-keywords toy embedding model for fast unit tests."""

    VOCAB = [
        "perturb-seq", "crop-seq", "crispri", "gene", "program", "perturbation",
        "single-cell", "algorithm", "benchmark", "spatial", "bioinformatics",
        "clinical", "trial", "ecology", "wildlife", "catalyst",
    ]

    def encode(self, texts: list[str]) -> np.ndarray:
        out = np.zeros((len(texts), len(self.VOCAB)), dtype=np.float32)
        for i, t in enumerate(texts):
            low = t.lower()
            for j, tok in enumerate(self.VOCAB):
                if tok in low:
                    out[i, j] = 1.0
            if out[i].sum() == 0:
                out[i, -1] = 0.1
        return out


def test_decode_inverted_index():
    inv = {"Perturb-seq": [0], "maps": [1], "gene": [2], "programs.": [3]}
    assert decode_inverted_index(inv) == "Perturb-seq maps gene programs."
    assert decode_inverted_index(None) == ""


def test_norm_doi_and_clean():
    assert norm_doi("https://doi.org/10.1101/2026.11.01.123456v2") == "10.1101/2026.11.01.123456"
    assert clean("<i>Perturb-seq</i> &amp; CROP-seq  in   cells") == "Perturb-seq & CROP-seq in cells"


def test_make_short_name():
    sn = make_short_name("NMeth", ["Jane Doe", "John Smith"], "2026-11-10", "A scalable Perturb-seq framework for gene programs")
    assert sn == "NMeth_Doe_2026_ScalablePerturbSeqFramework"


def test_filter_and_dedupe():
    shared_cfg = {
        "junk_title": ["^author correction", "^editorial\\b"],
        "junk_doi": ["^10\\.1038/d\\d"],
    }
    p_pub = Paper(
        doi="10.1038/s41592-026-0001",
        url="https://doi.org/10.1038/s41592-026-0001",
        title="Mapping gene programs with Perturb-seq",
        authors=["A. Smith"],
        venue="NatMethods",
        venue_name="Nature Methods",
        journal="NMeth",
        date="2026-11-10",
        type="published",
        abstract="Perturb-seq reveals gene programs.",
    )
    p_pre_dup = Paper(
        doi="10.1101/2026.11.01.000001",
        url="https://www.biorxiv.org/content/10.1101/2026.11.01.000001v1",
        title="Mapping gene programs with Perturb-seq!",
        authors=["A. Smith"],
        venue="Preprint",
        venue_name="bioRxiv",
        journal="Preprint",
        date="2026-11-01",
        type="preprint",
        abstract="Perturb-seq reveals gene programs.",
        biorxiv_category="genomics",
    )
    p_junk = Paper(
        doi="10.1038/s41592-026-0002",
        url="https://doi.org/10.1038/s41592-026-0002",
        title="Author Correction: Something old",
        authors=["B. Jones"],
        venue="NatMethods",
        venue_name="Nature Methods",
        journal="NMeth",
        date="2026-11-12",
        type="published",
        abstract="",
    )
    out = filter_and_dedupe([p_pre_dup, p_pub, p_junk], shared_cfg)
    assert len(out) == 1
    assert out[0].type == "published"


def test_score_feed_surfaces_perturb_seq_and_filters_offtopic():
    model = DummyModel()
    feed_cfg = {
        "id": "funcgen",
        "min_pick_chance": 0.40,
        "max_papers": 10,
        "biorxiv_categories": ["genomics"],
        "journals": ["NatMethods"],
        "must_match": [r"\bperturb[-\s]?seq\b", r"\bcrop[-\s]?seq\b"],
        "boost_terms": [r"\bcrispri\b"],
        "positive_anchors": ["Perturb-seq and CROP-seq CRISPRi perturbation gene program"],
        "negative_anchors": ["Clinical trial ecology wildlife catalyst"],
    }
    papers = [
        Paper("10.1101/1", "https://biorxiv.org/1", "Genome-wide Perturb-seq maps gene programs", ["A"], "Preprint", "bioRxiv", "Preprint", "2026-11-10", "preprint", "CRISPRi Perturb-seq perturbation screen", "genomics"),
        Paper("10.1101/2", "https://biorxiv.org/2", "Wildlife ecology in alpine habitats", ["B"], "Preprint", "bioRxiv", "Preprint", "2026-11-09", "preprint", "Clinical trial wildlife ecology catalyst", "genomics"),
        Paper("10.1101/3", "https://biorxiv.org/3", "Organic catalyst synthesis study", ["C"], "Preprint", "bioRxiv", "Preprint", "2026-11-08", "preprint", "Catalyst clinical ecology", "genomics"),
    ]
    emb = model.encode([f"{p.title}\n{p.abstract}" for p in papers])
    emb = emb / np.maximum(np.linalg.norm(emb, axis=1, keepdims=True), 1e-12)

    items, pool_n, mode = score_feed("2026-11", model, feed_cfg, papers, emb)
    assert pool_n == 3
    assert mode == "cold_start"
    assert len(items) >= 1
    assert items[0]["doi"] == "10.1101/1"
    assert "perturb-seq" in items[0].get("match_terms", [])


def test_expand_months():
    from pipeline.__main__ import expand_months

    assert expand_months(["2026-01:2026-03"]) == ["2026-01", "2026-02", "2026-03"]
    assert expand_months(["2026-01..2026-03"]) == ["2026-01", "2026-02", "2026-03"]
    assert expand_months(["2026-05, 2026-02", "2026-02"]) == ["2026-02", "2026-05"]
