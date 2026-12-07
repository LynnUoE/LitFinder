"""
A learned ranker for the last step of pipeline search.

retrieval.rerank() can order candidates by a hand-set blend of the reranker's score and a citation
prior. This module replaces that blend with a model trained on the graded relevance labels in
eval/ (see eval/train_ranker.py and the "Learned ranker" section of eval/README.md).

The model is linear: a weight per feature, trained on pairs of papers for the same query so that
the better-graded paper scores higher (pairwise logistic regression). Scoring is a dot product, so
serving needs no machine-learning library, and the model is a small JSON file.

features() is the only place features are computed. Training imports it too, so the model always
sees at serving time what it saw in training.
"""
import json
import math
import os
from collections import Counter
from datetime import date
from typing import Dict, List, Optional, Sequence

from retrieval import title_key

MODEL_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ranker_model.json")

# Words that say nothing about a request's topic, left out of the title-overlap feature
STOPWORDS = frozenset(
    "a an and are as at be by for from how in into is it its of on or papers published recent research "
    "since studies study that the their to use used using what which with work works".split())

FEATURES = (
    "relevance",           # The reranker's score for the request and the title + abstract, in [0, 1]
    "relevance_rel",       # ... relative to the best candidate's
    "recall",              # Recall (RRF) score relative to the best candidate's; 0 for papers added by citation expansion
    "citations",           # log(1 + citations), scaled so 100,000 citations is 1
    "citations_rel",       # log(1 + citations) relative to the most cited candidate's
    "citations_per_year",  # log(1 + citations per year since publication), scaled so 10,000 a year is 1
    "age",                 # Years since publication, scaled so 30 years is 1
    "cited_in_pool",       # log(1 + number of candidates that cite this paper), relative to log(1 + pool size)
    "has_abstract",        # 1 if OpenAlex has an abstract (the reranker saw only the title otherwise)
    "is_review",           # 1 for a review article
    "title_overlap",       # Share of the request's content words that appear in the title
)


def _log_ratio(value: float, top: float) -> float:
    return min(1.0, math.log1p(max(0.0, value)) / math.log1p(top))


def features(query: str, works: Sequence[Dict], relevance: Sequence[float],
             year: Optional[int] = None) -> List[List[float]]:
    """
    One feature vector per work, in FEATURES order. `works` are raw OpenAlex works: the whole
    candidate pool of one search, because several features compare a paper with the others.
    `relevance` holds the reranker's score for each. `year` is the current year (for ages).
    """
    if not works:
        return []
    year = year or date.today().year
    cited = Counter(ref for w in works for ref in set(w.get("referenced_works") or []))
    best_relevance = max(relevance) or 1.0
    best_recall = max(w.get("_rrf") or 0.0 for w in works) or 1.0
    most_cited = max(math.log1p(w.get("cited_by_count") or 0) for w in works) or 1.0
    query_words = [t for t in title_key(query).split() if t not in STOPWORDS]

    rows = []
    for work, score in zip(works, relevance):
        citations = work.get("cited_by_count") or 0
        age = min(max(year - (work.get("publication_year") or year), 0), 30)
        title_words = set(title_key(work.get("title")).split())
        rows.append([
            score,
            score / best_relevance,
            (work.get("_rrf") or 0.0) / best_recall,
            _log_ratio(citations, 100_000),
            math.log1p(citations) / most_cited,
            _log_ratio(citations / max(age, 1), 10_000),
            age / 30,
            _log_ratio(cited[work.get("id")], len(works)),
            1.0 if work.get("abstract_inverted_index") else 0.0,
            1.0 if work.get("type") == "review" else 0.0,
            sum(1 for t in query_words if t in title_words) / len(query_words) if query_words else 0.0,
        ])
    return rows


class LinearRanker:
    """
    Scores feature vectors with a trained linear model. Features are standardized with the
    training set's means and scales, and the weighted sum goes through a logistic curve fitted to
    the labels, so a score reads as the estimated chance that the paper is highly relevant.
    """

    def __init__(self, model: Dict):
        missing = [k for k in ("features", "weights", "means", "scales", "slope", "intercept") if k not in model]
        if missing:
            raise ValueError(f"Ranker model lacks {', '.join(missing)}")
        if tuple(model["features"]) != FEATURES:
            raise ValueError("Ranker model was trained on different features; retrain it (eval/train_ranker.py)")
        if not all(len(model[k]) == len(FEATURES) for k in ("weights", "means", "scales")):
            raise ValueError("Ranker model needs one weight, mean and scale per feature")
        if not all(s > 0 for s in model["scales"]):
            raise ValueError("Ranker model has a scale that isn't positive")
        self.model = model
        self.name = model.get("name", "linear")
        # One multiplier and one offset per feature: w.(x - mean) / scale
        self._weights = [w / s for w, s in zip(model["weights"], model["scales"])]
        self._offset = sum(w * m for w, m in zip(self._weights, model["means"]))
        self._slope, self._intercept = model["slope"], model["intercept"]

    @classmethod
    def load(cls, path: str = MODEL_PATH) -> "LinearRanker":
        with open(path, encoding="utf-8") as f:
            return cls(json.load(f))

    def raw(self, rows: Sequence[Sequence[float]]) -> List[float]:
        """The weighted sums, which order the papers."""
        return [sum(w * x for w, x in zip(self._weights, row)) - self._offset for row in rows]

    def score(self, query: str, works: Sequence[Dict], relevance: Sequence[float],
              year: Optional[int] = None) -> List[float]:
        """A score in [0, 1] per work; higher ranks first."""
        return [1.0 / (1.0 + math.exp(-max(-30.0, min(30.0, self._slope * s + self._intercept))))
                for s in self.raw(features(query, works, relevance, year))]
